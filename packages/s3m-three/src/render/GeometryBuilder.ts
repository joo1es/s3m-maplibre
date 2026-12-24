/**
 * S3M 解析结果 → three.js 可渲染对象
 *
 * 职责边界：这里只做「数据 → BufferGeometry / Material」的搬运，
 * 不处理坐标系、不处理 LOD、不处理样式切换 —— 那些属于 S3MLayer。
 *
 * 三条约定，下游都依赖它：
 *   1. 几何一定有 `aBatchId`（单体编号）和 `aColor`（顶点色），没有就补零/补白，
 *      否则着色器里的 attribute 绑定会缺槽位。
 *   2. 每个 Mesh 独享一个材质实例，但 uniform 对象是全局共享的，
 *      所以既能逐单体高亮，又能一次改样式全场景生效。
 *   3. `userData` 上挂 `skeletonName / geoRef / tileRef`，供拾取后反查单体属性。
 */
import * as THREE from 'three';
import { createTexture } from './TextureFactory.js';
import type { TextureCreateOptions } from './TextureFactory.js';
import { createSharedUniforms, createStyledMaterial } from './StyleMaterial.js';
import { isTransparentMaterial, minVertexAlpha } from './materialAlpha.js';
import { markSharedMaterial } from './viewer/materialHelpers.js';
import type { StyledMaterial } from './StyleMaterial.js';
import { assembleTileGeometry, LINE_PRIMITIVE, POINT_PRIMITIVE } from '../core/TileGeometry.js';
import { bakeMercatorOffsets } from '../core/BakeMercator.js';
import { mercatorFromLngLat } from './GeoAdapter.js';
import type { TileGeometryData, PrimitiveData } from '../core/TileGeometry.js';
import {
  decodeScale,
  decodeRotation,
  decodeScaleF32,
  decodeRotationF32,
} from '../core/GaussianSplat.js';
import {
  createSplatMaterial,
  createQuadGeometry,
  packSplatDataTexture,
  splatRaycast,
  SPLAT_VIEWPORT,
} from './SplatMaterial.js';
import type { WaterEffect } from '../tileset/water.js';
import { SPLAT_SIGMA } from '../core/SplatProjection.js';
import type {
  GeoPackageEntry,
  ParsedTile,
  StyleUniforms,
  VertexPackage,
} from '../core/types.js';

// 组装层下沉 core 后的对外 API 兼容：常量原住本文件
export { LINE_PRIMITIVE, POINT_PRIMITIVE };

/* ------------------------------------------------------------ 高斯泼溅 */

let splatMaterial: THREE.ShaderMaterial | null = null;

/** 泼溅材质全瓦片共享：同一套 program / uniform，不为每块瓦片单独编译 */
function getSplatMaterial(): THREE.ShaderMaterial {
  splatMaterial ??= markSharedMaterial(createSplatMaterial());
  return splatMaterial;
}

/**
 * 每帧同步绘图缓冲尺寸：顶点着色器的最小像素半径 / 抗锯齿低通都要拿它
 * 把 ndc 换算成像素。还没建过泼溅材质时什么都不做（不为了设置而创建）。
 */
export function setSplatViewport(width: number, height: number): void {
  // 画布还没布局 / 被隐藏时宽高是 0，着色器里拿它做分母会产出 Inf/NaN。钳到 1 像素。
  const w = Number.isFinite(width) && width > 0 ? width : 1;
  const h = Number.isFinite(height) && height > 0 ? height : 1;
  SPLAT_VIEWPORT.set(w, h);
  if (splatMaterial) (splatMaterial.uniforms.uViewport!.value as THREE.Vector2).set(w, h);
}

/**
 * 点云包 → 实例化四边形（每个高斯一片）。
 *
 * 返回 `null` 表示这不是泼溅数据（缺 gsScale / gsRotation），调用方退回 `THREE.Points`。
 * 这样「有泼溅参数就画泼溅、没有就当点云」的分流只由数据决定，不靠外部开关。
 */
