/**
 * 外部图集文件（`requestNames` 指向的 `.texblock`）能不能顶替块里自带的那份？
 * —— **先验证，再替换**。
 *
 * 官方 `createTexture` 的判定（SuperMap3D.js，`lM.prototype.createTexture`）：
 *
 * ```js
 * if (!n || !E) {                       // 非根瓦片，或没开 textureLod
 *   this._subRequestNames = [];
 *   for (...) this._subRequestNames.push(yke(h.requestNames[D]));  // 只取 requestNames
 * }
 * return this.isLeaf = (!n || !E) && !(h.requestNames.length === 1 && h.requestNames[0] === a);
 * ```
 *
 * 关键两点：
 * 1. **只认 `requestNames`**。`childTexNames` 是**下一级 LOD 的图集指针**（官方 `_ancestorTexture`
 *    只用它继承 batchTable 的 rect），同一个精灵在父级叫 `1460_3` 96×64、子级叫 `1460_2` 192×128，
 *    排布完全不同。拿父级的 rect 去套子级像素必然整张错位 —— 这是曾经踩过的坑。
 * 2. `requestNames.length === 1 && requestNames[0] === 自身 id` → `isLeaf = false` → **整张替换**；
 *    否则是 leaf → 逐精灵贴进图集（那条路要解析多精灵容器，见 HANDOFF）。
 *
 * 本模块只负责「整张替换」这一支的判据：替换前后必须是**同一套排布**，否则 rect 全错。
 *
 * | 缩略图 | 外部文件 | 长宽比偏差 | 下采样后色差 | 结论 |
 * |---|---|---|---|---|
 * | 96×64 | 192×128 | 0.0% | **8.5** | 同一张图，换对了 |
 * | 108×192 | 204×384 | −5.6% | 43.3 | 不是同一张 |
 * | 96×192 | 192×128 | +200% | 63.4 | 根本不是这张 |
 *
 * 判据（三条全过才允许换）：
 *   1. 长宽比偏差 ≤ 2%
 *   2. 两轴必须是**同一个整数倍**（`subTexInfos` 的像素 offset 要能精确换算，见 rectScale）
 *   3. 面积平均缩到缩略图尺寸后，不透明区域 RGB 平均绝对误差 ≤ 24/255
 * 纯色/全透明图集无法判定，一律不换（宁可不换，不能换错）。
 */

import DXTTextureDecode from './DXTTextureDecode.js';
import { isSaneImageSize } from './imageLimits.js';
import { dxtPixelFormatOf, resolveTextureKind } from './TextureFormat.js';

export interface AtlasPixels {
  width: number;
  height: number;
  data: Uint8Array;
  /** 文件里声明的格式；DXT 族的真实块格式以 compressType 为准（pf 常是 13/ABGR 的错标签） */
  compressType: number;
  pixelFormat: number;
}

export interface UpgradeVerdict {
  ok: boolean;
  reason: 'ok' | 'aspect' | 'scale' | 'content' | 'undecodable' | 'empty';
  /** |hi.aspect / lo.aspect - 1|，0 表示完全等比 */
  aspectDelta: number;
  /** 等比倍数（hi / lo）。只有 ok 时才保证是**整数**且两轴相同 */
  scale: number;
  /** 不透明区域 RGB 的平均绝对误差（0..255）；无法比较时为 NaN */
  meanAbsError: number;
}

export const DEFAULT_MAX_ASPECT_DELTA = 0.02;
export const DEFAULT_MAX_MEAN_ERROR = 24;

/**
 * 解成 RGBA，**统一成自上而下**（第 0 行是图像顶部）。
 * 非 DXT / 解不出来返回 null。
 *
 * 方向必须显式统一：RGBA 分支拿到的是原始字节（第 0 行 = 顶部），而
 * `DXTTextureDecode.decode` 内部写像素时**已经无条件翻过一次行**
 * （`height - 1 - sy`，见 `TextureDecode.decodeDXT` 的注释）。
 * 两条路不统一的话，同一张图的高清版与低清版会上下镜像着比 ——
 * 平均误差直接爆表，`canUpgrade` 判 false，「该升级的图集永远不升级」，
 * 画面一直停在低清代理上。
 */
