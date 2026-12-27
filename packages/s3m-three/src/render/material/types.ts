/**
 * S3M 着色系统类型、样式默认值与模块级渲染档位
 */
import * as THREE from 'three';
import type { TransitionOptions } from '../../anim/Animator.js';
import type { StyleUniforms } from '../../core/types.js';
import { DEFAULT_FLOOR_HEIGHT } from '../../core/FeatureInfo.js';

/** 着色模式，数值与着色器里的 uMode 一一对应 */
export const STYLE = {
  WHITE: 0, // 白膜：忽略贴图与顶点色，纯色 + 光照
  TEXTURE: 1, // 原色：贴图 × 顶点色
  SOLID: 2, // 单色
  HEIGHT: 3, // 按高度连续渐变
  FLOORS: 4, // 按楼层离散分层（高度 / 3.2m 取整）
  BATCH: 5, // 按单体随机色，便于区分建筑
  DYNAMIC: 6, // 动态扫描：扫描线沿高度循环
  TOP_SIDE: 7, // 顶面/侧面分色：顶面一种颜色，侧面另一种颜色
  CUSTOM: 8, // 自定义/复合着色：顶面分色 + 侧面高度渐变
} as const;

export type StyleMode = (typeof STYLE)[keyof typeof STYLE];

export const STYLE_LABELS: Record<StyleMode, string> = {
  [STYLE.WHITE]: '白膜',
  [STYLE.TEXTURE]: '原色',
  [STYLE.SOLID]: '单色',
  [STYLE.HEIGHT]: '按高度',
  [STYLE.FLOORS]: '按楼层',
  [STYLE.BATCH]: '按单体',
  [STYLE.DYNAMIC]: '动态扫描',
  [STYLE.TOP_SIDE]: '顶/侧分色',
  [STYLE.CUSTOM]: '自定义',
};

/** 选中单体的高亮模式 */
export const SELECT_MODE = {
  /** 纯色覆盖（经典白模 / 纯色高亮） */
  REPLACE: 'replace',
  /** 叠加在原图上（半透明混合，保留原模型贴图与门窗细节） */
  OVERLAY: 'overlay',
  /** 叠乘模式（与原模型贴图乘算，明暗对比强烈） */
  MULTIPLY: 'multiply',
  /** 仅描边与自发光（原图本体不染色） */
  GLOW_ONLY: 'glowOnly',
} as const;

export type SelectMode = (typeof SELECT_MODE)[keyof typeof SELECT_MODE];

export const SELECT_MODE_LABELS: Record<SelectMode, string> = {
  [SELECT_MODE.OVERLAY]: '叠加原图 (Overlay)',
  [SELECT_MODE.REPLACE]: '纯色覆盖 (Replace)',
  [SELECT_MODE.MULTIPLY]: '叠乘模式 (Multiply)',
  [SELECT_MODE.GLOW_ONLY]: '仅描边发光 (Glow)',
};

/* ------------------------------------------------------------------ 棱线画法 */

/**
 * 全局棱线的画法。
 *
 * - `'line'`   CPU 折边线：焊合 → 折边判定 → 屏幕空间等宽四边形（默认口径）
 * - `'offset'` 同上，但整段沿「边法线」往外推 `edgeOffset` 米。贴在面上的线会被
 *              面的明暗吃掉，推出去一点才看得清，代价是要多带一条 aNormal 属性
 * - `'hull'`   背面外扩轮廓：把整块几何沿法线鼓一圈、只画背面，得到「白模 + 卡通
 *              描边」的观感。不建任何折边几何，成本就是多画一遍网格
 * - `'gpu'`    纯片元描边：在主材质里用屏幕导数找「法线突变」的像素，直接混成棱线色。
 *              零几何、零额外 pass，代价是线宽约 1 个设备像素，且描不出几何外轮廓
 */
export type EdgeStyle = 'line' | 'offset' | 'hull' | 'gpu';

/**
 * `style.edges` 的取值。
 *
 * boolean 是旧口径（`true` = `'line'`），字符串 / 数组用来选画法，数组可叠加，
 * 例如 `['line', 'hull']` = 折边线 + 外扩轮廓同时上。
 * 注意 `'offset'` 隐含折边线：外推是折边线的修饰，不是另一种线。
 */
export type EdgesOption = boolean | EdgeStyle | EdgeStyle[];