function buildSplatGeometry(
  prim: PrimitiveData,
  vp: VertexPackage
): {
  geo: THREE.InstancedBufferGeometry;
  sigma: number;
  texture: THREE.DataTexture;
  layout: THREE.Vector3;
} | null {
  const scaleAttr = vp.vertexAttributes.find((a) => a.semantic === 'gsScale');
  const rotAttr = vp.vertexAttributes.find((a) => a.semantic === 'gsRotation');
  const posAttr = prim.attributes.position;
  if (!scaleAttr || !rotAttr || !posAttr) return null;

  // 泼溅参数是逐骨架的，合批不会发生在点云包上；取两者较小值兜住异常数据，
  // 宁可少画几个高斯，也不要读到越界内存
  const count = Math.min(
    vp.verticesCount,
    Math.floor(posAttr.array.length / posAttr.components)
  );
  if (count <= 0) return null;

  // 两种压缩格式的泼溅参数口径不同：MeshOpt 是 u8 log 量化（见 GaussianSplat.ts 头部），
  // Draco 直接给已解码的 f32 真实值。按 dtype 选路径，别把 f32 反量化回 u8 —— 那会平白
  // 多一次精度损失。Draco 侧已把四元数从官方的 (w,x,y,z) 重排成 three 的 (x,y,z,w)。
  const f32 = scaleAttr.dtype === 'f32' && rotAttr.dtype === 'f32';
  const scales = f32
    ? decodeScaleF32(scaleAttr.data, scaleAttr.stride, scaleAttr.offsetInBytes, count)
    : decodeScale(scaleAttr.data, scaleAttr.stride, scaleAttr.offsetInBytes, count);
  const quats = f32
    ? decodeRotationF32(rotAttr.data, rotAttr.stride, rotAttr.offsetInBytes, count)
    : decodeRotation(rotAttr.data, rotAttr.stride, rotAttr.offsetInBytes, count);

  // 代表性半轴：抽样的最长轴中位数（米）。LOD 判据要拿它估「屏幕上高斯有多大」，
  // 见 core/SplatLod.ts。抽样上限 512，解码已经付过代价，这里不再逐点扫。
  const sigma = medianLongAxis(scales, count);

  const geo = createQuadGeometry();
  geo.instanceCount = count;

  // 实例化属性必须是 4 字节对齐的 Float32Array 视图：array 是共享大缓冲的 subarray
  // 且 byteOffset % 4 !== 0 时，部分驱动的 gl.vertexAttribPointer 会直接报错。
  // 拷一份对齐的出来兜底（正常数据不受影响，零拷贝路径照走）
  const alignedF32 = (v: unknown): Float32Array => {
    const a = v as Float32Array;
    return a instanceof Float32Array && a.byteOffset % 4 === 0 ? a : Float32Array.from(a as ArrayLike<number>);
  };
  const centerF32 = alignedF32(posAttr.array);
  const scaleF32 = alignedF32(scales);
  const quatF32 = alignedF32(quats);
  geo.setAttribute('iCenter', new THREE.InstancedBufferAttribute(centerF32, 3));
  geo.setAttribute('iScale', new THREE.InstancedBufferAttribute(scaleF32, 3));
  geo.setAttribute('iQuat', new THREE.InstancedBufferAttribute(quatF32, 4));

  // 颜色优先取 vp 的原始 color 流（u8×4，含 alpha）。
  // prim.attributes.aColor 现在也是 RGBA，但点云这条路径本来就要原始字节
  // （避免多一轮 float 转换），保持原样即可。
  const rgba = new Float32Array(count * 4);
  rgba.fill(1);
  const colorAttr = vp.vertexAttributes.find((a) => a.semantic === 'color');
  if (colorAttr && colorAttr.dtype === 'u8') {
    const comp = colorAttr.components ?? 4;
    // 异常包里 color 流可能比顶点数短：读不到的点保持默认白，不越界。
    // 可用字节数要**先扣掉 offsetInBytes**（流是从数据中部开始的），否则最后一个
    // 顶点的 o = (n-1)*stride + offsetInBytes 会越过 data 末尾读 undefined
    const usable = Math.max(0, colorAttr.data.length - colorAttr.offsetInBytes);
    const n = Math.min(count, Math.floor(usable / colorAttr.stride));
    for (let i = 0; i < n; i++) {
      const o = i * colorAttr.stride + colorAttr.offsetInBytes;
      rgba[i * 4] = colorAttr.data[o]! / 255;
      rgba[i * 4 + 1] = colorAttr.data[o + 1]! / 255;
      rgba[i * 4 + 2] = colorAttr.data[o + 2]! / 255;
      if (comp >= 4) rgba[i * 4 + 3] = colorAttr.data[o + 3]! / 255;
    }
  } else if (prim.attributes.aColor) {
    // 兜底：只有组装后的 RGB（0~1 float），alpha 补 1
    const src = prim.attributes.aColor;
    const comp = src.components ?? 4;
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < Math.min(comp, 4); k++) rgba[i * 4 + k] = src.array[i * comp + k]!;
    }
  }
  geo.setAttribute('iColor', new THREE.InstancedBufferAttribute(rgba, 4));

  // 动态单通道排序下标（4B/点，DynamicDrawUsage）：相机旋转重排只更新这一条缓冲，
  // 静态属性一次性打包进 RGBA32F 数据纹理 uSplatTex，消除每帧 56B/点的主线程搬运与 4 路 VBO 重传。
  const orderArr = new Float32Array(count);
  for (let i = 0; i < count; i++) orderArr[i] = i;
  const orderAttr = new THREE.InstancedBufferAttribute(orderArr, 1);
  orderAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('iOrder', orderAttr);
  const packed = packSplatDataTexture(centerF32, scaleF32, quatF32, rgba, count);

  // 真实包围球：拾取要先用它做「射线有没有碰到这一块」的快速排除。
  // createQuadGeometry 里给的是空球（渲染靠 frustumCulled = false，不看它），
  // 留成 Infinity 的话每点一次要把所有瓦片的每个高斯都算一遍。
  //
  // 包围盒和最长轴在同一遍里扫完：10 万点的瓦片，多一遍就是几毫秒。
  const pos = posAttr.array;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let maxAxis = 0;
  for (let i = 0; i < count; i++) {
    const x = pos[i * 3]!;
    const y = pos[i * 3 + 1]!;
    const z = pos[i * 3 + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    const sx = scales[i * 3]!;
    const sy = scales[i * 3 + 1]!;
    const sz = scales[i * 3 + 2]!;
    if (sx > maxAxis) maxAxis = sx;
    if (sy > maxAxis) maxAxis = sy;
    if (sz > maxAxis) maxAxis = sz;
  }
  const box = new THREE.Box3();
  if (count > 0) {
    box.min.set(minX, minY, minZ);
    box.max.set(maxX, maxY, maxZ);
  }
  const sphere = new THREE.Sphere(new THREE.Vector3(), 0);
  if (!box.isEmpty()) box.getBoundingSphere(sphere);
  sphere.radius += SPLAT_SIGMA * maxAxis;
  geo.boundingSphere = sphere;

  return { geo, sigma, texture: packed.texture, layout: packed.layout };
}

/**
 * 最长轴的中位长度（米）。抽样上限 512 个，够稳且不拖慢瓦片构建。
 * 全部非正 / 非有限值时返回 0，调用方据此退回通用 LOD 判据。
 */
function medianLongAxis(scales: Float32Array, count: number): number {
  const step = Math.max(1, Math.floor(count / 512));
  const xs: number[] = [];
  for (let i = 0; i < count; i += step) {
    const m = Math.max(scales[i * 3]!, scales[i * 3 + 1]!, scales[i * 3 + 2]!);
    if (Number.isFinite(m) && m > 0) xs.push(m);
  }
  if (!xs.length) return 0;
  xs.sort((a, b) => a - b);
  return xs[xs.length >> 1]!;
}


/* ------------------------------------------------------------------ 图集 UV */

/**
 * S3MBLOCK 图集的 UV 一律用几何自带的 uv0 原值，这里不再做任何重算。
 *
 * 走过三轮弯路才定下来（每一条都不要再试）：
 *   1. 「按世界尺度 fract」—— uv0 是建模工具留下的逐岛坐标，不是世界投影，
 *      全局跨度 279 只是所有岛拼起来的包围盒，拿它除以瓦片尺寸算出的
 *      「1 个 uv 周期 = 1.65 m」是错的；
 *   2. 「按 binding 分组、逐面 0..1」—— 等于把作者排好的映射丢掉，
 *      一面墙强行铺一整张精灵，长墙被横向拉糊；
 *   3. 「按 uv 跨度 ÷ 精灵像素取整重复」—— 同上，而且依赖精灵像素尺寸这个
 *      与几何无关的量。
 *
 * 官方引擎的做法（iClient3D 12.1.1，VS 里 getUVMatrixForBatch / FS 里
 * czm_getTexColorForS3M）就是：fract(uv0) 直接乘子区域尺寸再平移到子区域，
 * 一个 uv 周期 = 一张精灵，作者在 uv0 里已经把重复次数写死了。
 * 唯一需要额外处理的是子区域右 1/3 那条内联 mip 链，见 StyleMaterial.s3mAtlasSample。
 */


