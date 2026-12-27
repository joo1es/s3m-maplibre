/**
 * S3M 瓦片集：配置解析 + 按需加载 + LOD 判定
 *
 * LOD 规则（对应规范里的 RangeMode）：
 *   Pixel_Size_OnScreen(1) —— 用包围球投影到屏幕的像素半径与 rangeValue 比较
 *   Distance_From_EyePoint(0) —— 直接用相机到包围球中心的距离
 *   命中阈值就请求 childTile，实现渐进式细化。
 */
import { planDegradations } from '../core/degradations.js';
import type { UnsupportedPolicy } from '../core/degradations.js';
import { authFetch, type AuthenticateFn } from '../core/AuthFetch.js';
import { rebuildBlockTextureState, unpackBlockTextures } from '../core/S3MBlockParser.js';
import type { S3MBlockAtlasImage, S3MBlockGroupSet, S3MBlockTile } from '../core/S3MBlockParser.js';
import type { Anchor, ParsedTile, Stats, StyleUniforms } from '../core/types.js';
import type { TileGeometryData } from '../core/TileGeometry.js';
import { BlockAtlas } from './BlockAtlas.js';
import type { ConcurrencyPool } from './concurrency.js';
import { resolveTileCache, type TileCache } from '../core/TileCache.js';
import { TileBudget, estimateObjectGeometryBytes } from './TileBudget.js';
import { TileVisibility, getNodeChildUrls, isLodTooFar, normalizeRenderOrder, unionPageLodSpheres } from './TileVisibility.js';
import type { TileVisibilityOptions } from './TileVisibility.js';
import { TileSource } from './TileSource.js';
import { LoadSlicer } from './slicing.js';
import { AUTO_BAKE_RADIUS_THRESHOLD } from '../core/BakeMercator.js';
import type { TextureCreateOptions } from '../render/TextureFactory.js';
import type { Group, Texture } from 'three';

import { dirOf, fixPathEncoding, isValidTileUrl, resolveUrl, s3m1ChildUrl, toAbsolute } from './url.js';
import {
  applyAnchorOverride,
  classifyDatasetKind,
  configTypeHint,
  datasetNameOf,
  parseConfigText,
  readSpatialReference,
  readWaterAttachFile,
  reprojectConfigToGeographic,
  resolveAnchor,
} from './config.js';
import { parseWaterEffect } from './water.js';
import type { WaterEffect } from './water.js';
import type {
  AnchorOverride,
  BuildTileFn,
  DatasetKind,
  GeoBounds,
  S3MTilesetOptions,
  SpatialReference,
  TileNode,
  TileVisibilityTest,
} from './types.js';

// 公共面原样保留：这些符号过去就从这个模块导出，引用方不用改一行
export { fixPathEncoding, s3m1ChildUrl } from './url.js';
export {
  applyAnchorOverride,
  classifyDatasetKind,
  parseConfigText,
  readSpatialReference,
  usableGeoBounds,
} from './config.js';
export type {
  AnchorOverride,
  BuildTileFn,
  DatasetKind,
  GeoBounds,
  S3MTilesetOptions,
  SpatialReference,
  TileNode,
  TileVisibilityTest,
} from './types.js';

/**
 * 还没请求的根瓦片。config 的 `rootTiles` 自带包围盒，够在发请求之前算出它在屏幕上
 * 有多大 —— 这就是官方 `calcPixFromCam` 在遍历阶段做的事，不需要先落地一块瓦片。
 */
interface RootCandidate {
  url: string;
  center: { x: number; y: number; z: number };
  radius: number;
  /**
   * LOD 阈值。config **不声明** rangeValue，只有包围盒；实测这批 S3M 的 pageLOD 恒有
   * `rangeValue === radius`（Building `0.s3mblock` 72.0721、Tree `11.s3mblock` 247.77，
   * 两处都精确相等），所以这里直接用半径。判据里它会和分子的 radius 约掉，
   * 结果与官方 `_isLessLodDis` 完全一致：`dist < (H × 2.414) / lodRangeScale`。
   */
  rangeValue: number;
}

/**
 * 从 config 的根瓦片条目里取出包围体。
 *
 * iServer 给的是 `boundingbox`（中心 + 三个 OBB 轴向量），桌面导出偶尔直接给
 * `boundingSphere`。半径取「三个 extent 向量之和的模的一半」= OBB 半对角线，
 * 与页面里看到的瓦片覆盖范围一致。取不出来返回 null —— 那种根瓦片无法预判，
 * 只能退回无条件加载。
 */
function rootVolumeOf(
  entry: unknown
): { center: { x: number; y: number; z: number }; radius: number } | null {
  const e = entry as
    | {
        boundingbox?: {
          center?: { x: number; y: number; z: number };
          xExtent?: { x: number; y: number; z: number };
          yExtent?: { x: number; y: number; z: number };
          zExtent?: { x: number; y: number; z: number };
          min?: { x: number; y: number; z: number };
          max?: { x: number; y: number; z: number };
        };
        boundingBox?: { center?: { x: number; y: number; z: number }; radius?: number };
        boundingSphere?: { center?: { x: number; y: number; z: number }; radius?: number };
      }
    | null
    | undefined;
  if (!e) return null;

  const bb = e.boundingbox;
  if (bb?.center) {
    const ex = [bb.xExtent, bb.yExtent, bb.zExtent].filter(
      (v): v is { x: number; y: number; z: number } => !!v
    );
    if (ex.length) {
      // S3M 的 xExtent / yExtent / zExtent 为 OBB 半轴向量（与 Cesium OrientedBoundingBox.halfAxes、
      // GroundManager 及实测 .s3mb pageLod.boundingSphere.radius 一致）。外接球半径应为三根半轴
      // 长度的欧氏范数 hypot(|u|, |v|, |w|)，不能先按分量求和（旋转 OBB 反向分量会抵消）再乘 0.5（缩水一半）。
      let sumSq = 0;
      for (const v of ex) {
        sumSq += v.x * v.x + v.y * v.y + v.z * v.z;
      }
      const radius = Math.sqrt(sumSq);
      if (Number.isFinite(radius) && radius > 0) {
        const c = bb.center;
        if (Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z)) {
          return { center: { x: c.x, y: c.y, z: c.z }, radius };
        }
      }
    }
  }
  // S3M v2 桌面导出（如 3D-XinBaiMo）用 AABB { min, max } 声明根瓦片包围盒
  if (bb?.min && bb?.max) {
    const { min, max } = bb;
    if (
      [min.x, min.y, min.z, max.x, max.y, max.z].every(
        (n) => typeof n === 'number' && Number.isFinite(n)
      )
    ) {
      const radius = 0.5 * Math.hypot(max.x - min.x, max.y - min.y, max.z - min.z);
      if (Number.isFinite(radius) && radius > 0) {
        return {
          center: {
            x: (min.x + max.x) * 0.5,
            y: (min.y + max.y) * 0.5,
            z: (min.z + max.z) * 0.5,
          },
          radius,
        };
      }
    }
  }

  const bs = e.boundingSphere ?? e.boundingBox;
  if (bs?.center && typeof bs.radius === 'number' && Number.isFinite(bs.radius) && bs.radius > 0) {
    const c = bs.center;
    if (Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z)) {
      return { center: { x: c.x, y: c.y, z: c.z }, radius: bs.radius };
    }
  }
  return null;
}

/**
 * 释放一棵瓦片子树的 GPU 资源。
 *
 * 跳过跨瓦片共用的单例材质（泼溅 / 点云，标记见 `render/viewer/materialHelpers.ts`
 * 的 `markSharedMaterial`）。这里只认 `userData.s3mShared` 这个约定，不 import
 * 渲染层 —— `tileset/` 不依赖 `render/`。
 */
function disposeSubtree(root: { traverse: (cb: (o: unknown) => void) => void }): void {
  root.traverse((o) => {
    const node = o as {
      geometry?: { dispose?: () => void };
      material?: { dispose?: () => void; userData?: { s3mShared?: boolean } } | Array<{
        dispose?: () => void;
        userData?: { s3mShared?: boolean };
      }>;
    };
    node.geometry?.dispose?.();
    const mats = Array.isArray(node.material) ? node.material : node.material ? [node.material] : [];
    for (const m of mats) if (!m?.userData?.s3mShared) m?.dispose?.();
  });
}

/**
 * 校验并纠偏生产端写坏的 `pageLod.boundingSphere.center`。
 *
 * 实测部分 S3M v2 叶子瓦片（如 `3D-XinBaiMo/一般家屋` 的 `*_0000_0000.s3mb`）在导出时
 * 把 `geode.matrix` 的平移重复叠加了一次，导致 `boundingSphere.center` 精确翻倍（偏飞 12km）。
 * 细化到该叶子瓦片后，视锥剔除会误判其在视野外直接隐藏，表现为「放几秒后房子突然消失」。
 *
 * 仅当 `geode.matrix` 确实带有非零平移且与声明球心偏离超过 `max(radius * 2, 500m)` 时纠偏，
 * 正常瓦片零改动。
 */
function sanitizePageLodSpheres(tile: ParsedTile): void {
  const lods = tile.groupNode?.pageLods;
  if (!lods?.length) return;
  for (const lod of lods) {
    const bs = lod.boundingSphere;
    if (!bs || !Number.isFinite(bs.radius) || bs.radius <= 0) continue;
    const geodes = lod.geodes;
    if (!geodes?.length) continue;

    let sx = 0;
    let sy = 0;
    let sz = 0;
    let n = 0;
    for (const g of geodes) {
      const m = g.matrix;
      if (!m || m.length < 16) continue;
      const tx = m[12]!;
      const ty = m[13]!;
      const tz = m[14]!;
      if (Number.isFinite(tx) && Number.isFinite(ty) && Number.isFinite(tz)) {
        sx += tx;
        sy += ty;
        sz += tz;
        n++;
      }
    }
    if (n === 0) continue;
    const gx = sx / n;
    const gy = sy / n;
    const gz = sz / n;
    // 单位阵（顶点已在局部 ENU 坐标里）不参与纠偏
    if (Math.hypot(gx, gy, gz) <= 1) continue;

    const dist = Math.hypot(bs.center.x - gx, bs.center.y - gy, bs.center.z - gz);
    if (dist > Math.max(bs.radius * 2, 500)) {
      lod.boundingSphere = {
        center: { x: gx, y: gy, z: gz },
        radius: bs.radius,
      };
    }
  }
}

type LocalSphere = { center: { x: number; y: number; z: number }; radius: number };

const _aabbOut = [0, 0, 0, 0, 0, 0];

/** 列主序 4×4 仿射矩阵变换 AABB（Arvo 公式，零临时对象分配） */
function transformAabb4(
  m: ArrayLike<number>,
  offset: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number
): void {
  for (let axis = 0; axis < 3; axis++) {
    let lo = m[offset + 12 + axis]!;
    let hi = lo;
    const c0 = m[offset + axis]!;
    const a0 = c0 * minX;
    const b0 = c0 * maxX;
    lo += a0 < b0 ? a0 : b0;
    hi += a0 < b0 ? b0 : a0;
    const c1 = m[offset + 4 + axis]!;
    const a1 = c1 * minY;
    const b1 = c1 * maxY;
    lo += a1 < b1 ? a1 : b1;
    hi += a1 < b1 ? b1 : a1;
    const c2 = m[offset + 8 + axis]!;
    const a2 = c2 * minZ;
    const b2 = c2 * maxZ;
    lo += a2 < b2 ? a2 : b2;
    hi += a2 < b2 ? b2 : a2;
    _aabbOut[axis] = lo;
    _aabbOut[3 + axis] = hi;
  }
}

function isIdentityMat16(m: ArrayLike<number> | null | undefined): boolean {
  if (!m || m.length < 16) return true;
  return (
    m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 0 &&
    m[4] === 0 && m[5] === 1 && m[6] === 0 && m[7] === 0 &&
    m[8] === 0 && m[9] === 0 && m[10] === 1 && m[11] === 0 &&
    m[12] === 0 && m[13] === 0 && m[14] === 0 && m[15] === 1
  );
}

/**
 * 纯标量计算已构建瓦片 `group` 在瓦片局部 ENU 下的真实几何包围球（不引入 three 值依赖）。
 *
 * 覆盖普通网格（含 geode 局部矩阵）、InstancedMesh（逐实例 `instanceMatrix` 展开）与 3DGS 泼溅球；
 * 跳过装饰性原生棱线包。空组或无有限包围盒时返回 `null`。
 */
