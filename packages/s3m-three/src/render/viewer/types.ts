/**
 * `S3MViewer` 的公共类型：选项、光照、拾取结果、路径跟随。
 *
 * 从 `S3MViewer.ts` 整块搬出来的纯类型定义（零运行时）。搬出去的原因只有一个：
 * 这些类型占了两百多行，和「类怎么实现」没有关系，留在主类里会把真正的逻辑冲淡。
 *
 * `S3MViewer.ts` 仍然 re-export 它们，所以 `import { S3MViewerOptions } from '.../S3MViewer'`
 * 这类既有写法不受影响。
 */
import * as THREE from 'three';
import type { Path, PathSmoothOptions } from '../../anim/Path.js';
import type { EasingFn, EasingName } from '../../anim/easing.js';
import type { FeatureAttributes, GeoPackageEntry, ParsedTile, Stats } from '../../core/types.js';
import type { UnsupportedPolicy } from '../../core/degradations.js';
import type { AnchorOverride } from '../../tileset/types.js';
import type { AttributeQueryOptions } from '../../core/AttributeQuery.js';
import type { AuthenticateFn } from '../../core/AuthFetch.js';
import type { TileCacheOption, TileCacheStats } from '../../core/TileCache.js';
import type { ConcurrencyPool } from '../../tileset/concurrency.js';
import type { LightingPreset } from '../lightingPreset.js';
import type { MotionBlurOptions } from '../MotionBlurPass.js';
import type { S3MStyle } from '../StyleMaterial.js';
import type { BuildTileFn } from '../../tileset/S3MTileset.js';
import type { S3MDatasetEntry, S3MDatasetOptions } from '../DatasetManager.js';
import type { GroundOptions } from '../GroundManager.js';

export interface PickResult extends FeatureAttributes {
  datasetId: string;
  datasetName: string;
  /** 网格编号 */
  objectId: number;
  /** 单体控制位（顶点区间型 = batchId，实例化型 = 状态纹理下标），-1 表示没有单体化信息 */
  batchId: number;
  /** 实例化几何命中的实例序号；非实例化为 undefined */
  instanceIndex?: number;
  skeletonName: string;
  /** 单体中心经纬度，拿不到时为 null */
  centerLngLat: [number, number] | null;
  /** 命中点三维场景坐标 [x, y, z]（米，场景 ENU） */
  point?: [number, number, number] | null;
  /** 命中点经纬度 [lng, lat] */
  lngLat?: [number, number] | null;
  /** 命中点高程（米） */
  altitude?: number | null;
  mesh: THREE.Mesh;
}

export interface LightOptions {
  /** 环境光强度，默认 0.4 */
  ambientIntensity?: number;
  /** 环境光颜色，十六进制或 CSS 颜色字符串，默认 0xffffff */
  ambientColor?: number | string;
  /** 半球光天空强度，默认 0.8 */
  hemisphereIntensity?: number;
  /** 半球光天空颜色，默认 0xffffff */
  hemisphereColor?: number | string;
  /** 半球光地面颜色，默认 0xb6c0cb */
  hemisphereGroundColor?: number | string;
  /** 主平行光强度，默认 1.0 */
  keyLightIntensity?: number;
  /** 主平行光强度别名（兼容写法） */
  mainIntensity?: number;
  /** 主平行光颜色，默认 0xffffff */
  keyLightColor?: number | string;
  /** 主平行光颜色别名（兼容写法） */
  mainColor?: number | string;
  /** 补光强度，默认 0.35 */
  fillLightIntensity?: number;
  /** 补光颜色，默认 0xffffff */
  fillLightColor?: number | string;
  /**
   * 光照朝向模式：
   * - 'headlamp': 默认头灯模式（随相机 bearing 旋转，受光面始终面向镜头）
   * - 'fixed': 固定世界坐标方位角（如太阳光模拟）
   */
  mode?: 'headlamp' | 'fixed';
  /** 方位角（度，0~360），固定模式下以正北为 0 顺时针，头灯模式下为相机相对偏角，默认 150 */
  azimuth?: number;
  /** 太阳/光源仰角（度，0~90），默认 50 */
  altitude?: number;
}

