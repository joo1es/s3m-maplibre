/**
 * 公共数据类型
 *
 * 这里只放「跨模块共享」的结构定义。模块内部的私有类型各自就近声明。
 */
import type { Color } from 'three';
import type { DegradationKind } from './degradations.js';

/* ------------------------------------------------------------------ 数学 */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface BoundingBox {
  center: Vec3;
  xExtent: Vec3;
  yExtent: Vec3;
  zExtent: Vec3;
}

/* ------------------------------------------------------------------ 几何 */

/**
 * 顶点属性元素的存储类型。
 *
 * `f64` 只出现在解析阶段（S3M 的属性扩展里 type=2 是 double）：WebGL 没有双精度
 * 顶点属性，解交错时统一降成 f32。留着这个成员是为了让「8 字节步长」这条信息不丢 ——
 * 少了它，按 f32 解 8 字节字段会一路读飞。
 */
export type AttrDType = 'f32' | 'f64' | 'u8' | 'u16' | 'u32';

export interface VertexAttribute {
  semantic: string;
  /** 原始字节视图，生命周期绑定底层 buffer */
  data: Uint8Array;
  components: number;
  stride: number;
  offsetInBytes: number;
  /** 非 0 表示实例属性 */
  divisor?: number;
  dtype: AttrDType;
}

export interface IndexPackage {
  indexCount: number;
  /** 0 = UNSIGNED_SHORT，1/3 = UNSIGNED_INT */
  indexType: number;
  useIndex: number;
  /** 4 = TRIANGLES */
  primitiveType: number;
  indices: Uint8Array | null;
  passNames: string[];
}

/** MeshOpt 块解码后的原始流清单（语义名 + 每顶点字节数），来自 parseMeshOptGeometry */
export interface MeshOptInfo {
  vertexCount: number;
  compressOptions: number;
  minVertices: [number, number, number];
  vertScale: number;
  texCoordScale: number[][];
  texCoordOffset: number[][];
  streams: Array<{ semantic: string; bytes: number; stride: number }>;
}

export interface VertexPackage {
  verticesCount: number;
  vertexAttributes: VertexAttribute[];
  /** semantic → 在 vertexAttributes 中的下标 */
  attrLocation: Record<string, number>;
  /**
   * MeshOpt 骨架的原始流清单（诊断用，也是接自定义属性 / 高斯泼溅属性的入口）：
   * 每条流解码后每个顶点占 stride 字节，压缩前的字节数在 bytes 里。
   */
  meshOptInfo?: MeshOptInfo;
  instanceCount: number;
  /** 16 = 只有矩阵，17/29 = 矩阵 + 颜色 */
  instanceMode: number;
  /** -1 表示非实例化 */
  instanceIndex: number;
  instanceBuffer?: Uint8Array;
  /**
   * 实例化几何的逐实例控制位（长度 = instanceCount），-1 表示该实例不属于任何单体。
   * 注意顶点数 ≠ 实例数，所以它不能当逐顶点属性用，构建几何时要做成 InstancedBufferAttribute。
   */
  instanceBatchIds?: Float32Array;
  compressOptions?: number;
  customVertexAttribute?: unknown;
  textureCoordIsW?: boolean;
}

export interface PickSegment {
  vertexOffset: number;
  vertexCount: number;
}

export interface PickEntry {
  /** 顶点区间型单体：控制位（写进 `aBatchId`） */
  batchId?: number;
  segments?: PickSegment[];
  /** 实例化单体：落在哪几个实例上（一个单体可能对应多个实例） */
  instanceIds?: number[];
  /** 实例化单体：控制位（写进 `aInstanceBatchId`），等于 pickInfo 里的枚举序 */
  instanceBatchId?: number;
}

export interface GeoPackageEntry {
  name: string;
  vertexPackage: VertexPackage;
  indexPackages: IndexPackage[];
  /** SMID → batchId + 顶点区间（单体化信息） */
  pickInfo?: Record<number, PickEntry>;
  /**
   * v3 骨架条目末尾自带的 OBB（局部 ENU 系，中心/三个半轴都是 float64）。
   * 多骨架瓦片里每块 geode 的范围各不相同，pageLOD 的包围球只取自其中一块，
   * 要做按块的剔除/贴地就得用它。v2 没有这个字段。
   */
  obb?: BoundingBox;
}

/* ------------------------------------------------------------------ LOD 树 */

export interface Geode {
  /** 列主序 4×4，平移在 [12][13][14] */
  matrix: number[];
  skeletonNames: string[];
}

export interface S3MAnimationNode {
  nodeName?: string;
  skinIndex?: number;
  patchIndex?: number;
  childNodeIndexes?: number[];
}

export interface S3MAnimationSkin {
  skinName?: string;
  jointNodeIndexes: number[];
  inverseBindMatrices?: number[][];
}

export interface S3MKeyframeAnimation {
  patchIndex?: number;
  nodeIndex?: number;
  path: 'scale' | 'rotation' | 'translation' | 'weights';
  framePositions: number[];
  transformations: Array<{ x?: number; y?: number; z?: number; w?: number } | number[] | number>;
}