function computeGroupLocalSphere(group: unknown): LocalSphere | null {
  const children = (group as { children?: unknown[] } | null | undefined)?.children;
  if (!children?.length) return null;

  let gMinX = Infinity;
  let gMinY = Infinity;
  let gMinZ = Infinity;
  let gMaxX = -Infinity;
  let gMaxY = -Infinity;
  let gMaxZ = -Infinity;

  const expand = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void => {
    if (
      !Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(z0) ||
      !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(z1)
    ) {
      return;
    }
    if (x0 < gMinX) gMinX = x0;
    if (y0 < gMinY) gMinY = y0;
    if (z0 < gMinZ) gMinZ = z0;
    if (x1 > gMaxX) gMaxX = x1;
    if (y1 > gMaxY) gMaxY = y1;
    if (z1 > gMaxZ) gMaxZ = z1;
  };

  for (let i = 0; i < children.length; i++) {
    const child = children[i] as {
      userData?: { isEdgeLines?: boolean; isGaussianSplat?: boolean };
      isInstancedMesh?: boolean;
      count?: number;
      instanceMatrix?: { array?: ArrayLike<number> };
      updateMatrix?: () => void;
      matrix?: { elements?: ArrayLike<number> };
      geometry?: {
        boundingBox?: {
          min: { x: number; y: number; z: number };
          max: { x: number; y: number; z: number };
        } | null;
        boundingSphere?: LocalSphere | null;
      };
    } | null;
    if (!child || child.userData?.isEdgeLines) continue;
    child.updateMatrix?.();
    const om = child.matrix?.elements;
    const hasOm = !!om && om.length >= 16 && !isIdentityMat16(om);

    if (child.userData?.isGaussianSplat && child.geometry?.boundingSphere) {
      const s = child.geometry.boundingSphere;
      if (s.radius > 0 && Number.isFinite(s.radius)) {
        const x0 = s.center.x - s.radius;
        const y0 = s.center.y - s.radius;
        const z0 = s.center.z - s.radius;
        const x1 = s.center.x + s.radius;
        const y1 = s.center.y + s.radius;
        const z1 = s.center.z + s.radius;
        if (hasOm) {
          transformAabb4(om!, 0, x0, y0, z0, x1, y1, z1);
          expand(_aabbOut[0]!, _aabbOut[1]!, _aabbOut[2]!, _aabbOut[3]!, _aabbOut[4]!, _aabbOut[5]!);
        } else {
          expand(x0, y0, z0, x1, y1, z1);
        }
      }
      continue;
    }

    const bb = child.geometry?.boundingBox;
    if (!bb) continue;
    const { min, max } = bb;
    if (min.x > max.x || min.y > max.y || min.z > max.z) continue;

    if (child.isInstancedMesh) {
      const instCount = child.count ?? 0;
      const instArr = child.instanceMatrix?.array;
      if (instCount <= 0 || !instArr) continue;
      const n = Math.min(instCount, Math.floor(instArr.length / 16));
      if (n <= 0) continue;
      let iMinX = Infinity;
      let iMinY = Infinity;
      let iMinZ = Infinity;
      let iMaxX = -Infinity;
      let iMaxY = -Infinity;
      let iMaxZ = -Infinity;
      for (let k = 0; k < n; k++) {
        transformAabb4(instArr, k * 16, min.x, min.y, min.z, max.x, max.y, max.z);
        if (_aabbOut[0]! < iMinX) iMinX = _aabbOut[0]!;
        if (_aabbOut[1]! < iMinY) iMinY = _aabbOut[1]!;
        if (_aabbOut[2]! < iMinZ) iMinZ = _aabbOut[2]!;
        if (_aabbOut[3]! > iMaxX) iMaxX = _aabbOut[3]!;
        if (_aabbOut[4]! > iMaxY) iMaxY = _aabbOut[4]!;
        if (_aabbOut[5]! > iMaxZ) iMaxZ = _aabbOut[5]!;
      }
      if (iMinX <= iMaxX) {
        if (hasOm) {
          transformAabb4(om!, 0, iMinX, iMinY, iMinZ, iMaxX, iMaxY, iMaxZ);
          expand(_aabbOut[0]!, _aabbOut[1]!, _aabbOut[2]!, _aabbOut[3]!, _aabbOut[4]!, _aabbOut[5]!);
        } else {
          expand(iMinX, iMinY, iMinZ, iMaxX, iMaxY, iMaxZ);
        }
      }
      continue;
    }

    if (hasOm) {
      transformAabb4(om!, 0, min.x, min.y, min.z, max.x, max.y, max.z);
      expand(_aabbOut[0]!, _aabbOut[1]!, _aabbOut[2]!, _aabbOut[3]!, _aabbOut[4]!, _aabbOut[5]!);
    } else {
      expand(min.x, min.y, min.z, max.x, max.y, max.z);
    }
  }

  if (!(gMinX <= gMaxX && gMinY <= gMaxY && gMinZ <= gMaxZ)) return null;
  const cx = (gMinX + gMaxX) * 0.5;
  const cy = (gMinY + gMaxY) * 0.5;
  const cz = (gMinZ + gMaxZ) * 0.5;
  const radius = 0.5 * Math.hypot(gMaxX - gMinX, gMaxY - gMinY, gMaxZ - gMinZ);
  if (!(radius > 0 && Number.isFinite(radius))) return null;
  return { center: { x: cx, y: cy, z: cz }, radius };
}

/**
 * 计算视锥剔除包围球：
 * - 当瓦片声明的包围球（单 pageLod 或多 pageLod 联合球）已包住实建几何时，保持原值（单 pageLod 仍为 null，不额外挂字段）；
 * - 当导出器写下未乘实例矩阵/geode 矩阵的原型局部球（如 `comModel` 叶子瓦片声明球在 `(0,0,0)` `r≈1m`，
 *   实建 106 个实例化构件却在 `(-31,-20,4)` `r≈13.5m`）时，自动扩成包住声明球与实建几何的联合球，避免近景对准建筑时被视锥误裁。
 */
function resolveTileCullSphere(
  pageLodUnion: LocalSphere | null,
  lodSphere: LocalSphere | null | undefined,
  group: unknown
): LocalSphere | null {
  const base = pageLodUnion ?? lodSphere ?? null;
  if (!base || !(base.radius > 0)) return pageLodUnion;
  const geom = computeGroupLocalSphere(group);
  if (!geom) return pageLodUnion;

  const dx = geom.center.x - base.center.x;
  const dy = geom.center.y - base.center.y;
  const dz = geom.center.z - base.center.z;
  const d = Math.hypot(dx, dy, dz);
  if (d + geom.radius <= base.radius * 1.05 + 0.5) return pageLodUnion;
  if (d + base.radius <= geom.radius) return geom;

  const newR = (base.radius + d + geom.radius) * 0.5;
  const t = d > 0 ? (newR - base.radius) / d : 0;
  return {
    center: {
      x: base.center.x + dx * t,
      y: base.center.y + dy * t,
      z: base.center.z + dz * t,
    },
    radius: newR,
  };
}

export class S3MTileset {
  configUrl: string;
  config: Record<string, unknown> | null = null;
  anchor: Anchor = { lon: 0, lat: 0, height: 0 };
  /**
   * `.scp` 的空间参考信息（crs / unit / WKT），init() 后可读，只做记录不重投影。
   * 刻意做成 getter 而不是实例字段：`tileset-api-surface` 钉住了公共自有字段清单，
   * 新能力不该挤掉它（和 StyleController 那次同一条规矩）。
   */
  get spatialRef(): SpatialReference | null {
    return this._spatialRef;
  }

  /**
   * 数据集级水面特效参数（`*.water`），`init()` 后可读。
   *
   * 只有显式传 `waterEffect: true` 且 config 的 `extensions.attachFiles` 声明了 `.water`
   * 附件时才非 null；其余情况恒为 null，渲染层继续用内置水面材质（旧行为）。
   * 和 `spatialRef` 一样做成 getter：`tileset-api-surface` 钉住了公共自有字段清单。
   */
  get waterEffect(): WaterEffect | null {
    return this._waterEffect;
  }

  readonly rootUrls: string[] = [];
  /**
   * 还没请求的根瓦片。离得远的留在池里不发请求，镜头拉近后由 `_pumpRoots` 捞出来。
   * 旧实现是 init() 里一次 `_enqueue` 全部，见 `S3MTilesetOptions.lazyRoots`。
   */
  private _rootCandidates: RootCandidate[] = [];
  /** rootUrls 的集合：被预算淘汰的瓦片如果是根，要放回候选池 */
  private readonly _rootUrlSet = new Set<string>();
  /** 根瓦片初始包围体快照：用于 _recycleRoot 在 node.sphere 缺失时兜底，避免根瓦片永久丢失 */
  private readonly _rootVolumeMap = new Map<string, RootCandidate>();
  /** 懒根开关（默认开），构造期快照 */
  private readonly _lazyRoots: boolean;
  private readonly _nonBlockingInit: boolean;
  readonly nodes = new Map<string, TileNode>();
  readonly failed = new Set<string>();
  readonly textureCache = new Map<string, Texture>();
  maxImageCache: number;
  /** S3MBLOCK 块文件组缓存 LRU 上限（默认 24，通过 options.maxGroupCache 配置） */
  private _maxGroupCache: number;
  /** 加载期主线程切片器：每片超预算就让出一轮事件循环，保证加载时页面可交互 */
  private readonly _slicer: LoadSlicer;
  /** 交互期暂缓提交的瓦片（已建好、还没进场景），见 setCommitGate */
  private readonly _heldCommits: TileNode[] = [];
  /** 提交闸门：返回 true 表示「现在别提交」，由宿主按手势状态驱动 */
  private _commitGate: (() => boolean) | null = null;
  readonly pending = new Set<string>();
  /** 是否请求 `.texblock` 子图集，默认关，见 S3MTilesetOptions.atlasLod */
  atlasLod: boolean;
  /** 根图集 id → 已拉到的清晰版子图集；null = 正在请求或确认没有，避免重复发请求 */
  readonly atlasLodCache = new Map<string, S3MBlockAtlasImage | null>();
  /** 独立 `.texblock` 图集缓存：id → 图像；null 表示正在请求或确认不可用 */
  readonly externalAtlasCache = new Map<string, S3MBlockAtlasImage | null>();
  /**
   * leaf 子请求缓存：去扩展名的子请求名（`Tex_0_000` / `Tile_6_000000`）→ 响应里的记录；
   * null = 已判定不可用。精灵按全局共享（同名同内容），跨瓦片复用。
   */
  readonly leafRequestCache = new Map<string, S3MBlockAtlasImage[] | null>();
  /** 真正被高清版顶替掉的图集 id（判定通过） */
  readonly atlasUpgraded = new Set<string>();
  /** 拿到高清版但判定不通过 → 原因。用于排查「为什么这块还是糊的」 */
  readonly atlasUpgradeSkipped = new Map<string, string>();
  // drawCalls / programs / textures / geometries 是 viewer 级 GPU 观测，
  // 瓦片侧不产生，恒为 0；聚合时由 S3MViewer.stats 用 renderer.info 覆盖
  readonly stats: Stats = {
    tiles: 0,
    loading: 0,
    failed: 0,
    ready: 0,
    required: 0,
    meshes: 0,
    vertices: 0,
    triangles: 0,
    datasets: 1,
    drawCalls: 0,
    programs: 0,
    textures: 0,
    geometries: 0,
    degradations: [],
  };

  /**
   * 并发解析数。非有限值 / <= 0 按 1 处理（**读取时**净化，见 `_concurrency()`），
   * 保持公开字段身份不变 —— 换成 getter 会让它从 `Object.getOwnPropertyNames`
   * 里消失，破坏本项目的「公开表面不变」契约。
   */
  maxConcurrent = 4;
  /**
   * 瓦片数软上限（公开可改）。`hardCap` 由它在**读取时**现算（`_hardCap()`）：
   * 旧实现只在构造时算一次，运行中把 `maxTiles` 调大后 hardCap 还卡在旧值，
   * 新瓦片永远被挡在门外。
   */
  maxTiles = 64;
  /**
   * 驻留三角形总数的软上限。`Infinity` = 不限制（默认），此时 `_trimBudget` 的
   * 判据与旧版逐字一致，不会多算一次面数。
   */
  maxTriangles: number;
  /**
   * 驻留显存/内存字节数的软上限。`Infinity` = 不限制（默认）。
   */
  maxMemory: number;
  lodRangeScale: number;
  lodTransition: 'binary' | 'incremental';
  /**
   * 数据集之间的绘制顺序（默认 0 = 现状）。
   *
   * 运行时可直接改（改完等下一帧 `update()` 落地）；见 `TileVisibility` 的
   * `DATASET_ORDER_STRIDE` —— 实际写进 three 的 order 是 `renderOrder * 步长 + 瓦片级偏移`。
   */
  renderOrder: number;
  fallbackOffset: { factor: number; units: number };
  readonly primaryNodes = new Set<string>();
  readonly fallbackNodes = new Set<string>();

  /** 数据集配置声明的高度范围（米），若配置未声明则返回 null */
  get heightRange(): { min: number; max: number } | null {
    const hr = this.config?.heightRange as { min?: number; max?: number } | undefined;
    if (hr && typeof hr.min === 'number' && typeof hr.max === 'number') {
      return { min: hr.min, max: hr.max };
    }
    return null;
  }

  /** 单瓦片/子图集防半开连接默认超时（ms），默认 15s 保持兼容 */
  private static readonly DEFAULT_TILE_TIMEOUT_MS = 15_000;
  private _tileTimeoutMs: number;
  private readonly _onTile: (node: TileNode) => void;
  private readonly _onTileRemoved: (node: TileNode) => void;
  private readonly _onError: (error: unknown) => void;
  private readonly _onProgress: (stats: Stats) => void;
  private readonly _maxRetries: number;
  /** 鉴权适配函数；undefined = 不做任何改写（行为与旧版一致） */
  readonly authenticate: AuthenticateFn | undefined;
  /** 能力降级的处置策略，默认 'warn'，见 `S3MTilesetOptions.unsupported` */
  private readonly _unsupported: UnsupportedPolicy;
  /** 失败重试计数与下次可用时间，退避期间 _enqueue 会直接跳过 */
  private readonly _retryCount = new Map<string, number>();
  private readonly _retryAt = new Map<string, number>();
  /** 最近一次瓦片请求失败的 HTTP 状态码（供退避重试时透传给 authenticate 触发 401/403 续期） */
  private readonly _lastStatus = new Map<string, number>();
  /** 子瓦片 URL → 父瓦片 URL，用于淘汰后补洞 */
  private readonly _parentOf = new Map<string, string>();
  /** 非根瓦片 URL → 所属根瓦片 URL，用于避免已细分根被淘汰后在子瓦仍驻留时无限重下 */
  private readonly _rootOf = new Map<string, string>();
  /** `_pumpRoots` 稳态缓存：已驻留子孙所属根集合，仅在 nodes / _rootOf 变动时重算 */
  private readonly _activeRootsCache = new Set<string>();
  private _activeRootsDirty = true;
  private _activeRootsNodesSize = -1;
  private _activeRootsMapSize = -1;
  private _frame = 0;
  /** 格式类永久错误只向上报一次，避免整棵瓦片树刷同样的日志 */
  private _permanentReported = false;
  /** 请求量的硬上限（软上限 maxTiles 的超额余量），见构造函数注释 */
  hardCap = 96;
  /** 本数据集是 S3M 1.x（SuperMapCache，.s3m）：子瓦地址规则与 3.x 不同 */
  isS3MV1 = false;
  private _bakeMercator?: boolean;
  rootRadius?: number;