/** 归一化后的棱线开关 */
export interface EdgeModes {
  /** 整体开关：任一画法命中就是 true */
  enabled: boolean;
  /** 是否建 CPU 折边线 */
  line: boolean;
  /** 折边线是否沿边法线外推 */
  offset: boolean;
  /** 是否挂背面外扩轮廓 */
  hull: boolean;
  /** 是否在材质里做片元级描边（零几何） */
  gpu: boolean;
}

const EDGE_MODE_OFF: EdgeModes = { enabled: false, line: false, offset: false, hull: false, gpu: false };

/**
 * 把 `EdgesOption` 归一成四个开关。
 *
 * 未知值（宿主 JS 里传错字符串 / 脏数组）一律当关，不抛错也不误开——样式这种东西
 * 出错时最该做的是「保持不动」，而不是把整个图层带崩。
 */
export function resolveEdgeModes(value: EdgesOption | null | undefined): EdgeModes {
  if (value == null || value === false) return { ...EDGE_MODE_OFF };
  if (value === true) return { ...EDGE_MODE_OFF, enabled: true, line: true };

  const list = Array.isArray(value) ? value : [value];
  const modes: EdgeModes = { ...EDGE_MODE_OFF };
  for (const item of list) {
    if (item === 'line') modes.line = true;
    else if (item === 'offset') {
      modes.line = true;
      modes.offset = true;
    } else if (item === 'hull') modes.hull = true;
    else if (item === 'gpu') modes.gpu = true;
  }
  modes.enabled = modes.line || modes.hull || modes.gpu;
  return modes;
}

/** 两套开关是否等价（只比较有效位，用来判断要不要重建装饰） */
export function sameEdgeModes(a: EdgeModes, b: EdgeModes): boolean {
  return a.line === b.line && a.offset === b.offset && a.hull === b.hull && a.gpu === b.gpu;
}

/* ------------------------------------------------------------------ 样式配置 */