/**
 * 本层绘制前如何处理宿主已有的深度缓冲。
 * - `'scene'`  保留（默认）。地形能遮挡本层几何，适用于建筑、管线等离散对象。
 * - `'clear'`  先清深度再画，本层只与自己做深度测试。适用于贴地地面类数据（倾斜摄影、大范围 DEM 化模型等），消除共面 z-fighting。
 * - `'auto'`   按数据集类型推断：有 ground 覆盖 / OSGB 倾斜摄影 / 地面类网格 → `'clear'`，否则 `'scene'`。
 */
export interface DatasetDiagnostics {
  id: string;
  name: string;
  visible: boolean;
  /** 已驻留瓦片数（nodes.size） */
  nodes: number;
  /** 正在网络/解析中的并发瓦片数 */
  active: number;
  /** 等待出队的排队瓦片数 */
  queued: number;
  /** 被提交闸门暂缓上屏的瓦片数 */
  heldCommits: number;
  /** 正在显示的主瓦片数 */
  primary: number;
  /** 正在兜底显示的回退瓦片数 */
  fallback: number;
  /** 永久失败瓦片数 */
  failed: number;
  /** 待退避重试瓦片数 */
  retrying: number;
  /** 可回收重下的懒根候选数 */
  rootCandidates: number;
  /** 累计单瓦超时次数 */
  timedOut: number;
  /** 累计当帧清理的过期排队/在途请求数 */
  prunedStale: number;
  /** 累计被 hardCap 挡住的非根入队次数 */
  hardCapBlocked: number;
  /** 当前瓦片软上限 */
  maxTiles: number;
  /** 当前瓦片硬上限 */
  hardCap: number;
  /** 最近错误（无则为 null） */
  error: string | null;
}

/** 宿主交互手势分类：用于区分滚轮缩放（目标在画面中心）与拖拽旋转（视野高速扫过） */
export type InteractionKind = 'idle' | 'zoom' | 'pan';

/** 自适应交互细化与 CPU 帧预算保护配置 */
export interface AdaptiveInteractionOptions {
  /** 是否开启（传配置对象时默认 true） */
  enabled?: boolean;
  /** 滚轮/双指缩放期允许后台预取的画面中心最小权重（0..1，默认 0.42） */
  zoomFoveatedMinWeight?: number;
  /** 拖拽/旋转期允许后台预取的画面中心最小权重（0..1，默认 0.72；>1 表示拖拽期禁止预取） */
  panFoveatedMinWeight?: number;
  /** 缩放期每帧最多新建预取请求数（默认 2） */
  zoomMaxEnqueuePerFrame?: number;
  /** 拖拽期每帧最多新建预取请求数（默认 1） */
  panMaxEnqueuePerFrame?: number;
  /** 主线程渲染 EMA 目标预算上限（ms，默认 10）；超过即触发 CPU 保护退避 */
  targetFrameBudgetMs?: number;
  /** 单帧 CPU 耗时尖峰熔断阈值（ms，默认 13）；单帧超过即刻退避为严格静默 */
  maxFrameBudgetMs?: number;
  /** 连续真实帧间隔熔断阈值（ms，默认 34 ≈ 29.4 FPS）；连续 2 帧超标即触发退避，兜底弱核显/少核机 GPU 掉帧 */
  maxFrameIntervalMs?: number;
  /** 运动/缩放期允许软提交 1 块瓦片的上帧耗时上限（ms，默认 8） */
  softCommitBudgetMs?: number;
  /** 触发 CPU 保护后连续多少帧回落到安全区才恢复自适应放行（默认 4） */
  recoveryFrames?: number;
  /** 相机停稳后开始放闸的静默窗口（ms，默认 24；旧硬闸固定 80） */
  stopSettleMs?: number;
  /** 停稳且帧耗充裕时单帧最多放行瓦片数（默认 3） */
  postStopMaxCommits?: number;
}

/** CPU 帧预算守卫实时遥测快照 */
export interface CpuGuardDiagnostics {
  /** 渲染帧 CPU 耗时指数移动平均（ms） */
  emaFrameCostMs: number;
  /** 最近 60 帧 CPU 耗时 P95（ms） */
  p95FrameCostMs: number;
  /** 最近 60 帧 CPU 耗时峰值（ms） */
  maxFrameCostMs: number;
  /** 累计单帧 CPU 耗时 > 16.6ms 次数 */
  slowFrames: number;
  /** 当前是否处于 CPU 保护退避态（true 时自动回落为严格静默） */
  backoffActive: boolean;
  /** 累计触发 CPU 保护熔断次数 */
  backoffCount: number;
  /** 累计相机运动/缩放期间通过帧预算软提交的瓦片数 */
  softCommits: number;
  /** 累计因帧预算紧张或分带纹理未上传完而暂缓软提交的帧数 */
  deferredByBudget: number;
}