  shouldBakeMercator(radius?: number): boolean {
    if (this._bakeMercator !== undefined) return this._bakeMercator;
    const r = radius ?? this.rootRadius ?? 0;
    return r > AUTO_BAKE_RADIUS_THRESHOLD;
  }
  private readonly _polygonOffset: { factor: number; units: number } | undefined;
  private _materialQuality: 'pbr' | 'lambert' | undefined;
  private _colorPipeline: 'linear' | 'direct' | undefined;
  private _textureOptions: TextureCreateOptions | undefined;
  private readonly _uniforms: StyleUniforms | null;
  private _queue: string[] = [];
  /** 与 _queue 同步的去重集合，让入队与根池检查从 O(Q) 降为 O(1) */
  private readonly _queueSet = new Set<string>();
  /** 排队 URL → 屏幕空间误差优先级分数（越大越优先出队；每帧随相机位置动态刷新） */
  private readonly _queuePriority = new Map<string, number>();
  /** 数据集级与逐瓦片在途请求的取消控制器（dispose 或远端回收时立即释放连接） */
  private readonly _abortController = new AbortController();
  private readonly _tileAborts = new Map<string, AbortController>();
  /** _reclaimFarSubtiles 复用容器，避免每帧重复分配 Set/Array */
  private readonly _farScratch = new Set<string>();
  private readonly _victimsScratch: TileNode[] = [];
  /** 已 `dispose()`：在途 `_load()` 恢复后必须停手，`_pump` / `_enqueue` 也不再发请求 */
  private _disposed = false;
  private _active = 0;
  /** 跨数据集加载与提交优先级（默认 0，不改变无配置时的原有打分） */
  private readonly _loadPriority: number;
  /** 可选跨数据集全局共享并发池（由 DatasetManager 注入，默认 null = 独立并发） */
  private readonly _globalPool: ConcurrencyPool | null;
  /** 可选本地持久化瓦片缓存（默认 null = 关闭） */
  private readonly _tileCache: TileCache | null;
  private readonly _onGlobalSlotFree = (): void => {
    if (!this._disposed) this._pump();
  };
  private readonly _peekTopPriority = (): number => {
    if (this._queue.length === 0) return -Infinity;
    let best = -Infinity;
    for (let i = 0; i < this._queue.length; i++) {
      const s = this._queuePriority.get(this._queue[i]!) ?? 0;
      if (s > best) best = s;
    }
    return best + this._loadPriority * 1e7;
  };
  /** 诊断计数器（零热路径开销，供 S3MViewer.getDiagnostics() 汇总排障） */
  private _timedOutCount = 0;
  private _prunedStaleCount = 0;
  private _hardCapBlockedCount = 0;
  /** 图集补齐（leaf / texblock 请求 + LRU + 整图替换验证），见 tileset/BlockAtlas.ts */
  private readonly _atlas: BlockAtlas;
  /** 驻留预算与淘汰，见 tileset/TileBudget.ts */
  private readonly _budget: TileBudget;
  /** LOD 可见性与细化判定，见 tileset/TileVisibility.ts */
  private readonly _visibility: TileVisibility;
  /** 瓦片取源与解析，见 tileset/TileSource.ts */
  private readonly _source: TileSource;
  /** 块 URL → 该文件里的全部 LOD 组（一个 .s3mblock 是一棵子树，不是一块瓦片） */
  private readonly _groupCache = new Map<string, S3MBlockGroupSet>();
  /** 是否允许走 Worker 解析经典 .s3mb（`useWorker` 选项，默认开） */
  private readonly _useWorker: boolean;
  /** 是否启用硬件归一化顶点属性压缩（`compressAttributes` 选项，默认关） */
  private readonly _compressAttributes: boolean;
  /** 显式锚点覆盖（opt-in），见 S3MTilesetOptions.anchorOverride */
  private readonly _anchorOverride: AnchorOverride | null;
  /** 原始 .scp 的空间参考；下划线开头，不进公共字段快照 */
  private _spatialRef: SpatialReference | null = null;
  /** 是否对受支持的投影 EPSG 自动反算为经纬度（默认关，不变式①） */
  private readonly _autoProjectCrs: boolean;
  /** 是否请求数据集级水面特效（`waterEffect` 选项，默认关） */
  private readonly _loadWaterEffect: boolean;
  /** 是否启用内置动态水面波纹着色器（默认关，不变式①） */
  private readonly _waterAnimation: boolean;
  /** 解析后的水面特效；null = 没开 / 没附件 / 读失败，全部回落旧行为 */
  private _waterEffect: WaterEffect | null = null;

  constructor(options: S3MTilesetOptions) {
    this.configUrl = options.configUrl;
    this._anchorOverride = options.anchorOverride ?? null;
    this._autoProjectCrs = options.autoProjectCrs === true;
    this._waterAnimation = options.waterAnimation === true;
    this.lodRangeScale = options.lodRangeScale ?? 3.0;
    this.lodTransition = options.lodTransition ?? 'binary';
    // 数据集级绘制顺序：默认 0，非法值（NaN / Infinity）归 0，不改变旧口径
    this.renderOrder = normalizeRenderOrder(options.renderOrder);
    this.fallbackOffset = {
      factor: options.fallbackOffset?.factor ?? 1,
      units: options.fallbackOffset?.units ?? 2,
    };
    this._onTile = options.onTile ?? (() => {});
    this._onTileRemoved = options.onTileRemoved ?? (() => {});
    this._onError = options.onError ?? ((e) => console.warn(e));
    this._onProgress = options.onProgress ?? (() => {});
    this._maxRetries = Math.max(0, options.maxRetries ?? 2);
    this._tileTimeoutMs =
      typeof options.tileTimeoutMs === 'number' && Number.isFinite(options.tileTimeoutMs) && options.tileTimeoutMs > 0
        ? options.tileTimeoutMs
        : S3MTileset.DEFAULT_TILE_TIMEOUT_MS;
    this.authenticate = options.authenticate;
    this._unsupported = options.unsupported ?? 'warn';

    // Worker 解析开关：构造期快照，运行中不变
    this._useWorker = options.useWorker !== false;
    this._compressAttributes = options.compressAttributes === true;
    // 渲染层可注入：Node 环境下不需要 three，也能跑 URL / 解析链路
    this._bakeMercator = options.bakeMercator;
    this._polygonOffset = options.polygonOffset;
    this._materialQuality = options.materialQuality;
    this._colorPipeline = options.colorPipeline;
    this._textureOptions = options.textureOptions;
    // 数据集级水面特效：默认关，显式 true 才多读一个 .water 附件（不变式①）
    this._loadWaterEffect = options.waterEffect === true;
    // 着色器共享 uniform，由 S3MLayer 持有并传进来
    this._uniforms = options.uniforms ?? null;

    // 并发与总量限制：iServer 公开服务上别把人家打爆
    this.maxConcurrent = options.maxConcurrent ?? 4;
    this._loadPriority =
      typeof options.loadPriority === 'number' && Number.isFinite(options.loadPriority)
        ? options.loadPriority
        : 0;
    this._globalPool = options.concurrencyPool ?? null;
    this._tileCache = resolveTileCache(options.tileCache);
    // 根瓦片按需加载（默认开）。离远了几公里外的整块瓦片在屏幕上不到一个像素，
    // 加载它没有意义 —— 这是 bug 修复，不是新增能力，所以默认就是按需。
    this._lazyRoots = options.lazyRoots !== false;
    this._nonBlockingInit = options.nonBlockingInit === true;
    this.maxTiles = options.maxTiles ?? 64;
    // 快照一份给外部读数用（判定一律走 `_hardCap()`，它按当前 maxTiles 现算）
    this.hardCap = this._hardCap();
    // `maxTriangles: 0` 的语义是「按 0 面限制」，于是每一块瓦片落地就被预算踢掉 ——
    // 画面一张瓦片都不剩。与 setMaxTriangles() 对齐：<=0 / 非有限值都当「不限制」。
    this.maxTriangles = Number.isFinite(options.maxTriangles) && (options.maxTriangles as number) > 0
      ? (options.maxTriangles as number)
      : Infinity;
    this.maxMemory = Number.isFinite(options.maxMemory) && (options.maxMemory as number) > 0
      ? (options.maxMemory as number)
      : Infinity;
    this.maxImageCache = options.maxImageCache ?? 128;
    this._maxGroupCache =
      typeof options.maxGroupCache === 'number' && Number.isFinite(options.maxGroupCache) && options.maxGroupCache >= 0
        ? Math.floor(options.maxGroupCache)
        : 24;
    // 加载期切片：默认 8ms 一个预算片，0 = 关闭（整块瓦片一口气做完）
    this._slicer = new LoadSlicer(options.loadSliceBudgetMs ?? 8);
    // 硬上限 = 软上限 + 余量（由 `maxTiles` 的 setter 维护，运行中改 maxTiles 会同步）。
    // 淘汰只在「新瓦片已经落地并接管显示」之后做（make-before-break），
    // 所以中间态允许临时超出 maxTiles；硬上限只用来挡住失控的请求量，不用于挤掉正在显示的内容。
    // 默认开启清晰版子图集：根图集是 level=0 的低清代理，拿它平铺就是一堆马赛克
    this.atlasLod = options.atlasLod !== false;

    // 缓存实例留在主类（是公共字段，单测直接读写），BlockAtlas 只操作同一份引用；
    // 两个开关用取值函数而不是快照 —— maxImageCache 运行时可调。
    const self = this;
    this._atlas = new BlockAtlas({
      imageCacheLimit: () => self.maxImageCache,
      get authenticate() {
        return self.authenticate;
      },
      externalAtlasCache: this.externalAtlasCache,
      leafRequestCache: this.leafRequestCache,
      atlasUpgraded: this.atlasUpgraded,
      atlasUpgradeSkipped: this.atlasUpgradeSkipped,
      signal: () => self._abortController.signal,
      tileCache: () => self._tileCache,
      get timeoutMs() {
        return self._tileTimeoutMs;
      },
    });

    this._budget = new TileBudget({
      nodes: this.nodes,
      pending: this.pending,
      textureCache: this.textureCache,
      stats: this.stats,
      parentOf: this._parentOf,
      rootUrls: this._rootUrlSet,
      fallbackNodes: this.fallbackNodes,
      onTileRemoved: (node) => {
        // 淘汰还在提交闸门里排队的节点时同步摘除，避免死节点连同 DataTexture 缓冲滞留在 _heldCommits
        const heldIdx = self._heldCommits.indexOf(node);
        if (heldIdx >= 0) self._heldCommits.splice(heldIdx, 1);
        // 根瓦片被淘汰 → 回候选池。挂在**这里**而不是 `_evictTileNode`：预算淘汰
        // （`TileBudget.evictOne` / `_trimBudget`）也走这条回调，漏了就永久空洞。
        self._recycleRoot(node);
        self._onTileRemoved(node);
      },
      maxTiles: () => self._tileCap(),
      maxTriangles: () => self.maxTriangles,
      maxMemory: () => self.maxMemory,
      hardCap: () => self._hardCap(),
      lodTransition: () => self.lodTransition,
    });

    this._visibility = new TileVisibility({
      nodes: this.nodes,
      failed: this.failed,
      pending: this.pending,
      rootUrls: this.rootUrls,
      parentOf: this._parentOf,
      primaryNodes: this.primaryNodes,
      fallbackNodes: this.fallbackNodes,
      fallbackOffset: this.fallbackOffset,
      lodRangeScale: () => self.lodRangeScale,
      lodTransition: () => self.lodTransition,
      renderOrder: () => self.renderOrder,
      beginFrame: () => ++self._frame,
      frame: () => self._frame,
      enqueue: (url, parentUrl, priority) => self._enqueue(url, parentUrl, priority),
      trimBudget: () => self._budget.trimBudget(),
    });

    this._source = new TileSource(
      {
        authenticate: this.authenticate,
        groupCache: this._groupCache,
        groupCacheLimit: () => self._maxGroupCache,
        useWorker: () => self._useWorker,
        compressAttributes: () => self._compressAttributes,
        vertexAttributeDescript: () => self.config?.vertexAttributeDescript,
        tileCache: () => self._tileCache,
        classicParser: (buffer) => self._parseClassicTile(buffer),
        blockParser: (buffer) => self._parseBlockGroups(buffer),
      },
      options.buildTile ?? null,
    );
  }