/** 图层整体样式（宿主无关，S3MViewer 与 s3m-maplibre 的 S3MLayer 共用） */
export interface S3MStyle {
  /** 着色模式，见 STYLE */
  mode: StyleMode;
  /** 主色：白膜 / 单色 / 渐变起点 / 动态扫描底色 */
  colorA: string;
  /** 渐变终点 / 楼层高段色 */
  colorB: string;
  /** 动态扫描的高亮带颜色 */
  colorC: string;
  /** 选中单体的高亮色 */
  selectColor: string;
  /** 选中单体的高亮模式：'overlay' 叠加原图 | 'replace' 纯色覆盖 | 'multiply' 叠乘 | 'glowOnly' 仅描边发光 */
  selectMode?: SelectMode;
  /** 选中高亮叠色强度 / 透明度（0~1，默认 0.65） */
  selectOpacity?: number;
  /** 选中自发光强度（0~1，默认 0.35） */
  selectEmissive?: number;
  /** 选中单体垂直拔高高度（米，默认 0） */
  selectElevation?: number;
  /**
   * 选中与取消选中时的过渡配置（毫秒或 `TransitionOptions`，默认关闭 = 即时生效）。
   * 开启后采用「先压暗背景、略滞后高亮主体」的分阶段重叠节奏（Staging + Overlapping）：
   * 切换选中建筑时保持背景压暗不闪烁，取消选中时先平滑淡出再释放高亮槽位。
   */
  selectTransition?: number | TransitionOptions;
  /** 楼层估算层高（米） */
  floorHeight: number;
  /** 动态扫描速度倍率 */
  speed: number;
  /** 整体不透明度，< 1 时自动开启混合并关闭深度写入 */
  opacity: number;
  /** 'flat' 平面着色（白模更干净） | 'smooth' 平滑着色（倾斜摄影更自然） */
  shading: 'flat' | 'smooth';
  /** 选中单体时是否压暗其余建筑 */
  dimOthers: boolean;
  /** 未选中建筑压暗系数（0~1，默认 0.42） */
  dimFactor?: number;
  /** 是否给选中单体描边 */
  outline: boolean;
  /** 选中描边的画法：'edges' 单体棱线（默认）| 'hull' 背面外扩轮廓 */
  outlineStyle?: 'edges' | 'hull';
  /** 描边颜色（默认跟随 selectColor） */
  outlineColor?: string;
  /** 外扩轮廓的粗细（米，默认 0.9，仅 outlineStyle: 'hull' 生效） */
  outlineWidth?: number;
  /** 选中棱线的粗细（像素，默认 3，仅 outlineStyle: 'edges' 生效，缩放时保持恒定） */
  outlineWidthPx?: number;
  /**
   * 是否显示几何棱线。
   *
   * 取值是 `boolean | EdgeStyle | EdgeStyle[]`：`true` 等价于 `'line'`（旧口径），
   * `'hull'` 走背面外扩轮廓，`'offset'` 是折边线 + 法线外推，数组可叠加。
   * 见 `resolveEdgeModes`。
   */
  edges: EdgesOption;
  /** 全局棱线粗细（像素，默认 1.2） */
  edgeWidth?: number;
  edgeColor: string;
  edgeOpacity?: number;
  /** 棱线临界角（度）：相邻面法线夹角超过该值才描边，过滤掉浅坡与曲面细分。默认 55° */
  edgeThreshold?: number;
  /** 折边线沿边法线外推的距离（米，默认 0.15，仅 edges 含 'offset' 生效） */
  edgeOffset?: number;
  /** 背面外扩轮廓的厚度（米，默认 0.9，仅 edges 含 'hull' 生效） */
  edgeHullWidth?: number;
  /**
   * 忽略数据自带的棱线包（primitiveType 13），一律 CPU 现算。默认 false。
   *
   * 数据自带的棱线是 `LineBasicMaterial`，线宽恒 1px，`edgeWidth` / 外扩 / 单体跟随
   * 全都吃不上。想让这些能力对所有数据统一生效就打开它，代价是 CPU 要现算折边。
   */
  forceCpuEdges?: boolean;
  roofThreshold?: number;
  /** 是否与模型原色贴图叠加混合（0 = 纯色覆盖，1 = 叠乘原色贴图） */
  texMix?: number;
  /**
   * 基础漫反射底色增益 / 直通自发光微调（0~1，默认 0.0，建议开启 TOP_SIDE 时可设 0.15~0.3）。
   * 绕过光照夹角直接补偿表面暗部底色，让 TOP_SIDE / 自定义等模式下的背光阴影面保持通透、不至于过黑。
   */
  ambientGain?: number;
  /**
   * 金属度（0~1）。不传 = 保持数据/材质自身的值（实测 S3M 数据恒为 0）。
   *
   * 只对 pbr 光照模型有效（`materialQuality: 'lambert'` 时忽略）。
   * ⚠️ 金属度越高，漫反射越少、几乎全靠环境反射成像：场景没有 `scene.environment`
   * 时会明显发黑（只剩两盏平行光的高光点）。要用先把环境贴图挂上
   * （`viewer.setEnvironment(url)` / `layer.setEnvironment(url)`）。
   */
  metalness?: number;
  /** 粗糙度（0~1）。不传 = 保持数据自身的值（S3M 的 shininess 映射，常见 0.95） */
  roughness?: number;
  /** 半透明时是否保持深度写入（默认 true，保持写入可彻底遮挡背面与内部棱线，避免背面透出） */
  depthWrite?: boolean;
  /**
   * 新瓦片首次出现时的淡入时长（毫秒，0 = 关闭）。
   *
   * 只影响「刚加载进来」的瓦片，已经显示的不会被重播。LOD 细化换瓦片时也会淡入，
   * 视觉上比「啪」一下换掉柔和得多。
   *
   * 注意代价：淡入期间该瓦片会进透明渲染队列（混合 + 前后排序），首次加载
   * 几百块瓦片同时淡入时会有一小段额外开销，所以默认关闭、按需开启。
   */
  fadeIn?: number;
}

export const DEFAULT_STYLE: S3MStyle = {
  mode: STYLE.TEXTURE,
  colorA: '#dfe6ee',
  colorB: '#1d4ed8',
  colorC: '#fbbf24',
  selectColor: '#22d3ee',
  selectMode: SELECT_MODE.OVERLAY,
  selectOpacity: 0.65,
  selectEmissive: 0.35,
  selectElevation: 0,
  floorHeight: DEFAULT_FLOOR_HEIGHT,
  speed: 1,
  opacity: 1,
  shading: 'flat',
  dimOthers: true,
  dimFactor: 0.42,
  outline: true,
  outlineStyle: 'edges',
  outlineColor: '#22d3ee',
  outlineWidth: 0.9,
  outlineWidthPx: 3,
  edges: false,
  edgeWidth: 1.5,
  edgeColor: '#334155',
  edgeOpacity: 0.6,
  edgeThreshold: 55,
  edgeOffset: 0.15,
  edgeHullWidth: 0.9,
  forceCpuEdges: false,
  roofThreshold: 0.65,
  texMix: 0,
  ambientGain: 0,
  depthWrite: true,
  fadeIn: 0,
};