/**
 * 点云共享材质：顶点色直接上屏，不受光照影响。
 * 固定像素尺寸（sizeAttenuation: false），远近点大小一致，高空浏览时不会缩成一团。
 */
let pointCloudMaterial: THREE.PointsMaterial | null = null;
function getPointCloudMaterial(): THREE.PointsMaterial {
  if (!pointCloudMaterial) {
    pointCloudMaterial = markSharedMaterial(
      new THREE.PointsMaterial({
        size: 2,
        sizeAttenuation: false,
        vertexColors: true,
      })
    );
  }
  return pointCloudMaterial;
}

/* ------------------------------------------------------------------ 顶点流 */

/** 顶点流解交错 / 法线 / 合批已下沉 core/TileGeometry.ts（Worker / 主线程共用） */

/** SuperMap 内置水面（`103.water`）的基色：偏深的青蓝，配合低粗糙度出一点天光反射 */
const WATER_COLOR = new THREE.Color(0x1d4e63);

/**
 * 棱线 / 高斯点云的绘制顺序基准。
 *
 * 三角面网格的 renderOrder 被钉成「文件里的材质序号」（见 materialIndexOf），
 * 是个从 0 开始的小整数；这两个覆盖层必须排在所有材质之后，
 * 否则会被某块瓦片的材质序号插到前面去。
 */
const EDGE_LINES_RENDER_ORDER = 1000;
const POINT_SPLAT_RENDER_ORDER = 1001;
/** 材质序号的上限，留出覆盖层的空间 */
const MAX_MATERIAL_RENDER_ORDER = 999;

/* ------------------------------------------------------------------ 材质描述 */

interface RawMaterialUnit {
  name?: string;
  id?: string;
  textureunitstate?: RawMaterialUnit;
  texmodmatrix?: number[];
  matrix?: number[];
  addressmode?: { u?: number; v?: number; w?: number };
}

interface RawMaterialDef {
  name?: string;
  id?: string;
  diffuse?: { r?: number; g?: number; b?: number; a?: number };
  shininess?: number;
  alphaMode?: string;
  alphaCutoff?: number;
  cullMode?: string;
  transparentsorting?: boolean;
  textureStates?: RawMaterialUnit[];
  textureunitstates?: RawMaterialUnit[];
}

type RawMaterialEntry = RawMaterialDef & { material?: RawMaterialDef };

/** 3.x 是 `{materials:[...]}`，1.x/2.x 是 `{material:[...]}`，桌面导出偶尔直接给数组 */
function resolveMaterialList(doc: unknown): RawMaterialEntry[] {
  if (!doc) return [];
  if (Array.isArray(doc)) return doc as RawMaterialEntry[];
  const o = doc as { materials?: unknown; material?: unknown };
  const list = o.materials ?? o.material;
  return Array.isArray(list) ? (list as RawMaterialEntry[]) : [];
}

function unwrapMaterial(entry: RawMaterialEntry | undefined): RawMaterialDef | undefined {
  return entry?.material ?? entry;
}

function materialName(m: RawMaterialDef | RawMaterialUnit | undefined): string | undefined {
  return m?.name ?? m?.id;
}

function materialUnits(m: RawMaterialDef | undefined): RawMaterialUnit[] {
  const raw = m?.textureStates ?? m?.textureunitstates ?? [];
  return raw.map((u) => u?.textureunitstate ?? u).filter((u): u is RawMaterialUnit => !!u);
}

/** 判断 4x4 矩阵是否为标准单位矩阵 */
function isIdentityMatrix4(m: number[]): boolean {
  return m.length === 16 && m.every((v, i) => v === (i % 5 === 0 ? 1 : 0));
}

/** cullMode：1.x 用 none/clockwise/backward，3.x 用 CULL_NONE / CULL_BACK / CULL_FRONT */
function resolveSide(m: RawMaterialDef | undefined): THREE.Side {
  const cull = String(m?.cullMode ?? '').toUpperCase();
  if (cull === 'CULL_BACK' || cull === 'BACKWARD') return THREE.FrontSide;
  if (cull === 'CULL_FRONT') return THREE.BackSide;
  return THREE.DoubleSide;
}

/* ------------------------------------------------------------------ 入口 */

export interface TileBuildStats {
  meshes: number;
  vertices: number;
  triangles: number;
  textures: number;
  instanced: number;
  /** 数据自带的棱线包（primitiveType 13）数量 */
  edgeLines: number;
  /** 合批前原有独立网格数 */
  originalMeshes?: number;
  /**
   * 该瓦片高斯的最长轴中位长度（米）。只有泼溅瓦片才有值，LOD 判据用它估
   * 「屏幕上一个高斯多大」，见 core/SplatLod.ts。
   */
  splatSigma?: number;
  /** 该瓦片的高斯实例数。泼溅瓦片才有值，LOD 判据用它算屏幕覆盖率 */
  splatCount?: number;
  /** 被跳过的东西，加载完可以直接在控制台看 */
  memory?: number;
  skipped: string[];
}