  async init(): Promise<this> {
    this.configUrl = toAbsolute(this.configUrl);
    let res = await authFetch(this.configUrl, this.authenticate, 'config', {
      signal: this._abortController.signal,
    });
    if (this._disposed) return this;
    // 长会话新挂数据集遇到 401 且配置了 authenticate：给钩子一次带 lastStatus=401 的即时续期机会
    if (res.status === 401 && this.authenticate && !this._abortController.signal.aborted) {
      res = await authFetch(
        this.configUrl,
        this.authenticate,
        'config',
        { signal: this._abortController.signal },
        undefined,
        { attempt: 1, lastStatus: 401 }
      );
      if (this._disposed) return this;
    }
    if (!res.ok) throw new Error(`配置读取失败 ${res.status} ${this.configUrl}`);
    const text = await res.text();
    if (this._disposed) return this;
    const parsed = parseConfigText(text);
    this._spatialRef = readSpatialReference(parsed);

    let config = parsed;
    if (this._anchorOverride) {
      config = applyAnchorOverride(parsed, this._anchorOverride);
    } else if (this._autoProjectCrs && !this._spatialRef.isGeographic) {
      const reprojected = reprojectConfigToGeographic(parsed);
      if (reprojected) {
        config = reprojected;
      } else {
        console.warn('[s3m] 该数据集不是经纬度坐标系，且未支持自动反算或未提供 anchorOverride', {
          configUrl: this.configUrl,
          crs: this._spatialRef.crs,
          unit: this._spatialRef.unit,
        });
      }
    } else if (!this._spatialRef.isGeographic) {
      console.warn('[s3m] 该数据集不是经纬度坐标系，且未提供 anchorOverride：位置会被当成经纬度解释', {
        configUrl: this.configUrl,
        crs: this._spatialRef.crs,
        unit: this._spatialRef.unit,
      });
    }
    this.config = config;

    // 地形/影像缓存（金字塔栅格，无瓦片清单）不能当模型加载：走到下面「缺少 root tile」
    // 那步只会得到一句把「类型不支持」伪装成「配置缺字段」的报错（issue #7），
    // 所以在锚点解析之前先按类型标记拒掉，把病因说清楚。
    const kind = classifyDatasetKind(config);
    if (kind !== 'model') {
      const err = new Error(
        `数据集 ${datasetNameOf(this.configUrl)} 是${kind === 'terrain' ? '地形' : '影像'}缓存（${configTypeHint(config)}），本层仅支持模型类 S3M 数据集`
      ) as Error & { datasetKind: DatasetKind };
      // 程序化判别用：调用方（如数据集列表 UI）可以据此标注/跳过该数据集
      err.datasetKind = kind;
      throw err;
    }

    this.anchor = resolveAnchor(config);

    // iServer 的 realspace 配置用 rootTiles（可多棵树），桌面导出的用 tiles
    const roots = (config.rootTiles ?? config.tiles ?? []) as Array<{ url: string }>;
    if (!roots.length) {
      // 带上 config 的类型标记：地形/影像缓存（本应在前一步被拒）与「configUrl 误指向
      // …/datas 清单」「桌面导出漏瓦片清单」是三种不同的病因，文案必须能区分
      throw new Error(
        `配置中缺少 root tile（${configTypeHint(config)}）——若是地形/影像数据集，或 configUrl 误指向 …/datas 数据集清单，本层仅支持模型类 S3M 数据集`
      );
    }

    this.rootUrls.length = 0;
    this._rootUrlSet.clear();
    this._rootVolumeMap.clear();
    this._rootCandidates.length = 0;
    /** 有包围盒的根瓦片，能预判；没有的只能无条件加载 */
    const judged: RootCandidate[] = [];
    for (const r of roots) {
      if (!isValidTileUrl(r?.url)) continue;
      const u = resolveUrl(this.configUrl, r.url);
      if (!u) continue;
      this.rootUrls.push(u);
      this._rootUrlSet.add(u);
      const vol = rootVolumeOf(r);
      if (vol) {
        const cand: RootCandidate = { url: u, center: vol.center, radius: vol.radius, rangeValue: vol.radius };
        judged.push(cand);
        this._rootVolumeMap.set(u, cand);
      }
    }

    // 所有 root url 都解析失败（相对路径基准非法等）时，下面会走到
    // `this._load(undefined)`，fetch 一个 "undefined" 路径再抛出含混的错误。
    // 这类配置没法加载，直接说清楚病因。
    if (this.rootUrls.length === 0) {
      throw new Error(
        `数据集 ${datasetNameOf(this.configUrl)} 的 root tile URL 全部无效（${configTypeHint(config)}）——` +
        `检查 configUrl 是否为可解析的绝对/相对地址，以及 rootTiles 的 url 字段`
      );
    }

    // 水面特效要在首棵树落地**之前**就位：材质是在 build 里一次性建好的，
    // 晚到一步，最先加载的那批瓦片就永远是旧的常量色。
    if (this._loadWaterEffect) {
      await this._initWaterEffect();
      if (this._disposed) return this;
    }

    // S3M 1.x（SuperMapCache，.s3m）容器：早点说清楚，别等几十块瓦片全失败才看出来。
    // 位置与范围是按配置反算出来的，所以视角会正确落到模型上，只是这种容器还没接解码。
    this.isS3MV1 =
      /OSGB/i.test(String(config.fileType ?? '')) ||
      /OSGB/i.test(String(config.dataType ?? '')) ||
      (this.rootUrls.length > 0 && this.rootUrls.every((u) => /\.s3m($|\?)/i.test(u)));

    if (this._lazyRoots && judged.length) {
      // 按需：**只同步加载离锚点最近的一块**，保证 init() 返回时画面上有东西
      // （这条契约被 DatasetManager / onReady 依赖，不能改成「一块都不加载」）。
      // 其余全部进候选池，等 update() 拿到真实相机后再算屏幕尺寸。
      //
      // 旧实现是 `for (const r of rootUrls.slice(1)) this._enqueue(r)` —— CBD 那套
      // 7 个数据集一共 191 个根块，开局全下发，全挤在 openresty 的 6 条 HTTP/1.1
      // 连接上，光根层就要三十来轮 RTT，而其中绝大多数在屏幕上根本不足一个像素。
      let nearest = judged[0]!;
      let best = Infinity;
      for (const c of judged) {
        const d2 = c.center.x * c.center.x + c.center.y * c.center.y + c.center.z * c.center.z;
        if (d2 < best) {
          best = d2;
          nearest = c;
        }
      }
      this._rootCandidates = judged.filter((c) => c !== nearest);
      if (this._nonBlockingInit) {
        this._enqueue(nearest.url);
      } else {
        await this._load(nearest.url);
      }
      // 取不出包围盒的根瓦片没法预判，只能照旧立刻入队
      for (const u of this.rootUrls) {
        if (u !== nearest.url && !judged.some((c) => c.url === u)) this._enqueue(u);
      }
    } else {
      // 旧口径（lazyRoots: false 或配置里没有可用的包围盒）
      if (this._nonBlockingInit) {
        this._enqueue(this.rootUrls[0]!);
      } else {
        await this._load(this.rootUrls[0]);
      }
      for (const r of this.rootUrls.slice(1)) this._enqueue(r);
    }

    return this;
  }

  /**
   * 读取并解析数据集级水面特效（`*.water`）。
   *
   * 只在 `waterEffect: true` 时被调用，且只有 config 真的声明了 `.water` 附件才发请求 ——
   * 绝大多数数据集没有这个附件，此时零额外请求、零行为变化。
   *
   * 失败一律降级（`_waterEffect` 保持 null，渲染层回落内置水面材质），
   * 因为「没有水面参数」只是画得糙一点，不该把一个整块数据集拖死。
   */
  private async _initWaterEffect(): Promise<void> {
    const file = readWaterAttachFile(this.config);
    if (!file) return;
    // 与 rootTiles 同一条相对路径规则：附件和 config 在同一目录
    const url = resolveUrl(this.configUrl, file);
    if (!url) return;

    try {
      const res = await authFetch(url, this.authenticate, 'config', {
        signal: this._abortController.signal,
      });
      if (!res.ok) {
        console.warn(`[s3m] 水面特效读取失败 ${res.status} ${url}，水面按内置材质渲染`);
        return;
      }
      const parsed = parseWaterEffect(await res.text());
      if (!parsed) {
        console.warn(`[s3m] 水面特效文件无法识别（期望 FileType=WaterEffect）${url}`);
        return;
      }
      this._waterEffect = parsed;
    } catch (e) {
      console.warn('[s3m] 水面特效读取异常，水面按内置材质渲染', e);
    }
  }

  private _enqueue(url: string | null, parentUrl?: string, priority?: number): boolean {
    if (!url) return false;
    if (this._disposed) return false;
    if (parentUrl) {
      this._parentOf.set(url, parentUrl);
      const rootUrl = this._rootUrlSet.has(parentUrl) ? parentUrl : this._rootOf.get(parentUrl);
      if (rootUrl) this._rootOf.set(url, rootUrl);
    }
    if (this.nodes.has(url) || this.pending.has(url) || this.failed.has(url)) return false;
    const effPriority =
      typeof priority === 'number' && Number.isFinite(priority)
        ? priority
        : this._rootUrlSet.has(url)
          ? 1e6
          : 0;
    if (this._queueSet.has(url)) {
      // 已在队列中等待出队：实时刷新它的屏幕误差优先级（相机移近时自动提权）
      this._queuePriority.set(url, effPriority);
      return false;
    }
    // 失败退避期间不重入队，等 update() 下一轮再来
    const retryAt = this._retryAt.get(url);
    if (retryAt !== undefined && performance.now() < retryAt) return false;
    // make-before-break：只用硬上限挡住失控的请求量，淘汰留到新瓦落地接管后再做；
    // 根瓦片数量极少且代表整片区域的保底覆盖，绝不被 hardCap 拒之门外。
    if (!this._rootUrlSet.has(url) && this.nodes.size + this.pending.size + this._queue.length >= this._hardCap()) {
      this._hardCapBlockedCount++;
      return false;
    }
    this._queue.push(url);
    this._queueSet.add(url);
    this._queuePriority.set(url, effPriority);
    this._pump();
    return true;
  }

  /** 记录瓦片引用的纹理 key 与实例，并递增其引用计数（实现在 tileset/TileBudget.ts） */
  registerTileTextures(url: string, textureKeys: string[], textures?: Texture[]): void {
    this._budget.registerTileTextures(url, textureKeys, textures);
  }

  /** 淘汰单块瓦片节点并释放专属纹理（实现在 tileset/TileBudget.ts） */
  _evictTileNode(victim: TileNode): void {
    // 只委托：回池（`_recycleRoot`）挂在 `onTileRemoved` 接线处，预算淘汰
    // （`TileBudget.evictOne` / `_trimBudget`）也走那条回调，两路共用一份逻辑。
    this._budget.evictTileNode(victim);
  }

  /**
   * 根瓦片被淘汰后放回候选池。
   *
   * 候选池是懒根的唯一来源：漏一个，镜头拉远（被淘汰）→ 再拉近（该加载）时
   * 它既不在 `nodes` 里、也不在池里，这块地方就是永久空洞。
   *
   * 必须挂在 `onTileRemoved` 上而不是 `_evictTileNode` 里：预算淘汰走的是
   * `TileBudget.evictOne` → `TileBudget.evictTileNode` → `host.onTileRemoved`，
   * **不经过** `_evictTileNode`。
   */
  private _recycleRoot(victim: TileNode): void {
    if (!this._rootUrlSet.has(victim.url)) return;
    if (this._rootCandidates.some((c) => c.url === victim.url)) return;
    const sphere = victim.cullSphere ?? victim.sphere;
    if (sphere && Number.isFinite(sphere.radius) && sphere.radius > 0) {
      const c = sphere.center;
      this._rootCandidates.push({
        url: victim.url,
        center: { x: c.x, y: c.y, z: c.z },
        radius: sphere.radius,
        rangeValue: sphere.radius,
      });
      return;
    }
    const fallback = this._rootVolumeMap.get(victim.url);
    if (fallback) {
      this._rootCandidates.push({
        url: fallback.url,
        center: { ...fallback.center },
        radius: fallback.radius,
        rangeValue: fallback.rangeValue,
      });
    }
  }

  /** 图集补齐全部委托给 tileset/BlockAtlas.ts；保留同名转发供既有单测调用 */
  private async _fillExternalAtlases(tile: ParsedTile, url: string): Promise<void> {
    return this._atlas.fillExternalAtlases(tile, url);
  }

  /** 存入外部图集（带 LRU 容量上限） */
  putExternalAtlas(id: string, img: S3MBlockAtlasImage | null): void {
    this._atlas.putExternalAtlas(id, img);
  }

  /** 读取外部图集 */
  getExternalAtlas(id: string): S3MBlockAtlasImage | null | undefined {
    return this._atlas.getExternalAtlas(id);
  }

  /** 存入 leaf 记录段（带 LRU 容量上限） */
  putLeafRecords(name: string, recs: S3MBlockAtlasImage[] | null): void {
    this._atlas.putLeafRecords(name, recs);
  }

  /** 读取 leaf 记录段 */
  getLeafRecords(name: string): S3MBlockAtlasImage[] | null | undefined {
    return this._atlas.getLeafRecords(name);
  }

    /** @internal 见 tileset/TileBudget.ts */
  _evictOne(allowUncovered = false): boolean {
    return this._budget.evictOne(allowUncovered);
  }

  /** @internal 见 tileset/TileBudget.ts */
  _pickVictim(allowRefined: boolean, allowUncovered = false): TileNode | null {
    return this._budget.pickVictim(allowRefined, allowUncovered);
  }

  /** @internal 见 tileset/TileBudget.ts */
  private _trimBudget(): boolean {
    return this._budget.trimBudget();
  }