/** 光照模型：pbr（默认，MeshStandardMaterial）| lambert（省 GGX 与环境球谐） */
export type MaterialQuality = 'pbr' | 'lambert';

/**
 * 模块级默认档位。**只是默认值**，不是全局开关：
 * - `S3MViewer` / `S3MLayer` 构造时传了 `materialQuality` 的，只定自己那一层，
 *   不读也不写这里（多图层同页互不干扰）；
 * - 没传的图层、以及直接调 `createStyledMaterial` / `buildTileObjects` 的场景，
 *   仍然读这里 —— 老代码 `setMaterialQuality('lambert')` 一行改全场的用法照旧有效。
 *
 * 只影响**之后创建**的材质；已加载的瓦片要重载或在 viewer 上调
 * `setMaterialQuality` 才会换。
 */
let materialQuality: MaterialQuality = 'pbr';

/**
 * 归一档位：只认 'pbr' / 'lambert'，其余（含 undefined）返回 undefined，
 * 表示「没指定，去读模块级默认」。
 */
export function normalizeMaterialQuality(q: unknown): MaterialQuality | undefined {
  return q === 'lambert' || q === 'pbr' ? q : undefined;
}

/**
 * 设置模块级默认档位（不是全局开关，见上面的 `materialQuality` 注释）。
 *
 * 'pbr'（默认）= `MeshStandardMaterial`，GGX + 环境球谐，质感最好也最贵。
 * 'lambert' = `MeshLambertMaterial`，只保留漫反射 + 平行光，片元开销约省一半；
 * 白模 / 纯色 / 按高度着色这类不需要高光的模式，肉眼差别很小。
 *
 * 注意：只影响之后创建的材质 —— 已加载的瓦片要重新加载才会换。
 */
export function setMaterialQuality(q: MaterialQuality): void {
  materialQuality = q === 'lambert' ? 'lambert' : 'pbr';
}

export function getMaterialQuality(): MaterialQuality {
  return materialQuality;
}

/**
 * 颜色管线：
 * - `'linear'`（默认）：纹理 sRGB 解码 → 线性 PBR 光照 → linear→sRGB 输出，three 的标准姿势；
 * - `'direct'`：官方 iClient3D 的做法 —— 字节值不解码、sRGB 数值空间直乘 Lambert
 *   （0.8·NdotL + 0.7）、输出前抵消 renderer 的 OETF。与 `setSrgbTextureDecode(false)`
 *   配套使用，`lightingPreset: 'supermap'` 会同时打开两者。
 *
 * 与 materialQuality 同一套约定：这里只是**模块级默认值**，不是全局开关 ——
 * 图层显式传了 `colorPipeline` 就只认自己，没传才读这里。只影响之后创建的材质，
 * 已加载瓦片要重载或在图层上调 `setColorPipeline` 才会换。
 */
export type ColorPipeline = 'linear' | 'direct';
let colorPipeline: ColorPipeline = 'linear';

export function setColorPipeline(p: ColorPipeline): void {
  colorPipeline = p === 'direct' ? 'direct' : 'linear';
}

export function getColorPipeline(): ColorPipeline {
  return colorPipeline;
}

/** 归一颜色管线：只认 'linear' / 'direct'，其余返回 undefined（= 去读模块级默认） */
export function normalizeColorPipeline(p: unknown): ColorPipeline | undefined {
  return p === 'direct' || p === 'linear' ? p : undefined;
}

export type StyledMaterial = (THREE.MeshStandardMaterial | THREE.MeshLambertMaterial) & {
  userData: {
    uSelBatch: { value: number };
    uSelWhole: { value: number };
    uBatchTex: { value: THREE.Texture };
    uBatchTex2: { value: THREE.Texture };
    uBatchTexWidth: { value: number };
    uBatchTexActive: { value: number };
    /** 单块瓦片的淡入系数（1 = 完全显示） */
    uTileFade: { value: number };
    isStyled: true;
    [key: string]: unknown;
  };
};