export interface ViewerDiagnostics {
  /** 最近一帧耗时（ms） */
  frameCostMs: number;
  /** 当前是否处于用户手势交互中 */
  interacting: boolean;
  /** 当前交互手势分类（idle / zoom / pan） */
  interactionKind: InteractionKind;
  /** 当前相机是否处于运动中 */
  cameraMoving: boolean;
  /** 是否开启自适应交互细化（中心凹预取 + 帧预算软提交） */
  adaptiveInteraction: boolean;
  /** CPU 帧预算守卫实时遥测（用于监控缩放/拖拽期是否引发主线程卡顿） */
  cpuGuard: CpuGuardDiagnostics;
  /** 跨数据集全局并发上限（Infinity = 不限制） */
  maxGlobalConcurrent: number;
  /** 当前全局并发池占用的在途槽位数 */
  globalActive: number;
  /** 各数据集运行态诊断明细 */
  datasets: DatasetDiagnostics[];
  /** 本地持久化瓦片缓存运行态（未启用时为 null） */
  tileCache: TileCacheStats | null;
  /**
   * 宿主 GL 是否同时支持 WEBGL_compressed_texture_s3tc 与 s3tc_srgb（DXT 压缩直传）。
   * - `null`：尚未挂载 WebGL 上下文；
   * - `true`：DXT 纹理硬件直传，显存为压缩态；
   * - `false`：缺扩展（常见于 iOS Safari / 部分安卓机），纹理回退 4 B/px RGBA 软解，
   *   显存约为桌面的 4~5 倍，建议配合 `maxMemory` 与 `lodPixelRatioCap`。
   */
  s3tcSupported: boolean | null;
}

export type DepthMode = 'scene' | 'clear' | 'auto';