  /**
   * 运行时调整面数预算。`Infinity` = 不限制（默认）。
   * 收紧后不会立刻掉内容，要等下一次 `_trimBudget`（下一帧 update）才生效。
   */
  setMaxTriangles(n: number): void {
    this.maxTriangles = n > 0 ? n : Infinity;
  }

  /**
   * 运行时调整显存/内存字节预算。`Infinity` = 不限制（默认）。
   * 收紧后不会立刻掉内容，要等下一次 `_trimBudget`（下一帧 update）才生效。
   */
  setMaxMemory(bytes: number): void {
    this.maxMemory = Number.isFinite(bytes) && bytes > 0 ? bytes : Infinity;
  }

  /**
   * 运行时改本数据集的光照模型档位。只影响**之后**构建的瓦片材质；
   * 场上已有材质由 `S3MViewer.setMaterialQuality` 原位重建。
   * `undefined` = 跟随模块级默认。
   */
  setMaterialQuality(q: 'pbr' | 'lambert' | undefined): void {
    this._materialQuality = q;
  }

  /**
   * 运行时改本数据集的渲染 profile（颜色管线 / 纹理参数）。
   * 只影响**之后**构建的瓦片材质与纹理；场上已有的由 `S3MViewer` 统一重建 / 重传。
   */
  setRenderProfile(p: { colorPipeline?: 'linear' | 'direct'; textureOptions?: TextureCreateOptions }): void {
    if (p.colorPipeline !== undefined) this._colorPipeline = p.colorPipeline;
    if (p.textureOptions !== undefined) this._textureOptions = p.textureOptions;
  }

  /**
   * 当前驻留的显存与内存总字节数（几何缓冲精确大小 + 纹理显存估计）
   * 实现在 tileset/TileBudget.ts。
   */
  residentMemory(): number {
    return this._budget.residentMemory();
  }

  /** @internal 当前驻留瓦片的三角形总数，见 tileset/TileBudget.ts */
  _residentTriangles(): number {
    return this._budget.residentTriangles();
  }

  /** 把之前彻底失败的瓦片全部放回队列（网络恢复后手动调一次） */
  retryFailed(): number {
    const count = this.failed.size;
    const recovered = [...this.failed];
    this.failed.clear();
    this._retryCount.clear();
    this._retryAt.clear();
    this._lastStatus.clear();

    if (recovered.length > 0) {
      const recoveredSet = new Set(recovered);
      // 1) 恢复已失败的根瓦片：回收到 _rootCandidates（或无包围盒者直接重新入队）
      for (const u of recovered) {
        if (!this._rootUrlSet.has(u) || this.nodes.has(u)) continue;
        const vol = this._lazyRoots ? this._rootVolumeMap.get(u) : undefined;
        if (vol) {
          if (!this._rootCandidates.some((c) => c.url === u)) {
            this._rootCandidates.push({
              url: vol.url,
              center: { ...vol.center },
              radius: vol.radius,
              rangeValue: vol.rangeValue,
            });
          }
        } else {
          this._enqueue(u);
        }
      }
      // 2) 恢复曾被从父节点 childUrls 中摘除的失败子瓦片
      for (const node of this.nodes.values()) {
        if (!node.declaredChildUrls?.length) continue;
        const missing = node.declaredChildUrls.filter(
          (u) => recoveredSet.has(u) && !(node.childUrls ?? []).includes(u)
        );
        if (missing.length > 0) {
          node.childUrls = [...(node.childUrls ?? []), ...missing];
          if (!node.childUrl) node.childUrl = node.childUrls[0] ?? null;
        }
      }
    }
    return count;
  }

  /**
   * 还有多少「没跑完的瓦片工作」：排队待请求 + 在途 + 退避中待重试。
   *
   * 为什么不直接看 `stats.loading`：退避重试的瓦片既不在 `pending` 里、也不在 `loading` 里，
   * 但 `update()` 下一轮还要把它们重新入队。宿主若是**按需渲染**（Mapbox GL 就是这样，
   * 没人 `triggerRepaint()` 就一帧都不出），判定「画完这一帧还要不要下一帧」时只看
   * `loading` 就会在退避期返回 false —— 一停帧 `update()` 不再跑，退避的瓦片永远不再入队，
   * 画面就永久停在根级粗模。`S3MViewer.renderFrame()` 的 `needsNextFrame` 用这个值续帧。
   */
  get pendingWork(): number {
    let retrying = 0;
    for (const url of this._retryAt.keys()) {
      // 已在 failed（放弃）或已加载完（nodes）的残留记录不算活
      if (this.failed.has(url) || this.nodes.has(url)) continue;
      retrying++;
    }
    return this._queue.length + this.pending.size + retrying + this._heldCommits.length;
  }

  /**
   * 运行时改加载期主线程切片预算（毫秒，0 = 关闭切片）。
   *
   * 典型用法是相机运动时调小、停下时调回：运动期间每帧 16ms 里要留时间给动画与输入，
   * 加载只配拿一小片。**不要用 0 当「暂停」**——那会让积压的请求在停下的一刻一次性放闸。
   */
  setLoadSliceBudget(ms: number): void {
    this._slicer.setBudget(ms);
  }

  /**
   * 设置「提交闸门」：返回 true 时，已建好的瓦片先排队、不进场景。
   *
   * 建几何本身有时间切片，但**进场景**这一步没法切：纹理上传、
   * program 首次编译、棱线生成全是同步调用，落进哪一帧哪一帧就掉。
   * 宿主在拖拽 / 缩放这类手势期间把闸门关上，手势结束后用
   * `flushHeldCommits(n)` 每帧放几块，卡顿就从「一次几百毫秒」摊成
   * 「每帧几毫秒」。传 null = 恢复默认的「到场即提交」。
   */
  setCommitGate(fn: (() => boolean) | null): void {
    this._commitGate = fn;
    // 闸门一旦放开，排队的瓦片不该无限期压着 —— 全部放出去。
    // 旧实现走默认参数（8 块），其余留在 `_heldCommits` 里等逐帧 flush；
    // 而逐帧 flush 只在 `pendingWork > 0` 时续帧，held 又不在 pendingWork 里 ——
    // 只要那一刻队列空了，剩下的瓦片就永远不会被提交（画面停在半成品）。
    if (!fn || fn() === false) this.flushHeldCommits(Infinity);
  }

  /** 排队等提交的瓦片数（诊断用） */
  get heldCommits(): number {
    return this._heldCommits.length;
  }

  /**
   * 放闸：一次最多提交 `max` 块，返回本次提交数量。
   *
   * 上限由调用方给（S3MViewer 每帧跨数据集共享 4 块的预算）。每块的提交成本
   * 主要是纹理上传与 program 首次编译，摊开之后单帧增量可控。
   */
  flushHeldCommits(max = 8): number {
    let n = 0;
    while (n < max && this._heldCommits.length) {
      const node = this._heldCommits.shift()!;
      // 排队期间被预算淘汰 / 被同 URL 的新节点替换掉的，直接丢弃：
      // 提交一个已经不在 nodes 里的节点会把整块瓦片重新挂回场景
      if (this.nodes.get(node.url) !== node) continue;
      node.committed = true;
      this._onTile(node);
      n++;
    }
    return n;
  }

  /** 建好之后该立刻进场景，还是先排队（交互期） */
  private _commitOrHold(node: TileNode): void {
    if (this._commitGate?.() === true) {
      // 排队期间不能算「已就绪」：LOD 调度看到它会隐藏父瓦片，
      // 而它自己还没进场景 —— 画面就会先消失再出现（make-before-break 被打破）
      node.committed = false;
      this._heldCommits.push(node);
      return;
    }
    node.committed = true;
    this._onTile(node);
  }

  /**
   * 有效并发数：`maxConcurrent` 是公开可改字段，调用方可能写 0 / NaN / 负数。
   * 旧实现直接拿它做 `while (active < maxConcurrent)` 的比较 —— 0 / NaN 时循环
   * 一次都不进，队列永不出队（画面「转圈但一张瓦片都不出来」，也没有报错）。
   */
  private _concurrency(): number {
    const n = this.maxConcurrent;
    return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  }

  /** 有效瓦片数软上限（NaN / <=0 → 默认 64，避免预算失效或一块都进不来） */
  _tileCap(): number {
    const n = this.maxTiles;
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 64;
  }

  /**
   * 请求量硬上限 = 软上限 + 余量。**每次现算**，所以运行中改 `maxTiles` 立刻生效
   * （公开字段 `hardCap` 只是构造时的快照，供读数用，不参与判定）。
   */
  _hardCap(): number {
    const cap = this._tileCap();
    return cap + Math.max(8, Math.ceil(cap * 0.5));
  }

  /**
   * 从等待队列取出下一个最值得加载的 URL：
   * 1. 惰性剔除父节点仍在驻留、但最新一帧已明确置 `needRefine === false` 的过时子瓦；
   * 2. 按屏幕空间误差优先级挑出最高分条目（同分保持入队先后 FIFO）。
   */
  private _dequeueNext(): string | null {
    if (this._queue.length === 0) return null;

    let pruned = false;
    let write = 0;
    for (let i = 0; i < this._queue.length; i++) {
      const u = this._queue[i]!;
      if (!this._rootUrlSet.has(u)) {
        const pUrl = this._parentOf.get(u);
        if (pUrl) {
          const pNode = this.nodes.get(pUrl);
          if (pNode && pNode.needRefine === false) {
            this._queueSet.delete(u);
            this._queuePriority.delete(u);
            pruned = true;
            continue;
          }
        }
      }
      if (write !== i) this._queue[write] = u;
      write++;
    }
    if (write !== this._queue.length) this._queue.length = write;

    if (this._queue.length === 0) {
      if (pruned) this._onProgress(this.stats);
      return null;
    }

    let bestIdx = 0;
    let bestScore = this._queuePriority.get(this._queue[0]!) ?? 0;
    for (let i = 1; i < this._queue.length; i++) {
      const s = this._queuePriority.get(this._queue[i]!) ?? 0;
      if (s > bestScore) {
        bestScore = s;
        bestIdx = i;
      }
    }

    const url = this._queue.splice(bestIdx, 1)[0]!;
    this._queueSet.delete(url);
    this._queuePriority.delete(url);
    return url;
  }

  private _pump(): void {
    if (this._disposed) return;
    const limit = this._concurrency();
    while (this._active < limit && this._queue.length) {
      if (this._globalPool && !this._globalPool.tryAcquire(this._onGlobalSlotFree, this._peekTopPriority)) {
        break;
      }
      const url = this._dequeueNext();
      if (!url) {
        this._globalPool?.release();
        break;
      }
      this._active++;
      void this._load(url).finally(() => {
        this._active--;
        this._globalPool?.release();
        // dispose 之后不再续拉：否则销毁的数据集会继续发网络请求
        if (!this._disposed) this._pump();
      });
    }
  }

  private _pickLod(tile: ParsedTile) {
    const lods = tile.groupNode?.pageLods ?? [];
    if (!lods.length) return null;
    // 优先取带 childTile 且 rangeValue > 0 的包，否则退回第一个
    return lods.find((l) => l.childTile && l.rangeValue > 0) ?? lods[0];
  }

  /** 经典 `.s3mb` 解析（测试直接调用），实现在 tileset/TileSource.ts */
  private _parseClassicTile(buffer: ArrayBuffer): Promise<{ tile: ParsedTile; geometry?: TileGeometryData }> {
    return this._source.parseClassicTile(buffer);
  }

  /** S3MBLOCK 容器解析（测试直接调用），实现在 tileset/TileSource.ts */
  private _parseBlockGroups(buffer: ArrayBuffer): Promise<S3MBlockGroupSet> {
    return this._source.parseBlockGroups(buffer);
  }

  /**
   * 处置一块瓦片的降级项。
   *
   * 位置很讲究：必须在 `build` 之前。`'throw'` 策略下要在浪费一次几何组装
   * （几十万面的解交错 + 合批）之前就拒绝，否则「拒绝」本身也成了开销。
   *
   * 抛出的错带 `permanent`，由 `_load` 的 catch 识别 → 不重试、直接进 failed。
   */
  private _noteDegradations(tile: ParsedTile): void {
    const incoming = tile.degradations;
    if (!incoming?.length) return;
    const plan = planDegradations(incoming, this.stats.degradations, this._unsupported);
    this.stats.degradations = plan.known;
    for (const msg of plan.messages) console.warn(msg);
    if (plan.error) throw plan.error;
  }