export interface StyledMaterialOptions {
  uniforms: StyleUniforms;
  map?: THREE.Texture | null;
  color?: THREE.Color;
  side?: THREE.Side;
  transparent?: boolean;
  opacity?: number;
  roughness?: number;
  /** S3M 3.0 PBR 金属度（默认 0，保持旧行为不变） */
  metalness?: number;
  metalnessMap?: THREE.Texture | null;
  roughnessMap?: THREE.Texture | null;
  normalMap?: THREE.Texture | null;
  normalScale?: THREE.Vector2;
  aoMap?: THREE.Texture | null;
  aoMapIntensity?: number;
  emissive?: THREE.Color;
  emissiveMap?: THREE.Texture | null;
  /**
   * @deprecated 旧版用 three 的 `flatShading` define 表达，切换必重编译；现在
   * shading 走共享 uniform `uFlatShading`（见 `createSharedUniforms`），运行期
   * 二选一。此参数仅作为 uniform 的**初始值**被兼容（false = smooth），
   * 运行期切换请走 viewer 的 `setStyle({ shading })`。
   */
  flatShading?: boolean;
  /** >0 时开启 alphaTest：镂空贴图（S3MBLOCK 图集）的透明片元直接丢弃，避免渲染成黑面 */
  alphaTest?: number;
  /** 贴图为 S3MBLOCK 图集：几何需带 aAtlasRect，平铺改由片元按子区域做 */
  atlas?: boolean;
  /**
   * 几何带 uv 第三分量（`aTexCoordZ`，来自文件里的 `custom0`）。
   *
   * 官方 iClient3D 用它决定采样方式：`z < -9000` 时 uv 原样平铺整图（非白）
   * `vec4(1.0)`（纯色），否则把 uv 按 `czm_getTextureMatrixFromZValue` 解出的
   * 平移/缩放送进图集子区域。BIM / OSGB 转出来的数据大量依赖它——忽略就会把
   * 本该纯色的墙面贴上整张材质图并高频重复。
   *
   * 不传 = 与改动前完全一致（走 three 原生的 `texture2D( map, vMapUv )`）。
   */
  texCoordZ?: boolean;
  /** 第二套纹理（烘焙阴影图 unit1）带压缩图集矩阵 `aSecTexCoordZ`（S3M 3.0 2 分量 TextureCoordMatrix 的 .y） */
  secTexCoordZ?: boolean;
  /** 图集材质的第二套纹理（官方 BakeTex，光照烘焙），与 base 相乘 */
  secMap?: THREE.Texture | null;
  /**
   * 光照模型档位。不传 = 读模块级默认（`getMaterialQuality()`），行为与旧版一致。
   *
   * 传了就按传的建 —— 图层级隔离靠这条：`S3MLayer` / `S3MViewer` 把自己的档位
   * 一路透传到这里，不再让所有图层共享同一份模块级状态。
   */
  materialQuality?: MaterialQuality;
  /**
   * 颜色管线。不传 = 读模块级默认（`getColorPipeline()`），行为与旧版一致。
   * 与 `materialQuality` 同一套：图层把自己的 profile 透传进来，同页互不污染。
   */
  colorPipeline?: ColorPipeline;
  bakeMercator?: boolean;
  /** 瓦片变换中心在 object space 的位置，供烘焙着色器恢复绝对位置 */
  tilePivot?: THREE.Vector3;
  /** 逐瓦片逆尺度 (1 / sTileEast, 1 / sTileNorth, 1 / sTileUp)，供烘焙着色器抵消各向异性缩放 */
  invTileScale?: THREE.Vector3;
  /**
   * 复用的逐网格 batch 状态 uniform 包装槽位（`rebuildStyledMaterials` 重建材质时透传）。
   * 不传时自动新建；传入时新材质与棱线/外扩壳/选区边共享同一份稳定引用，无需额外重绑。
   */
  batchUniforms?: {
    uBatchTex: { value: THREE.Texture };
    uBatchTex2: { value: THREE.Texture };
    uBatchTexWidth: { value: number };
    uBatchTexActive: { value: number };
  };
}