export interface S3MViewerOptions {
  /**
   * 显式锚点覆盖，**默认关闭**。给「没有地理参考」的局部米数据（.scp 里
   * `position.unit = Meter` / 非地理 crs，如官方 sculpture.scp）指定该摆在哪个经纬度。
   *
   * 只对 `configUrl` 单数据集简写生效；用 `datasets: [...]` 时请在每个数据集上单独
   * 指定。库不做 EPSG 反算——投影由生产端负责，这里只是把局部 ENU 米原点挂到地图上。
   * 不传时 config / anchor 的解析路径与旧版逐字一致，但非地理数据会明确告警。
   */
  anchorOverride?: AnchorOverride;
  /** 单数据集简写专用：自动反算受支持的投影 EPSG（默认 false），见 S3MTilesetOptions.autoProjectCrs */
  autoProjectCrs?: boolean;
  /** 单数据集简写专用：开启内置动态波纹水面着色器（默认 false），见 S3MTilesetOptions.waterAnimation */
  waterAnimation?: boolean;
  /**
   * 本层绘制前如何处理宿主已有的深度缓冲。
   * - `'scene'`  保留（默认）。地形能遮挡本层几何，适用于建筑、管线等离散对象。
   * - `'clear'`  先清深度再画，本层只与自己做深度测试。适用于贴地地面类数据。
   * - `'auto'`   按数据集类型推断：有 ground 覆盖 / OSGB 倾斜摄影 / 地面类网格 → `'clear'`，否则 `'scene'`。
   * 默认 `'scene'`，与改动前行为逐字一致。
   */
  depthMode?: DepthMode;
  /**
   * 光照预设：
   * - `'default'`（默认）：现有 PBR 打光，亮部线性总量 ≈ 2.55；
   * - `'supermap'`：对齐 iClient3D 观感（暗部 0.46 / 亮部 2.44），远处不发灰、饱和度更高。
   *   只改光源，不动材质与色调映射；`light` 里的显式字段仍然优先生效。
   */
  lightingPreset?: LightingPreset;
  /** 光照参数配置（强度、颜色、朝向模式、太阳方位角/仰角等） */
  light?: LightOptions;
  /**
   * 三角面材质深度偏移（共面摩尔纹 / 重合面归属的人工定序）。
   * 例：factor -1 / units -2 把配置材质的片元深度略微拉近。
   * 这是 mesh 粒度开关，见 BuildTileOptions.polygonOffset 的说明。
   */
  polygonOffset?: { factor: number; units: number };
  /**
   * 色调映射模式（默认 THREE.NoToneMapping，避免 ACESFilmic 压暗中暗部及导致底图与建筑色彩失真；
   * 可传入 THREE.ACESFilmicToneMapping、THREE.LinearToneMapping、THREE.ReinhardToneMapping 等）
   */
  toneMapping?: THREE.ToneMapping;
  /** 色调映射曝光度，默认 1.0 */
  toneMappingExposure?: number;
  /** 全局总驻留瓦片上限（多数据集多图层共享预算），在所有可见数据集之间动态均衡分配，彻底防止爆显存 */
  totalMaxTiles?: number;
  /** 单数据集简写 */
  configUrl?: string;
  /** 多数据集 */
  datasets?: S3MDatasetOptions[];
  style?: Partial<S3MStyle>;
  /** 3D 物理地表面 / 基坑开挖配置 */
  ground?: GroundOptions;
  pickable?: boolean;
  /** 每个数据集最多驻留瓦片 */
  maxTiles?: number;
  /** 每个数据集并发请求数 */
  maxConcurrent?: number;
  /**
   * 跨数据集共享的全局总并发上限（默认 Infinity = 不限制，各数据集独立使用 `maxConcurrent`）。
   * 真实项目同时加载多个 S3M 服务时，建议设为 6~8 以避免打满浏览器同域连接上限、拖垮底图与业务接口；
   * 超出上限时按画面中心优先级跨数据集排队出队。运行时可用 `setMaxGlobalConcurrent()` 调整。
   */
  maxGlobalConcurrent?: number;
  /**
   * 可选：外部注入的跨实例共享并发调度池（如 `new GlobalConcurrencyPool(6)`）。
   * 主地图与离屏取景/多 `S3MLayer` 传入同一实例即可共用全局并发额度，避免各自建池打满浏览器同域连接上限；
   * 单实例 `dispose()` 只注销自身等待者，不销毁外部池。未显式传 `maxGlobalConcurrent` 时保留外部池原有上限。
   */
  concurrencyPool?: ConcurrencyPool;
  /**
   * 单块瓦片（含 `.texblock` 子图集）防半开连接超时（毫秒），默认 15000。
   * 内网/代理偶发半开连接时可设为 6000~8000 快速熔断重试并释放并发槽位；
   * `<= 0` 或非有限值归一为默认 15000。运行时可用 `setTileTimeoutMs()` 调整。
   */
  tileTimeoutMs?: number;
  /**
   * 可选的本地持久化瓦片缓存（默认关闭，不产生磁盘占用与额外开销）。
   * 传 `true` 或配置对象开启内置 IndexedDB + Worker 异步落盘缓存（自动剥离动态 token，
   * Root 根瓦片以最高权重 tier=2 保护、共享图集 tier=1、深层叶子 tier=0 按 LRU 淘汰）；
   * 也可传入自定义 `TileCache` 实现。状态可通过 `getDiagnostics().tileCache` 实时观测。
   */
  tileCache?: TileCacheOption;
  /**
   * 图层级默认的降级处置策略（默认 `'warn'`），数据集可用 `unsupported` 单独覆盖。
   * 见 `S3MTilesetOptions.unsupported`。
   */
  unsupported?: UnsupportedPolicy;
  /** 是否用 Web Worker 解析经典 .s3mb 瓦片（默认开，崩溃自动降级主线程），见 S3MTilesetOptions.useWorker */
  useWorker?: boolean;
  /**
   * 是否启用硬件归一化顶点属性压缩（默认 `false`，严守不变式①）：
   * `aColor` 用 `Uint8Array×4` normalized（-75%）、`normal` 用 `Int16Array×3` normalized（-50%）、
   * `aBatchId` 在 Int16 范围内用 `Int16Array`（-50%），总体可减少约 35%~38% 几何显存与 Worker 传输体积。
   */
  compressAttributes?: boolean;
  /**
   * GPU 拾取局部区域缓存边长（像素，默认 `0` = 关闭，严守不变式①）。
   * 设为 >= 2（推荐 32 或 64）时，首次拾取渲染并回读 `P×P` 局部补丁并缓存；
   * 相机、画布与场景未变时区域内连续 hover 拾取 O(1) 命中，消除每帧 `readPixels` GPU 停顿。
   */
  pickCacheSize?: number;
  /** LOD 切换范围缩放系数（默认 1.0），> 1 更倾向保留粗模，< 1 提前换细模 */
  lodRangeScale?: number;
  /**
   * LOD 判定用屏幕高度时的「设备像素比上限」（默认不限制，行为与旧版一致）。
   *
   * LOD 的屏幕空间误差按 `canvasHeight` 物理像素算（与官方 `calcPixFromCam` 同口径），
   * 于是 3x DPR 的手机上判定高度是 2556 而不是 852，细化层数与瓦片数都会远多于桌面。
   * 传 2 表示「按 CSS 高度 × 2 截断」，砍掉 3x 屏的超采样余量；传 `Infinity` = 不截断。
   *
   * 代价：截断会把每块瓦片的屏幕投影放大同样倍数，几何误差与纹理密度同步变差，
   * 所以默认不启用，由接入方按设备档位自行决定。运行时可用 `setLodPixelRatioCap()` 调整。
   */
  lodPixelRatioCap?: number;
  /**
   * 瓦片级放置（默认 `true`）。
   *
   * 开启后每块瓦片用自己的中心纬度算 `meterInMercator`，几何绕自身中心缩放，
   * 修正「全场景共用一个切平面」在大范围下的尺度误差。
   *
   * 误差量级（北纬 40°，距场景锚点的距离 → 相对尺度的偏差）：
   * `5 km → 0.065%`、`20 km → 0.26%（约 26 m）`、`200 km → 2.8%（约 2.8 km）`。
   * 城市级（几公里）随手开无妨；多数据集相距几十公里、或单个数据集跨 20 km 以上时
   * 必须开，否则远处的模型会整体偏大/偏小。
   *
   * 代价与遗留：
   * - 每块瓦片的 `Object3D` 走 `matrixAutoUpdate = false`，多一次矩阵乘；
   * - 场景 ENU 仍是**一个平面**，所以只是把误差按瓦片重新分摊（瓦片跨 2 km 时
   *   剩余约 0.5 m），彻底消除要逐顶点烘焙墨卡托；
   * - 拾取 / 量算的 `lngLat ↔ 场景 ENU` 换算仍用场景锚点的常量 s，在本模式下
   *   保持修复前的误差量级（几何与反解不再自洽，但都不比之前差）。
   *
   * 见 `render/tilePlacement.ts` 的文件头。
   */
  perTilePlacement?: boolean;
  /**
   * 视锥剔除细化（第一期，默认 false，见 issue #25）。
   * 开启后视野外的瓦片不再继续请求/细化子瓦片，大幅减少转头时的无效下载、解析与上传。
   *
   * 这不是 bug 修复，属于「另一种可选策略」，所以默认关闭（AGENTS.md 不变式 ①）：
   * 不传时全向加载的老路径逐字不变。
   */
  cullRefine?: boolean;
  /** `cullRefine` 的别名，两者取或 */
  frustumCullRefine?: boolean;
  /**
   * 手势期间静默（**默认 true**）：宿主拖拽 / 缩放 / 旋转进行中时，暂停新瓦片入队
   * 并跳过瓦片淡入；松手后的下一帧自动补齐。
   *
   * 解决的是「边拖边加载」：拖拽时视野每帧都变、触发的请求最多，而解析、建几何、
   * 传纹理都在主线程，正好和拖拽渲染抢同一个线程。冻结之后拖拽只剩渲染。
   *
   * 默认值变更（0.4.x）：以前是 false。**方向是「默认更跟手」**——动画与交互优先，
   * 视野外的瓦片晚一点到用户也看不见，而拖拽掉帧是立刻能感觉到的。这属于把
   * 「先有功能、没考虑手感」的旧默认纠正过来（AGENTS.md 不变式 ① 允许的默认修复）。
   * 需要旧行为（边拖边细化）时显式传 `false`。
   *
   * 适配层负责判定「用户手势」：MapLibre 的 `easeTo` / `flyTo` 也会触发 `movestart`，
   * 而程序驱动的镜头巡游期间必须继续细化，否则整场演出都在等松手。
   */
  calmWhileInteracting?: boolean;
  /**
   * 自适应交互细化与 CPU 帧预算保护（**默认 false**，严守不变式①）。
   *
   * 设为 `true` 或配置对象时，取代 `calmWhileInteracting` 的全量硬冻结：
   *   1. 滚轮/双指缩放时保持**画面中心凹后台预取**（边缘仍静默），避免等停手才开始发 HTTP 请求；
   *   2. 相机运动/缩放期间按 `frameCostMs` 帧预算软提交（且避让未完成分带上传的 RGBA 大图），边拉近边变清晰；
   *   3. 内置 **CPU 尖峰熔断与迟滞恢复**：一旦单帧或 EMA 超过预算立刻自动回退为严格静默，绝不把 CPU 卡顿带回来；
   *   4. 停稳后缩短静默窗口并按帧余量加速清空积压瓦片。
   */
  adaptiveInteraction?: boolean | AdaptiveInteractionOptions;
  /**
   * 加载期主线程切片预算（毫秒），默认 8；0 = 关闭切片。
   * 见 `S3MTilesetOptions.loadSliceBudgetMs`，这一项是图层级默认值。
   */
  loadSliceBudgetMs?: number;
  /**
   * 相机运动期间的加载切片预算（毫秒），默认等于 `loadSliceBudgetMs`（即不做区分）。
   *
   * 典型值 2~3：运动时每帧 16ms 要留给动画与输入，加载只拿这一小片；停下后自动恢复。
   * **调小而不是暂停**——暂停会让积压的请求在停住的一刻一次性放闸（「一停就狂加载」）。
   * 适配层用 `movestart` / `moveend` 驱动（程序驱动的镜头动画也算运动）。
   */
  movingSliceBudgetMs?: number;
  /**
   * 单帧最多新建多少个瓦片请求，默认 `Infinity`（不限制 = 旧行为）。
   *
   * 镜头停住的瞬间 `needRefine` 会同时为几十上百块瓦片成立，一帧全灌进队列，
   * 接下来几秒主线程全是解析 / 建几何 / 传纹理 —— 体感是「刚停下来反而更卡」。
   * 典型值 3~6：补细节慢一点，但峰值被摊平。
   */
  maxEnqueuePerFrame?: number;
  /**
   * 是否对瓦片逐顶点烘焙精确 Web 墨卡托偏移（消除全球大尺度下的视差游动/呼吸效应）。
   * - undefined（默认）：自动判定。当瓦片集根节点包围球半径 > 25 km 时自动启用，<= 25 km 时保持关闭（逐字节保持原有 ENU 顶点缓冲不变）。
   * - true：强制开启。
   * - false：强制关闭。
   */
  bakeMercator?: boolean;
  /**
   * 每个数据集驻留三角形总数的软上限（默认不限制）。
   * 见 `S3MTilesetOptions.maxTriangles`：瓦片数管不住的场景（精模、大面片）用这条刹车。
   */
  maxTriangles?: number;
  /**
   * 每个数据集驻留显存/内存字节总数的软上限（默认 Infinity = 不限制）。
   * 包含几何顶点缓冲（精确字节）与纹理显存估计。
   * 超限时在每帧末尾（make-before-break）主动回收非显示的瓦片及其独占纹理。
   */
  maxMemory?: number;
  /**
   * 纹理缓存条数上限（默认 128）。一条对应一张已解码的瓦片纹理，
   * 1024² 的 RGBA 一张约 4MB，128 条就是 512MB 显存 —— 低端设备建议 32~48。
   * 与 `maxTextureSize` 配合使用：后者降单张尺寸，这条降张数。
   */
  maxImageCache?: number;
  /**
   * 各向异性过滤上限（默认不封顶，取 GPU 报的最大值，通常 16）。
   * 移动端封到 4 或 8 肉眼通常无差，采样成本明显下降。只影响**之后创建**的纹理。
   */
  anisotropyCap?: number;
  /**
   * 纹理长边像素上限（默认不限制）。
   * 非图集的 RGBA / WebP 纹理会按 2× 盒式滤波逐次减半到上限内；DXT 压缩直传与
   * 图集（UV 已重映射）不受影响。手机上 1024 与 2048 肉眼几乎无差，显存差 4 倍。
   */
  maxTextureSize?: number;
  /**
   * 光照模型（默认 `'pbr'`）。
   *
   * - `'pbr'`：`MeshStandardMaterial`，GGX + 环境球谐，质感最好也最贵
   * - `'lambert'`：`MeshLambertMaterial`，只保留漫反射 + 平行光，片元开销约省一半；
   *   白模 / 纯色 / 按高度着色这类不需要高光的模式肉眼差别很小
   *
   * **图层级**：只定这一层，同页多个图层各用各的，互不覆盖；构造时不会写模块级
   * 默认（`setMaterialQuality`）。不传 = 跟随模块级默认，老用法照旧有效。
   * 只影响**之后创建**的材质 —— 已加载的瓦片要重载，或在图层上调
   * `setMaterialQuality()` 原位重建。
   */
  materialQuality?: 'pbr' | 'lambert';
  /**
   * 可选的运动模糊后处理（**默认关闭**，不传 = 渲染路径与旧版逐字一致）。
   *
   * 低端 / 移动设备帧率低，运动物体的卡顿（judder）与边缘闪烁（shimmer）靠
   * 「帧间残影」在感知层面填补 —— 它不提升分辨率 / 几何 / 静态画质，只对
   * 正在运动的画面有效，所以只在低端设备上按需开启。
   *
   * - `mode: 'afterimage'`（缺省）：当前帧 + 上一帧全屏混合，几乎零边际 GPU 成本；
   *   不是方向感知的，快速平移时是「拖影」。
   * - `mode: 'velocity'`：按上一帧 ↔ 当前帧相机矩阵逐像素反推屏幕速度，沿速度方向
   *   多 tap 采样（方向感知的真·运动模糊，只覆盖相机运动）。
   * - `damp`：拖尾长度（仅 afterimage），`'auto'`（缺省）按实时 FPS 收敛 ——
   *   帧率越低拖影越长；数值会被钳到 [0, 0.98]。
   * - `maxOffset`：拖影上限（仅 velocity），速度向量的最大屏幕偏移，取绘图缓冲
   *   宽度的百分比，缺省 `0.05`（屏宽 5%），数值钳到 [0, 1]。快速甩动地图时
   *   想要更长 / 更短的拉丝就调它 —— 不传时行为与旧版一致。
   *
   * 运行时可用 `setMotionBlur()` 开关（null = 关闭并释放显存）。仅 WebGL2：
   * WebGL1 上静默回退直渲。
   */
  motionBlur?: MotionBlurOptions;
  /**
   * 颜色管线（默认 `'linear'`）。
   *
   * - `'linear'`：纹理 sRGB 解码 → 线性 PBR 光照 → linear→sRGB 输出（three 标准姿势）
   * - `'direct'`：官方 iClient3D 的 sRGB 直乘管线，同时把纹理解码关掉（字节值原样进
   *   shader）。`lightingPreset: 'supermap'` 会选它
   *
   * **图层级**：只定这一层，同页多图层各用各的；不传 = 跟随模块级默认。
   * 已加载瓦片可以在运行时用 `setColorPipeline(q, { duration })` 平滑切过去
   * （重建材质 + 重传纹理，不重新下载瓦片）。
   */
  colorPipeline?: 'linear' | 'direct';
  /** 自定义瓦片构建器（测试 / 服务端渲染时注入） */
  buildTile?: BuildTileFn | null;
  /**
   * 可选：业务属性查询配置（iServer 数据服务）。
   * 配上之后才能用 `colorByField()` 按业务字段着色 —— 属性值不在 S3M 瓦片里，只能去数据服务查。
   */
  attributes?: AttributeQueryOptions;
  /** 宿主请求重画的信号。MapLibre 传 `() => map.triggerRepaint()`；纯 three 宿主传自己的渲染循环 */
  onRequestRepaint?: () => void;
  /** 地图朝向（弧度），用于让灯光跟着视角走。不传则灯光方向固定 */
  getBearing?: () => number;
  /**
   * 鉴权适配函数（全局默认，数据集可用自己的 `authenticate` 覆盖）。
   * 内核主线程发出的全部请求（配置 scp / 瓦片 / 子图集 / 棱线缓存 / 属性查询）
   * 发出前都过一遍，可改写 URL（加 `?token=`）或附加请求头。
   * 不传 = 行为与旧版完全一致。见 `AuthenticateFn`。
   */
  authenticate?: AuthenticateFn;
  onStats?: (stats: Stats) => void;
  onReady?: (entry: S3MDatasetEntry) => void;
  onPick?: (result: PickResult | null) => void;
  onError?: (error: unknown) => void;
  /**
   * 首次出现瓦片后自动预热另一种 `shading` 变体（默认开）。
   *
   * `flat` / `smooth` 是编译期变体，不预热的话第一次 `setStyle({ shading })` 会同步
   * 编译着色器、卡一帧。预热在首帧之后异步做，期间跳一两帧渲染，肉眼不可见。
   */
  prewarmShading?: boolean;
  /**
   * LOD 细化过渡策略：
   * - 'binary'（默认）：整节点二值切换
   * - 'incremental'：增量细化（primary / fallback 双列表 + LEQUAL 深度推移）
   */
  lodTransition?: 'binary' | 'incremental';
  fallbackOffset?: { factor?: number; units?: number };
}