  private async _load(url: string): Promise<void> {
    if (this._disposed) return;
    if (this.nodes.has(url) || this.pending.has(url) || this.failed.has(url)) return;
    this.pending.add(url);
    this.stats.loading++;
    const tileCtrl = new AbortController();
    let timedOut = false;
    const onMasterAbort = (): void => tileCtrl.abort();
    if (this._abortController.signal.aborted) tileCtrl.abort();
    else this._abortController.signal.addEventListener('abort', onMasterAbort, { once: true });
    this._tileAborts.set(url, tileCtrl);
    // 防半开连接/代理静默卡死占满并发槽位：按「无响应/无分块到达静默时长」计时，
    // 收到响应头或流式分块时重置定时器（不误杀 30~40MB 健康大瓦片），字节完整落地即清除。
    let loadTimeout: ReturnType<typeof setTimeout> | null = null;
    const clearLoadTimeout = (): void => {
      if (loadTimeout !== null) {
        clearTimeout(loadTimeout);
        loadTimeout = null;
      }
    };
    const resetLoadTimeout = (): void => {
      clearLoadTimeout();
      if (this._disposed || tileCtrl.signal.aborted) return;
      loadTimeout = setTimeout(() => {
        loadTimeout = null;
        if (!this._disposed && !tileCtrl.signal.aborted) {
          timedOut = true;
          this._timedOutCount++;
          tileCtrl.abort();
        }
      }, this._tileTimeoutMs);
    };
    resetLoadTimeout();
    try {
      // 队列里连着的几块瓦片不要拼成一大段同步工作：上一块已经把预算用完就让一次。
      // 放在 pending 记账之后 —— 否则「刚入队还给不出在途状态」会被统计和单测看到成 0。
      await this._slicer.breathe();
      if (this._disposed) return;
      if (tileCtrl.signal.aborted) {
        if (timedOut) throw new Error(`加载瓦片超时 (${this._tileTimeoutMs}ms): ${url}`);
        return;
      }

      // 取源与解析全在 tileset/TileSource.ts：`#N` 组引用、块缓存、Worker 降级都在那里；
      // Root 根瓦片以最高权重 tier=2 缓存，确保超限淘汰时优先保住首屏粗模轮廓。
      const cacheTier = this._rootUrlSet.has(url) ? 2 : 0;
      const attempt = this._retryCount.get(url) ?? 0;
      const lastStatus = this._lastStatus.get(url);
      const authCtx = lastStatus !== undefined ? { attempt, lastStatus } : { attempt };
      let { tile, geometry: assembled, groupNames, baseUrl, isBlock } = await this._source.load(
        url,
        tileCtrl.signal,
        cacheTier,
        authCtx,
        { onActivity: resetLoadTimeout, onBytesReady: clearLoadTimeout }
      );
      // 兜底清掉网络超时定时器，避免后续大瓦片图集拼装/构建误触发网络超时
      clearLoadTimeout();
      if (this._disposed) return;
      if (tileCtrl.signal.aborted) {
        if (timedOut) throw new Error(`加载瓦片超时 (${this._tileTimeoutMs}ms): ${url}`);
        return;
      }
      if (isBlock) {
        // 子瓦片的图集像素在独立 .texblock 里，必须先补齐，否则整块无贴图。
        // `atlasLod: false` 关掉的就是这一步（会省掉一串 .texblock 请求，代价是贴图停留在
        // 块内嵌的低清版本）；旧实现里这个选项只赋了值、从来没人读，等于永远开着。
        if (this.atlasLod) {
          await this._fillExternalAtlases(tile, baseUrl);
          if (this._disposed || tileCtrl.signal.aborted) return;
        } else {
          // 从 _groupCache 重载时上一轮 build 后已 unpackBlockTextures 清空 tile.textures，需重建
          const blockTile = tile as S3MBlockTile;
          const tp = blockTile.texturePackage;
          if (tp && Object.keys(blockTile.textures ?? {}).length === 0 && Object.values(tp).some((t) => !!t.data)) {
            rebuildBlockTextureState(blockTile);
          }
        }
        // 块图集解码 + 拼装是主线程最大的单笔开销（实测整场 2.7s），让一次再继续
        await this._slicer.breathe();
        if (this._disposed || tileCtrl.signal.aborted) return;
      }

      // 解析成功但能力不完整的（目前只有 3DGS），在花力气建几何之前先决定处置
      this._noteDegradations(tile);
      sanitizePageLodSpheres(tile);

      const lod = this._pickLod(tile);
      if (this.rootRadius === undefined && lod?.boundingSphere?.radius) {
        this.rootRadius = lod.boundingSphere.radius;
      }
      const shouldBake = this.shouldBakeMercator(lod?.boundingSphere?.radius);
      // .s3mblock 在上面刚补齐 .texblock 与 atlasRects，此前 assembled 恒为 undefined 导致几何组装全落主线程；
      // 这里把纯数据几何组装（解交错 / 法线 / 共面去重 / 合批）交回 Worker 池执行。
      if (isBlock && !assembled && this._useWorker) {
        assembled = await this._source.assembleBlockGeometry(tile, {
          batching: true,
          bakeMercator: shouldBake,
          tileAnchor: this.anchor,
          tileCenter: lod?.boundingSphere?.center,
          compressAttributes: this._compressAttributes,
        });
        if (this._disposed || tileCtrl.signal.aborted) return;
      }
      // build 里要做几何包装、建纹理，进去之前先让一次
      await this._slicer.breathe();
      if (this._disposed || tileCtrl.signal.aborted) return;
      const build = await this._source.builder();
      const buildRes = await build(tile, {
        textureCache: this.textureCache,
        uniforms: this._uniforms,
        slicer: this._slicer,
        assembled,
        polygonOffset: this._polygonOffset,
        materialQuality: this._materialQuality,
        colorPipeline: this._colorPipeline,
        textureOptions: this._textureOptions,
        bakeMercator: shouldBake,
        tileAnchor: this.anchor,
        tileCenter: lod?.boundingSphere?.center,
        water: this._waterEffect,
        waterAnimation: this._waterAnimation,
        compressAttributes: this._compressAttributes,
        pinTexture: (tex: Texture) => this._budget.pinTexture(tex),
        unpinTexture: (tex: Texture) => this._budget.unpinTexture(tex),
        onTextureReplaced: (k: string, prev: Texture) => this._budget.onTextureReplaced(k, prev),
      } as Parameters<BuildTileFn>[1]);
      const builtTextures = (buildRes as { textures?: Texture[] }).textures;
      const releasePins = (): void => {
        if (!builtTextures?.length) return;
        for (const t of builtTextures) this._budget.unpinTexture(t);
      };
      const { group, stats } = buildRes;
      if (this._disposed || tileCtrl.signal.aborted) {
        releasePins();
        // 销毁或已被主动中止之后建出来的东西没人接手：自己释放掉，别留成显存垃圾
        disposeSubtree(group);
        if (this._disposed) {
          for (const tex of this.textureCache.values()) tex.dispose?.();
          this.textureCache.clear();
        }
        return;
      }
      const texKeys = (buildRes as any).textureKeys ?? (group.userData?.textureKeys as string[] | undefined) ?? Object.keys(tile.textures ?? {});

      const childUrlOf = (rel?: string | null): string | null =>
        this.isS3MV1 ? s3m1ChildUrl(url, rel) : resolveUrl(dirOf(url), rel);

      const childUrls: string[] = [];
      let childRangeValue = 0;
      for (const l of tile.groupNode?.pageLods ?? []) {
        // 下一层就在本文件里时直接指向 `#index`（不发网络请求）；外部文件走 URL 解析
        const childName = String(l.childTile ?? '').replace(/\.s3mblock$/i, '');
        const sameFile = isBlock && childName ? groupNames.indexOf(childName) : -1;
        const u = sameFile >= 0 ? `${baseUrl}#${sameFile}` : childUrlOf(l.childTile);
        if (u && u !== url && !childUrls.includes(u)) {
          if (!childUrls.length && l.rangeValue > 0) childRangeValue = l.rangeValue;
          childUrls.push(u);
        }
      }

      if (isBlock) unpackBlockTextures(tile as S3MBlockTile);
      // 收窄驻留网格上的 geoRef / geoByBatchId，仅保留 pickInfo 供拾取/样式使用，
      // 彻底断开对原始 vertexPackage / indexPackages（及其指向整份解压 S3MB ArrayBuffer 的 subarray）的强引用；
      // 绝不原地改写 tile.geoPackage 以免破坏 _groupCache 复用。
      group?.traverse?.((obj: any) => {
        const ud = obj?.userData;
        if (!ud) return;
        if (ud.tileRef !== undefined) delete ud.tileRef;
        if (ud.geoRef && (ud.geoRef.vertexPackage !== undefined || ud.geoRef.indexPackages !== undefined)) {
          ud.geoRef = ud.geoRef.pickInfo ? { pickInfo: ud.geoRef.pickInfo } : null;
        }
        if (ud.geoByBatchId instanceof Map) {
          const slimMap = new Map<number, { pickInfo?: unknown }>();
          const seen = new Map<object, { pickInfo?: unknown }>();
          for (const [bid, g] of ud.geoByBatchId) {
            if (!g?.pickInfo) continue;
            let slim = seen.get(g);
            if (!slim) {
              slim = { pickInfo: g.pickInfo };
              seen.set(g, slim);
            }
            slimMap.set(bid, slim);
          }
          ud.geoByBatchId = slimMap;
        }
      });
      const slimTile: ParsedTile = {
        version: tile.version,
        compressedType: tile.compressedType,
        options: tile.options,
        groupNode: tile.groupNode,
        geoPackage: {},
        textures: {},
        materials: { materials: [] },
        pickInfo: tile.pickInfo,
        ...(tile.degradations ? { degradations: tile.degradations } : {}),
        bytesRead: tile.bytesRead,
        bytesTotal: tile.bytesTotal,
      };

      const cullSphere = resolveTileCullSphere(
        unionPageLodSpheres(tile.groupNode?.pageLods),
        lod?.boundingSphere,
        group
      );
      const node: TileNode = {
        url,
        tile: slimTile,
        group,
        sphere: lod?.boundingSphere ?? null,
        ...(cullSphere ? { cullSphere } : {}),
        rangeValue: lod?.rangeValue ?? 0,
        rangeMode: lod?.rangeMode ?? 1,
        ...(childRangeValue > 0 ? { childRangeValue } : {}),
        childUrl: childUrls[0] ?? childUrlOf(lod?.childTile),
        childUrls,
        declaredChildUrls: [...childUrls],
        parentUrl: this._parentOf.get(url),
        state: 'ready',
        ...(stats.splatSigma ? { splatSigma: stats.splatSigma } : {}),
        ...(stats.splatCount ? { splatCount: stats.splatCount } : {}),
        stats: {
          meshes: stats.meshes ?? 0,
          vertices: stats.vertices ?? 0,
          triangles: stats.triangles ?? 0,
          memory: (stats as any).memory ?? estimateObjectGeometryBytes(group),
        },
      };

      this.nodes.set(url, node);
      this._activeRootsDirty = true;
      // 纹理引用计数必须在 `nodes.set()` **之后**登记：`registerTileTextures` 会把
      // keys 同时挂到节点上（`node.textureKeys`），节点还不存在的时候就登记，
      // 一是节点拿不到 keys，二是这中间一旦抛异常，已递增的 `_textureRefs` 永不递减
      // —— 共享纹理永远回收不掉。
      this.registerTileTextures(url, texKeys, builtTextures);
      releasePins();
      // 成功之后必须清掉退避记录：`pendingWork` 把它们算成「还有活要干」，
      // 残留条目会让按需渲染的宿主永远 triggerRepaint() 空转（60fps 白耗 GPU）；
      // `_retryCount` 不归零还会跨小时累计，把正常瓦片误判成永久失败。
      this._retryAt.delete(url);
      this._retryCount.delete(url);
      this._lastStatus.delete(url);
      this.stats.tiles++;
      this.stats.meshes += stats.meshes ?? 0;
      this.stats.vertices += stats.vertices ?? 0;
      this.stats.triangles += stats.triangles ?? 0;

      this._commitOrHold(node);
    } catch (e) {
      // 主动取消（dispose 或镜头大幅拉远触发的 AbortController）不算网络故障，不记重试也不报错；
      // 但超时中止（timedOut）属于瞬态网络卡死，走退避重试并立刻释放并发槽位。
      if (this._disposed || (tileCtrl.signal.aborted && !timedOut)) return;
      // 格式层面的永久错误（例如 S3M 1.x 容器）重试一万次也不会变好，
      // 直接判失败，免得反复重下一整块瓦片还拖慢首屏
      const permanent = (e as { permanent?: boolean } | null)?.permanent === true;
      const errStatus = (e as { status?: number } | null)?.status;
      if (typeof errStatus === 'number') this._lastStatus.set(url, errStatus);
      else this._lastStatus.delete(url);
      const attempts = (this._retryCount.get(url) ?? 0) + 1;
      this._retryCount.set(url, attempts);
      if (!permanent && attempts <= this._maxRetries) {
        // 退避重试：不进 failed，下一帧 update() 会重新入队，避免网络抖一下就留个永久空洞
        this._retryAt.set(url, performance.now() + 800 * attempts);
      } else {
        // 只有重试耗尽的瓦片才计入 failed：瞬态失败下一轮就成功了，
        // 计进去会让状态栏永久挂着一个「N 个瓦片失败」的假警告
        this.stats.failed++;
        this.failed.add(url);
        this._retryAt.delete(url);
        this._lastStatus.delete(url);
        // 从父瓦片的子列表里摘掉：S3MBLOCK 里有些 pageLOD 的 childTile 在服务器上根本不存在
        // （实测 64_0000 / 65_0200 全是 404）。留着会让父瓦片永远「子未全就绪」→ 永不细化，
        // 症状就是贴着看也一直渲染最粗一级。
        const pUrl = this._parentOf.get(url);
        const pNode = pUrl ? this.nodes.get(pUrl) : undefined;
        if (pNode?.childUrls) {
          pNode.childUrls = pNode.childUrls.filter((u) => u !== url);
          pNode.childUrl = pNode.childUrls[0] ?? null;
        }
      }
      // 同一类永久错误只报一次：OSGB 服务一上来几十块瓦片都是同一个原因，
      // 刷屏会把真正值得看的日志埋掉
      if (permanent) {
        if (!this._permanentReported) {
          this._permanentReported = true;
          this._onError(e);
        }
      } else {
        this._onError(e);
      }
    } finally {
      clearLoadTimeout();
      this._abortController.signal.removeEventListener('abort', onMasterAbort);
      this._tileAborts.delete(url);
      this.pending.delete(url);
      this.stats.loading--;
      this._onProgress(this.stats);
    }
  }