export interface BuildTileOptions {
  /** 全局共享 uniform；不传则本次构建自建一份（不推荐，样式将无法全局联动） */
  uniforms?: StyleUniforms;
  /**
   * 主线程切片器（见 `tileset/slicing.ts`）。传了就每构建若干图元 / 每张纹理前
   * 问一次预算，超了 `await` 让出一轮事件循环。
   *
   * 为什么在这里切：一块大瓦片的几何组装 + 建纹理实测能占住主线程几百毫秒到 1.8 秒，
   * 期间输入事件排不上队。切片不改总时长，只保证加载全程页面可交互。
   */
  slicer?: { breathe(): Promise<void> };
  textureCache?: Map<string, THREE.Texture>;
  /** 是否显示数据自带的棱线包 */
  edges?: boolean;
  edgeColor?: THREE.ColorRepresentation;
  /**
   * 是否开启瓦片内同材质网格合批（默认 true）。
   * 对倾斜摄影、大网格切片瓦片可减少 90%+ DrawCall，显著提高渲染帧率。
   */
  batching?: boolean;
  /**
   * 是否剔除同单体共面重复三角形（默认 true）。
   *
   * 见 `AssembleOptions.dedupeCoincident`。只在主线程现场组装时生效——
   * 走 Worker 的路径在 Worker 里已经按默认值组装完了。
   */
  dedupeCoincident?: boolean;
  /**
   * Worker 侧已完成的纯数据几何组装（经典 .s3mb 路径由解析 Worker 顺带产出）。
   * 缺省时在主线程现场组装（core/TileGeometry 的同一份实现），两条路径产物一致。
   */
  assembled?: TileGeometryData;
  /**
   * 给三角面材质加 polygonOffset（深度偏移）。
   *
   * 用途：跨单体完全共面的重复面（如 `3D-BIMbuilding-2` 的 5136）深度值落在
   * 深度缓冲分辨率边缘时出斜向摩尔纹；给其中一方一个小偏移（负值 = 拉向相机）
   * 让每个像素稳定选边。这是**整个 mesh 粒度**的开关——该材质所有面都会偏移，
   * 偏移量随斜率/距离缩放，量级在微米级，正常相邻面不受影响。
   */
  polygonOffset?: { factor: number; units: number };
  /**
   * 光照模型档位，透传给 `createStyledMaterial`。
   *
   * 不传 = 读模块级默认（`getMaterialQuality()`），与旧行为一致。
   * 由 `S3MTileset` 从图层 / 数据集一路带下来，所以同页多个图层可以各用各的。
   */
  materialQuality?: 'pbr' | 'lambert';
  /**
   * 颜色管线，透传给 `createStyledMaterial`。不传 = 读模块级默认。
   * 由 `S3MTileset` 从图层的渲染 profile 带下来。
   */
  colorPipeline?: 'linear' | 'direct';
  /**
   * 纹理创建参数（sRGB 解码 / 尺寸上限 / 各向异性上限），透传给 `createTexture`。
   * 不传 = 各自读模块级默认。同样由图层的渲染 profile 带下来。
   */
  textureOptions?: TextureCreateOptions;
  /**
   * 是否烘焙精确 Web 墨卡托偏移属性（消除全球尺度下的视差游动）。
   * 透传给 assembleTileGeometry 和 createStyledMaterial。
   */
  bakeMercator?: boolean;
  /** 瓦片锚点（经纬度），烘焙墨卡托时使用 */
  tileAnchor?: { lon: number; lat: number; height?: number };
  /** 瓦片中心偏移（ENU 米），烘焙墨卡托时使用 */
  tileCenter?: { x: number; y: number; z?: number };
  /**
   * 数据集级水面特效参数（数据集 config 的 `*.water` 附件，见 `tileset/water.ts`）。
   *
   * 只影响 `103.water` 这类**没有贴图**的内置水面：基色 / 亮度 / 不透明度改用配置值。
   * 不传 = 用内置常量色（旧行为）。有贴图的水面不受影响（贴图本身已经是「真实参数」）。
   */
  water?: WaterEffect | null;
  /** 内部钩子：异步切片构建期间预占共享纹理引用，防 `breathe()` 间隙被预算淘汰误 dispose */
  pinTexture?: (tex: THREE.Texture) => void;
  /** 内部钩子：释放预占纹理引用（异常取消或登记完成后调用） */
  unpinTexture?: (tex: THREE.Texture) => void;
  /** 内部钩子：高分图集替换同 key 旧纹理时通知宿主追踪旧实例，避免永久泄漏 */
  onTextureReplaced?: (key: string, prev: THREE.Texture) => void;
}

export interface BuildTileResult {
  group: THREE.Group;
  stats: TileBuildStats;
  objects: THREE.Object3D[];
  textureKeys?: string[];
  /** 本次构建实际绑定到的共享纹理实例集合，供 TileBudget 做对象级引用计数 */
  textures?: THREE.Texture[];
}

/**
 * 为材质挂接克隆纹理（texmodmatrix / addressmode）的释放监听。
 * 监听器读取 `mat.userData.s3mOwnedTextures`：运行时重建材质（`StyleController.rebuildStyledMaterials`）
 * 可在 `old.dispose()` 前把数组所有权移交给新材质，避免销毁新材质仍在使用的纹理。
 */
export function attachOwnedTextures(mat: THREE.Material, clones: THREE.Texture[]): void {
  if (!clones.length) return;
  (mat.userData as { s3mOwnedTextures?: THREE.Texture[] }).s3mOwnedTextures = clones;
  mat.addEventListener('dispose', () => {
    const owned = (mat.userData as { s3mOwnedTextures?: THREE.Texture[] }).s3mOwnedTextures;
    if (!owned?.length) return;
    (mat.userData as { s3mOwnedTextures?: THREE.Texture[] }).s3mOwnedTextures = undefined;
    for (const t of owned) t.dispose();
  });
}