export interface S3MAnimationContent {
  animationName?: string;
  timePosition?: number;
  timeLength: number;
  startTime?: number;
  endTime?: number;
  keyframeAnimations: S3MKeyframeAnimation[];
}

export interface S3MAnimationData {
  nodes?: S3MAnimationNode[];
  skins?: S3MAnimationSkin[];
  animationContents?: S3MAnimationContent[];
}

export interface PageLOD {
  rangeValue: number;
  /** 0 = 视点距离，1 = 屏幕像素，2 = 几何误差 */
  rangeMode: number;
  boundingSphere: { center: Vec3; radius: number };
  obb?: BoundingBox;
  childTile: string;
  geodes: Geode[];
  /** S3M 3.0 节点/骨骼关键帧动画定义（无动画时为 undefined） */
  animations?: S3MAnimationData;
}

export interface GroupNode {
  pageLods: PageLOD[];
}

/* ------------------------------------------------------------------ 纹理 */

export interface S3MTexture {
  code: string;
  level: number;
  width: number;
  height: number;
  compressType: number;
  pixelFormat: number;
  data: Uint8Array;
  /**
   * S3MBLOCK 图集为真：数据按 GL 纹理方向（v=0 在最后一行）存储，
   * 解码成 RGBA 后要翻一次行再上传，rect 坐标（offsetY 从 v=0 起）才对得上。
   */
  flipY?: boolean;
  /**
   * 由 AtlasPack 拼合出来的 RGBA 大图（不是文件里的原始 DXT 块）。
   * 这类纹理：① 已是自上而下，flipY 必须为 false；② 不能开 GPU mipmap，
   * 层级由 StyleMaterial 的内联金字塔自己算；③ rect 是拼图坐标系。
   */
  packed?: boolean;
  /**
   * leaf 模式按 `subTexInfos` 把多张精灵贴出来的自上而下 RGBA 画布（可能没进拼图，
   * 只有一张图集时 packAtlases 返回 null）。与 packed 同等对待：flipY=false、
   * 不开 GPU mipmap，层级由 StyleMaterial 的内联金字塔自己算。
   */
  composed?: boolean;
  /**
   * 拼图集合签名（`408x192#id1,id2,...`）。拼图是逐块做的，同一个 atlas id 在不同块里
   * 可能落在不同位置，所以跨瓦片共享纹理时 key 必须带上它，否则会复用别的块的排布。
   */
  packKey?: string;
}

/* ------------------------------------------------------------------ 瓦片 */

/**
 * S3MBLOCK 图集：每个顶点所属子区域的归一化矩形 (x, y, w, h)。
 * 未被绑定覆盖的顶点是 (0, 0, 1, 1)，即整张图集。
 * uv 对应材质 textureunit 0，uv2 对应 unit 1（官方叫 BaseTex / BakeTex）。
 */
export interface S3MAtlasRects {
  uv?: Float32Array;
  uv2?: Float32Array;
  /**
   * 每个顶点所属的绑定组 id（= 块文件里「哪段顶点用哪张子纹理」）。
   * 生成 UV 时按它分组，一组一面墙 → 一张精灵，跟官方 batch 表的语义一致。
   */
  group?: Float32Array;
  /** 每个顶点所属子区域的像素尺寸 (w, h)：决定这段 uv 该怎么平铺 */
  groupDim?: Float32Array;
}

export interface ParsedTile {
  version: number;
  compressedType: number;
  options: number;
  groupNode: GroupNode;
  geoPackage: Record<string, GeoPackageEntry>;
  textures: Record<string, S3MTexture>;
  /** 仅 S3MBLOCK：图集子区域矩形（按骨架名） */
  atlasRects?: Record<string, S3MAtlasRects>;
  materials: unknown;
  pickInfo: unknown;
  extensions?: unknown;
  vertexAttributeDescript?: unknown;
  /**
   * 解析成功、但渲染能力不完整的项（机器可读）。
   *
   * 空 / 不传 = 这份数据的每一项能力都实现了。目前只会由 3DGS 数据填上
   * `'gaussian-splatting-points'` —— 那种数据能加载、能看出轮廓，但画不出泼溅。
   * 处置策略见 `core/degradations.ts` 与 `S3MTilesetOptions.unsupported`。
   */
  degradations?: DegradationKind[];
  /** 实际消费的字节数，应与 bytesTotal 相等 */
  bytesRead: number;
  bytesTotal: number;
}

/* ------------------------------------------------------------------ 配置 */

export interface Anchor {
  lon: number;
  lat: number;
  /** 锚点椭球高（米） */
  height: number;
}