  /**
   * 每帧调度：算距离与像素尺寸、决定细化、分配显示职责、裁预算。
   * 实现在 tileset/TileVisibility.ts。
   *
   * @param camEnu 相机在该数据集局部 ENU 坐标系中的位置（米）
   * @param fovRad 垂直视场角（弧度）
   * @param screenHeight 视口像素高度
   * @returns 瓦片加载队列或可见性是否发生变化
   */
  update(
    camEnu: [number, number, number],
    fovRad: number,
    screenHeight: number,
    isVisible?: TileVisibilityTest,
    options?: TileVisibilityOptions
  ): boolean {
    if (this._disposed) return false;
    // 先回收已过退避期的根瓦片：根瓦片出 `_rootCandidates` 后若遭遇瞬时网络故障/超时，
    // 没有父节点帮它重新入队，必须在 `_pumpRoots` 之前回池（或无包围盒直接重入队），否则会永久缺块。
    if (this._retryAt.size > 0 && this._rootUrlSet.size > 0) {
      const now = performance.now();
      for (const [u, retryAt] of this._retryAt) {
        if (now < retryAt) continue;
        if (!this._rootUrlSet.has(u) || this.nodes.has(u) || this.failed.has(u) || this.pending.has(u) || this._queueSet.has(u)) {
          continue;
        }
        this._retryAt.delete(u);
        const vol = this._lazyRoots ? this._rootVolumeMap.get(u) : undefined;
        if (vol) {
          if (!this._rootCandidates.some((c) => c.url === u)) {
            this._rootCandidates.push({
              url: vol.url,
              center: { ...vol.center },
              radius: vol.radius,
              rangeValue: vol.rangeValue,
            });
          }
        } else {
          this._enqueue(u);
        }
      }
    }
    // 根瓦片先过一遍「值不值得请求」，再走常规的细化判定 —— 官方的遍历里
    // `pXe`（可见性）和 `calcPixFromCam`（`_isLessLodDis`）就发生在同一趟递归里。
    //
    // 条件不能只看候选池：池子空了（根都加载完了）之后仍要每帧检查「该不该回收」，
    // 否则拉远之后再也没有人管这些瓦片，材质就永远留在显存里。
    if (this._rootCandidates.length > 0 && this._rootUrlSet.size && options?.pauseRefine !== true) {
      this._pumpRoots(isVisible, camEnu, options?.screenCenterWeight);
    }
    const changed = this._visibility.update(camEnu, fovRad, screenHeight, isVisible, options);
    // 立即清理父节点本帧已置 needRefine === false（如拉近后被视锥剔除或拉远后退级）的过期排队与在途请求，
    // 以及多根大城市场景下移出视锥的排队/在途根瓦片（同步回收到 _rootCandidates 保持根守恒，
    // 防止上百块视锥外郊区根瓦片以 1e6 优先级饿死视野内市中心子瓦细化）。
    if (this._pruneStaleRequests(isVisible, camEnu, options?.screenCenterWeight)) {
      this._onProgress(this.stats);
    }
    // 清理已过退避期且本帧未被可见性调度重新入队的废弃重试记录，避免 pendingWork 永久 > 0 导致 waitForIdle 挂起
    if (this._retryAt.size > 0) {
      const now = performance.now();
      for (const [u, retryAt] of this._retryAt) {
        if (now >= retryAt && !this.pending.has(u) && !this._queueSet.has(u)) {
          this._retryAt.delete(u);
        }
      }
    }
    // ★ 回收必须放在可见性判定**之后**。
    //
    // 放在前面（也就是 `_pumpRoots` 里）会先按「距离够了」把子瓦卸掉，紧接着同一帧的
    // 可见性判定又认为这块该细化 → 重新入队 → 下一帧再卸。相机一动就是持续的
    // 「卸 - 装」循环，`.texblock` 图集跟着反复重载，画面上的表现是贴图错位 / 黑块 /
    // 图案重复（图集还没到就先把几何刷上去了）。
    //
    // 放到后面，`primaryNodes` / `fallbackNodes` 已经定稿，回收只挑「这帧没有任何
    // 显示职责」的块，绝不会碰到正在画的东西。
    if (this._lazyRoots && this._rootUrlSet.size) {
      const scale = this.lodRangeScale > 0 ? this.lodRangeScale : 1;
      const k = ((screenHeight * 0.5) / Math.tan(Math.PI / 8)) * 2;
      this._reclaimFarSubtiles(camEnu, k, scale);
    }
    this._refreshProgress();
    return changed;
  }

  /**
   * 根瓦片按需入队：**只按视锥筛，不按距离逐块挑**。
   *
   * 这里踩过一个坑，记下来：原来照抄官方的 `calcPixFromCam` 逐块判
   * `pix > rangeValue × lodRangeScale`，结果远景只放行"离相机最近的那几块"，
   * 同一片地面/同一排楼有的在、有的不在 —— 画面碎成几块悬浮的孤岛（地面尤其明显，
   * Ground 只剩一块，整块地皮就没了）。这不是「变糊」，是「缺件」。
   *
   * 官方能逐块判是因为它的根块和相机尺度匹配（相机总在场景里，视锥内的块本来就
   * 大小接近），而我们的数据是 7 个数据集 191 块按行政范围切的，同一视锥里大小差
   * 几十倍，逐块判必然挑出"碎块"。
   *
   * 所以根层只保留一条判据：**视锥外的不请求**。这是真正能省且不会碎的：
   * 镜头转过去之前，那一侧本来一个像素都不显示。距离上的取舍交给子瓦片
   * （`childRangeValue`）和 `_reclaimFarSubtiles`，那一层才是数量爆炸的地方。
   *
   * 不做兜底：视锥内全部放行，不存在"一块都没有"的空白场景。
   */
  /**
   * 清理父节点已明确 `needRefine === false` 的过期排队与在途子瓦请求。
   * 典型场景：用户从全景迅速拉近到单栋建筑，原本排队的数百块远景/视锥外瓦片在
   * `TileVisibility.update()` 后其父节点已置 `needRefine = false`，必须当帧踢出队列并
   * 中止在途下载，否则它们会继续占据并发槽位并把进度条分母拉得极大。
   */
  /** 计算根瓦片优先级：始终 >= 1e6 保证可见根优先于深层子瓦，同时按画面中心 + 距离近 + 半径大排序 */
  private _rootPriority(
    vol: { center: { x: number; y: number; z: number }; radius: number },
    camEnu: [number, number, number],
    screenCenterWeight?: (center: { x: number; y: number; z: number }, node?: TileNode, radius?: number) => number
  ): number {
    const dx = vol.center.x - camEnu[0];
    const dy = vol.center.y - camEnu[1];
    const dz = vol.center.z - camEnu[2];
    const rawDist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const dist = Number.isFinite(rawDist) && rawDist > 1 ? rawDist : 1;
    const rad = Number.isFinite(vol.radius) && vol.radius > 1 ? vol.radius : 1;
    const cw = screenCenterWeight ? screenCenterWeight(vol.center, undefined, vol.radius) : 1;
    return 1e6 + (rad / dist) * cw * 1e4;
  }

  /** 把被视锥剪枝/中止的根瓦片同步放回候选池（去重），保持根守恒不变式 */
  private _returnRootCandidate(vol: RootCandidate): void {
    if (this._rootCandidates.some((c) => c.url === vol.url)) return;
    this._rootCandidates.push({
      url: vol.url,
      center: { ...vol.center },
      radius: vol.radius,
      rangeValue: vol.rangeValue,
    });
  }

  private _pruneStaleRequests(
    isVisible?: TileVisibilityTest,
    camEnu?: [number, number, number],
    screenCenterWeight?: (center: { x: number; y: number; z: number }, node?: TileNode, radius?: number) => number
  ): boolean {
    let pruned = false;
    let write = 0;
    for (let i = 0; i < this._queue.length; i++) {
      const u = this._queue[i]!;
      if (this._rootUrlSet.has(u)) {
        const vol = this._rootVolumeMap.get(u);
        if (this._lazyRoots && isVisible && vol && Number.isFinite(vol.radius) && !isVisible(vol.center, vol.radius)) {
          this._queueSet.delete(u);
          this._queuePriority.delete(u);
          this._returnRootCandidate(vol);
          this._prunedStaleCount++;
          pruned = true;
          continue;
        }
        // 仍在视锥内的排队根：每帧按最新相机位置刷新中心优先级，推拉平移立刻从画面中心辐射加载
        if (vol && camEnu) {
          this._queuePriority.set(u, this._rootPriority(vol, camEnu, screenCenterWeight));
        }
      } else {
        const pUrl = this._parentOf.get(u);
        if (pUrl) {
          const pNode = this.nodes.get(pUrl);
          if (pNode && pNode.needRefine === false) {
            this._queueSet.delete(u);
            this._queuePriority.delete(u);
            this._prunedStaleCount++;
            pruned = true;
            continue;
          }
        }
      }
      if (write !== i) this._queue[write] = u;
      write++;
    }
    if (write !== this._queue.length) this._queue.length = write;
    for (const [inUrl, ctrl] of this._tileAborts) {
      if (this._rootUrlSet.has(inUrl)) {
        if (this._lazyRoots && isVisible) {
          const vol = this._rootVolumeMap.get(inUrl);
          if (vol && Number.isFinite(vol.radius) && !isVisible(vol.center, vol.radius)) {
            ctrl.abort();
            this._returnRootCandidate(vol);
            this._prunedStaleCount++;
            pruned = true;
          }
        }
        continue;
      }
      const pUrl = this._parentOf.get(inUrl);
      if (!pUrl) continue;
      const pNode = this.nodes.get(pUrl);
      if (pNode && pNode.needRefine === false) {
        ctrl.abort();
        this._prunedStaleCount++;
        pruned = true;
      }
    }
    return pruned;
  }