export async function buildTileObjects(
  tile: ParsedTile,
  options: BuildTileOptions = {}
): Promise<BuildTileResult> {
  const uniforms = options.uniforms ?? createSharedUniforms();
  const textureByCode = options.textureCache ?? new Map<string, THREE.Texture>();
  const group = new THREE.Group();
  const objects: THREE.Object3D[] = [];
  const usedTextureKeySet = new Set<string>();
  const pinnedTextures = new Set<THREE.Texture>();
  const pinOnce = (tex: THREE.Texture): void => {
    if (pinnedTextures.has(tex)) return;
    pinnedTextures.add(tex);
    options.pinTexture?.(tex);
  };
  const stats: TileBuildStats = {
    meshes: 0,
    vertices: 0,
    triangles: 0,
    textures: 0,
    instanced: 0,
    edgeLines: 0,
    skipped: [],
  };

  // 棱线包共用一份材质，颜色随 style.edgeColor 走
  const edgeLineMaterial = new THREE.LineBasicMaterial({
    color: new THREE.Color(options.edgeColor ?? '#1f2937'),
    transparent: true,
    opacity: 0.75,
    depthWrite: false,
  });
  group.userData.hasNativeEdges = false;

  // 1) 纹理
  //
  // 缓存 key 不能只用 atlas id：拼图（AtlasPack）是**逐块**做的，同一个 id 在 LOD 兄弟块里
  // 参与的拼图集合可能不同、落位也不同。只按 id 复用会把别块的排布拿过来，
  // 而 aAtlasRect 是本块的 —— 整块贴错图。
  //
  // ★ 同张拼图的 N 个成员共享同一份 packKey 与像素缓冲，缓存 key 必须按 `pack#${packKey}`
  //   去重，不能在前面拼 `${code}#` —— 否则 28 成员拼图会被当成 28 张独立纹理重复拷贝
  //   和重复上传 GPU（Bridge@CBD 实测单张 58.8 MB × 28 = 1.65 GB 显存 + 1.65 GB 堆）。
  const texKeyOf = (code: string): string => {
    const t = (tile.textures as Record<string, { packKey?: string }> | undefined)?.[code];
    return t?.packKey ? `pack#${t.packKey}` : code;
  };

  try {
  for (const [code, tex] of Object.entries(tile.textures ?? {})) {
    // 同一个图集 id 会被很多瓦片共用：先到的那块可能只拿到内嵌缩略图（120x184），
    // 后面的块换成了高清版（240x304）。只按 id 判「缓存已有」会让高清永远进不来，
    // 满屏都是马赛克。所以尺寸变大时必须重解码并覆盖。
    const key = texKeyOf(code);
    const prev = textureByCode.get(key);
    if (prev) {
      const img = prev.image as { width?: number; height?: number } | undefined;
      const prevPixels = (img?.width ?? 0) * (img?.height ?? 0);
      if (prevPixels >= (tex.width ?? 0) * (tex.height ?? 0)) {
        usedTextureKeySet.add(key);
        pinOnce(prev);
        continue;
      }
      // 高分替换：旧的那张必须释放，否则每次先低清后高清的瓦片都漏一整张图集
      // （Bridge@CBD 实测 58.8 MB/张）。独占缓存直接释放；共享缓存通知 TileBudget 按实例计数回收。
      if (!options.textureCache) prev.dispose();
      else options.onTextureReplaced?.(key, prev);
      textureByCode.delete(key);
    }
    // 建纹理是这条链上最贵的一步之一（解码 + 格式转换 + 尺寸检查）
    await options.slicer?.breathe();
    const { texture, decoded } = await createTexture(tex, options.textureOptions);
    if (texture) {
      const raced = textureByCode.get(key);
      if (raced && raced !== texture) {
        if (!options.textureCache) raced.dispose();
        else options.onTextureReplaced?.(key, raced);
      }
      textureByCode.set(key, texture);
      usedTextureKeySet.add(key);
      pinOnce(texture);
      stats.textures++;
    } else {
      stats.skipped.push(`texture ${code} → ${decoded}`);
    }
  }

  // 2) 材质描述表
  //
  // 注意：这里**不做**材质池化。单体状态（隐藏 / 改色 / 抬高 / 选中）是按 mesh 写在
  // 材质自己的 uniform 上的（uBatchTex / uSelBatch），一旦多个 mesh 共用同一个材质实例，
  // 就是「81 个 mesh 抢一份 uniform，最后写的赢」——白模瓦片里按单体操作会大面积失效。
  // 材质对象本身很轻（program 由 customProgramCacheKey 复用），一栋一个不心疼。
  const materialList = resolveMaterialList(tile.materials);
  const materialByCode = new Map<string, { def: RawMaterialDef; index: number }>();
  for (let i = 0; i < materialList.length; i++) {
    const def = unwrapMaterial(materialList[i]);
    const name = materialName(def);
    if (name !== undefined && def && !materialByCode.has(name)) {
      materialByCode.set(name, { def, index: i });
    }
  }
  const tilePivot = options.tileCenter
    ? new THREE.Vector3(options.tileCenter.x, options.tileCenter.y, options.tileCenter.z)
    : undefined;
  let tileInvScale: THREE.Vector3 | undefined;
  if (options.tileAnchor) {
    const tileMerc = mercatorFromLngLat(options.tileAnchor.lon, options.tileAnchor.lat, options.tileAnchor.height);
    const sEast = tileMerc.meterInMercatorEast ?? tileMerc.meterInMercator;
    const sNorth = tileMerc.meterInMercatorNorth ?? tileMerc.meterInMercator;
    tileInvScale = new THREE.Vector3(1 / sEast, 1 / sNorth, 1 / (tileMerc.meterInMercatorUp ?? sEast));
  }

  /** 材质在文件里的序号（不透明共面按文件材质顺序定序，避免材质重建导致顺序翻转） */
  const materialIndexOf = (code?: string): number => (code !== undefined ? (materialByCode.get(code)?.index ?? -1) : -1);

  const makeMaterial = (
    code?: string,
    hasAtlasRect = false,
    hasTexCoordZ = false,
    vertexAlphaMin = 1,
    hasMercator = false
  ): StyledMaterial => {
    // 本材质独占的 clone 纹理（texmodmatrix / addressmode 用）。three 不会自动
    // 释放 material.map 指向的纹理，必须挂 dispose 监听器自己回收。
    const ownedClones: THREE.Texture[] = [];
    const m = code !== undefined ? materialByCode.get(code)?.def : undefined;
    const units = materialUnits(m);
    const unit0 = units[0];
    let map = unit0 ? (textureByCode.get(texKeyOf(materialName(unit0) ?? unit0.id ?? '')) ?? null) : null;
    // S3MBLOCK 的烘焙图（unit1 / BakeTex）是光照烘焙，官方与 base 相乘；缺它建筑就是一片平白
    const unit1 = units[1];
    const noBake = (globalThis as { __S3M_NO_BAKE?: boolean }).__S3M_NO_BAKE === true;
    const secMap =
      hasAtlasRect && unit1 && !noBake
        ? (textureByCode.get(texKeyOf(materialName(unit1) ?? unit1.id ?? '')) ?? null)
        : null;

    // 检查并应用 texmodmatrix 纹理变换矩阵
    const texMod = unit0?.texmodmatrix ?? unit0?.matrix;
    if (map && Array.isArray(texMod) && texMod.length === 16 && !isIdentityMatrix4(texMod)) {
      map = map.clone();
      ownedClones.push(map);
      map.matrixAutoUpdate = false;
      // S3M texmodmatrix 为 4x4 列主序矩阵 [m0..m15]，对应 2D 仿射变换:
      // u' = m[0]*u + m[4]*v + m[12]
      // v' = m[1]*u + m[5]*v + m[13]
      // Three.js Matrix3.set 按行主序接收参数
      map.matrix.set(
        texMod[0], texMod[4], texMod[12],
        texMod[1], texMod[5], texMod[13],
        0,         0,         1
      );
    }

    // 纹理寻址模式（addressmode）
    if (map && unit0?.addressmode) {
      const u = unit0.addressmode.u;
      const v = unit0.addressmode.v;
      if (u !== undefined || v !== undefined) {
        if (map.matrixAutoUpdate) {
          map = map.clone();
          ownedClones.push(map);
        }
        if (u !== undefined) map.wrapS = u === 0 ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
        if (v !== undefined) map.wrapT = v === 0 ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
      }
    }

    const diffuse = m?.diffuse ?? { r: 1, g: 1, b: 1, a: 1 };
    // SuperMap 的内置水面：纹理单元 id 是 `103.water`，块里**根本没有像素**
    // （实测 Waters 的 s3mb 只有 1081 字节，textures = 0，材质 diffuse 还是纯白）。
    // 以前当白色漫反射渲染，整片湖就是一块白板。这里按内置水面材质上色。
    const isWater = [unit0, unit1].some((u) => /\.water$/i.test(String(materialName(u) ?? u?.id ?? '')));
    // 数据集级水面参数（config 的 `*.water` 附件，见 tileset/water.ts）优先于内置常量色：
    // 常量色是「不知道真实参数时的兜底」，有一份写了基色 / 亮度 / alpha 的配置就没理由不用。
    const water = isWater && !map ? (options.water ?? null) : null;
    const waterColor = water
      ? // 与 diffuse 同口径：S3M 的颜色就是工作色彩空间里的值，不走 sRGB 解码
        new THREE.Color(water.waterColour[0], water.waterColour[1], water.waterColour[2]).multiplyScalar(
          water.waterBrightness
        )
      : WATER_COLOR.clone();
    // 官方 shader 最后一步是 `resultColor.a = waterColour.a`，配合 src_alpha 混合：
    // alpha = 1 时水面就是不透明的（客户端同样如此），这里忠实照搬。
    const waterOpacity = water ? Math.min(1, Math.max(0, water.waterColour[3])) : 0.86;
    // 官方 isTransparent = (alphaMode === MASK || BLEND)，MASK 我们交给 alphaTest；
    // 另外顶点色 alpha < 1 也必须走混合（SMID 4421 就是这种）。见 render/materialAlpha.ts
    const transparent = isTransparentMaterial({
      alphaMode: m?.alphaMode,
      diffuseAlpha: diffuse.a ?? 1,
      transparentSorting: m?.transparentsorting === true,
      vertexAlphaMin,
      // 配置里 alpha >= 0.999 时水面就是不透明的：直接传 false，防止进 TileRegistry 后被 restoreBaseBlendState 踩回透明
      isWaterWithoutMap: isWater && !map && waterOpacity < 0.999,
    });

    // S3M 的 shininess 是旧式 0~128 高光指数，粗略映射到粗糙度
    const roughness =
      typeof m?.shininess === 'number' && m.shininess > 0 ? Math.max(0.15, 1 - m.shininess / 128) : 0.95;

    // 镂空图集（S3MBLOCK）：建筑照片是异形 alpha 抠图，轮廓顶点会采到 alpha=0 的像素，
    // 不丢弃的话就是成片的黑面。cutoff 取材质自带的 alphaCutoff（实测 0.01）。
    // rect 是图集里的原始子区域（含右 1/3 的内联 mip 列），不做任何裁切，
    // 这里保留 alphaTest 只为挡掉轮廓外的零星像素，不会再出现整面墙被抠空。
    const alphaTest = (map as THREE.Texture | null)?.userData?.s3mHasAlpha
      ? Math.max((m?.alphaCutoff as number) ?? 0, 0.01)
      : 0;

    const mat = createStyledMaterial({
      uniforms,
      map,
      color: isWater && !map ? waterColor : new THREE.Color(diffuse.r ?? 1, diffuse.g ?? 1, diffuse.b ?? 1),
      side: resolveSide(m),
      transparent,
      opacity: isWater && !map ? waterOpacity : (diffuse.a ?? 1),
      roughness: isWater && !map ? 0.12 : roughness,
      alphaTest,
      atlas: hasAtlasRect && !!map,
      texCoordZ: hasTexCoordZ && !!map,
      secMap,
      materialQuality: options.materialQuality,
      colorPipeline: options.colorPipeline,
      bakeMercator: hasMercator || options.bakeMercator,
      tilePivot,
      invTileScale: tileInvScale,
    });
    if (isWater && !map && options.water) {
      // 给自定义扩展留的钩子：用户想自己写水面 shader 时，靠这个标记找水面网格
      mat.userData.s3mWater = true;
      // 配置里 alpha = 1 时水面就是不透明的（官方 `resultColor.a = waterColour.a`）。
      // 透明队列会关掉 depthWrite，水面后面的东西就会画到水面上来 —— 不透明水面必须写深度。
      if ((options.water.waterColour[3] ?? 1) >= 0.999) {
        mat.transparent = false;
        mat.depthWrite = true;
      }
    }
    // 用户配置的深度偏移（共面摩尔纹 / 重合面归属的人工定序，见 BuildTileOptions 注释）
    if (options.polygonOffset) {
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = options.polygonOffset.factor;
      mat.polygonOffsetUnits = options.polygonOffset.units;
    }
    if (ownedClones.length > 0) {
      attachOwnedTextures(mat, ownedClones);
    }
    return mat;
  };

  // 3) 纯数据几何组装：Worker 解析时已顺带产出就直接用，否则主线程现场组装
  //    （core/TileGeometry 的同一份实现，两条路径产物一致）
  if (options.assembled && options.bakeMercator && options.tileAnchor) {
    for (const prim of options.assembled.primitives) {
      if (!prim.attributes.aMercatorOffset && prim.attributes.position) {
        const stride = prim.attributes.position.components ?? 3;
        const rawPos = prim.attributes.position.array;
        const m = prim.matrix;
        const isId =
          !m ||
          (m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 0 &&
            m[4] === 0 && m[5] === 1 && m[6] === 0 && m[7] === 0 &&
            m[8] === 0 && m[9] === 0 && m[10] === 1 && m[11] === 0 &&
            m[12] === 0 && m[13] === 0 && m[14] === 0 && m[15] === 1);
        let posForBake: ArrayLike<number> = rawPos;
        let bakeStride = stride;
        if (m && !isId) {
          const transformed = new Float32Array(prim.vertexCount * 3);
          for (let i = 0; i < prim.vertexCount; i++) {
            const x = rawPos[i * stride]!, y = rawPos[i * stride + 1]!, z = rawPos[i * stride + 2]!;
            transformed[i * 3] = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
            transformed[i * 3 + 1] = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
            transformed[i * 3 + 2] = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
          }
          posForBake = transformed;
          bakeStride = 3;
        }
        const sc = prim.bounds?.sphereCenter;
        const center = options.tileCenter ?? (sc ? { x: sc[0], y: sc[1], z: sc[2] } : { x: 0, y: 0, z: 0 });
        const offsets = bakeMercatorOffsets(
          posForBake,
          prim.vertexCount,
          options.tileAnchor,
          center,
          bakeStride
        );
        prim.attributes.aMercatorOffset = {
          array: offsets,
          components: 3,
          normalized: false,
        };
      }
    }
  }
  const assembled =
    options.assembled ??
    assembleTileGeometry(tile, {
      batching: options.batching !== false,
      dedupeCoincident: options.dedupeCoincident,
      bakeMercator: options.bakeMercator,
      tileAnchor: options.tileAnchor,
      tileCenter: options.tileCenter,
    });
  stats.vertices = assembled.stats.vertices;
  stats.edgeLines = assembled.stats.edgeLines;
  stats.instanced = assembled.stats.instanced;
  if (assembled.stats.originalMeshes != null) stats.originalMeshes = assembled.stats.originalMeshes;
  stats.skipped.push(...assembled.stats.skipped);

  const IDENTITY = new THREE.Matrix4();

  const packPrimitive = (prim: PrimitiveData): THREE.BufferGeometry => {
    const geometry = new THREE.BufferGeometry();
    for (const [k, a] of Object.entries(prim.attributes)) {
      if (a) geometry.setAttribute(k, new THREE.BufferAttribute(a.array, a.components, a.normalized));
    }
    if (prim.index) geometry.setIndex(new THREE.BufferAttribute(prim.index, 1));
    else geometry.setDrawRange(0, prim.vertexCount);
    geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(...prim.bounds.boxMin),
      new THREE.Vector3(...prim.bounds.boxMax)
    );
    geometry.boundingSphere = new THREE.Sphere(
      new THREE.Vector3(...prim.bounds.sphereCenter),
      prim.bounds.sphereRadius
    );
    return geometry;
  };

  const attachObject = (
    obj: THREE.Object3D,
    prim: (typeof assembled.primitives)[number],
    geoRef: GeoPackageEntry | null,
    matrix: THREE.Matrix4 | null,
    countMesh = true
  ): void => {
    // 用 decompose 写回 position/quaternion/scale（matrix.copy + matrixAutoUpdate=false 会被 updateMatrixWorld 覆盖）
    if (matrix && !matrix.equals(IDENTITY)) matrix.decompose(obj.position, obj.quaternion, obj.scale);
    obj.userData.skeletonName = prim.skeletonName;
    if (countMesh) {
      obj.userData.geoRef = geoRef;
      obj.userData.tileRef = tile;
      obj.userData.primitiveType = prim.primitiveType;
      stats.meshes++;
    }
    group.add(obj);
    objects.push(obj);
  };

  let _primIndex = 0;
  for (const prim of assembled.primitives) {
    // 每 8 个图元问一次预算：解交错 + 合批是同步重活，切在这里能把一次长冻结摊开
    if ((_primIndex++ & 7) === 0) await options.slicer?.breathe();
    const geometry = packPrimitive(prim);
    const geoRef = tile.geoPackage[prim.geoNames[0]] ?? null;
    const vp = geoRef?.vertexPackage;
    const matrix =
      prim.matrix && prim.matrix.length === 16 ? new THREE.Matrix4().fromArray(prim.matrix) : null;

    // 棱线包（13）：线段，不是三角面。默认隐藏，等 setEdges(true) 再显示
    if (prim.primitiveType === LINE_PRIMITIVE) {
      const lines = new THREE.LineSegments(geometry, edgeLineMaterial);
      lines.visible = options.edges === true;
      lines.renderOrder = EDGE_LINES_RENDER_ORDER;
      lines.raycast = () => {};
      lines.userData.isEdgeLines = true;
      group.userData.hasNativeEdges = true;
      attachObject(lines, prim, geoRef, matrix, false);
      continue;
    }

    // 实体线段 / 折线几何（2=线段，3=折线，如 3D-pipe 管线）：实体几何，默认可见并取材质色
    if (prim.primitiveType === 2 || prim.primitiveType === 3) {
      const m = prim.passNames[0] !== undefined ? materialByCode.get(prim.passNames[0])?.def : undefined;
      const diff = m?.diffuse;
      const lineColor = diff ? new THREE.Color(diff.r ?? 1, diff.g ?? 1, diff.b ?? 1) : new THREE.Color(0xffffff);
      const hasVertColor = !!geometry.getAttribute('aColor') || !!geometry.getAttribute('color');
      if (hasVertColor && !geometry.getAttribute('color')) geometry.setAttribute('color', geometry.getAttribute('aColor')!);
      const lineMaterial = new THREE.LineBasicMaterial({
        color: lineColor,
        vertexColors: hasVertColor,
        transparent: diff?.a !== undefined && diff.a < 1,
        opacity: diff?.a ?? 1,
      });
      const lines = prim.primitiveType === 3 ? new THREE.Line(geometry, lineMaterial) : new THREE.LineSegments(geometry, lineMaterial);
      lines.visible = true;
      attachObject(lines, prim, geoRef, matrix);
      continue;
    }

    // 点云包 / 高斯泼溅：按 THREE.Points 或 InstancedMesh（3DGS）渲染
    if (prim.primitiveType === POINT_PRIMITIVE) {
      const splat = vp ? buildSplatGeometry(prim, vp) : null;
      if (splat) {
        const mat = createSplatMaterial({
          opacityUniform: options.uniforms?.uOpacity,
          splatTexture: splat.texture,
          splatTexLayout: splat.layout,
        });
        // 用 InstancedMesh 设置 instanceCount/_maxInstanceCount；保留 raycast 供精确命中点计算
        const mesh = new THREE.InstancedMesh(splat.geo, mat, splat.geo.instanceCount);
        mesh.raycast = splatRaycast;
        mesh.frustumCulled = false;
        mesh.renderOrder = POINT_SPLAT_RENDER_ORDER;
        if (splat.sigma > 0) stats.splatSigma = Math.max(stats.splatSigma ?? 0, splat.sigma);
        stats.splatCount = (stats.splatCount ?? 0) + splat.geo.instanceCount;
        mesh.userData.isPointCloud = true;
        mesh.userData.isGaussianSplat = true;
        mesh.userData.splatTexture = splat.texture;
        attachObject(mesh, prim, geoRef, matrix);
        continue;
      }
      if (!geometry.getAttribute('color')) geometry.setAttribute('color', geometry.getAttribute('aColor')!);
      const points = new THREE.Points(geometry, getPointCloudMaterial());
      points.userData.isPointCloud = true;
      attachObject(points, prim, geoRef, matrix);
      continue;
    }

    const material = makeMaterial(
      prim.passNames[0],
      !!prim.attributes.aAtlasRect,
      !!prim.attributes.aTexCoordZ,
      minVertexAlpha(prim.attributes.aColor),
      !!prim.attributes.aMercatorOffset
    );

    let object: THREE.Mesh | THREE.InstancedMesh;
    const instanced =
      !!vp &&
      vp.instanceIndex !== -1 &&
      (vp.instanceMode === 16 || vp.instanceMode === 17) &&
      !!vp.instanceBuffer &&
      (vp.instanceCount ?? 0) > 0;

    if (instanced && vp!) {
      if (!geometry.getAttribute('aInstanceBatchId')) {
        const ids = vp!.instanceBatchIds;
        const batchIds =
          ids && ids.length === vp!.instanceCount ? ids.slice() : new Float32Array(vp!.instanceCount).fill(-1);
        geometry.setAttribute('aInstanceBatchId', new THREE.InstancedBufferAttribute(batchIds, 1));
        const index = new Float32Array(vp!.instanceCount);
        for (let i = 0; i < index.length; i++) index[i] = i;
        geometry.setAttribute('aInstanceIndex', new THREE.InstancedBufferAttribute(index, 1));
      }

      const instancedMesh = new THREE.InstancedMesh(geometry, material, vp!.instanceCount);
      instancedMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      const m4 = new THREE.Matrix4();
      const color = new THREE.Color();
      const stride = vp!.instanceMode;
      const f32 = new Float32Array(vp!.instanceBuffer!.buffer, vp!.instanceBuffer!.byteOffset, vp!.instanceCount * stride);
      for (let i = 0; i < vp!.instanceCount; i++) {
        const o = i * stride;
        // S3M 实例矩阵按 3x4 行主序连续存储 12 float（Row3 隐式补齐），后续为 RGBA 颜色
        m4.set(
          f32[o + 0], f32[o + 1], f32[o + 2], f32[o + 3],
          f32[o + 4], f32[o + 5], f32[o + 6], f32[o + 7],
          f32[o + 8], f32[o + 9], f32[o + 10], f32[o + 11],
          0, 0, 0, 1
        );
        instancedMesh.setMatrixAt(i, m4);
        if (stride >= 16) {
          const r = f32[o + 12], g = f32[o + 13], b = f32[o + 14];
          if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
            color.setRGB(r, g, b);
            instancedMesh.setColorAt(i, color);
          }
        }
      }
      instancedMesh.instanceMatrix.needsUpdate = true;
      if (instancedMesh.instanceColor) instancedMesh.instanceColor.needsUpdate = true;
      instancedMesh.frustumCulled = false;
      object = instancedMesh;
    } else {
      object = new THREE.Mesh(geometry, material);
    }

    if ((material as { userData?: { s3mWater?: boolean } })?.userData?.s3mWater) object.userData.s3mWater = true;
    const matIdx = materialIndexOf(prim.passNames[0]);
    if (matIdx >= 0 && !material.transparent) object.renderOrder = Math.min(matIdx, MAX_MATERIAL_RENDER_ORDER);
    if (prim.batchedFrom != null && prim.batchedFrom > 1) {
      object.userData.isBatched = true;
      object.userData.batchedCount = prim.batchedFrom;
      const geoByBatchId = new Map<number, GeoPackageEntry>();
      for (const gname of prim.geoNames) {
        const g = tile.geoPackage[gname];
        if (!g?.pickInfo) continue;
        for (const entry of Object.values(g.pickInfo)) {
          if (typeof entry.batchId === 'number' && entry.batchId >= 0) geoByBatchId.set(entry.batchId, g);
        }
      }
      if (geoByBatchId.size > 0) object.userData.geoByBatchId = geoByBatchId;
    }
    attachObject(object, prim, geoRef, matrix);
    if (prim.primitiveType === 4) stats.triangles += prim.indexCount / 3;
  }

  if (!group.children.length) stats.skipped.push('tile 无可用几何');

  let totalGeoBytes = 0;
  for (const obj of objects) {
    const mesh = obj as THREE.Mesh;
    const geo = mesh.geometry;
    if (geo) {
      if (geo.attributes) {
        for (const attr of Object.values(geo.attributes)) {
          if (attr && attr.array) totalGeoBytes += attr.array.byteLength;
        }
      }
      if (geo.index && geo.index.array) totalGeoBytes += geo.index.array.byteLength;
    }
    if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
      const inst = mesh as THREE.InstancedMesh;
      if (inst.instanceMatrix && inst.instanceMatrix.array) totalGeoBytes += inst.instanceMatrix.array.byteLength;
      if (inst.instanceColor && inst.instanceColor.array) totalGeoBytes += inst.instanceColor.array.byteLength;
    }
  }
  stats.memory = totalGeoBytes;

  // 视锥剔除统一交给 tileset 按宿主 MVP 做，这里把 three 自己那套关掉。
  // 两个原因：① three 算视锥用的是 `projectionMatrix × matrixWorldInverse`，本项目把
  // `projectionMatrix` 换成了完整 MVP、`matrixWorldInverse` 只是相机平移的逆，两者相乘
  // 得到的视锥整体平移了「相机到锚点」的距离（#36 有实测），剔谁纯看运气；
  // ② 包围球也覆盖不住 shader 里的位移（单体平移、泼溅的 iCenter）。
  // 不关的话，两头都在剔，会出现「明明在视野里却整块消失」的随机缺块。
  for (const obj of objects) {
    obj.frustumCulled = false;
    // `frustumCulled` 从此只表示「three 别剔我」，不再兼任「包围球可信」的标记。
    // 拾取粗筛（#29）原本拿它当判据，改读这个显式字段：普通网格可信，实例化 / 泼溅不可信。
    if ((obj as THREE.Mesh).isMesh && !(obj as THREE.InstancedMesh).isInstancedMesh) {
      (obj.userData as Record<string, unknown>).sphereTrusted = true;
    }
  }

  const usedTextureKeys = [...usedTextureKeySet];
  const usedTextures = [...pinnedTextures];
  group.userData.textureKeys = usedTextureKeys;
  return { group, stats, objects, textureKeys: usedTextureKeys, textures: usedTextures };
  } catch (err) {
    for (const t of pinnedTextures) options.unpinTexture?.(t);
    throw err;
  }
}