export interface Stats {
  tiles: number;
  loading: number;
  failed: number;
  /**
   * 本轮**已就绪**的瓦片数（primary + fallback，即已经分配了显示职责的）。
   *
   * 给宿主画真实进度条用：`ready / required` 就是进度，不必再自己写
   * 「15% 起步 + 时间插值 + N 秒兜底」那种假进度。每帧 `update()` 后刷新。
   */
  ready: number;
  /**
   * 本轮**总共要求**的瓦片数 = `ready + 在途数`。
   *
   * 口径说明（刻意如此，别改成「视锥内应该有多少块」）：S3M 是懒加载，
   * 父瓦没下来就不知道子瓦存在，那个数字**原理上算不出来**。用
   * 「就绪 + 在途」是唯一精确的算法，代价是它随视角变化。
   *
   * `required === ready` 等价于「这一帧没有任何在途瓦片」—— 宿主据此
   * 可以收掉加载遮罩，不需要自己维护静默窗口计时器。
   */
  required: number;
  meshes: number;
  vertices: number;
  triangles: number;
  datasets: number;
  /** 上一帧 draw call 数（renderer.info.render.calls，无渲染器时为 0） */
  drawCalls: number;
  /** 已编译着色程序数（renderer.info.programs.length） */
  programs: number;
  /** 显存里驻留的纹理数（renderer.info.memory.textures） */
  textures: number;
  /** 显存里驻留的几何数（renderer.info.memory.geometries） */
  geometries: number;
  /**
   * 泼溅瓦片里高斯最长轴的中位长度（米），用来估「屏幕上一个高斯多大」。
   * 非泼溅数据为 undefined；顶点统计接口也会带上这个可选字段。
   */
  splatSigma?: number;
  /** 泼溅瓦片里的高斯实例数；非泼溅数据为 undefined */
  splatCount?: number;
  /**
   * 当前场景里出现过的降级项（去重）。空数组 = 所有数据的能力都完整实现了。
   *
   * 这是给 UI 用的：状态栏 / 诊断面板可以直接读它，不必去翻 console。
   * 语义与 `ParsedTile.degradations` 一致，只是从「单块瓦片」聚到「整个场景」。
   */
  degradations: DegradationKind[];
}

/* ------------------------------------------------------------------ 单体属性 */

export interface FeatureAttributes {
  smid: number | null;
  /** 建筑高度（米），单体包围盒 z 跨度 */
  height?: number;
  /** 基底高程（米），相对数据集锚点 */
  baseElevation?: number;
  /** 外接盒平面尺寸 [宽, 深]（米） */
  size?: [number, number];
  /** 外接盒底面积（㎡），异形建筑会偏大 */
  bboxArea?: number;
  /** 楼层估算 = 高度 / 层高 */
  floors?: number;
  /** 本单体自身的三角面数 */
  triangles?: number;
  vertices?: number;
  /** 单体局部包围盒 [[minX,minY,minZ],[maxX,maxY,maxZ]]（米） */
  bbox?: [[number, number, number], [number, number, number]];
}

export interface SegmentBox {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  count: number;
  triangles: number;
}

/* ------------------------------------------------------------------ 着色 */

/** 全局共享 uniform：所有材质引用同一批对象，改 .value 即全场景生效 */
export interface StyleUniforms {
  uMode: { value: number };
  uColorA: { value: Color };
  uColorB: { value: Color };
  uColorC: { value: Color };
  uTime: { value: number };
  uHeightMin: { value: number };
  uHeightMax: { value: number };
  uFloorHeight: { value: number };
  uDim: { value: number };
  uDimFactor?: { value: number };
  uSelColor: { value: Color };
  uSelMix: { value: number };
  uSelMode?: { value: number };
  uSelOpacity?: { value: number };
  uSelEmissive?: { value: number };
  uSelElevation?: { value: number };
  uFilterMinZ?: { value: number };
  uFilterMaxZ?: { value: number };
  uFilterHeightActive?: { value: number };
  uRoofThreshold?: { value: number };
  uTexMix?: { value: number };
  /** 基础漫反射底色增益 / 直通自发光微调（0~1，默认 0.0） */
  uAmbientGain?: { value: number };
  /**
   * 金属度覆盖（0~1，**负数 = 不覆盖**，保持材质自身的值）。
   *
   * PBR 材质才有意义：注入在 `metalnessmap_fragment` 之后直接改写 metalnessFactor，
   * 不重建材质也就不会重编译 program。lambert 光照模型没有这个 chunk，会被忽略。
   */
  uMetalness?: { value: number };
  /** 粗糙度覆盖（0~1，负数 = 不覆盖）。同上，只有 pbr 生效。 */
  uRoughness?: { value: number };
  /** 双纹理交叉淡化插值因子（0~1，0 = 状态 A，1 = 状态 B） */
  uBatchMix?: { value: number };
  /** 图层整体透明度（共享 uniform，透明度动画靠它做到 O(1)） */
  uOpacity?: { value: number };
  /** 棱线淡入淡出乘子（setEdges 过渡期间 0→1） */
  uEdgeFade?: { value: number };
  /** 整体压暗乘子（mode 切换的 fade-through） */
  uFade?: { value: number };
  /** GPU 路径数据采样纹理 */
  uPathTex?: { value: unknown };
  /** GPU 路径纹理中包含的路径条数（高度） */
  uPathCount?: { value: number };
  /** 是否激活 GPU 路径动画（0 = 未激活，1 = 激活） */
  uPathTexActive?: { value: number };
  /** GPU 路径全局时间戳（秒） */
  uPathTime?: { value: number };
  [key: string]: { value: unknown } | undefined;
}