function decodeRgba(tex: AtlasPixels): Uint8Array | null {
  if (!tex.data?.length || !tex.width || !tex.height) return null;
  if (!isSaneImageSize(tex.width, tex.height)) return null;
  // 已经是 RGBA（AtlasPack 拼图、或某些服务端直接给 RGBA 的 .texblock）
  const need = tex.width * tex.height * 4;
  if (tex.compressType === 0 && tex.pixelFormat === 28 && tex.data.length >= need) {
    return tex.data.subarray(0, need);
  }
  const kind = resolveTextureKind(tex.compressType, tex.pixelFormat);
  if (!kind.startsWith('dxt')) return null;
  const out = new Uint8Array(tex.width * tex.height * 4);
  try {
    DXTTextureDecode.decode(out, tex.width, tex.height, tex.data, dxtPixelFormatOf(kind as 'dxt1'));
  } catch {
    return null;
  }
  flipRowsInPlace(out, tex.width, tex.height);
  return out;
}

/** 就地按行翻转（把 DXT 解码器翻过的行序翻回来，与原始 RGBA 对齐） */
function flipRowsInPlace(rgba: Uint8Array, width: number, height: number): void {
  const rowBytes = width * 4;
  if (rowBytes <= 0 || height < 2) return;
  const tmp = new Uint8Array(rowBytes);
  for (let y = 0; y < height >> 1; y++) {
    const top = y * rowBytes;
    const bottom = (height - 1 - y) * rowBytes;
    tmp.set(rgba.subarray(top, top + rowBytes));
    rgba.copyWithin(top, bottom, bottom + rowBytes);
    rgba.set(tmp, bottom);
  }
}

/** 面积平均缩小到 dw×dh（最近邻会在比较时引入大量假误差，必须用面积平均） */
export function boxDownsample(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number
): Uint8Array {
  // 源尺寸也要验：负数 / NaN 会让采样下标算成负数 / NaN，读出 undefined 累加成
  // NaN，写进 Uint8Array 全变 0 —— 比显式返回空缓冲更难排查
  if (!isSaneImageSize(dw, dh) || !isSaneImageSize(sw, sh)) {
    // 目标尺寸异常：返回空缓冲而不是抛错（调用方按下标读，全 0 等价于「没有像素」）
    return new Uint8Array(0);
  }
  const out = new Uint8Array(dw * dh * 4);
  for (let ty = 0; ty < dh; ty++) {
    const y0 = (ty * sh) / dh;
    const y1 = ((ty + 1) * sh) / dh;
    for (let tx = 0; tx < dw; tx++) {
      const x0 = (tx * sw) / dw;
      const x1 = ((tx + 1) * sw) / dw;
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = Math.floor(y0); y < Math.ceil(y1); y++) {
        for (let x = Math.floor(x0); x < Math.ceil(x1); x++) {
          const cx = Math.min(sw - 1, x);
          const cy = Math.min(sh - 1, y);
          const o = (cy * sw + cx) * 4;
          r += src[o]!;
          g += src[o + 1]!;
          b += src[o + 2]!;
          a += src[o + 3]!;
          n++;
        }
      }
      const o = (ty * dw + tx) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = a / n;
    }
  }
  return out;
}

/** 校验两张图集的长宽比与两轴等比整数倍关系（供有基准 / 无基准两条路径共用） */
function checkAtlasGeometry(
  loW: number,
  loH: number,
  hiW: number,
  hiH: number,
  maxAspect: number
): { aspectDelta: number; scale: number; failReason: 'aspect' | 'scale' | null } {
  const aspectDelta = Math.abs(hiW / hiH / (loW / loH) - 1);
  const scale = hiW / loW;
  const scaleY = hiH / loH;
  if (!Number.isFinite(aspectDelta) || aspectDelta > maxAspect) return { aspectDelta, scale, failReason: 'aspect' };
  const n = Math.round(scale);
  if (Math.abs(scale - scaleY) > 1e-6 || n < 1 || Math.abs(scale - n) > 1e-6) {
    return { aspectDelta, scale, failReason: 'scale' };
  }
  return { aspectDelta, scale, failReason: null };
}

/**
 * 判断 `hi` 是否可以顶替 `lo`。
 *
 * @param lo 块内嵌的缩略图（`subTexInfos` 的坐标就是按它算的）
 * @param hi `.texblock` 里解析出来的高清图
 */