  private _pumpRoots(
    isVisible?: TileVisibilityTest,
    camEnu: [number, number, number] = [0, 0, 0],
    screenCenterWeight?: (center: { x: number; y: number; z: number }, node?: TileNode, radius?: number) => number
  ): void {
    const cands = this._rootCandidates;
    if (cands.length === 0) return;

    let activeRoots: Set<string> | null = null;
    if (this._rootOf.size > 0 && this.nodes.size > 0) {
      if (
        this._activeRootsDirty ||
        this.nodes.size !== this._activeRootsNodesSize ||
        this._rootOf.size !== this._activeRootsMapSize
      ) {
        this._activeRootsCache.clear();
        for (const nodeUrl of this.nodes.keys()) {
          const r = this._rootOf.get(nodeUrl);
          if (r) this._activeRootsCache.add(r);
        }
        this._activeRootsNodesSize = this.nodes.size;
        this._activeRootsMapSize = this._rootOf.size;
        this._activeRootsDirty = false;
      }
      activeRoots = this._activeRootsCache;
    }

    const ready: Array<{ cand: RootCandidate; prio: number }> = [];
    const keep: RootCandidate[] = [];
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i]!;
      // 该根的后代仍在 nodes 中驻留时，不要重新下载根瓦片，避免与预算淘汰形成无限抖动
      if (activeRoots?.has(c.url)) {
        keep.push(c);
        continue;
      }
      // 视锥外的留到池里：转身之前不请求，这是唯一该省的部分
      if (Number.isFinite(c.radius) && isVisible && !isVisible(c.center, c.radius)) {
        keep.push(c);
        continue;
      }
      ready.push({ cand: c, prio: this._rootPriority(c, camEnu, screenCenterWeight) });
    }

    // 按画面中心 + 距离降序排序后再入队，确保首批 6 条并发连接立刻分配给视野中心而非 .scp 文件角落
    if (ready.length > 1) ready.sort((a, b) => b.prio - a.prio);

    for (let i = 0; i < ready.length; i++) {
      const { cand: c, prio } = ready[i]!;
      this._enqueue(c.url, undefined, prio);
      // `_enqueue` 可能被硬上限 / 退避挡住。挡住了就留在池里下一帧再试，
      // 不能因为「调过一次」就把候选丢掉 —— 否则被 hardCap 挡一次就永久空洞。
      if (
        this.nodes.has(c.url) ||
        this.pending.has(c.url) ||
        this._queueSet.has(c.url) ||
        (this._queue.length > this._queueSet.size && this._queue.includes(c.url)) ||
        this.failed.has(c.url)
      ) {
        continue;
      }
      keep.push(c);
    }

    cands.length = 0;
    for (let i = 0; i < keep.length; i++) cands.push(keep[i]!);
  }

  /**
   * 反向：拉远时把**子瓦片**退掉，根层永远留着。
   *
   * 这条曾经写成「连根一起回收、每数据集只留最近一块」，实际效果是画面**碎掉**：
   * 根瓦片是最粗的那层表示，卸掉它不等于「变糊」，等于「这一块地面/这排楼直接
   * 不存在」。远景机位下 Ground 只剩一块，整个地面就没了；Building 剩一块，楼就
   * 悬浮成孤岛。官方的 `_shouldSelect = false` 是**不画**（并且有 SCP 的图层保底），
   * 不是**卸载**；内存由 `maximumMemoryUsage` / 瓦片缓存单独管。
   *
   * 所以这里只回收非根节点：
   *   - 子瓦片的 `rangeValue` 比父大（实测 1024 vs 586.8），远看时它先出范围，
   *     退掉的顺序天然是「从叶子往上」，父层始终覆盖着，不会留洞；
   *   - 根层不动，画面从「精细」平滑退成「整块粗模」，而不是消失。
   *
   * 迟滞：回收阈值收紧到 0.8 倍。落在 `[0.8·阈值, 1·阈值]` 这段时既不该装也不该卸，
   * 否则在临界距离上会反复「装 - 卸」抖动。
   *
   * 子树：按 parentUrl 链向上找，祖先命中就一并摘 —— 否则父被回收后，子瓦片会在
   * `TileVisibility` 的 `_roots` 重建里变成「无父的根」继续画。**根不进这个集合**，
   * 所以这条链最多走到根就停。
   */
  private _reclaimFarSubtiles(camEnu: [number, number, number], k: number, scale: number): void {
    if (!this._rootUrlSet.size) return;
    /** 回收阈值比加载宽松 20%：临界带里保持现状，不装也不卸 */
    const RECLAIM_SLACK = 0.8;

    const far = this._farScratch;
    far.clear();
    const camX = camEnu[0], camY = camEnu[1], camZ = camEnu[2];
    for (const [url, node] of this.nodes) {
      // 根层永不回收：它是最粗的表示，卸掉就是画面碎成几块，不是变糊
      if (this._rootUrlSet.has(url) || !node.sphere) continue;
      if (node.group?.visible) continue;
      // 父节点本帧仍在请求细化（needRefine === true）且自身未被判远端时，绝不能把直接子瓦判远端：
      // S3M 的 node.rangeValue 是「继续往下一层细化」的阈值（常比父级加载它的阈值大数倍），
      // 用它反判自身去留会在 [父阈值, 子阈值×0.8] 区间内造成「刚加载/暂留 _heldCommits → 当帧回收 → 下帧重下」的死循环。
      const pUrl = node.parentUrl ?? this._parentOf.get(url);
      if (pUrl && !far.has(pUrl) && this.nodes.get(pUrl)?.needRefine === true) continue;
      // 优先复用同帧 TileVisibility.update() 已算好的 node.distance，仅在非法时现算 sqrt
      let dist = node.distance;
      if (!(typeof dist === 'number' && Number.isFinite(dist) && dist > 0)) {
        const c = node.sphere.center;
        const dx = c.x - camX;
        const dy = c.y - camY;
        const dz = c.z - camZ;
        dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
      }
      if (isLodTooFar(node, dist, k, scale, RECLAIM_SLACK)) {
        far.add(url);
      } else if (
        pUrl &&
        node.rangeValue <= 0 &&
        !(typeof node.childRangeValue === 'number' && node.childRangeValue > 0)
      ) {
        // S3M 叶子瓦片通常声明 rangeValue = 0、childTile = ""，按自身判据在 rangeMode=1 下永不为真；
        // 当它已隐藏且其父瓦片也已远超回收阈值时，跟随父级远端判据一起回收，避免拉远后叶子常驻显存。
        const pNode = this.nodes.get(pUrl);
        if (pNode?.sphere && pNode.needRefine === false) {
          let pDist = pNode.distance;
          if (!(typeof pDist === 'number' && Number.isFinite(pDist) && pDist > 0)) {
            const pc = pNode.sphere.center;
            pDist = Math.sqrt((pc.x - camX) ** 2 + (pc.y - camY) ** 2 + (pc.z - camZ) ** 2) || 1e-6;
          }
          if (isLodTooFar(pNode, pDist, k, scale, RECLAIM_SLACK)) far.add(url);
        }
      }
    }

    if (!far.size) return;

    // 同步中止祖先已被判为远端回收的在途子瓦请求，及时释放浏览器连接槽位
    for (const [inUrl, ctrl] of this._tileAborts) {
      if (this._rootUrlSet.has(inUrl)) continue;
      let cur: string | undefined = inUrl;
      let guard = 0;
      while (cur && guard++ < 64) {
        if (far.has(cur)) {
          ctrl.abort();
          break;
        }
        const link = this.nodes.get(cur);
        cur = link?.parentUrl ?? this._parentOf.get(cur);
      }
    }

    const victims = this._victimsScratch;
    victims.length = 0;
    for (const [url, node] of this.nodes) {
      if (this._rootUrlSet.has(url)) continue;
      if (node.group?.visible) continue;
      let cur: string | undefined = url;
      let guard = 0;
      while (cur && guard++ < 64) {
        if (far.has(cur)) {
          victims.push(node);
          break;
        }
        const link = this.nodes.get(cur);
        cur = link?.parentUrl ?? this._parentOf.get(cur);
      }
    }

    // 只有当被回收节点下存在「不进 victims 的存活子瓦（例如仍在显示）」时才走 evictAndRelink 改挂祖先；
    // 整棵远端子树一并回收时直接走 _evictTileNode，完整保留根/祖先的 childUrls，保证再次拉近能正常细化。
    const victimSet = new Set<string>();
    for (let i = 0; i < victims.length; i++) victimSet.add(victims[i]!.url);
    const touchedParents = new Set<string>();
    for (let i = 0; i < victims.length; i++) {
      const v = victims[i]!;
      const pUrl = v.parentUrl ?? this._parentOf.get(v.url);
      if (pUrl && !victimSet.has(pUrl)) touchedParents.add(pUrl);
      const hasSurvivingChild =
        (v.childUrls?.some((u) => u !== v.url && this.nodes.has(u) && !victimSet.has(u)) ?? false) ||
        (!!v.childUrl && v.childUrl !== v.url && this.nodes.has(v.childUrl) && !victimSet.has(v.childUrl));
      if (hasSurvivingChild) this._budget.evictAndRelink(v);
      else this._evictTileNode(v);
    }
    for (const pUrl of touchedParents) {
      const pn = this.nodes.get(pUrl);
      if (!pn?.declaredChildUrls || pn.declaredChildUrls.length === 0) continue;
      const curChildren = getNodeChildUrls(pn);
      const anyLoaded = curChildren.some((u) => u !== pn.url && this.nodes.has(u));
      if (!anyLoaded) {
        pn.childUrls = [...pn.declaredChildUrls];
        pn.childUrl = pn.childUrls[0] ?? null;
      }
    }
    victims.length = 0;
  }

  /**
   * 刷新 `stats.ready` / `stats.required`（issue #51）。
   *
   * `ready` 取「已分配显示职责」的两套集合大小 —— 它们在 `update()` 收尾时才
   * 定稿，所以只能在 update 之后算。`required` 再加上在途数，于是
   * `required === ready` 就成了「本帧没有在途」的判据，宿主可以直接拿它收遮罩。
   *
   * 只读 `Set.size`，没有额外遍历，跟每帧原来的开销同级。
   */
  private _refreshProgress(): void {
    const ready = this.primaryNodes.size + this.fallbackNodes.size;
    this.stats.ready = ready;
    this.stats.required = ready + this.pending.size + this._queue.length;
  }

  getLodTransition(): 'binary' | 'incremental' {
    return this.lodTransition;
  }

  setLodTransition(mode: 'binary' | 'incremental'): void {
    if (this.lodTransition === mode) return;
    this.lodTransition = mode;
    if (mode === 'binary') this._visibility.restoreAllPolygonOffsets();
  }

  /** 当前单瓦片/子图集防半开连接超时（毫秒，默认 15000） */
  get tileTimeoutMs(): number {
    return this._tileTimeoutMs;
  }

  /** 运行时调整单瓦片/子图集防半开连接超时（毫秒）；`<= 0` 或非有限值归一为默认 15000 */
  setTileTimeoutMs(ms: number): void {
    this._tileTimeoutMs =
      typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : S3MTileset.DEFAULT_TILE_TIMEOUT_MS;
  }

  /**
   * 主动回收本数据集已加载瓦片显存与 CPU 块/图集缓存（常用于隐藏数据集或低显存兜底）。
   *
   * - 中止当前在途下载并清空排队/退避记录（不记为永久失败）；
   * - 默认 `keepRoots = false`：连根瓦片一并释放并全部回收入根候选池，再次可见后首帧 `update()` 自动重拉；
   * - `keepRoots = true`：保留已加载的根瓦片轮廓并释放全部子瓦片，再次显示时秒出粗模轮廓。
   *
   * @returns 实际回收的瓦片节点数
   */
  evictAll(options?: { keepRoots?: boolean }): number {
    if (this._disposed) return 0;
    const keepRoots = options?.keepRoots === true;

    // 1. 中止所有在途瓦片下载并清空排队与退避状态（_load 看到主动取消会静默释放并发槽位，不计失败）
    for (const ctrl of this._tileAborts.values()) ctrl.abort();
    this._tileAborts.clear();
    this._queue.length = 0;
    this._queueSet.clear();
    this._queuePriority.clear();
    this._retryAt.clear();
    this._retryCount.clear();
    this._lastStatus.clear();

    // 2. 淘汰节点：keepRoots 时保留根瓦片并恢复其完整子节点声明，其余全部经由标准 _evictTileNode 释放显存与拾取表
    let evicted = 0;
    const snapshot = Array.from(this.nodes.values());
    for (let i = 0; i < snapshot.length; i++) {
      const node = snapshot[i]!;
      if (keepRoots && this._rootUrlSet.has(node.url)) {
        node.group.visible = true;
        if (node.declaredChildUrls) {
          node.childUrls = [...node.declaredChildUrls];
          node.childUrl = node.childUrls[0] ?? null;
        }
        continue;
      }
      this._evictTileNode(node);
      evicted++;
    }

    // 3. 全清时兜底释放可能残留的无主纹理，并确保每块根瓦片都在候选池中以便下次可见时自动重拉
    if (!keepRoots) {
      if (this.nodes.size === 0 && this.textureCache.size > 0) {
        for (const tex of this.textureCache.values()) tex.dispose?.();
        this.textureCache.clear();
      }
      for (let i = 0; i < this.rootUrls.length; i++) {
        const rootUrl = this.rootUrls[i]!;
        if (this.nodes.has(rootUrl) || this._rootCandidates.some((c) => c.url === rootUrl)) continue;
        const fallback = this._rootVolumeMap.get(rootUrl);
        if (fallback) {
          this._rootCandidates.push({
            url: fallback.url,
            center: { ...fallback.center },
            radius: fallback.radius,
            rangeValue: fallback.rangeValue,
          });
        } else {
          // 无包围体快照的简单根瓦片给 Infinity 半径，保证下次 update() 必过视锥判定并重载
          this._rootCandidates.push({
            url: rootUrl,
            center: { x: 0, y: 0, z: 0 },
            radius: Infinity,
            rangeValue: 0,
          });
        }
      }
    }

    // 4. 清理可重建的 CPU 侧块文件与外部图集缓存、同步显示职责集合
    this._groupCache.clear();
    this.externalAtlasCache.clear();
    this.leafRequestCache.clear();
    for (const u of Array.from(this.primaryNodes)) {
      if (!this.nodes.has(u)) this.primaryNodes.delete(u);
    }
    for (const u of Array.from(this.fallbackNodes)) {
      if (!this.nodes.has(u)) this.fallbackNodes.delete(u);
    }
    this._refreshProgress();
    this._onProgress(this.stats);
    return evicted;
  }

  /** 清理可重建的 CPU 块/图集缓存并执行一次安全预算裁剪（不破坏正在显示的瓦片） */
  _trimCachesAndBudget(): number {
    if (this._disposed) return 0;
    const before = this.nodes.size;
    this._budget.trimBudget();
    this._groupCache.clear();
    this.externalAtlasCache.clear();
    this.leafRequestCache.clear();
    this._refreshProgress();
    return Math.max(0, before - this.nodes.size);
  }

  /** 供 S3MViewer.getDiagnostics() 汇总的单数据集运行态诊断快照 */
  _getDiagnostics(): {
    nodes: number;
    active: number;
    queued: number;
    heldCommits: number;
    primary: number;
    fallback: number;
    failed: number;
    retrying: number;
    rootCandidates: number;
    timedOut: number;
    prunedStale: number;
    hardCapBlocked: number;
    maxTiles: number;
    hardCap: number;
  } {
    return {
      nodes: this.nodes.size,
      active: this._active,
      queued: this._queue.length,
      heldCommits: this._heldCommits.length,
      primary: this.primaryNodes.size,
      fallback: this.fallbackNodes.size,
      failed: this.failed.size,
      retrying: this._retryAt.size,
      rootCandidates: this._rootCandidates.length,
      timedOut: this._timedOutCount,
      prunedStale: this._prunedStaleCount,
      hardCapBlocked: this._hardCapBlockedCount,
      maxTiles: this.maxTiles,
      hardCap: this._hardCap(),
    };
  }

  dispose(): void {
    // 先立旗：在途的 `_load()` 跨 await 恢复后要能看到「已经没人要我了」，
    // 否则它会照常建几何、写 nodes、触发 `_onTile()`，`.finally()` 还会继续 `_pump()`。
    if (this._disposed) return;
    this._disposed = true;
    this._globalPool?.unregister(this._onGlobalSlotFree);
    this._abortController.abort();
    for (const ctrl of this._tileAborts.values()) ctrl.abort();
    this._tileAborts.clear();
    this._queue.length = 0;
    this._queueSet.clear();
    this._queuePriority.clear();
    this._rootCandidates.length = 0;
    this._retryAt.clear();
    this._retryCount.clear();
    this._lastStatus.clear();
    this._rootOf.clear();
    this._activeRootsCache.clear();
    this._activeRootsDirty = true;
    this._source.dispose();
    for (const node of this.nodes.values()) disposeSubtree(node.group);
    this._budget.disposeAllTrackedTextures();
    for (const tex of this.textureCache.values()) tex.dispose?.();
    this.textureCache.clear();
    this.nodes.clear();
    this._heldCommits.length = 0;
    this._groupCache.clear();
    this.externalAtlasCache.clear();
    this.leafRequestCache.clear();
    this.primaryNodes.clear();
    this.fallbackNodes.clear();
  }
}