/* ------------------------------------------------------------------ 内部类型 */

export interface PickableRef {
  datasetId: string;
  mesh: THREE.Mesh;
  tile: ParsedTile;
  skeletonName: string;
}

export interface MeshUserData {
  pickId?: number;
  datasetId?: string;
  skeletonName?: string;
  geoRef?: GeoPackageEntry;
  tileRef?: ParsedTile;
  primitiveType?: number;
  /** 点云对象（THREE.Points）：不吃面着色，也没有棱可描 */
  isPointCloud?: boolean;
  /** CPU 端现算的棱线对象（等宽线 Mesh） */
  edges?: THREE.Object3D | null;
  /** 背面外扩轮廓壳（edges 含 'hull' 时挂上） */
  edgeHull?: THREE.Mesh | null;
  /** 数据自带棱线包（此时不再用 EdgesGeometry 现算） */
  nativeEdges?: boolean;
  /** 数据本身有没有棱线包（不受 forceCpuEdges 影响，用来运行中切换时重算 nativeEdges） */
  nativeEdgesRaw?: boolean;
  /** 数据自带的棱线对象本身 */
  isEdgeLines?: boolean;
  /** CPU 现算的等宽棱线（与 isEdgeLines 区分，便于刷新样式） */
  isThickEdge?: boolean;
  /** 背面外扩轮廓壳（edges 含 'hull' 时挂上） */
  isEdgeHull?: boolean;
  /** 选中单体的棱线对象 */
  isSelectionEdge?: boolean;
  /** 该网格正在淡入时占用的动画通道 key，瓦片淘汰时要回收 */
  tileFadeKey?: string;
  /**
   * 所属数据集自己覆盖的 opacity（0~1）。
   *
   * 存在即表示「这块网格的混合开关由数据集说了算」：图层改透明度、瓦片淡入结束都
   * 不能把它踩回不透明（否则 alpha 被忽略，看着一点不透明）。见 `DatasetStyle`。
   */
  s3mDatasetOpacity?: number;
  /** 所属数据集自己覆盖的 shading：存在即表示图层切换 shading 时这块不跟 */
  s3mDatasetShading?: 'flat' | 'smooth';
  pickMaterial?: THREE.Material;
  [key: string]: unknown;
}

export interface PathFollowOptions {
  /** 走完全程的时长（毫秒）。不传则按 speed 或默认 2000ms 推算 */
  duration?: number;
  /** 线速度（米/秒）。给了 duration 就以 duration 为准 */
  speed?: number;
  /** 是否循环 */
  loop?: boolean;
  /** 是否把折线首尾相连 */
  closed?: boolean;
  /** 可选样条弧线平滑（默认 false，不传保持原折线）；传 true 或细分参数启用向心 Catmull-Rom */
  smooth?: boolean | PathSmoothOptions;
  /** 缓动曲线：作用在**已走距离**上，默认 linear（恒速） */
  easing?: EasingName | EasingFn;
  /** 路径整体偏移（米），相当于路径原点 */
  offset?: [number, number, number];
  /** 单次走完（非循环）时回调 */
  onComplete?: () => void;
}

/* ------------------------------------------------------------------ 图层 */