export function evaluateAtlasUpgrade(
  lo: AtlasPixels,
  hi: AtlasPixels,
  opts: { maxAspectDelta?: number; maxMeanError?: number } = {}
): UpgradeVerdict {
  const maxAspect = opts.maxAspectDelta ?? DEFAULT_MAX_ASPECT_DELTA;
  const maxErr = opts.maxMeanError ?? DEFAULT_MAX_MEAN_ERROR;
  const geom = checkAtlasGeometry(lo.width, lo.height, hi.width, hi.height, maxAspect);
  const fail = (reason: UpgradeVerdict['reason']): UpgradeVerdict => ({
    ok: false,
    reason,
    aspectDelta: geom.aspectDelta,
    scale: geom.scale,
    meanAbsError: NaN,
  });

  if (geom.failReason === 'aspect') return fail('aspect');
  // 高清版必须真的更大，否则换了没意义
  if (hi.width * hi.height <= lo.width * lo.height) return fail('content');
  // ★ 必须整数等比：subTexInfos 像素坐标按单一 rectScale 换算，非整数倍会导致平铺漂移
  if (geom.failReason === 'scale' || !Number.isInteger(geom.scale)) return fail('scale');

  const loPx = decodeRgba(lo);
  const hiPx = decodeRgba(hi);
  if (!loPx || !hiPx) return fail('undecodable');

  const down = boxDownsample(hiPx, hi.width, hi.height, lo.width, lo.height);
  let err = 0;
  let n = 0;
  for (let i = 0; i < lo.width * lo.height; i++) {
    // 只比不透明区域：透明填充的色值没有意义
    if (loPx[i * 4 + 3]! < 8) continue;
    for (let c = 0; c < 3; c++) err += Math.abs(loPx[i * 4 + c]! - down[i * 4 + c]!);
    n += 3;
  }
  if (n === 0) return fail('empty');

  const meanAbsError = err / n;
  return {
    ok: meanAbsError <= maxErr,
    reason: meanAbsError <= maxErr ? 'ok' : 'content',
    aspectDelta: geom.aspectDelta,
    scale: geom.scale,
    meanAbsError,
  };
}

/**
 * **没有缩略图基准**时（子瓦片：`texturePackage` 里 `data = null`）判断外拉的
 * `.texblock` 图集能不能直接替换元信息里的那份：要求长宽比吻合且两轴为同一整数倍。
 */
export function canAdoptAtlasWithoutBaseline(
  atlasW: number,
  atlasH: number,
  imgW: number,
  imgH: number,
  maxAspectDelta: number = DEFAULT_MAX_ASPECT_DELTA
): boolean {
  if (![atlasW, atlasH, imgW, imgH].every((v) => Number.isFinite(v) && v > 0)) return false;
  return checkAtlasGeometry(atlasW, atlasH, imgW, imgH, maxAspectDelta).failReason === null;
}

/**
 * 从一个 `.texblock` 文件解析出的记录里挑出「哪张才是这张图集」。
 *
 * 一个文件可能装多条记录（`Tile_6_000000.texblock` 实测 16 条）。旧实现盲取
 * `recs[0]`，于是经常拿到**另一张图集**：元信息声明 1536x1024，实际选中的是
 * 384x256 那张 —— `rectScale` 变成 0.25，整块瓦片的 rect 一起缩到角落，贴图串位。
 *
 * 优先按名字匹配（大小写与扩展名都不敏感），匹配不上才退回第一条，保持旧行为兜底。
 */
export function pickAtlasCandidate<T extends { id: string }>(
  recs: readonly T[] | undefined | null,
  name: string,
  /**
   * 名字匹配不上时是否退回第一条。
   *
   * 调用方常常要「先按请求名找、再按图集 id 找、最后才退回第一条」——
   * 如果这里恒兜底 `recs[0]`，第二次调用永远拿不到「没找到」这个信息，
   * 整个 fallback 链就是个死分支（拿到的一直是第一条，而不是 id 对应的那张）。
   */
  fallbackToFirst = true
): T | null {
  if (!recs || !recs.length) return null;
  const norm = (s: string) => s.toLowerCase().replace(/\.texblock$/i, '');
  const want = norm(name);
  const hit = recs.find((r) => norm(r.id) === want);
  if (hit) return hit;
  return fallbackToFirst ? (recs[0] ?? null) : null;
}
