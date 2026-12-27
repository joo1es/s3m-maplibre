/**
 * S3M × three 场景查看器（宿主无关渲染内核）
 *
 * 这是 s3m-three 的核心：把 S3M 瓦片渲染进一个普通的 three 场景，
 * 不依赖 MapLibre / Mapbox 或任何地图宿主。坐标链路：
 *
 *   S3M 顶点（数据集局部 ENU，米）
 *     → 数据集 Group 偏移：把各数据集锚点对齐到「场景锚点」
 *     → L 矩阵：ENU → 世界坐标（由宿主通过 GeoAdapter 定义）
 *     → 宿主的 world→clip 矩阵（每帧由宿主喂进来）
 *
 * 关键点：three 场景原点固定在**场景锚点**（第一个数据集的位置），
 * 所有顶点只保留「相对锚点的米」，避免 float32 在大坐标下的抖动（RTC 思路）。
 * 多数据集叠加时，每个数据集一个 Group，用 position 承担锚点差。
 *
 * 与宿主的全部接触点只有三个，都是注入式的：
 *   - `onRequestRepaint`  宿主需要重画的信号（MapLibre 就是 triggerRepaint）
 *   - `getBearing`        地图朝向，用来让灯光跟着视角走（可选）
 *   - `GeoAdapter`        经纬度 ↔ 世界坐标（见 GeoAdapter.ts，有墨卡托兜底）
 *
 * MapLibre / Mapbox 的胶水层在 s3m-maplibre 包的 S3MLayer.ts。
 */
import * as THREE from 'three';
import { S3MTileset } from '../tileset/S3MTileset.js';
import { normalizeRenderOrder } from '../tileset/TileVisibility.js';
import { createDatasetUniforms } from './DatasetStyle.js';
import type { TileNode, TileVisibilityTest } from '../tileset/S3MTileset.js';
import type { AuthenticateFn } from '../core/AuthFetch.js';
import { setSplatViewport } from './GeometryBuilder.js';
import { setMaxAnisotropy, setCompressedTexturesSupported, setAstcTexturesSupported, setTextureOffThreadDecode, setMaxTextureSize as setTextureSizeCap } from './TextureFactory.js';
import { flushBandedUploads, hasPendingBandedUploads, pumpBandedUploads } from './AtlasUpload.js';
import { IdleWaiter } from './viewer/IdleWaiter.js';
import type {
  IdleInteractPolicy,
  WaitForIdleOptions,
  WaitForIdleResult,
  WaitForIdleStatus,
} from './viewer/IdleWaiter.js';
import { perf } from '../core/perf.js';
import { setAtlasOffThreadDecode } from '../core/atlasDecodeCache.js';
import { getMaterialQuality, normalizeMaterialQuality, getColorPipeline, normalizeColorPipeline } from './StyleMaterial.js';
import type { LightingPreset } from './lightingPreset.js';
import { LightRig } from './viewer/LightRig.js';
import { HeightIndex } from './viewer/HeightIndex.js';
import { SplatLayer } from './viewer/SplatLayer.js';
import { EdgeDecorator } from './viewer/EdgeDecorator.js';
import { PickService } from './viewer/PickService.js';
import { SelectionDecorator } from './viewer/SelectionDecorator.js';
import { AnalysisService } from './viewer/AnalysisService.js';
import { OPACITY_EPS, isPointCloudObject, styledMaterialOf } from './viewer/materialHelpers.js';
import { TilePlacement } from './viewer/TilePlacement.js';
import { PathFollow } from './viewer/PathFollow.js';
import { TileRegistry } from './viewer/TileRegistry.js';
import { StyleController } from './viewer/StyleController.js';
import { CommitScheduler } from './viewer/CommitScheduler.js';
import { OverlayLayer } from './overlay/OverlayLayer.js';
import type { PathSpec } from './viewer/PathFollow.js';
import type {
  AdaptiveInteractionOptions,
  CpuGuardDiagnostics,
  DatasetDiagnostics,
  InteractionKind,
  LightOptions,
  S3MViewerOptions,
  PickResult,
  PickableRef,
  PathFollowOptions,
  DepthMode,
  MeshUserData,
  ViewerDiagnostics,
} from './viewer/types.js';
import { decodeTextureWithWorker, decodeAtlasesWithWorker } from '../worker/S3MWorkerClient.js';
import { resolveTileCache } from '../core/TileCache.js';
import {
  STYLE,
  DEFAULT_STYLE,
  createSharedUniforms,
  createOutlineMaterial,
} from './StyleMaterial.js';
import type {
  OutlineMaterial,
  StyleMode,
  S3MStyle,
  EdgeModes,
  EdgesOption,
  MaterialQuality,
  ColorPipeline,
} from './StyleMaterial.js';
import { isOwnedPointCloudMaterial } from './PointCloudMaterial.js';
import type { DegradationKind, UnsupportedPolicy } from '../core/degradations.js';
import { Picker, normalizePickCacheSize } from './Picker.js';
import { disposeDepthPassResources } from './analysis/DepthPass.js';
import type { GpuEdgePass } from './GpuEdgePass.js';
import { MotionBlurPass, normalizeMotionBlur, autoMotionBlurDamp } from './MotionBlurPass.js';
import type { MotionBlurOptions, MotionBlurConfig } from './MotionBlurPass.js';
import { PresenterTarget } from './PresenterTarget.js';
import type { ViewerPresenter, PresenterContext } from './PresenterTarget.js';
import { Animator } from '../anim/Animator.js';
import type {
  ClipOptions,
  LineOfSightOptions,
  LineOfSightResult,
  LngLatAlt,
  MeasureResult,
  SkylineResult,
  Vec3,
  ViewshedResult,
} from '../analysis/index.js';
import type { Channel, TransitionOptions } from '../anim/Animator.js';
import { Path } from '../anim/Path.js';
import type { LineSharedUniforms, ThickLineMaterial } from './EdgeLines.js';
import { GPUPathManager } from './GPUPathManager.js';
import type { GPUPathOptions } from './FeatureStyleManager.js';
import { AttributeQuery } from '../core/AttributeQuery.js';
import type { AttributeQueryOptions } from '../core/AttributeQuery.js';
import type {
  GeoPackageEntry,
  SegmentBox,
  Stats,
  StyleUniforms,
} from '../core/types.js';

import { lngLatFromWorld, worldFromLngLat, worldOffsetToEnu, type GeoAdapter } from './GeoAdapter.js';
import type { SceneAnchorLike } from './tilePlacement.js';

import {
  DatasetManager,
  normalizeDatasetOptions,
  type DatasetAlignment,
  type S3MDatasetOptions,
  type S3MDatasetEntry,
} from './DatasetManager.js';

import {
  FeatureStyleManager,
  type FeatureStyle,
  type ColorByFieldOptions,
  type ThematicResult,
  type BatchAudit,
  type FieldFilterOptions,
  type FieldFilterResult,
  type FieldElevationOptions,
  type FieldElevationResult,
  type S3MFilter,
  extractEulerAngles,
} from './FeatureStyleManager.js';

import {
  GroundManager,
  type GroundMode,
  type GroundOptions,
} from './GroundManager.js';

export type {
  DatasetAlignment,
  S3MDatasetOptions,
  S3MDatasetEntry,
} from './DatasetManager.js';

export type {
  FeatureStyle,
  ColorByFieldOptions,
  ThematicLegendEntry,
  ThematicResult,
  BatchConflict,
  BatchAudit,
  FieldFilterOptions,
  FieldFilterResult,
  FieldElevationOptions,
  FieldElevationResult,
  S3MFilter,
} from './FeatureStyleManager.js';

export type {
  GroundMode,
  GroundOptions,
} from './GroundManager.js';

export { GroundManager, DatasetManager, FeatureStyleManager };

/* 公共类型定义在 viewer/types.ts；这里 re-export 保持既有 import 路径不变 */
export type {
  AdaptiveInteractionOptions,
  CpuGuardDiagnostics,
  DatasetDiagnostics,
  InteractionKind,
  PickResult,
  LightOptions,
  S3MViewerOptions,
  PickableRef,
  PathFollowOptions,
  DepthMode,
  ViewerDiagnostics,
} from './viewer/types.js';
export type { MotionBlurOptions, MotionBlurConfig } from './MotionBlurPass.js';
export type { ViewerPresenter, PresenterContext } from './PresenterTarget.js';

/** 稳健归一化 depthMode 入参，默认 'scene' */
export function normalizeDepthMode(mode?: unknown): DepthMode {
  if (mode === 'clear') return 'clear';
  if (mode === 'auto') return 'auto';
  return 'scene';
}

/* ------------------------------------------------------------------ 可动画的样式键 */


/** 可动画的单体属性 */
const FEATURE_PROPS = ['translation', 'elevation', 'opacity', 'color', 'rotation'] as const;
type FeatureProp = (typeof FEATURE_PROPS)[number];

/**
 * 宿主无关的 SuperMap S3M Three.js 渲染内核。
 * 负责瓦片树调度、几何/纹理构建、着色器样式、GPU 单体拾取、空间分析、动画与覆盖物管理。
 */
export class S3MViewer {
  readonly options: S3MViewerOptions;
  readonly pickable: boolean;
  onStats: (stats: Stats) => void;
  onReady: (entry: S3MDatasetEntry) => void;
  onPick: (result: PickResult | null) => void;
  onError: (error: unknown) => void;

  /** 宿主地理坐标适配器；mount 前由宿主注入，null = 标准 Web 墨卡托兜底 */
  geo: GeoAdapter | null = null;
  /** 宿主画布与 WebGL 上下文，mount() 时绑定 */
  canvas: HTMLCanvasElement | null = null;
  renderer: THREE.WebGLRenderer | null = null;
  scene: THREE.Scene | null = null;
  camera: THREE.Camera | null = null;
  picker: Picker | null = null;

  readonly uniforms: StyleUniforms;
  /** 当前**显示**的样式（动画推进中会逐帧变） */
  style: S3MStyle;
  /** 用户想要的样式（getStyle 返回它，动画目标以它为准） */
  private _styleTarget: S3MStyle;
  readonly outlineMaterial: OutlineMaterial;

  /** 等宽线共享的分辨率 uniform（全局棱线 + 选中棱线共用） */
  readonly lineShared: LineSharedUniforms;
  /** 全局棱线材质（外观 uniform 的持有者，逐网格棱线材质共享它的对象） */
  readonly edgeMaterial: ThickLineMaterial;
  /** 选中棱线材质（同上，选中棱线的逐网格材质共享它的对象） */
  readonly selectionEdgeMaterial: ThickLineMaterial;
  /** 棱线装饰（见 viewer/EdgeDecorator.ts） */
  private readonly _edges: EdgeDecorator;

  /** 3D 物理地表面 / 基坑开挖管理器 */
  readonly groundManager: GroundManager;

  /**
   * 三维覆盖物底座（见 render/overlay/OverlayLayer.ts）。
   *
   * 它不预设任何图元形态：飞线、光柱、范围罩子、glb 模型都走 `overlay.add()`，
   * 使用者自己造 three 对象，这里只负责锚点、重锚补偿、帧驱动和生命周期。
   * 只依赖 scene / 锚点 / 重绘三样设施，不认 smid 与瓦片。
   */
  readonly overlay: OverlayLayer;
  /** 多数据集生命周期与锚点管理器 */
  private readonly _datasetManager = new DatasetManager();
  /**
   * 本图层的光照模型档位。
   *
   * `undefined` = 没指定，跟随模块级默认（`getMaterialQuality()`）—— 老代码
   * `setMaterialQuality('lambert')` 一行改全场的用法靠这条继续有效。
   * 传了值就只认自己，多图层同页各用各的，互不覆盖。
   */
  private _materialQuality: MaterialQuality | undefined;
  private _lodTransition: 'binary' | 'incremental';
  private _fallbackOffset?: { factor?: number; units?: number };
  /**
   * 本图层的颜色管线。
   *
   * `undefined` = 没指定，跟随模块级默认（`getColorPipeline()`）。
   * 与 materialQuality 同理：传了值就只认自己，同页多图层互不污染 —— 这条尤其重要，
   * 因为 `lightingPreset: 'supermap'` 会同时改管线、纹理解码方式与各向异性，
   * 以前是三个模块级全局一起被改写。
   */
  private _colorPipeline: ColorPipeline | undefined;
  /** fade-through 编排的代次：中途再切一次，旧编排作废（与 setMode 同一套） */
  private _pipelineGen = 0;
  /** 在途过渡的结清回调：新调用 / unmount 时调用，保证旧 Promise 一定 resolve */
  private _settleModeTransition: (() => void) | null = null;
  private _settlePipelineTransition: (() => void) | null = null;
  /** 空间分析（量算 / 通视 / 裁剪 / 天际线 / 可视域），见 viewer/AnalysisService.ts */
  private readonly _analysis: AnalysisService;
  /** 单体样式、专题着色与状态纹理管理器 */
  private readonly _featureStyleManager: FeatureStyleManager;
  /** GPU 路径动画管理器 */
  readonly gpuPathManager: GPUPathManager = new GPUPathManager();
  private _customPathTime = false;

  /** 兼容 datasets 映射表暴露 */
  get datasets(): Map<string, S3MDatasetEntry> {
    return this._datasetManager.datasets;
  }

  /** 场景主锚点（ENU 原点对应的世界坐标） */
  get sceneAnchor(): SceneAnchorLike | null {
    return this._datasetManager.sceneAnchor;
  }
  set sceneAnchor(val: SceneAnchorLike | null) {
    this._datasetManager.sceneAnchor = val;
    if (val) {
      for (const entry of this.datasets.values()) {
        this._datasetManager.layoutDataset(entry, this.geo);
      }
    }
    this._placement.reapply();
    this._heights.refreshAll();
  }

  /** 拾取表 / pickId 池 / 射线求交（见 viewer/PickService.ts） */
  private readonly _picks: PickService;
  /** SMID → 包含它的网格。改单个单体样式时只重算这几块，不用全量扫 */
  private readonly _smidMeshes = new Map<number, Set<THREE.Mesh>>();
  /** 世界高度范围增量维护（见 viewer/HeightIndex.ts） */
  private readonly _heights: HeightIndex;
  /** 选中态与装饰（见 viewer/SelectionDecorator.ts） */
  private readonly _sel: SelectionDecorator;

  /** setMode 编排的代次，用来作废被新调用顶掉的旧编排 */
  private _modeGen = 0;
  /** `shading` 另一种变体是否已预热（每个 viewer 只做一次） */
  private _shadingPrewarmed = false;
  /** 是否允许自动预热（选项 `prewarmShading`，默认开） */
  private _prewarmShadingEnabled = true;
  /** 预热进行中：期间跳过渲染，避免把「翻转后的变体」画到屏幕上 */
  private _prewarming = false;
  /** `feature.<smid>.path` → 路径规格（unmount 与移除样式时都要清，所以留在宿主） */
  private readonly _pathSpecs = new Map<string, PathSpec>();
  /** 沿路径运动（CPU 补间 + GPU 实例化），见 viewer/PathFollow.ts */
  private readonly _paths: PathFollow;
  /** 瓦片注册 / 注销，见 viewer/TileRegistry.ts */
  private readonly _tiles: TileRegistry;
  private readonly _idleWaiter: IdleWaiter;
  /** 交互静默、瓦片提交闸门与异步着色器预编译调度器（见 viewer/CommitScheduler.ts） */
  private readonly _commits: CommitScheduler;
  /** 图层视觉状态（样式补间 / uniform / 不透明度 / 材质档位），见 viewer/StyleController.ts */
  private readonly _styles: StyleController;

  /** 点云对象集合：透明度动画时只刷它们，避免每帧遍历全部 pickables */
  private readonly _pointClouds = new Set<THREE.Points>();
  /**
   * 3DGS 泼溅对象（`InstancedMesh`）。
   *
   * 单独一份集合，**不能**塞进 `_pointClouds`：那个集合的语义是 `THREE.Points`
   * （样式 / 拾取 / 卸载都按 `isPoints` 判），而泼溅是 `InstancedMesh`，
   * `isPointCloudObject()` 返回 false —— 以前它一个集合都进不去，于是
   * `SplatLayer.sort()` 永远遍历空集，泼溅从来就没排过序（移动中 alpha 混合顺序错，
   * 画面是彩色噪点）。
   */
  private readonly _splatMeshes = new Set<THREE.Object3D>();
  /** 泼溅排序调度（见 viewer/SplatLayer.ts；通过宿主 triggerRepaint 衔接后台排序完成重绘） */
  private readonly _splats = new SplatLayer(() => this.triggerRepaint());
  /** 泼溅排序集合元组复用，避免每帧分配新数组 */
  private readonly _splatCollections: readonly Iterable<THREE.Object3D>[];
  /** 缓存 canvas CSS 宽高（通过 ResizeObserver 更新），避免每帧读 clientWidth/clientHeight 触发浏览器强制同步回流 */
  private _resizeObserver: ResizeObserver | null = null;
  private _observedCanvas: HTMLCanvasElement | null = null;
  private _cachedCssW = 0;
  private _cachedCssH = 0;
  private _cssSizeValid = false;
  /** depthMode === 'auto' 按数据集缓存的地面类判定结果，避免每帧拼串与执行正则 */
  private readonly _autoDepthCache = new WeakMap<
    object,
    { config: unknown; url: string | undefined; isV1: boolean; clear: boolean }
  >();
  /** 逐帧复用的局部相机 ENU / 视锥判定上下文，消除每数据集每帧的闭包与临时对象分配 */
  private readonly _localCamEnu: [number, number, number] = [0, 0, 0];
  private _activeEntryOffset: readonly [number, number, number] = [0, 0, 0];
  private _activeMvpElems: ArrayLike<number> = [];
  private readonly _tileVisibilityTest: TileVisibilityTest = (center, radius, node) => {
    const f = this._frustum!;
    const v = this._cullTestVec!;
    let worldX: number;
    let worldY: number;
    let worldZ: number;
    let worldRadius = radius;

    if (node?.group && node.group.parent) {
      v.set(center.x, center.y, center.z).applyMatrix4(node.group.matrixWorld);
      worldX = v.x;
      worldY = v.y;
      worldZ = v.z;
      const cachedScale = (node.group.userData as { placementMaxScale?: number } | undefined)?.placementMaxScale;
      worldRadius *= cachedScale !== undefined ? cachedScale : node.group.matrixWorld.getMaxScaleOnAxis();
    } else {
      worldX = center.x + this._activeEntryOffset[0];
      worldY = center.y + this._activeEntryOffset[1];
      worldZ = center.z + this._activeEntryOffset[2];
    }

    // 边界余量：按球半径的 15% 且至少保留 10 米余量，避免视野边缘临界抖动与转头瞬间缺块
    const margin = Math.max(worldRadius * 0.15, 10);
    const limit = -(worldRadius + margin);

    const planes = f.planes;
    for (let i = 0; i < 6; i++) {
      const p = planes[i]!;
      const dist = p.normal.x * worldX + p.normal.y * worldY + p.normal.z * worldZ + p.constant;
      if (dist < limit) return false;
    }
    return true;
  };
  private _activeTanHalfFov = Math.tan(Math.PI / 8);
  private readonly _screenCenterWeight = (
    center: { x: number; y: number; z: number },
    node?: { group?: THREE.Object3D; sphere?: { radius?: number } | null; cullSphere?: { radius?: number } | null },
    radius?: number
  ): number => {
    const v = this._cullTestVec!;
    let wx: number;
    let wy: number;
    let wz: number;
    if (node?.group && node.group.parent) {
      v.set(center.x, center.y, center.z).applyMatrix4(node.group.matrixWorld);
      wx = v.x;
      wy = v.y;
      wz = v.z;
    } else {
      wx = center.x + this._activeEntryOffset[0];
      wy = center.y + this._activeEntryOffset[1];
      wz = center.z + this._activeEntryOffset[2];
    }
    const r =
      typeof radius === 'number' && Number.isFinite(radius) && radius > 0
        ? radius
        : (node?.cullSphere?.radius ?? node?.sphere?.radius ?? 0);
    let dist = Infinity;
    if (r > 0 && this.camera) {
      const cp = this.camera.position;
      const dx = wx - cp.x;
      const dy = wy - cp.y;
      const dz = wz - cp.z;
      dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      // 相机位于大瓦片包围球内部或紧贴表面（例如拉近仰视地标建筑）：
      // 球心可能偏离画面中心甚至落到相机背后，但建筑本体铺满屏幕中央，必须给最高权重 1.0。
      if (dist <= r * 1.25) return 1;
    }
    const mvpElems = this._activeMvpElems;
    const cw = mvpElems[3]! * wx + mvpElems[7]! * wy + mvpElems[11]! * wz + mvpElems[15]!;
    if (!(cw > 1e-5)) {
      return r > 0 && dist <= r * 2 ? 0.85 : 0.1;
    }
    const invW = 1 / cw;
    const ndcX = (mvpElems[0]! * wx + mvpElems[4]! * wy + mvpElems[8]! * wz + mvpElems[12]!) * invW;
    const ndcY = (mvpElems[1]! * wx + mvpElems[5]! * wy + mvpElems[9]! * wz + mvpElems[13]!) * invW;
    let ndcDist = Math.hypot(ndcX, ndcY);
    if (r > 0 && Number.isFinite(dist) && dist > 1e-3) {
      // 扣除包围球在屏幕空间的投影半径：大瓦片只要覆盖画面中心，有效偏心距归零 → 权重 1.0
      const ndcRadius = r / (dist * this._activeTanHalfFov);
      ndcDist = Math.max(0, ndcDist - ndcRadius);
    }
    return 1 / (1 + ndcDist * ndcDist * 3);
  };
  private readonly _visOptions: {
    refineCull: boolean;
    visibleCull: boolean;
    screenCenterWeight: (
      center: { x: number; y: number; z: number },
      node?: { group?: THREE.Object3D; sphere?: { radius?: number } | null; cullSphere?: { radius?: number } | null },
      radius?: number
    ) => number;
    pauseRefine: boolean;
    foveatedCenterMinWeight: number | undefined;
    maxEnqueuePerFrame: number;
  } = {
    refineCull: false,
    visibleCull: true,
    screenCenterWeight: this._screenCenterWeight,
    pauseRefine: false,
    foveatedCenterMinWeight: undefined,
    maxEnqueuePerFrame: Infinity,
  };
  /** 当前材质是否处于 transparent 状态，用来避免逐帧重复切换 program */
  private _opacityTransparent = false;

  /**
   * 统一动画调度器。
   *
   * 所有「有过渡」的样式 / 单体 / 棱线变更都经由它推进；公开 API 只写目标值，
   * 真正的逐帧写入由注册在这里的通道完成。
   */
  readonly animator = new Animator();

  /** 业务属性查询（可选，配了 `attributes` 才有） */
  attributeQuery: AttributeQuery | null = null;

  private readonly _enuMatrix = new THREE.Matrix4();
  /** 每帧复用：MVP 来自宿主，不要每帧 new（高频分配会带来 GC 抖动） */
  private readonly _frameMvp = new THREE.Matrix4();
  /** 颜色换算用的临时对象，避免每帧 new */
  private readonly _colorScratch = new THREE.Color();
  private _frame = 0;
  private readonly _fps = { value: 0, last: 0 };
  /** 光源 / 色调映射 / 环境贴图（见 viewer/LightRig.ts） */
  private readonly _lights: LightRig;

  private readonly _datasetQueue: S3MDatasetOptions[];

  /** 宿主重画信号与地图朝向，构造时注入 */
  private _onRequestRepaint: () => void = () => {};
  private _getBearing: (() => number) | undefined;
  /** 鉴权适配（全局默认），构造时注入 */
  private readonly _authenticate: AuthenticateFn | undefined;
  /** 视锥细化剔除开关，默认 false（issue #25 第一期） */
  private _cullRefine = false;
  /** 单帧最多新建多少瓦片请求（默认 Infinity = 不限制） */
  private _maxEnqueuePerFrame = Infinity;
  /** 逐帧复用：视锥与球心测试用的临时向量，避免每帧 new */
  private _frustum?: THREE.Frustum;
  private _cullTestVec?: THREE.Vector3;
  private _lodRangeScale = 1.0;
  /** 图层级降级策略，数据集可覆盖，见 `S3MViewerOptions.unsupported` */
  private readonly _unsupported: UnsupportedPolicy;
  /** LOD 判定屏幕高度的 DPR 上限。Infinity = 不截断（默认，行为同旧版） */
  private _lodPixelRatioCap = Infinity;
  /**
   * 运动模糊配置（默认 null = 关闭）。归一化后的形状见 `normalizeMotionBlur`；
   * pass 延迟到首帧才建（构造期 renderer 都还没有）。
   */
  private _motionBlurCfg: MotionBlurConfig | null = null;
  private _motionBlur: MotionBlurPass | null = null;
  /** 宿主 GL 是否支持 S3TC(+srgb) 压缩纹理直传：未挂载时为 null */
  private _s3tcSupported: boolean | null = null;
  /**
   * 使用者接管「场景 → 屏幕」的钩子（默认 null = 库自己合成）。
   * 设了就独占上屏，并且与 motionBlur 互斥 —— 两者都想接管同一步，同时开必然打架。
   */
  private _presenter: ViewerPresenter | null = null;
  /** presenter 的 RT 载体。延迟到首次 render 才建，没设 presenter 时零开销 */
  private readonly _presenterTarget = new PresenterTarget();
  /** 瓦片级放置（按每块瓦片自己的中心纬度算尺度），见 viewer/TilePlacement.ts */
  private readonly _placement: TilePlacement;
  private readonly _perTilePlacement: boolean;
  /** 本层绘制前深度缓冲的处理策略：'scene' | 'clear' | 'auto'，默认 'scene' */
  private _depthMode: DepthMode = 'scene';

  /** 宿主请求重画（MapLibre 传 triggerRepaint，纯 three 宿主传自己的渲染循环） */
  private _requestRepaint(): void {
    this._onRequestRepaint();
  }

  triggerRepaint(): void {
    this._requestRepaint();
  }

  constructor(options: S3MViewerOptions = {}) {
    this.options = options;
    this.pickable = options.pickable !== false;
    this._lodRangeScale = options.lodRangeScale ?? 1.0;
    this._unsupported = options.unsupported ?? 'warn';
    this._lodPixelRatioCap = options.lodPixelRatioCap ?? Infinity;
    this._cullRefine = options.cullRefine === true || options.frustumCullRefine === true;
    this._maxEnqueuePerFrame = options.maxEnqueuePerFrame ?? Infinity;
    // 瓦片级放置默认开启：旧行为用单一常量切平面拟合随纬度变化的墨卡托比例，属于 bug 修复
    this._perTilePlacement = options.perTilePlacement !== false;
    this._depthMode = normalizeDepthMode(options.depthMode);
    setTextureSizeCap(options.maxTextureSize ?? Infinity);
    this._motionBlurCfg = normalizeMotionBlur(options.motionBlur);
    // 只记本层档位，不写模块级全局（避免同页多图层互相覆盖）
    this._materialQuality = normalizeMaterialQuality(options.materialQuality);
    this._datasetManager.defaultMaterialQuality = this._materialQuality;
    this._lodTransition = options.lodTransition ?? 'binary';
    this._fallbackOffset = options.fallbackOffset;
    this._datasetManager.defaultLodTransition = this._lodTransition;
    this._datasetManager.defaultFallbackOffset = this._fallbackOffset;
    this._datasetManager.defaultBakeMercator = options.bakeMercator;
    this._datasetManager.defaultCompressAttributes = options.compressAttributes;
    if (options.totalMaxTiles) this._datasetManager.totalMaxTiles = options.totalMaxTiles;
    this._onRequestRepaint = options.onRequestRepaint ?? (() => {});
    this._getBearing = options.getBearing;
    this._authenticate = options.authenticate;
    this.onStats = options.onStats ?? (() => {});
    this.onReady = options.onReady ?? (() => {});
    this.onPick = options.onPick ?? (() => {});
    this.onError = options.onError ?? ((e) => console.warn('[s3m]', e));
    this._prewarmShadingEnabled = options.prewarmShading !== false;

    this.groundManager = new GroundManager(options.ground);
    if (!this.scene) {
      this.scene = new THREE.Scene();
      this.scene.add(this.groundManager.group);
    }
    this._featureStyleManager = new FeatureStyleManager(
      () => this.style.floorHeight,
      () => {
        this.picker?.invalidateCache();
        this._requestRepaint();
      },
      () => {
        if (this._sel.selection) this._sel.syncStyle();
      },
      () => this.getAllMeshes(),
      (mesh) => this._applyOverridesToMesh(mesh),
      () => this._opacityTransparent
    );

    const self = this;
    // 子模块触发重绘一律走公共 triggerRepaint（单测靠覆盖它观测重绘）
    const repaint = (): void => this.triggerRepaint();

    this.uniforms = createSharedUniforms();
    this._colorPipeline = normalizeColorPipeline(options.colorPipeline);
    this._heights = new HeightIndex(this.uniforms);
    // 纹理解码与块图集 DXT 解块优先派给共享解析 Worker（崩溃自动回主线程）
    setTextureOffThreadDecode(decodeTextureWithWorker);
    setAtlasOffThreadDecode(decodeAtlasesWithWorker);
    this.style = { ...DEFAULT_STYLE, ...(options.style ?? {}) };
    this._styleTarget = { ...this.style };
    this._splatCollections = [this._splatMeshes, this._pointClouds];
    this._opacityTransparent = (this.style.opacity ?? 1) < 0.999;
    this.animator.onActive = () => this._requestRepaint();
    this.outlineMaterial = createOutlineMaterial(this.uniforms);

    this._picks = new PickService({
      get picker() { return self.picker; },
      get camera() { return self.camera; },
      get scene() { return self.scene; },
      get canvas() { return self.canvas; },
      get sceneAnchor() { return self.sceneAnchor; },
      style: this.style,
      datasets: this.datasets,
      featureStyleManager: this._featureStyleManager,
      smidMeshes: this._smidMeshes,
      lngLatFromWorld: (x, y) => this._lngLatFromWorld(x, y),
      toCanonicalScene: (p, mesh) => this._toCanonicalScene(p, mesh),
      gpuPathPoseAt: (smid) => this._gpuPathPoseAt(smid),
      isFeatureHidden: (smid, batchId) => this._isFeatureHidden(smid, batchId),
    });

    this._edges = new EdgeDecorator({
      uniforms: this.uniforms,
      style: this.style,
      styleTarget: this._styleTarget,
      animator: this.animator,
      pickables: this._picks.pickables,
      // mount() / restoreContext() 会换掉 scene / renderer / camera，必须用 getter
      get scene() { return self.scene; },
      get renderer() { return self.renderer; },
      get camera() { return self.camera; },
      authenticate: this._authenticate,
      requestRepaint: repaint,
    });
    if (options.concurrencyPool) {
      this._datasetManager.concurrencyPool = options.concurrencyPool;
    }
    if (options.maxGlobalConcurrent !== undefined) {
      this.setMaxGlobalConcurrent(options.maxGlobalConcurrent);
    }
    if (options.tileTimeoutMs !== undefined) {
      this.setTileTimeoutMs(options.tileTimeoutMs);
    }
    this._datasetManager.tileCache = resolveTileCache(options.tileCache);
    this.lineShared = this._edges.lineShared;
    this.edgeMaterial = this._edges.edgeMaterial;
    this.selectionEdgeMaterial = this._edges.selectionEdgeMaterial;

    this.overlay = new OverlayLayer({
      get scene() { return self.scene; },
      getAnchor: () => this.sceneAnchor,
      lngLatToPoint: (p) => this.lngLatToPoint(p),
      requestRepaint: repaint,
    });
    this._sel = new SelectionDecorator({
      uniforms: this.uniforms,
      style: this.style,
      animator: this.animator,
      outlineMaterial: this.outlineMaterial,
      selectionEdgeMaterial: this.selectionEdgeMaterial,
      featureStyleManager: this._featureStyleManager,
      smidMeshes: this._smidMeshes,
      pointClouds: this._pointClouds,
      applyPointCloudStyle: (pc, selected) => this._styles.applyPointCloudStyle(pc, selected),
      onPick: (r) => this.onPick(r),
      requestRepaint: repaint,
      createSelectionEdgeMaterial: (mesh) => this._edges.createSelectionEdgeMaterial(mesh),
    });

    this._styles = new StyleController({
      animator: this.animator,
      uniforms: this.uniforms,
      style: this.style,
      styleTarget: this._styleTarget,
      outlineMaterial: this.outlineMaterial,
      edgeMaterial: this.edgeMaterial,
      groundManager: this.groundManager,
      datasetManager: this._datasetManager,
      featureStyles: this._featureStyleManager,
      picks: this._picks,
      sel: this._sel,
      edges: this._edges,
      pointClouds: this._pointClouds,
      datasets: this.datasets,
      options: this.options,
      camera: () => this.camera,
      renderer: () => this.renderer,
      scene: () => this.scene,
      opacityTransparent: () => this._opacityTransparent,
      setOpacityTransparent: (val) => { this._opacityTransparent = val; },
      nextPipelineGen: () => ++this._pipelineGen,
      shadingPrewarmed: () => this._shadingPrewarmed,
      setShadingPrewarmed: (val) => { this._shadingPrewarmed = val; },
      prewarming: () => this._prewarming,
      setPrewarming: (val) => { this._prewarming = val; },
      colorPipeline: () => this.colorPipeline,
      setColorPipeline: (val) => { this._colorPipeline = val; },
      materialQuality: () => this.materialQuality,
      setEdges: (edges, transition) => this.setEdges(edges, transition),
      select: (r, opts) => this.select(r, opts),
      invalidatePickCache: () => this.picker?.invalidateCache(),
      requestRepaint: repaint,
    });

    // 图层 profile 先落位，再建 LightRig（lightingPreset 会通过 applyRenderProfile 覆盖管线）
    this._styles.applyRenderProfile({}, true);
    this._lights = new LightRig({
      scene: () => this.scene,
      renderer: () => this.renderer,
      uniforms: this.uniforms,
      options: this.options,
      getBearing: () => this._getBearing?.(),
      repaint,
      applyRenderProfile: (p, initial) => this._styles.applyRenderProfile(p, initial),
    });
    this._lights.addToScene();

    this._styles.applyStyleUniforms();
    this._styles.registerAnimChannels();
    this.setEdges(this.style.edges);
    this._styles.applyOpacity();

    this._fps.last = performance.now();
    this._datasetQueue = normalizeDatasetOptions(options);
    this._analysis = new AnalysisService({
      sceneFromLngLat: (p) => this.lngLatToPoint(p),
      raycastDistance: (origin, dir, maxDistance) => this._picks.raycastDistance(origin, dir, maxDistance),
      requestRepaint: repaint,
      renderer: () => this.renderer,
      scene: () => this.scene,
      camera: () => this.camera,
    });
    this._paths = new PathFollow({
      animator: this.animator,
      gpuPathManager: this.gpuPathManager,
      uniforms: this.uniforms,
      styles: this._featureStyleManager,
      pathSpecs: this._pathSpecs,
      meshesOf: (smids) => this._meshesOf(smids),
      setCustomPathTime: (custom) => { this._customPathTime = custom; },
    });
    this._placement = new TilePlacement({
      perTilePlacement: () => this._perTilePlacement,
      sceneAnchor: () => this.sceneAnchor,
      geo: () => this.geo,
      datasets: () => this._datasetManager.values(),
    });
    this._commits = new CommitScheduler(
      {
        datasets: this.datasets,
        renderer: () => this.renderer,
        scene: () => this.scene,
        camera: () => this.camera,
        meshCount: () => this._residentMeshCount(),
        notifyInteraction: () => this._idleWaiter.notifyInteraction(),
        requestRepaint: repaint,
        hasPendingBandedUploads: () => hasPendingBandedUploads(),
      },
      {
        calmWhileInteracting: options.calmWhileInteracting !== false,
        sliceBudget: options.loadSliceBudgetMs ?? 8,
        movingSliceBudget: options.movingSliceBudgetMs,
        adaptiveInteraction: options.adaptiveInteraction,
      }
    );
    this._tiles = new TileRegistry({
      animator: this.animator,
      picks: this._picks,
      edges: this._edges,
      sel: this._sel,
      heights: this._heights,
      splats: this._splats,
      placement: this._placement,
      featureStyles: this._featureStyleManager,
      pointClouds: this._pointClouds,
      splatMeshes: this._splatMeshes,
      smidMeshes: this._smidMeshes,
      style: this.style,
      opacityTransparent: () => this._opacityTransparent,
      perTilePlacement: () => this._perTilePlacement,
      sceneAnchor: () => this.sceneAnchor,
      select: (r) => this.select(r),
      applyPointCloudStyle: (pc, selected) => this._styles.applyPointCloudStyle(pc, selected),
      indexMeshSmids: (mesh) => this._indexMeshSmids(mesh),
      unindexMeshSmids: (mesh) => this._unindexMeshSmids(mesh),
      // 读 `this.picker` 而不是闭包捕获实例：换上下文时 Picker 会整个换掉
      releasePickMaterial: (mesh) => this.picker?.releasePickMaterial(mesh),
      requestRepaint: repaint,
      interacting: () => this._commits.interacting,
      calmWhileInteracting: () => this._commits.calmWhileInteracting,
    });
    this._idleWaiter = new IdleWaiter({
      isIdle: () => this.isIdle(),
      isInteracting: () => this._commits.interacting,
      getStats: () => this.stats,
      triggerRepaint: repaint,
    });
    if (options.attributes) {
      this.attributeQuery = new AttributeQuery({
        ...options.attributes,
        authenticate: options.attributes.authenticate ?? this._authenticate,
      });
    }
  }

  /* ---------------------------------------------------------------- 生命周期 */

  /** 创建并配置一个绑定到给定 gl 上下文的 three renderer（mount 与上下文恢复共用） */
  private _createRenderer(canvas: HTMLCanvasElement, gl: WebGLRenderingContext | WebGL2RenderingContext): THREE.WebGLRenderer {    const r = new THREE.WebGLRenderer({
      canvas,
      context: gl as WebGLRenderingContext,
      antialias: true,
    });
    r.autoClear = false;
    r.setPixelRatio(1);
    // 允许外部传入色调映射模式，默认使用 THREE.NoToneMapping 还原真实材质与底图通透度，避免 ACESFilmic 压暗阴影与偏色
    r.toneMapping = this.options.toneMapping !== undefined ? this.options.toneMapping : THREE.NoToneMapping;
    r.toneMappingExposure = this.options.toneMappingExposure ?? 1.0;
    return r;
  }

  /** 按 GL 能力开/关 DXT 压缩直传：两个 s3tc 扩展都要在（srgb 缺了贴图会发白失配） */
  private _syncTextureCapabilities(gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    const s3tc = !!gl.getExtension('WEBGL_compressed_texture_s3tc');
    const s3tcSrgb = !!gl.getExtension('WEBGL_compressed_texture_s3tc_srgb');
    this._s3tcSupported = s3tc && s3tcSrgb;
    setCompressedTexturesSupported(this._s3tcSupported);
    setAstcTexturesSupported(!!gl.getExtension('WEBGL_compressed_texture_astc'));
    // GPU 路径纹理是 FloatType + LinearFilter：缺 OES_texture_float_linear 时采样不完整，
    // 路径动画会整条消失 —— 探测到就退回最近邻（轨迹变折线，但画得出来）
    this.gpuPathManager.setLinearFilterSupported(!!gl.getExtension('OES_texture_float_linear'));
  }

  mount(canvas: HTMLCanvasElement, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    // 重复 mount（挂了两次 canvas / 换容器）：旧 renderer 的 GL 资源没人管就是泄漏，
    // 先按 unmount 的路径清掉，再走全新挂载
    if (this.renderer) {
      this.unmount();
      (this._datasetQueue as unknown as unknown[]).length = 0;
    }
    this.canvas = canvas;
    this._observeCanvasResize(canvas);

    this.renderer = this._createRenderer(canvas, gl);
    setMaxAnisotropy(this.renderer.capabilities.getMaxAnisotropy(), this.options.anisotropyCap ?? Infinity);
    this._syncTextureCapabilities(gl);
    // 裁剪是构造期就能设的（还没 mount 时 `_applyClipping` 会先跳过），这里补挂一次
    this._analysis.applyClipping();

    this.scene = new THREE.Scene();
    this.scene.add(this.groundManager.group);
    this._lights.addToScene();
    // 覆盖物的容器跟着新 scene 走。unmount 时容器被摘掉但条目还在，
    // 所以重新 mount 要把它们挂回来
    this.overlay.attachToScene();

    this.camera = new THREE.Camera();
    this.camera.matrixAutoUpdate = false;

    this.picker = new Picker(this.renderer, { cachePatchSize: this.options.pickCacheSize });

    this._styles.applyStyleUniforms();
    for (const ds of this._datasetQueue) void this.addDataset(ds).catch((e) => this.onError(e));

    this.recomputeAnchors();
  }

  /**
   * WebGL 上下文恢复后原地换新 renderer，保留已经加载好的场景与瓦片。
   *
   * MapLibre 在 `webglcontextlost` 时会销毁 style 并丢弃自定义图层（自定义图层
   * 无法序列化进 style，所以恢复后不会自动加回）。但自定义图层的 `onRemove` 不会被
   * 调用，因此我们的 scene / 几何体 / 材质 / 纹理 / 已加载瓦片都还在内存里。
   *
   * three 的 GPU 状态是按 renderer 实例缓存的，所以只需把 renderer / picker 换成
   * 绑在新 gl 上的新实例，下一帧渲染时 three 会自动把现存的几何体、材质、纹理
   * 重新上传到新上下文 —— 不需要重建场景，也不需要重新拉瓦片。
   */
  restoreContext(gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    if (!this.canvas) {
      // 理论不会走到：没 mount 过就没有上下文可恢复
      console.warn('[s3m] restoreContext 调用过早（尚未 mount），按首次挂载处理');
      return;
    }
    try {
      // 旧上下文已失效，dispose 可能抛错，忽略即可
      disposeDepthPassResources(this.renderer);
      this.renderer?.dispose?.();
    } catch {
      /* noop */
    }
    this.renderer = this._createRenderer(this.canvas, gl);
    setMaxAnisotropy(this.renderer.capabilities.getMaxAnisotropy(), this.options.anisotropyCap ?? Infinity);
    this._syncTextureCapabilities(gl);
    // 新 renderer 的 clippingPlanes 是空的，裁剪状态要重新挂上去
    this._analysis.applyClipping();
    this.picker?.dispose();
    this.picker = new Picker(this.renderer, { cachePatchSize: this.options.pickCacheSize });
    // GPU 描边 / 运动模糊 / presenter 的 RT 绑定在旧上下文上，整体丢弃，下一帧按需重建
    this._edges.disposeGpuEdge();
    this._motionBlur?.dispose();
    this._motionBlur = null;
    this._presenterTarget.dispose();
    // 环境贴图的 PMREM 结果只活在 GPU 上（没有 CPU 副本），换了 renderer 就永久丢失 ——
    // 不重建的话 `scene.environment` 是一张空纹理，金属度一高整片发黑。
    this._lights.restoreContext();
    // 共享 uniform / 材质引用不变，three 重新编译着色器时会自然接管；
    // 这里只确保下一帧尽快驱动一次渲染。
    this._requestRepaint();
  }

  /** 解绑场景并释放全部 GPU 资源。对应 MapLibre 图层的 onRemove()。 */
  unmount(): void {
    for (const id of [...this.datasets.keys()]) this.removeDataset(id);
    this.clearCreases();
    this.groundManager.dispose();
    this.gpuPathManager.dispose();
    this.picker?.dispose();
    this.picker = null;
    this._lights.dispose();
    this.outlineMaterial.dispose();
    this._edges.disposeGpuEdge();
    this._edges.disposeEdgeGeometry();
    this._disconnectCanvasResize();
    this._commits.reset();
    this._motionBlur?.dispose();
    this._motionBlur = null;
    this._s3tcSupported = null;
    // presenter 的 RT 绑在旧上下文上，直接丢掉，下一次 render 按需重建
    this._presenterTarget.dispose();
    this.edgeMaterial.dispose();
    this.selectionEdgeMaterial.dispose();
    // 覆盖物只摘不 dispose：几何与材质是使用者造的，只有他知道要不要复用
    this.overlay.dispose();
    this.scene?.clear();
    // 拾取表 / 相机也一起清：scene 已清空，残留的 pickables 指向死网格，
    // 重新 mount 后用旧 id 查会拿到已释放的几何体
    this._picks.clear();
    this.camera = null;
    this.scene = null;
    this._sel.reset();
    this._smidMeshes.clear();
    this._heights.clear();
    // 在途的 setMode / setColorPipeline 过渡随卸载一起作废并结清：
    // animator.clear() 之后 onComplete 永不会来，调用方 await 的 Promise 会永久挂起。
    this._modeGen++;
    this._pipelineGen++;
    // 在途的 waitForIdle 随卸载一起结清，避免调用方 Promise 永久挂起
    this._idleWaiter.disposeAll();
    this._settleModeTransition?.();
    this._settlePipelineTransition?.();
    this._settleModeTransition = null;
    this._settlePipelineTransition = null;
    // 场景已经清空，还挂着的动画通道（瓦片淡入 / 单体位移）不能再对着死对象写
    this.animator.clear();
    this.animator.unregisterPrefix('tile.');
    this.animator.unregisterPrefix('feature.');
    this._pathSpecs.clear();

    disposeDepthPassResources(this.renderer);
    this.renderer?.dispose?.();
    this.renderer = null;
    this.canvas = null;
  }

  /* ---------------------------------------------------------------- 光照 */

  /**
   * @internal 光源实例的转发 —— `lighting.test.ts` 直接读这几个字段。
   * 实现全在 viewer/LightRig.ts。
   */
  get _ambientLight(): THREE.AmbientLight | null {
    return this._lights.ambient;
  }
  get _keyLight(): THREE.DirectionalLight | null {
    return this._lights.key;
  }
  get _fillLight(): THREE.DirectionalLight | null {
    return this._lights.fill;
  }

  /** @internal 光照位置按当前 bearing 重算，见 viewer/LightRig.ts */
  _updateLights(): void {
    this._lights.update();
  }

  setLightingPreset(preset: LightingPreset): void {
    this._lights.setLightingPreset(preset);
  }

  /** 动态设置光照配置 */
  setLight(options: Partial<LightOptions>): void {
    this._lights.setLight(options);
  }

  /** 获取当前光照配置快照 */
  getLight(): LightOptions {
    return this._lights.getLight();
  }

  /** 动态设置色调映射模式与曝光度 */
  setToneMapping(toneMapping: THREE.ToneMapping, exposure = 1.0): void {
    this._lights.setToneMapping(toneMapping, exposure);
  }

  /** 获取当前色调映射模式与曝光度 */
  getToneMapping(): { toneMapping: THREE.ToneMapping; toneMappingExposure: number } {
    return this._lights.getToneMapping();
  }

  /**
   * 挂 / 摘环境贴图。见 viewer/LightRig.ts（PMREM 预滤波 + 旧 RT 释放）。
   */
  setEnvironment(source: string | THREE.Texture | null, intensity = 1): Promise<void> {
    return this._lights.setEnvironment(source, intensity);
  }

  /* ---------------------------------------------------------------- 数据集 */

  /** 追加一个数据集。图层 addLayer 之前调用会抛错。 */
  async addDataset(ds: S3MDatasetOptions): Promise<S3MDatasetEntry> {
    if (!this.scene) throw new Error('[s3m] 图层尚未 addLayer，不能添加数据集');
    // 图层级默认值：数据集自己指定了就用自己的，见 `S3MViewerOptions.unsupported`
    const merged: S3MDatasetOptions = {
      ...ds,
      unsupported: ds.unsupported ?? this._unsupported,
      lodTransition: ds.lodTransition ?? this._lodTransition,
      fallbackOffset: ds.fallbackOffset ?? this._fallbackOffset,
    };
    const entry = await this._datasetManager.addDataset(
      merged,
      this.scene,
      this.geo,
      // 数据集级样式：只有被覆盖的键才分裂 uniform，其余仍与图层共享同一份引用。
      // 不传 style 时就是图层那份对象，路径与改动前逐字一致。
      ds.style ? createDatasetUniforms(this.uniforms, ds.style) : this.uniforms,
      this._lodRangeScale,
      this.options.buildTile,
      this.options.maxTiles ?? 64,
      this.options.maxConcurrent ?? 4,
      {
        onTile: (node, e) => {
          // 这块瓦片马上进场景：先把它引用的图集纹理补完整（分带上传没传完的行）。
          // 正常情况下队列是空的（空闲帧已搬完），这里只是兜底，最坏退化成整张上传。
          const commitStarted = perf.t0();
          if (this.renderer) flushBandedUploads(this.renderer);
          this._registerTile(node, e);
          perf.noteCommit(perf.t0() - commitStarted);
          this.onStats(this.stats);
          this._requestRepaint();
        },
        onTileRemoved: (node, e) => {
          this._unregisterTile(node, e);
          this.onStats(this.stats);
          this._requestRepaint();
        },
        onStats: () => {
          this.onStats(this.stats);
          this._requestRepaint();
        },
        onError: (e) => {
          this.onError(e);
          this.onStats(this.stats);
        },
        onReady: (e) => {
          // 数据集锚点刚刚就位：init 期同步加载的那块根瓦片注册时还没有锚点，
          // 摆放被跳过（见 TileRegistry.registerTile）。这里补摆一次，否则它带着
          // root 的 align 偏移沉到地下（索菲亚教堂粗模）。
          this._placement.reapply();
          this.onReady(e);
          this._heights.refreshAll();
          this.groundManager.syncAutoExcavation(this.datasets.values());
        },
        triggerRepaint: () => {
          this._requestRepaint();
        },
      },
      this.options.maxTriangles ?? Infinity,
      this.options.maxImageCache ?? 128,
      this._authenticate,
      this.options.maxMemory ?? Infinity
    );
    return entry;
  }

  /**
   * 归一化世界坐标 → 经纬度 [lng, lat]
   */
  private _lngLatFromWorld(x: number, y: number): [number, number] {
    return lngLatFromWorld(this.geo, x, y);
  }

  /** 当地图 CRS 投影切换或宿主 map 挂载后，重新计算场景锚点与各数据集 offset */
  recomputeAnchors(): void {
    this.picker?.invalidateCache();
    this._datasetManager.recomputeAnchors(this.geo);
    // 锚点变了 → 每块瓦片的 k 与 position 都要重算（关这项功能时是空转，一次遍历都不做）
    this._placement.reapply();
    this._heights.refreshAll();
    this._requestRepaint();
  }

  /**
   * 获取指定数据集的应用层附加垂直偏移（米，不含 align 基准）。
   * 若不传 id，默认获取第一个（或默认）数据集的偏移。
   */
  getDatasetHeight(id?: string): number {
    return this._datasetManager.getDatasetHeight(id);
  }

  /**
   * 设置指定数据集的应用层附加垂直偏移（米），正数抬升，负数下降。
   *
   * 语义为「在当前 align 基准之上再抬升多少米」：贴地（把模型抬到真实地面高程）
   * 不会破坏 align='top' 等对齐语义。
   */
  setDatasetHeight(idOrHeight: string | number, heightOffset?: number): void {
    this.picker?.invalidateCache();
    let id: string;
    let h: number;
    if (typeof idOrHeight === 'number') {
      id = this.datasets.keys().next().value ?? '';
      h = idOrHeight;
    } else {
      id = idOrHeight;
      h = heightOffset ?? 0;
    }
    this._datasetManager.setDatasetHeight(id, h, this.geo);
    // 不用重摆瓦片：`computeTilePlacement` 的本地 z 只与几何高度有关，`heightOffset`
    // 会在 `altitude` 与 `datasetOffset[2]` 之间抵消（见 `tilePlacement.ts`），
    // 抬升全部由 `entry.root.position.z` 承担。
    this._heights.refreshAll();
    this._syncGroundHeight();
    this._requestRepaint();
  }

  /**
   * 物理地表网格的高度跟随「主数据集的应用层抬升量」，
   * 保证贴地后地表覆盖 / 地下透视的物理关系与被抬升的模型一致。
   * `ground.trackHeight = false` 时不跟随：地表钉在当前高度，
   * 高程调整只动模型不动切割面。
   */
  private _syncGroundHeight(): void {
    if (!this.groundManager.trackHeight) return;
    const primaryId = this.datasets.keys().next().value;
    if (!primaryId) return;
    const userOffset = this._datasetManager.getDatasetHeight(primaryId);
    this.groundManager.setGroundHeight(userOffset);
  }

  /**
   * 动态设置指定数据集的垂直对齐基准（'origin' | 'bottom' | 'top' | 'center'）。
   */
  setDatasetAlign(idOrAlign: string | DatasetAlignment, align?: DatasetAlignment): void {
    this.picker?.invalidateCache();
    let id: string;
    let a: DatasetAlignment;
    if (align === undefined && (idOrAlign === 'origin' || idOrAlign === 'bottom' || idOrAlign === 'top' || idOrAlign === 'center')) {
      id = this.datasets.keys().next().value ?? '';
      a = idOrAlign;
    } else {
      id = idOrAlign as string;
      a = align ?? 'origin';
    }
    this._datasetManager.setDatasetAlign(id, a, this.geo);
    // align 基准改的是 `heightOffset`，同上：本地 z 与它无关，只有 root 的位移变
    this._heights.refreshAll();
    this._requestRepaint();
  }

  /** 按语义对齐方式（'top' | 'bottom' | 'center'）和数据源高度范围计算基准高度偏移 */
  computeAlignOffset(tileset: S3MTileset | null, align?: DatasetAlignment): number {
    return this._datasetManager.computeAlignOffset(tileset, align);
  }

  /* ---------------------------------------------------------------- 单体自定义样式 & 过滤 */

  /**
   * 为指定单体（SMID）设置独立自定义样式（颜色、拔高、透明度）。
   */
  setFeatureStyle(smid: number, style: FeatureStyle): void {
    this._featureStyleManager.setFeatureStyle(smid, style, this._meshesOf([smid]));
  }

  /** 批量为多个单体设置样式 */
  setFeaturesStyle(smids: number[], style: FeatureStyle): void {
    this._featureStyleManager.setFeaturesStyle(smids, style, this._meshesOf(smids));
  }

  /**
   * 把单体平移到新位置（米，场景 ENU 坐标的增量）。
   *
   * 平移写进状态纹理第 2 行，所以拾取、选中描边、棱线都会自动跟随——
   * 但**视锥剔除不会**：three 用的是几何原始包围球，移出包围球后整块瓦片会被剔掉。
   * 所以这里顺手把「有位移」的网格关掉 frustumCulled，归零时再恢复。
   */
  moveFeature(
    smid: number,
    translation: [number, number, number],
    transition?: TransitionOptions
  ): void {
    const key = this._ensureFeatureChannel(smid, 'translation');
    this.animator.to(key, translation, transition);
  }

  /** 让单体沿某个轴移动的便捷写法（单位米） */
  moveFeatureBy(
    smid: number,
    delta: [number, number, number],
    transition?: TransitionOptions
  ): void {
    const cur = this._featureStyleManager.getFeatureStyle(smid)?.translation ?? [0, 0, 0];
    this.moveFeature(smid, [cur[0] + delta[0], cur[1] + delta[1], cur[2] + delta[2]], transition);
  }

  /**
   * 让单体进行刚体姿态旋转（在 GPU 顶点着色器中以 pivot 轴心进行 3x3 矩阵旋转变换）。
   *
   * @param smid 单体 SMID
   * @param rotation 旋转弧度或姿态：数字（绕 Z 轴 yaw 弧度）| [rx, ry, rz] 欧拉角 | [x,y,z,w] 四元数 | Euler/Quaternion/Matrix
   * @param pivot 旋转中心轴心点 [px, py, pz]（局部坐标，默认 [0, 0, 0]）
   * @param transition 动画过渡参数
   */
  rotateFeature(
    smid: number,
    rotation:
      | number
      | [number, number, number]
      | [number, number, number, number]
      | THREE.Euler
      | THREE.Quaternion
      | THREE.Matrix3
      | THREE.Matrix4,
    pivot?: [number, number, number],
    transition?: TransitionOptions
  ): void {
    const cur = this._featureStyleManager.getFeatureStyle(smid) ?? {};
    if (pivot) {
      this._featureStyleManager.setFeatureStyle(smid, { ...cur, pivot }, this._meshesOf([smid]));
    }
    const targetEuler = extractEulerAngles(rotation);
    const key = this._ensureFeatureChannel(smid, 'rotation');
    this.animator.to(key, targetEuler, transition);
  }

  /** 让单体增量旋转的便捷写法 */
  rotateFeatureBy(
    smid: number,
    deltaRotation: number | [number, number, number],
    pivot?: [number, number, number],
    transition?: TransitionOptions
  ): void {
    const curEuler = extractEulerAngles(this._featureStyleManager.getFeatureStyle(smid)?.rotation);
    const d = typeof deltaRotation === 'number' ? [0, 0, deltaRotation] : deltaRotation;
    this.rotateFeature(
      smid,
      [curEuler[0] + d[0], curEuler[1] + d[1], curEuler[2] + d[2]],
      pivot,
      transition
    );
  }

  /**
   * 双纹理 GPU 交叉淡化（跨状态 / 专题图平滑过渡）。
   *
   * 采用双纹理 (uBatchTex + uBatchTex2 + uBatchMix) 硬件混合，
   * 即使几千上万栋建筑全量切换配色/高度/显隐/姿态，也无需在 CPU 逐单体创建通道，
   * 由 GPU 顶点与片元着色器以 60FPS 零成本硬件插值完成过渡。
   */
  crossFadeStyles(
    targetStyles: Map<number, FeatureStyle> | Record<string | number, FeatureStyle>,
    transition?: TransitionOptions
  ): void {
    const targetMap =
      targetStyles instanceof Map
        ? targetStyles
        : new Map(Object.entries(targetStyles).map(([k, v]) => [Number(k), v]));

    // prepare 与 commit 之间可能隔着几百毫秒的动画：期间瓦片会加载/淘汰，
    // 拿 prepare 时的网格快照去 commit 会写到已卸载的旧材质上，新瓦片永远拿不到目标态。
    const prepareMeshes = this.getAllMeshes();
    this._featureStyleManager.prepareCrossFade(targetMap, prepareMeshes);

    const key = 'batch.mix';
    if (!this.animator.has(key)) {
      this.animator.register(key, {
        dim: 1,
        read: (out) => {
          out[0] = this.uniforms.uBatchMix?.value ?? 0;
        },
        write: (v) => {
          if (this.uniforms.uBatchMix) {
            this.uniforms.uBatchMix.value = v[0];
          }
          this.triggerRepaint();
        },
      });
    }

    const duration = transition?.duration ?? 0;
    const wantAnim = duration > 0 || !!transition?.spring;
    if (!wantAnim) {
      if (this.animator.has(key)) this.animator.cancel(key);
      if (this.uniforms.uBatchMix) this.uniforms.uBatchMix.value = 0;
      this._featureStyleManager.commitCrossFade(targetMap, this.getAllMeshes());
      this.triggerRepaint();
      transition?.onComplete?.();
      return;
    }

    if (this.uniforms.uBatchMix) this.uniforms.uBatchMix.value = 0;
    this.animator.to(key, 1, {
      ...transition,
      onComplete: () => {
        if (this.uniforms.uBatchMix) this.uniforms.uBatchMix.value = 0;
        // 提交时重新取网格集合：prepare 期间的快照可能已卸载
        this._featureStyleManager.commitCrossFade(targetMap, this.getAllMeshes());
        this.triggerRepaint();
        transition?.onComplete?.();
      },
    });
  }

  /* ---------------------------------------------------------------- 路径运动 */
  // 实现在 viewer/PathFollow.ts；主类只留同签名转发，公共面不变。

  /**
   * 让单体沿折线运动（CPU 路径，逐帧写 `translation`）。
   *
   * 路径先做弧长参数化（见 `anim/Path.ts`）：缓动作用在「已走距离」上而不是顶点索引上，
   * 所以顶点疏密不均也不会忽快忽慢。注意不要和 `moveFeature` 同时驱动同一个单体 ——
   * 两者都写 `translation`。
   */
  followPath(
    smid: number,
    points: Path | ArrayLike<number> | Array<[number, number, number]>,
    opts: PathFollowOptions = {}
  ): void {
    this._paths.followPath(smid, points, opts);
  }

  /** 停下路径运动（停在当前位置，不回弹） */
  stopPath(smid: number): void {
    this._paths.stopPath(smid);
  }

  /** @internal CPU/GPU 路径单体在当前时间的位姿，见 viewer/PathFollow.ts */
  private _gpuPathPoseAt(smid: number): { pos: [number, number, number]; yaw: number } | null {
    return this._paths.gpuPathPoseAt(smid);
  }

  /** 注册 GPU 路径到路径库，返回路径 ID */
  registerGPUPath(
    points: Path | ArrayLike<number> | Array<[number, number, number]>,
    opts: { id?: number; name?: string; closed?: boolean; smooth?: boolean | import('../anim/Path.js').PathSmoothOptions } = {}
  ): number {
    return this._paths.registerGPUPath(points, opts);
  }

  /** 注销 GPU 路径 */
  unregisterGPUPath(id: number): boolean {
    return this._paths.unregisterGPUPath(id);
  }

  /** 获取 GPUPathManager 实例 */
  getGPUPathManager(): GPUPathManager {
    return this.gpuPathManager;
  }

  /** 将单体绑定到 GPU 路径动画（智慧交通车流 / 大批量巡检无人机） */
  bindGPUPath(
    smid: number,
    path: number | Path | ArrayLike<number> | Array<[number, number, number]>,
    options: Omit<GPUPathOptions, 'pathId'> = {}
  ): number {
    this.picker?.invalidateCache();
    return this._paths.bindGPUPath(smid, path, options);
  }

  /** 解绑单体的 GPU 路径动画 */
  unbindGPUPath(smid: number): void {
    this.picker?.invalidateCache();
    this._paths.unbindGPUPath(smid);
  }

  /** 手动设置单体在 GPU 路径上的归一化进度（0.0 ~ 1.0） */
  setGPUPathProgress(smid: number, progress: number): void {
    this.picker?.invalidateCache();
    this._paths.setGPUPathProgress(smid, progress);
  }

  /** 设置全局 GPU 路径时间（秒） */
  setGPUPathTime(time: number, autoAdvance = false): void {
    this.picker?.invalidateCache();
    this._paths.setGPUPathTime(time, autoAdvance);
  }

  /** 获取全局 GPU 路径时间（秒） */
  getGPUPathTime(): number {
    return this._paths.getGPUPathTime();
  }

  /**
   * 单体样式过渡：颜色 / 抬高 / 透明度 / 平移可以任意组合。
   *
   * 各属性各走一条通道，互不覆盖——同一个单体上「一边抬高一边变色」是两条独立的
   * track，写回时都是「读当前 → 改一个字段 → 写回」，不会互相冲掉。
   * `hidden` 不可插值，直接生效。
   */
  animateFeature(smid: number, style: Partial<FeatureStyle>, transition?: TransitionOptions): void {
    if (style.translation) this.moveFeature(smid, style.translation, transition);
    if (style.rotation != null) this.rotateFeature(smid, style.rotation, style.pivot, transition);
    if (style.elevation != null) {
      this.animator.to(this._ensureFeatureChannel(smid, 'elevation'), style.elevation, transition);
    }
    if (style.opacity != null) {
      this.animator.to(this._ensureFeatureChannel(smid, 'opacity'), style.opacity, transition);
    }
    if (style.color) {
      this._colorScratch.set(style.color);
      this.animator.to(
        this._ensureFeatureChannel(smid, 'color'),
        [this._colorScratch.r, this._colorScratch.g, this._colorScratch.b],
        transition
      );
    }
    if (style.hidden != null) {
      const cur = this._featureStyleManager.getFeatureStyle(smid) ?? {};
      this.setFeatureStyle(smid, { ...cur, hidden: style.hidden });
    }
  }

  /**
   * 批量单体样式过渡，支持 `stagger` 错峰。
   *
   * 错峰是这类系统性价比最高的选项：一万个单体错峰 8ms，总时长不变，但每帧只推进
   * 一小批，把峰值摊平——比任何「每帧上限」都自然。
   */
  animateFeatures(
    smids: number[],
    style: Partial<FeatureStyle>,
    transition?: TransitionOptions
  ): void {
    const stagger = transition?.stagger ?? 0;
    if (stagger <= 0) {
      for (const smid of smids) this.animateFeature(smid, style, transition);
      return;
    }
    const baseDelay = transition?.delay ?? 0;
    for (let i = 0; i < smids.length; i++) {
      this.animateFeature(smids[i], style, { ...transition, delay: baseDelay + i * stagger });
    }
  }

  /** 压暗 → 执行切换 → 亮回来（供 setMode / setColorPipeline 共用，由代次判据防竞态） */
  private _fadeThrough(
    duration: number,
    dim: number,
    isCurrent: () => boolean,
    apply: () => void,
    registerSettle?: (fn: () => void) => void
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const settle = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      registerSettle?.(settle);
      this.animator.to('style.fade', dim, {
        duration,
        easing: 'easeInOutQuad',
        onComplete: () => {
          if (!isCurrent()) { settle(); return; }
          apply();
          this.animator.to('style.fade', 1, {
            duration,
            easing: 'easeInOutQuad',
            onComplete: settle,
          });
        },
      });
    });
  }

  /** 取消共用 `'style.fade'` 通道时统一结清双方在途过渡并复位 `uFade = 1`，防止 Promise 挂起与画面永久卡暗 */
  private _cancelStyleFade(): void {
    this._modeGen++;
    this._pipelineGen++;
    this._settleModeTransition?.();
    this._settleModeTransition = null;
    this._settlePipelineTransition?.();
    this._settlePipelineTransition = null;
    if (this.animator.has('style.fade')) this.animator.cancel('style.fade');
    if (this.uniforms.uFade) this.uniforms.uFade.value = 1;
  }

  /**
   * 切换着色模式，用 fade-through 代替硬切。
   * `uMode` 是 int 无法插值，走「压暗 → 换 → 亮回来」在同一帧回调完成切换。
   */
  setMode(mode: StyleMode, opts: { duration?: number; dim?: number } = {}): Promise<void> {
    if (this.style.mode === mode) {
      this._cancelStyleFade();
      return Promise.resolve();
    }
    const d = Math.max(0, opts.duration ?? 300);
    if (d <= 0) {
      this._cancelStyleFade();
      this.setStyle({ mode });
      return Promise.resolve();
    }
    const dim = Math.min(1, Math.max(0.05, opts.dim ?? 0.35));
    // 先作废并结清上一次过渡：切回原模式时也要取消在途编排，否则旧的 onComplete
    // 会在新模式下再 setStyle 一次，把刚切回来的模式又改走。
    this._cancelStyleFade();
    const gen = ++this._modeGen;
    return this._fadeThrough(d, dim, () => gen === this._modeGen, () => this.setStyle({ mode }), (fn) => {
      this._settleModeTransition = fn;
    });
  }

  /**
   * 按需注册「单体属性」通道。
   *
   * 通道按 smid 惰性创建：绝大多数场景只动几十个单体，没必要给全城几万个 smid
   * 预先建通道。`removeFeatureStyle` / `clearFeatureStyles` 会顺手回收。
   *
   * 写回统一走 `setFeatureStyle`：它内部已经按 `_meshesOf([smid])` 收敛脏网格，
   * 所以单个单体动画每帧只重烘「含这个单体」的那一两块，不会全场景重算。
   */
  private _ensureFeatureChannel(smid: number, prop: FeatureProp): string {
    const key = `feature.${smid}.${prop}`;
    if (this.animator.has(key)) return key;

    const channel: Channel = prop === 'translation' || prop === 'color' || prop === 'rotation'
      ? {
          dim: 3,
          read: (out) => {
            if (prop === 'translation') {
              const t = this._featureStyleManager.getFeatureStyle(smid)?.translation;
              out[0] = t?.[0] ?? 0;
              out[1] = t?.[1] ?? 0;
              out[2] = t?.[2] ?? 0;
            } else if (prop === 'rotation') {
              const r = this._featureStyleManager.getFeatureStyle(smid)?.rotation;
              const euler = extractEulerAngles(r);
              out[0] = euler[0];
              out[1] = euler[1];
              out[2] = euler[2];
            } else {
              // 没有自定义色时以图层主色为起点，插值才连续
              const hex = this._featureStyleManager.getFeatureStyle(smid)?.color ?? this.style.colorA;
              this._colorScratch.set(hex);
              out[0] = this._colorScratch.r;
              out[1] = this._colorScratch.g;
              out[2] = this._colorScratch.b;
            }
          },
          write: (v) => {
            const meshes = this._meshesOf([smid]);
            const cur = this._featureStyleManager.getFeatureStyle(smid) ?? {};
            if (prop === 'translation' || prop === 'rotation') {
              const vec: [number, number, number] = [v[0], v[1], v[2]];
              this._featureStyleManager.setFeatureStyle(smid, { ...cur, [prop]: vec }, meshes);
              // 位移 / 旋转后几何跑出了原始包围球，拾取粗筛必须退回全量（#36）。
              // ⚠️ 只降级、**不升级**：一个网格里合批了多个单体，某个 smid 归零不代表
              // 同网格的其他单体也归零；这时把 sphereTrusted 恢复成 true 会让还在别处的
              // 单体被包围球粗筛误剔（拾取漏检）。几何重建时 GeometryBuilder 会重新置 true。
              for (const mesh of meshes) {
                (mesh.userData as Record<string, unknown>).sphereTrusted = false;
              }
            } else {
              const c = this._colorScratch.setRGB(v[0], v[1], v[2]);
              this._featureStyleManager.setFeatureStyle(
                smid,
                { ...cur, color: `#${c.getHexString()}` },
                meshes
              );
            }
          },
        }
      : {
          dim: 1,
          read: (out) => {
            const st = this._featureStyleManager.getFeatureStyle(smid);
            out[0] = (prop === 'elevation' ? st?.elevation : st?.opacity) ?? (prop === 'opacity' ? 1 : 0);
          },
          write: (v) => {
            const cur = this._featureStyleManager.getFeatureStyle(smid) ?? {};
            const next: FeatureStyle = prop === 'elevation' ? { ...cur, elevation: v[0] } : { ...cur, opacity: v[0] };
            this._featureStyleManager.setFeatureStyle(smid, next, this._meshesOf([smid]));
          },
        };

    this.animator.register(key, channel);
    return key;
  }

  /** 回收某个单体的动画通道（单体被删除 / 样式被清空时调用） */
  private _releaseFeatureChannels(smid: number): void {
    for (const prop of FEATURE_PROPS) this.animator.unregister(`feature.${smid}.${prop}`);
    const pathKey = `feature.${smid}.path`;
    this.animator.unregister(pathKey);
    this._pathSpecs.delete(pathKey);
  }

  /** 获取指定单体的自定义样式 */
  getFeatureStyle(smid: number): FeatureStyle | null {
    return this._featureStyleManager.getFeatureStyle(smid);
  }

  /** 获取所有自定义样式的单体映射表 */
  getFeatureStyles(): Map<number, FeatureStyle> {
    return this._featureStyleManager.getFeatureStyles();
  }

  /** 移除指定单体的自定义样式，恢复为图层全局样式 */
  removeFeatureStyle(smid: number): void {
    this._releaseFeatureChannels(smid);
    this._featureStyleManager.removeFeatureStyle(smid, this._meshesOf([smid]));
  }

  /** 清空所有单体的自定义样式 */
  clearFeatureStyles(): void {
    for (const smid of this._featureStyleManager.getFeatureStyles().keys()) {
      this._releaseFeatureChannels(smid);
    }
    this._featureStyleManager.clearFeatureStyles();
  }

  /* ---------------------------------------------------------------- 按业务字段着色 */

  setAttributeSource(options: AttributeQueryOptions | null): void {
    this.attributeQuery = options
      ? new AttributeQuery({ ...options, authenticate: options.authenticate ?? this._authenticate })
      : null;
  }

  getLoadedSmids(): number[] {
    return [...this._smidMeshes.keys()];
  }

  auditBatches(): BatchAudit {
    const res = this._featureStyleManager.auditBatches(this._picks.pickables.values());
    res.smids = this._smidMeshes.size;
    return res;
  }

  getThematicField(): string | null {
    return this._featureStyleManager.thematicField;
  }

  setThematicColors(colors: Map<number, string> | null, field = 'custom'): void {
    this._featureStyleManager.setThematicColors(colors, field);
  }

  clearThematic(): void {
    this._featureStyleManager.clearThematicColors();
  }

  /* ---------------------------------------------------------------- 按业务字段过滤 / 抬高 */

  getFilterField(): string | null {
    return this._featureStyleManager.fieldFilter?.field ?? null;
  }

  filterByField(options: FieldFilterOptions): Promise<FieldFilterResult> {
    return this._featureStyleManager.filterByField(options, this.attributeQuery, this.getLoadedSmids());
  }

  clearFieldFilter(): void {
    this._featureStyleManager.clearFieldFilter();
  }

  getElevationField(): string | null {
    return this._featureStyleManager.elevationField;
  }

  elevateByField(options: FieldElevationOptions): Promise<FieldElevationResult> {
    return this._featureStyleManager.elevateByField(options, this.attributeQuery, this.getLoadedSmids());
  }

  setThematicElevation(elevations: Map<number, number> | null, field = 'custom'): void {
    this._featureStyleManager.setThematicElevation(elevations, field);
  }

  clearThematicElevation(): void {
    this._featureStyleManager.clearThematicElevation();
  }

  colorByField(options: ColorByFieldOptions): Promise<ThematicResult> {
    return this._featureStyleManager.colorByField(options, this.attributeQuery, this.getLoadedSmids());
  }

  setFilter(filter: S3MFilter | null): void {
    this._featureStyleManager.setFilter(filter, this.uniforms);
  }

  getFilter(): S3MFilter | null {
    return this._featureStyleManager.filter;
  }

  clearFilter(): void {
    this._featureStyleManager.clearFilter(this.uniforms);
  }

  /* ---------------------------------------------------------------- 3D 物理地表与基坑 */

  /** 设置 3D 物理地表面渲染模式：'none' 关闭 | 'translucent' 半透明透视 | 'excavate' 基坑开挖 */
  setGroundMode(mode: GroundMode): void {
    this.groundManager.setMode(mode);
    this._requestRepaint();
  }

  /** 设置 3D 物理地表面不透明度 (0~1) */
  setGroundOpacity(opacity: number): void {
    this.groundManager.setOpacity(opacity);
    this._requestRepaint();
  }

  /** 设置基坑开挖范围 [minX, minY, maxX, maxY]（米，场景 ENU 坐标） */
  setExcavationBounds(bounds: [number, number, number, number] | null): void {
    this.groundManager.setExcavationBounds(bounds);
    this._requestRepaint();
  }

  /**
   * 开关「物理地表作为深度遮挡源」：开启后地表以下的几何被真正切掉。
   * 不依赖宿主是否开启 MapLibre terrain——深度缓冲是共用的，谁更近谁遮挡。
   */
  setGroundOcclude(enabled: boolean): void {
    this.groundManager.setOcclude(enabled);
    this._requestRepaint();
  }

  /* ---------------------------------------------------------------- 状态纹理同步 */

  private _isFeatureHidden(smid: number | null, _batchId: number): boolean {
    if (smid == null) return false;
    const ff = this._featureStyleManager.fieldFilter;
    if (ff) {
      const inSet = ff.matched.has(smid);
      if (ff.mode === 'keep' ? !inSet : inSet) return true;
    }
    const filter = this._featureStyleManager.filter;
    if (filter) {
      if (filter.include && filter.include.length > 0 && !filter.include.includes(smid)) return true;
      if (filter.exclude && filter.exclude.length > 0 && filter.exclude.includes(smid)) return true;
    }
    const st = this._featureStyleManager.featureStyles.get(smid);
    if (st?.hidden) return true;
    return false;
  }

  getAllMeshes(): THREE.Mesh[] {
    return this._picks.meshes();
  }

  private _meshesOf(smids: Iterable<number>): Set<THREE.Mesh> {
    const out = new Set<THREE.Mesh>();
    for (const smid of smids) {
      const set = this._smidMeshes.get(smid);
      if (set) for (const mesh of set) out.add(mesh);
    }
    return out;
  }

  flushOverrides(): void {
    this._featureStyleManager.flushOverrides();
  }

  /** @internal 内部状态纹理烘焙代理，保留供回归单测与钩子使用 */
  _applyOverridesToMesh(mesh: THREE.Mesh): void {
    this._featureStyleManager.applyOverridesToMesh(mesh);
  }

  removeDataset(id: string): void {
    const entry = this.datasets.get(id);
    if (!entry) return;
    if (this._sel.selection?.datasetId === id) this.select(null);
    this._datasetManager.removeDataset(id, this.scene!, this.geo, (e) => {
      // 统一走 TileRegistry.disposeObject：与瓦片淘汰共用同一套销毁口径，避免多处漂移漏释放
      e.root.traverse((o) => this._tiles.disposeObject(o, false));
    });
    // 兜底：不在场景树上的残留 pickId 同样走统一销毁入口（先按 map key 归还 pickId，兼容 userData.pickId 未写入的用例）
    for (const [pickId, p] of [...this._picks.pickables]) {
      if (p.datasetId !== id) continue;
      this._picks.pickables.delete(pickId);
      this._releasePickId(pickId);
      if (p.mesh) this._tiles.disposeObject(p.mesh, false);
    }
    // 移除数据集会重算场景锚点（剩下的数据集位置整体变），已放置的瓦片与高度索引
    // 都得跟着重来；不重摆的话剩余数据集停在旧锚点上，整块错位。
    if (this.datasets.size > 0) {
      this._placement.reapply();
      this._heights.refreshAll();
      this.groundManager.syncAutoExcavation(this.datasets.values());
    } else {
      this.groundManager.resetAutoExcavation();
    }
    this.picker?.invalidateCache();
    this.onStats(this.stats);
    this._requestRepaint();
  }

  /** 清空当前所有数据集 */
  clearDatasets(): void {
    for (const id of [...this.datasets.keys()]) this.removeDataset(id);
  }

  setDatasetVisible(id: string, visible: boolean): void {
    this.picker?.invalidateCache();
    this._datasetManager.setDatasetVisible(id, visible);
    if (!visible && this._sel.selection?.datasetId === id) this.select(null);
    this._requestRepaint();
  }

  /**
   * 运行时改某个数据集的绘制顺序（数据集之间比较，默认 0）。
   *
   * 只写值 + 叫人重画：真正的 `group.renderOrder` 在下一帧 `update()` 里落地
   * （`TileVisibility` 发现目标值变了才会写）。数据集不存在时静默忽略。
   */
  setDatasetRenderOrder(id: string, order: number): void {
    const entry = this._datasetManager.datasets.get(id);
    if (!entry?.tileset) return;
    entry.tileset.renderOrder = normalizeRenderOrder(order);
    this._requestRepaint();
  }

  /* ---------------------------------------------------------------- 瓦片注册 */
  // 实现在 viewer/TileRegistry.ts；主类只留同签名转发。

  /** @internal 一块瓦片落地：写 userData / 拾取表 / SMID 索引 / 高度 / 棱线 / 样式继承 */
  private _registerTile(node: TileNode, entry: S3MDatasetEntry): void {
    this.picker?.invalidateCache();
    this._tiles.registerTile(node, entry);
    // 材质一落地就发起预热，而不是等这一帧画完（见 `_prewarmShadingSoon`）。
    this._prewarmShadingSoon();
    this._commits.markCompilePending(node.group);
  }

  /** @internal 瓦片被淘汰：从拾取表与场景里摘掉，并释放几何与材质显存 */
  private _unregisterTile(node: TileNode, entry?: S3MDatasetEntry): void {
    this.picker?.invalidateCache();
    this._tiles.unregisterTile(node, entry);
  }

  /**
   * @internal 场景锚点变了之后重算已注册瓦片的放置，见 viewer/TilePlacement.ts。
   * 保留在主线是因为锚点 setter 与 `recomputeAnchors` 都调它，单测也直接调。
   */
  private _reapplyTilePlacements(): void {
    this._placement.reapply();
  }

  /** @internal 拾取时把世界坐标反解回规范场景 ENU，见 viewer/TilePlacement.ts */
  private _toCanonicalScene(p: THREE.Vector3, mesh?: THREE.Object3D | null): THREE.Vector3 {
    return this._placement.toCanonicalScene(p, mesh);
  }

  /* ---------------------------------------------------------------- 样式 */
  // 实现在 viewer/StyleController.ts；主类只留同签名转发，公共面不变。

  /** 动态设置图层整体透明度 (0.0 ~ 1.0) */
  setOpacity(opacity: number, transition?: TransitionOptions): void {
    this._styles.setOpacity(opacity, transition);
  }

  /** 改图层样式（写的是「用户想要的」那份，动画朝它收敛） */
  setStyle(patch: Partial<S3MStyle> = {}, transition?: TransitionOptions): void {
    this._styles.setStyle(patch, transition);
  }

  /** 当前样式（叠加模式标签） */
  getStyle(): S3MStyle & { modeLabel: string } {
    return this._styles.getStyle();
  }

  /** 提前编译着色器（`prewarmShading: false` 可关闭） */
  prewarmShading(): Promise<void> {
    return this._styles.prewarmShading();
  }

  /**
   * 预热「会用到的那几种着色模式」的着色器变体。
   *
   * 为什么 `prewarmShading()` 不够：它只编译**当前场景里已有的材质**，而着色模式
   * （白膜 / 按高度 / 按单体 / 动态扫描 / 顶侧分色…）在着色器里是不同的 define，
   * 等于不同的 program。演出中途切模式 → 首次用到时现编，实测单个 program 首次
   * `linkProgram` + 反射能占住主线程 100~300ms，全场累计 2 秒 —— 正好卡在镜头推进时。
   *
   * 这里把「以后要用的模式」在遮罩还挂着的时候就切一遍编译好，再切回来。
   * 切模式会重建全场材质，所以务必只在不显示首帧的时机调用（加载遮罩期间）。
   *
   * @param modes 要预热的模式，缺省为白膜 / 原色 / 按高度 / 按单体 / 动态扫描 / 顶侧 / 自定义
   */
  async prewarmStyleVariants(modes?: StyleMode[]): Promise<void> {
    const r = this.renderer;
    const scene = this.scene;
    const camera = this.camera;
    if (!r || !scene || !camera) return;

    const list = modes?.length
      ? modes
      : [STYLE.WHITE, STYLE.TEXTURE, STYLE.HEIGHT, STYLE.BATCH, STYLE.DYNAMIC, STYLE.TOP_SIDE, STYLE.CUSTOM];
    const prevMode = this.style.mode;
    const prevPrewarming = this._prewarming;

    // 预热期间不渲染：否则「翻转变体」的过程会被画到屏幕上
    this._prewarming = true;
    try {
      for (const mode of list) {
        if (mode !== this.style.mode) this._styles.setStyle({ mode }, { duration: 0 });
        // force = true：上面刚把 prewarming 置真（为了不把翻转过程画出来），
        // 而 prewarmShading 默认会因此直接返回 —— 不放行就一个 program 都编不出来
        this._shadingPrewarmed = false;
        await this._styles.prewarmShading(true);
        // compileAsync 只负责「链接」，真正贵的是首次上屏时的 uniform 反射
        // （three 的 WebGLProgram.onFirstUse：getProgramInfoLog + WebGLUniforms 解析）。
        // 这里直接渲一帧把它触发掉 —— 遮罩还挂着，画出来也看不见。
        try {
          r.render(scene, camera);
        } catch {
          /* 渲染失败不影响主流程 */
        }
      }
    } catch {
      // 预热失败不影响主流程：最坏退回「首次渲染时编译一次」
    } finally {
      if (this.style.mode !== prevMode) {
        this._styles.setStyle({ mode: prevMode }, { duration: 0 });
      }
      this._prewarming = prevPrewarming;
      this._requestRepaint();
    }
  }

  /**
   * 运行时切换**本图层**的材质质感（`'pbr'` | `'lambert'`）。
   * 档位是图层级的：原地重建本层材质，不重拉瓦片、不重建几何。
   */
  setMaterialQuality(q: MaterialQuality): void {
    this._materialQuality = normalizeMaterialQuality(q) ?? 'pbr';
    // 已建好的数据集也要跟着换，否则之后新加载的瓦片还是旧档位（和重建结果打架）
    this._datasetManager.setDefaultMaterialQuality(this._materialQuality);
    this._styles.rebuildStyledMaterials();
    this._requestRepaint();
  }

  /** 当前 LOD 细化过渡策略 */
  get lodTransition(): 'binary' | 'incremental' {
    return this._lodTransition;
  }

  setLodTransition(mode: 'binary' | 'incremental'): void {
    if (this._lodTransition === mode) return;
    this._lodTransition = mode;
    this._datasetManager.setDefaultLodTransition(mode);
    this.triggerRepaint();
  }

  /** 当前材质质感档位（本图层指定了就用本图层的，否则是模块级默认） */
  get materialQuality(): MaterialQuality {
    return this._materialQuality ?? getMaterialQuality();
  }

  /**
   * 接管「场景 → 屏幕」这一步，让使用者自己做后处理。
   *
   * 设置后，本库把场景渲进自己的 RT（线性空间、透明底、带深度纹理），然后把
   * `color` / `depth` 两张纹理交给 `presenter.render(ctx)`，**上屏由它负责**：
   * 画什么、画几趟、要不要再渲一遍场景，全是普通 three 代码。
   *
   * 这是「开个口子」而不是「造一套后处理框架」：没有 pass 列表、没有顺序、没有
   * 共享池。想叠加多个效果就在自己的 render 里串，框架不参与编排。
   *
   * 三个必须知道的约定：
   * - **独占上屏**：设了 presenter，本库不再自己合成。实现方结尾要
   *   `renderer.setRenderTarget(null)` 再画，否则画面停在上一次。
   * - **三处补偿是使用者的责任**：色调映射、linear→输出色彩空间、用 `depth`
   *   写回 `gl_FragDepth`。前两个漏了整层发亮发灰；第三个漏了，后画的宿主图层
   *   挡不住 S3M，会被楼穿过去。
   * - **与 motionBlur 互斥**：两者都要接管这一步，同时设会互相覆盖，所以本方法
   *   会自动关掉 motionBlur 并 warn。
   *
   * 需要 WebGL2（DepthTexture）。不支持时回退直渲，并 warn 一次。
   * 传 `null` 解除接管，RT 立刻释放。
   */
  setPresenter(presenter: ViewerPresenter | null | undefined): void {
    if (!presenter) {
      this._presenter = null;
      this._presenterTarget.dispose();
      this.triggerRepaint();
      return;
    }
    if (this._motionBlurCfg) {
      console.warn('[s3m] setPresenter 与运动模糊都要接管「场景→屏幕」，已自动关闭运动模糊');
      this.setMotionBlur(null);
    }
    this._presenter = presenter;
    this.triggerRepaint();
  }

  /** 当前接管上屏的 presenter；null = 由本库自己合成 */
  get presenter(): ViewerPresenter | null {
    return this._presenter;
  }

  setMotionBlur(cfg: MotionBlurOptions | null | undefined): void {
    const next = normalizeMotionBlur(cfg);
    // presenter 一旦设上就一直赢：它是使用者自己的代码，悄悄丢掉比拒绝设置更糟
    if (next && this._presenter) {
      console.warn('[s3m] 已设置 presenter，运动模糊不再生效（两者都要接管「场景→屏幕」）；需要运动模糊请先 setPresenter(null)');
      this.triggerRepaint();
      return;
    }
    this._motionBlurCfg = next;
    if (!this._motionBlurCfg) {
      this._motionBlur?.dispose();
      this._motionBlur = null;
    }
    // 走公共 triggerRepaint：宿主 / 单测会覆盖前者来观察重绘（同其它 setter 的观测点）
    this.triggerRepaint();
  }

  /** 运行时修改深度处理策略（'scene' | 'clear' | 'auto'）。 */
  setDepthMode(mode: DepthMode): void {
    const next = normalizeDepthMode(mode);
    if (this._depthMode !== next) {
      this._depthMode = next;
      this.triggerRepaint();
    }
  }

  /** 当前深度策略（'scene' | 'clear' | 'auto'，默认 'scene'） */
  get depthMode(): DepthMode {
    return this._depthMode;
  }

  /**
   * 当前帧实际生效的深度处理模式（'scene' | 'clear'）。
   * - 'clear': 显式指定 clear，或 auto 模式下命中地面覆盖/倾斜摄影/DEM等地面类数据
   * - 'scene': 显式指定 scene，或 auto 模式下无地面类数据
   */
  resolveDepthMode(): 'scene' | 'clear' {
    if (this._depthMode === 'clear') return 'clear';
    if (this._depthMode === 'scene') return 'scene';

    // 'auto': 按数据集与地面覆盖特征推断
    if (this.groundManager && this.groundManager.mode !== 'none') {
      return 'clear';
    }

    for (const entry of this._datasetManager.datasets.values()) {
      if (!entry.visible) continue;
      if (entry.options.depthMode === 'clear') return 'clear';
      if (entry.options.depthMode === 'scene') continue;
      const isV1 = entry.tileset?.isS3MV1 === true;
      if (isV1) return 'clear';
      const cfg = entry.tileset?.config as Record<string, unknown> | null | undefined;
      const url = entry.options.configUrl;
      const cached = this._autoDepthCache.get(entry);
      if (cached && cached.config === cfg && cached.url === url && cached.isV1 === isV1) {
        if (cached.clear) return 'clear';
        continue;
      }
      let clear = false;
      if (cfg) {
        const typeStr = `${cfg.fileType ?? ''} ${cfg.dataType ?? ''} ${cfg.datasetType ?? ''} ${cfg.cacheType ?? ''} ${cfg.fileExtentName ?? ''}`;
        if (/osgb|oblique|ground|dem|tin|terrain/i.test(typeStr)) clear = true;
      }
      if (!clear && url && /osgb|oblique/i.test(url)) {
        clear = true;
      }
      this._autoDepthCache.set(entry, { config: cfg, url, isV1, clear });
      if (clear) return 'clear';
    }

    return 'scene';
  }

  get motionBlur(): MotionBlurOptions | null {
    return this._motionBlurCfg ? { ...this._motionBlurCfg } : null;
  }

  /**
   * 运行时切换**本图层**的颜色管线（`'linear'` | `'direct'`）。
   *
   * `'direct'` = 官方 iClient3D 的 sRGB 直乘管线（配合纹理解码关 sRGB），
   * 见 `lightingPreset: 'supermap'`。切换牵扯三样东西：材质宏（换 program）、
   * 纹理 colorSpace（重传，**不重新下载瓦片**）、以及各向异性档位。
   *
   * 给 `duration > 0` 时走 fade-through：压暗 → 在同一帧回调里换管线 → 亮回来。
   * 逐像素混合做不到干净 —— 两条管线的差异有一部分在采样端（硬件 sRGB 解码 vs
   * 原始字节），要混合就得让贴图恒为原始字节并在片元里手动解码，那会改掉默认路径。
   */
  setColorPipeline(q: ColorPipeline, opts: { duration?: number; dim?: number } = {}): Promise<void> {
    const next = normalizeColorPipeline(q) ?? 'linear';
    if (next === this.colorPipeline) {
      this._cancelStyleFade();
      return Promise.resolve();
    }

    const d = Math.max(0, opts.duration ?? 0);
    if (d <= 0) {
      this._cancelStyleFade();
      this._styles.applyRenderProfile({ colorPipeline: next });
      return Promise.resolve();
    }

    const dim = Math.min(1, Math.max(0.05, opts.dim ?? 0.35));
    this._cancelStyleFade();
    const gen = ++this._pipelineGen;
    return this._fadeThrough(d, dim, () => gen === this._pipelineGen, () => {
      this._styles.applyRenderProfile({ colorPipeline: next });
    }, (fn) => {
      this._settlePipelineTransition = fn;
    });
  }

  /** 当前颜色管线（本图层指定了就用本图层的，否则是模块级默认） */
  get colorPipeline(): ColorPipeline {
    return this._colorPipeline ?? getColorPipeline();
  }

  /**
   * 高度范围增量维护。
   *
   * 原来每注册一块瓦片都要把所有网格重新遍历一遍、每个都 clone 一个 Box3 再乘矩阵，
   * 加载 n 块瓦片就是 O(n²) 次矩阵乘 + n² 个垃圾对象。现在只在网格进出的记一次，
   * 全局值从缓存里滚：只有被移除的那块正好卡在边界上时，才回退到一次 O(n) 重算。
   */
  /** @internal 见 viewer/HeightIndex.ts（regressions.test.ts 直接调） */
  _addMeshHeight(mesh: THREE.Mesh): void {
    this._heights.add(mesh);
  }

  /** @internal 见 viewer/HeightIndex.ts */
  _removeMeshHeight(mesh: THREE.Mesh): void {
    this._heights.remove(mesh);
  }

  /** 建 SMID → 网格 反查表，逐单体改样式时才知道该重算哪几块 */
  private _indexMeshSmids(mesh: THREE.Mesh): void {
    const pickInfo = (mesh.userData as MeshUserData).geoRef?.pickInfo;
    if (!pickInfo) return;
    for (const key of Object.keys(pickInfo)) {
      const smid = Number(key);
      if (!Number.isFinite(smid) || smid < 0) continue;
      let set = this._smidMeshes.get(smid);
      if (!set) this._smidMeshes.set(smid, (set = new Set()));
      set.add(mesh);
    }
  }

  private _unindexMeshSmids(mesh: THREE.Mesh): void {
    const pickInfo = (mesh.userData as MeshUserData).geoRef?.pickInfo;
    if (!pickInfo) return;
    for (const key of Object.keys(pickInfo)) {
      const smid = Number(key);
      const set = this._smidMeshes.get(smid);
      if (!set) continue;
      set.delete(mesh);
      if (set.size === 0) this._smidMeshes.delete(smid);
    }
  }

  /* ---------------------------------------------------------------- 棱线 */

  /** @internal 测试用：棱线是否开启（实现在 EdgeDecorator） */
  get _edgesEnabled(): boolean {
    return this._edges.enabled;
  }
  /** @internal 测试用：当前画法 */
  get _edgeModes(): EdgeModes {
    return this._edges.modes;
  }
  /** @internal 测试用：GPU 描边实例（可替换） */
  get _gpuEdge(): GpuEdgePass | null {
    return this._edges.gpuEdge;
  }
  set _gpuEdge(v: GpuEdgePass | null) {
    this._edges.gpuEdge = v;
  }

  /** @internal 测试用：给一块网格补折边线 */
  _ensureEdges(mesh: THREE.Mesh): void {
    this._edges.ensureEdges(mesh);
  }

  /** @internal 测试用：拆掉一块网格的棱线装饰 */
  _removeEdges(mesh: THREE.Mesh): void {
    this._edges.removeEdges(mesh);
  }

  /** 全局棱线开关，实现在 viewer/EdgeDecorator.ts */
  setEdges(edges: EdgesOption, transition?: TransitionOptions): void {
    this._edges.setEdges(edges, transition);
  }

  /** 挂载预制棱线缓存（Crease Cache），见 viewer/EdgeDecorator.ts */
  loadCreases(url: string): Promise<void> {
    return this._edges.loadCreases(url);
  }

  /** 移除并释放预制棱线缓存 */
  clearCreases(): void {
    this._edges.clearCreases();
  }

  /* ---------------------------------------------------------------- 拾取 */

  /** 屏幕像素 → 场景射线，见 viewer/PickService.ts */
  getRayAt(x: number, y: number): THREE.Ray | null {
    return this._picks.getRayAt(x, y);
  }

  /** 按 canvas 左上角的 CSS 像素坐标拾取 */
  pick(x: number, y: number): PickResult | null {
    return this._picks.pick(x, y);
  }

  /** 拾取并返回经纬度 + 高程 */
  pickPosition(x: number, y: number): { lngLat: [number, number]; altitude: number; point: [number, number, number] } | null {
    return this._picks.pickPosition(x, y);
  }

  /** 穿透拾取：沿射线返回前 `limit` 个命中 */
  drillPick(x: number, y: number, limit = 10): PickResult[] {
    return this._picks.drillPick(x, y, limit);
  }

  /** 单体的经纬度包围盒 */
  getFeatureBounds(smid: number): [[number, number], [number, number]] | null {
    return this._picks.getFeatureBounds(smid);
  }

  /* -------------------------------------------------------------- 三维空间分析 */

  /**
   * 经纬度 + 绝对高程 → 场景 ENU 米制坐标。
   * 锚点尚未就绪时返回原点（不抛错）；注意 y 取反（three 向上，墨卡托向下）。
   */
  lngLatToPoint(p: LngLatAlt): Vec3 {
    const anchor = this.sceneAnchor;
    if (!anchor) return [0, 0, 0];
    const w = worldFromLngLat(this.geo, p.lng, p.lat, p.altitude);
    const [ex, ey] = worldOffsetToEnu(this.geo, anchor, w);
    return [ex, ey, p.altitude - (anchor.altitude ?? 0)];
  }

  /** 场景 ENU 米制坐标 → 经纬度 + 绝对高程（`lngLatToPoint` 的逆） */
  pointToLngLat(v: Vec3): LngLatAlt {
    const anchor = this.sceneAnchor;
    if (!anchor) return { lng: 0, lat: 0, altitude: v[2] };
    const sEast = anchor.meterInMercatorEast ?? anchor.meterInMercator;
    const sNorth = anchor.meterInMercatorNorth ?? anchor.meterInMercator;
    const [lng, lat] = lngLatFromWorld(this.geo, v[0] * sEast + anchor.x, -v[1] * sNorth + anchor.y);
    return { lng, lat, altitude: v[2] + (anchor.altitude ?? 0) };
  }

  /* ---------------------------------------------------------------- 空间分析 */
  // 实现在 viewer/AnalysisService.ts；主类只留同签名转发，公共面不变。

  /** 两点量算：三维距离 / 水平距离 / 高差 */
  measureDistance(a: LngLatAlt, b: LngLatAlt): MeasureResult {
    return this._analysis.measureDistance(a, b);
  }

  /** 折线长度（三维 + 水平投影两套口径） */
  measurePolyline(points: readonly LngLatAlt[]): { length3D: number; lengthHorizontal: number } {
    return this._analysis.measurePolyline(points);
  }

  /** 多边形量算：坡面真实面积 / 水平投影面积 / 周长 */
  measurePolygon(points: readonly LngLatAlt[]): {
    area3D: number;
    areaHorizontal: number;
    perimeter: number;
  } {
    return this._analysis.measurePolygon(points);
  }

  /** 通视分析：两点之间是否被已加载的 S3M 几何挡住 */
  lineOfSight(a: LngLatAlt, b: LngLatAlt, opts: LineOfSightOptions = {}): LineOfSightResult {
    return this._analysis.lineOfSight(a, b, opts);
  }

  /** 裁剪 / 剖切（平面、Box、十字）。传 `null` 取消裁剪 */
  setClipping(opt: ClipOptions | null): void {
    this.picker?.invalidateCache();
    this._analysis.setClipping(opt);
  }

  /** 当前裁剪配置（`null` = 未裁剪） */
  get clipping(): ClipOptions | null {
    return this._analysis.clipping;
  }

  /** 天际线分析：按列抽出「方位角 → 仰角」曲线 */
  skyline(opts: {
    width?: number;
    height?: number;
    step?: number;
    include?: readonly THREE.Object3D[];
  } = {}): SkylineResult | null {
    return this._analysis.skyline(opts);
  }

  /** 360° 可视域（地面栅格版） */
  viewshed(opts: {
    origin: LngLatAlt;
    radius: number;
    grid?: number;
    eyeHeight?: number;
    size?: number;
    include?: readonly THREE.Object3D[];
  }): ViewshedResult | null {
    return this._analysis.viewshed(opts);
  }

  /** @internal 见 viewer/PickService.ts */
  _instanceBox(mesh: THREE.Mesh, instanceIndex: number): SegmentBox | null {
    return this._picks.instanceBox(mesh, instanceIndex);
  }

  /** @internal 拾取 id 池，见 viewer/PickService.ts */
  _allocPickId(): number {
    return this._picks.allocPickId();
  }

  /** @internal */
  _releasePickId(id: number): void {
    this._picks.releasePickId(id);
  }

  /** @internal 拾取表（测试直接读写），见 viewer/PickService.ts */
  get _pickables(): Map<number, PickableRef> {
    return this._picks.pickables;
  }

  /* ---------------------------------------------------------------- 选中 */

  /**
   * 选中一个单体（或整块网格），高亮与轮廓装饰见 viewer/SelectionDecorator.ts。
   * 传 `null` 清空选中；`silent` 为真时不触发 `onPick`；`transition` 可覆盖本轮选中过渡时长/曲线。
   */
  select(
    result: PickResult | null,
    opts: { silent?: boolean; transition?: number | TransitionOptions } = {}
  ): void {
    this.picker?.invalidateCache();
    this._sel.select(result, opts);
  }

  /** @internal 测试用：当前选中 */
  get _selection(): PickResult | null {
    return this._sel.selection;
  }

  /** @internal 测试用：被高亮的网格 */
  get _selectedMeshes(): THREE.Object3D[] {
    return this._sel.selectedMeshes;
  }

  /** @internal 测试用：选中棱线的网格列表 */
  get _selectionEdgeMeshes(): THREE.Mesh[] {
    return this._sel.selectionEdgeMeshes;
  }

  /* ---------------------------------------------------------------- 渲染 */

  private _observeCanvasResize(canvas: HTMLCanvasElement): void {
    this._disconnectCanvasResize();
    this._observedCanvas = canvas;
    this._cachedCssW = canvas.clientWidth || 0;
    this._cachedCssH = canvas.clientHeight || 0;
    if (typeof ResizeObserver !== 'undefined' && typeof Element !== 'undefined' && canvas instanceof Element) {
      try {
        const ro = new ResizeObserver((entries) => {
          const rect = entries[entries.length - 1]?.contentRect;
          if (rect) {
            this._cachedCssW = rect.width;
            this._cachedCssH = rect.height;
            this._cssSizeValid = true;
          }
        });
        ro.observe(canvas);
        this._resizeObserver = ro;
        this._cssSizeValid = true;
      } catch {
        this._cssSizeValid = false;
      }
    }
  }

  private _disconnectCanvasResize(): void {
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
    this._observedCanvas = null;
    this._cssSizeValid = false;
  }

  private _updateLineResolution(canvas: HTMLCanvasElement): void {
    const w = canvas.width || 1;
    const h = canvas.height || 1;
    const cssW =
      (canvas === this._observedCanvas && this._cssSizeValid ? this._cachedCssW : canvas.clientWidth) || w;
    this.lineShared.uResolution.value.set(w, h);
    this.lineShared.uDpr.value = Math.max(1, w / cssW);
  }

  /** 当前 LOD 切换距离缩放系数 */
  get lodRangeScale(): number {
    return this._lodRangeScale;
  }

  /* ------------------------------------------------ LOD 屏幕高度 / 面数预算 */

  /** 当前 LOD 判定用的 DPR 上限。Infinity = 不截断 */
  get lodPixelRatioCap(): number {
    return this._lodPixelRatioCap;
  }

  /**
   * 调整 LOD 判定屏幕高度的 DPR 上限（默认 Infinity = 不截断，行为与旧版一致）。
   *
   * 传 2 = 「按 CSS 高度 × 2 截断」：3x DPR 手机上把 2556 的判定高度压到 ~1704，
   * 少约半层 LOD 的细化，观感几乎无损。传 `Infinity` 恢复原口径。
   */
  setLodPixelRatioCap(cap: number): void {
    const next = cap > 0 ? cap : Infinity;
    this._lodPixelRatioCap = next;
    this.options.lodPixelRatioCap = next;
    this._requestRepaint();
  }

  /**
   * 计算 LOD 判定用的屏幕高度（像素）。
   *
   * 默认原样返回 `canvasHeight`（绘图缓冲物理像素，官方 `calcPixFromCam` 的口径）。
   * 只有在 `lodPixelRatioCap` 有限时才去读 `clientHeight` 并按 CSS 高度截断——
   * 离屏 canvas 没有布局尺寸（clientHeight 为 0）时退回原口径。
   */
  private _lodScreenHeight(canvasHeight: number): number {
    const cap = this._lodPixelRatioCap;
    if (!Number.isFinite(cap)) return canvasHeight;
    const canvas = this.canvas;
    const cssHeight =
      canvas && canvas === this._observedCanvas && this._cssSizeValid
        ? this._cachedCssH
        : (canvas?.clientHeight ?? 0);
    if (cssHeight <= 0) return canvasHeight;
    return Math.min(canvasHeight, cssHeight * cap);
  }

  /** 按 datasetId 或全部数据集遍历 tileset */
  private _forEachTileset(datasetId: string | undefined, fn: (ts: S3MTileset) => void): void {
    if (datasetId) {
      const ts = this.datasets.get(datasetId)?.tileset;
      if (ts) fn(ts);
      return;
    }
    for (const entry of this.datasets.values()) if (entry.tileset) fn(entry.tileset);
  }

  /** 当前纹理缓存条数上限 */
  get maxImageCache(): number {
    return this.options.maxImageCache ?? 128;
  }

  /** 调整纹理缓存条数（不传 datasetId 时对全部数据集生效并设为默认值） */
  setMaxImageCache(n: number, datasetId?: string): void {
    const next = Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 128;
    if (!datasetId) this.options.maxImageCache = next;
    this._forEachTileset(datasetId, (ts) => { ts.maxImageCache = next; });
    this._requestRepaint();
  }

  /** 当前每个数据集的驻留面数预算。Infinity = 不限制 */
  get maxTriangles(): number {
    return this.options.maxTriangles ?? Infinity;
  }

  /** 调整每个数据集驻留三角形总数的软上限（不传 datasetId 时对全部生效） */
  setMaxTriangles(n: number, datasetId?: string): void {
    const next = n > 0 ? n : Infinity;
    if (!datasetId) this.options.maxTriangles = next;
    this._forEachTileset(datasetId, (ts) => ts.setMaxTriangles(next));
  }

  /** 当前每个数据集的驻留显存/内存字节预算。Infinity = 不限制 */
  get maxMemory(): number {
    return this.options.maxMemory ?? Infinity;
  }

  /** 调整每个数据集驻留显存字节数的软上限（不传 datasetId 时对全部生效） */
  setMaxMemory(bytes: number, datasetId?: string): void {
    const next = Number.isFinite(bytes) && bytes > 0 ? bytes : Infinity;
    if (!datasetId) this.options.maxMemory = next;
    this._forEachTileset(datasetId, (ts) => ts.setMaxMemory(next));
  }

  /** 当前跨数据集全局并发上限。Infinity = 不限制（默认，各数据集独立并发） */
  get maxGlobalConcurrent(): number {
    return this._datasetManager.concurrencyPool.maxConcurrent;
  }

  /**
   * 调整跨数据集全局共享并发上限（默认 Infinity = 不限制）。
   * 传 `<= 0` 或非有限值统一归一为 `Infinity`；传正整数时所有数据集按画面中心优先级共享该总并发池。
   */
  setMaxGlobalConcurrent(limit: number): void {
    this._datasetManager.concurrencyPool.maxConcurrent = limit;
    this.options.maxGlobalConcurrent = this._datasetManager.concurrencyPool.maxConcurrent;
  }

  /** 当前图层级单瓦片/子图集防半开连接超时（毫秒，默认 15000） */
  get tileTimeoutMs(): number {
    return this._datasetManager.defaultTileTimeoutMs ?? 15_000;
  }

  /**
   * 调整单瓦片/子图集防半开连接超时（毫秒，默认 15000）。
   * 传 `<= 0` 或非有限值归一为默认 15000；不传 `datasetId` 时同步到未单独覆盖的数据集。
   */
  setTileTimeoutMs(ms: number, datasetId?: string): void {
    const next = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 15_000;
    if (!datasetId) {
      this.options.tileTimeoutMs = next;
      this._datasetManager.defaultTileTimeoutMs = next;
      for (const entry of this.datasets.values()) {
        if (entry.options.tileTimeoutMs !== undefined) continue;
        entry.tileset?.setTileTimeoutMs(next);
      }
      return;
    }
    const entry = this.datasets.get(datasetId);
    if (entry) {
      entry.options.tileTimeoutMs = next;
      entry.tileset?.setTileTimeoutMs(next);
    }
  }

  /** 清空图层级本地持久化瓦片缓存（未启用时安全无操作） */
  async clearTileCache(): Promise<void> {
    await this._datasetManager.tileCache?.clear();
  }

  /**
   * 回收全部当前不可见（`visible === false`）数据集的瓦片显存与块/图集缓存。
   * 适合主地图切换隐藏图层或离屏取景器隐藏后的显存瘦身；再次 `setDatasetVisible(id, true)` 会自动重新拉取。
   *
   * - 默认 `keepRoots = false`：彻底释放全部瓦片（含根瓦片）；
   * - 传 `{ keepRoots: true }`：保留根瓦片轮廓并释放全部精细子瓦片，再次显示秒出粗模。
   *
   * @returns 累计回收的瓦片节点数
   */
  evictHidden(options?: { keepRoots?: boolean }): number {
    let evicted = 0;
    for (const entry of this._datasetManager.datasets.values()) {
      if (entry.visible || !entry.tileset) continue;
      evicted += entry.tileset.evictAll(options);
    }
    if (evicted > 0) {
      this.onStats(this.stats);
      this._requestRepaint();
    }
    return evicted;
  }

  /**
   * 主动显存/内存瘦身入口：
   * - 指定 `datasetId`：定向回收该数据集的已加载瓦片与缓存（无论当前是否可见）；
   * - 不传 `datasetId`：先回收全部隐藏数据集（同 `evictHidden`），若 `includeVisible: true`
   *   再对可见数据集执行一次安全预算裁剪并清空可重建的 CPU 块/图集缓存（不在画面上开洞）。
   *
   * @returns 累计回收的瓦片节点数
   */
  trimMemory(options?: { datasetId?: string; includeVisible?: boolean; keepRoots?: boolean }): number {
    let evicted = 0;
    if (options?.datasetId) {
      const entry = this._datasetManager.datasets.get(options.datasetId);
      if (entry?.tileset) {
        evicted += entry.tileset.evictAll({ keepRoots: options.keepRoots });
      }
    } else {
      evicted += this.evictHidden({ keepRoots: options?.keepRoots });
      if (options?.includeVisible) {
        for (const entry of this._datasetManager.datasets.values()) {
          if (!entry.visible || !entry.tileset) continue;
          evicted += entry.tileset._trimCachesAndBudget();
        }
      }
    }
    if (evicted > 0) {
      this.onStats(this.stats);
      this._requestRepaint();
    }
    return evicted;
  }

  /**
   * 采集当前 Viewer 与各数据集的轻量只读运行态诊断快照（零热路径开销）。
   * 用于线上快速定位缺块、模糊、卡顿、超时、hardCap 拦截或提交闸门积压等根因。
   */
  getDiagnostics(): ViewerDiagnostics {
    const datasets: DatasetDiagnostics[] = [];
    for (const entry of this._datasetManager.datasets.values()) {
      const d = entry.tileset?._getDiagnostics();
      datasets.push({
        id: entry.id,
        name: entry.name,
        visible: entry.visible,
        nodes: d?.nodes ?? 0,
        active: d?.active ?? 0,
        queued: d?.queued ?? 0,
        heldCommits: d?.heldCommits ?? 0,
        primary: d?.primary ?? 0,
        fallback: d?.fallback ?? 0,
        failed: d?.failed ?? 0,
        retrying: d?.retrying ?? 0,
        rootCandidates: d?.rootCandidates ?? 0,
        timedOut: d?.timedOut ?? 0,
        prunedStale: d?.prunedStale ?? 0,
        hardCapBlocked: d?.hardCapBlocked ?? 0,
        maxTiles: d?.maxTiles ?? 0,
        hardCap: d?.hardCap ?? 0,
        error: entry.error ? (entry.error instanceof Error ? entry.error.message : String(entry.error)) : null,
      });
    }
    return {
      frameCostMs: this._commits.frameCostMs,
      interacting: this._commits.interacting,
      interactionKind: this._commits.interactionKind,
      cameraMoving: this._commits.cameraMoving,
      adaptiveInteraction: this._commits.adaptiveInteraction,
      cpuGuard: this._commits.getCpuGuardDiagnostics(),
      maxGlobalConcurrent: this._datasetManager.concurrencyPool.maxConcurrent,
      globalActive: this._datasetManager.concurrencyPool.active,
      datasets,
      tileCache: this._datasetManager.tileCache?.getStats() ?? null,
      s3tcSupported: this._s3tcSupported,
    };
  }

  /** 当前各向异性过滤上限。Infinity = 不封顶 */
  get anisotropyCap(): number {
    return this.options.anisotropyCap ?? Infinity;
  }

  /**
   * 调整本图层的各向异性过滤上限（默认 Infinity = 取 GPU 最大值）。
   * 已上传的纹理会立刻跟着改 sampling 参数并重传（不重解码、不重载瓦片）。
   */
  setAnisotropyCap(cap: number): void {
    const next = Number.isFinite(cap) && cap > 0 ? Math.max(1, cap) : Infinity;
    this.options.anisotropyCap = next;
    const gpuMax = this.renderer?.capabilities.getMaxAnisotropy?.() ?? 1;
    setMaxAnisotropy(gpuMax, next);
    this._styles.applyRenderProfile({ anisotropyCap: next });
  }

  /** 当前纹理长边像素上限。Infinity = 不限制 */
  get maxTextureSize(): number {
    return this.options.maxTextureSize ?? Infinity;
  }

  /** 调整纹理长边像素上限（仅影响之后解码的非图集 RGBA/WebP 纹理） */
  setMaxTextureSize(n: number): void {
    const next = Number.isFinite(n) && n >= 1 ? n : Infinity;
    this.options.maxTextureSize = next;
    setTextureSizeCap(next);
    this._datasetManager.setRenderProfile({ textureOptions: this._styles.textureOptions() });
    this._requestRepaint();
  }

  /** 当前 GPU 拾取局部区域缓存边长（像素，0 = 未开启） */
  get pickCacheSize(): number {
    return this.picker ? this.picker.cachePatchSize : normalizePickCacheSize(this.options.pickCacheSize);
  }

  /**
   * 运行时调整 GPU 拾取局部区域缓存边长（像素，默认 0 = 关闭）。
   * 传 `>= 2`（推荐 32 或 64）原地启用/调整缓存并失效旧补丁；传 `0` / 负数 / 非有限值关闭并释放缓存。
   */
  setPickCacheSize(size: number): void {
    const next = normalizePickCacheSize(size);
    this.options.pickCacheSize = next;
    this.picker?.setCachePatchSize(next);
  }

  /** 主动失效 GPU 拾取局部区域缓存（例如外部直接修改了挂入 scene 的可拾取对象变换后调用） */
  invalidatePickCache(): void {
    this.picker?.invalidateCache();
  }

  /** 当前是否开启细化视锥剔除（第一期，issue #25） */
  get cullRefine(): boolean {
    return this._cullRefine;
  }

  set cullRefine(enabled: boolean) {
    this.setCullRefine(enabled);
  }

  /**
   * 开关细化视锥剔除（第一期，issue #25）。
   *
   * 只影响「要不要继续细化」：视野外的瓦片不再 `_enqueue` 子瓦片，
   * 已加载的瓦片、`lastSeen` 刷新、淘汰与显存预算都不动。
   */
  setCullRefine(enabled: boolean): void {
    const val = !!enabled;
    if (this._cullRefine === val) return;
    this._cullRefine = val;
    this._requestRepaint();
  }

  /* ------------------------------------------------- 交互期静默与暂缓提交（委托 CommitScheduler） */

  /** 是否开启「手势期间静默」（暂停细化 + 跳过淡入） */
  get calmWhileInteracting(): boolean {
    return this._commits.calmWhileInteracting;
  }

  set calmWhileInteracting(enabled: boolean) {
    this.setCalmWhileInteracting(enabled);
  }

  /** 开关「手势期间静默」，实现在 viewer/CommitScheduler.ts */
  setCalmWhileInteracting(enabled: boolean): void {
    this._commits.setCalmWhileInteracting(enabled);
  }

  /** 是否开启「自适应交互细化（中心凹预取 + 帧预算软提交 + CPU 保护）」 */
  get adaptiveInteraction(): boolean {
    return this._commits.adaptiveInteraction;
  }

  set adaptiveInteraction(opt: boolean | AdaptiveInteractionOptions) {
    this.setAdaptiveInteraction(opt);
  }

  /** 运行时开关或调整自适应交互细化策略，实现在 viewer/CommitScheduler.ts */
  setAdaptiveInteraction(opt: boolean | AdaptiveInteractionOptions): void {
    this._commits.setAdaptiveInteraction(opt);
  }

  /** 宿主手势是否进行中（适配层驱动；纯 three 宿主可以自己按指针事件调） */
  get interacting(): boolean {
    return this._commits.interacting;
  }

  set interacting(on: boolean) {
    this.setInteracting(on);
  }

  /** 通知内核「宿主手势开始 / 结束」（可选区分 zoom / pan），实现在 viewer/CommitScheduler.ts */
  setInteracting(on: boolean, kind?: InteractionKind): void {
    this._commits.setInteracting(on, kind);
  }

  /** 通知内核「相机正在动」（手势与程序驱动均计入），实现在 viewer/CommitScheduler.ts */
  setCameraMoving(on: boolean): void {
    this._commits.setCameraMoving(on);
  }

  /** @internal 测试接缝转发至 CommitScheduler */
  get _calmWhileInteracting(): boolean {
    return this._commits.calmWhileInteracting;
  }
  set _calmWhileInteracting(v: boolean) {
    this._commits.calmWhileInteracting = v;
  }
  get _interacting(): boolean {
    return this._commits.interacting;
  }
  set _interacting(v: boolean) {
    this._commits.interacting = v;
  }
  get _cameraMoving(): boolean {
    return this._commits.cameraMoving;
  }
  set _cameraMoving(v: boolean) {
    this._commits.cameraMoving = v;
  }
  get _frameCostMs(): number {
    return this._commits.frameCostMs;
  }
  set _frameCostMs(v: number) {
    this._commits.frameCostMs = v;
  }
  get _lastFrameMs(): number {
    return this._commits.lastFrameMs;
  }
  set _lastFrameMs(v: number) {
    this._commits.lastFrameMs = v;
  }
  get _lastMovingAt(): number {
    return this._commits.lastMovingAt;
  }
  set _lastMovingAt(v: number) {
    this._commits.lastMovingAt = v;
  }
  get _compilePending(): boolean {
    return this._commits.compilePending;
  }
  set _compilePending(v: boolean) {
    this._commits.compilePending = v;
  }
  private _syncCommitGates(): void {
    this._commits.syncCommitGates();
  }
  private _flushHeldCommits(): void {
    this._commits.flushHeldCommits();
  }
  private _residentMeshCount(): number {
    let n = 0;
    for (const entry of this.datasets.values()) n += entry.tileset?.stats?.meshes ?? 0;
    return n;
  }

  /**
   * 动态调整 LOD 切换范围缩放系数。
   * scale > 1 时倾向保留粗模（降低瓦片请求与面数）；scale < 1 时提前细化加载高精瓦片。
   */
  setLodRangeScale(scale: number, datasetId?: string): void {
    if (scale <= 0) return;
    if (!datasetId) this._lodRangeScale = scale;
    this._forEachTileset(datasetId, (ts) => { ts.lodRangeScale = scale; });
    this._requestRepaint();
  }

  /** @internal 泼溅按视深重排，见 viewer/SplatLayer.ts */
  _sortSplats(): void {
    // 两个集合都要扫：`_pointClouds` 里可能有 `Points` 形态的泼溅，
    // 3DGS 网格在 `_splatMeshes` 里
    this._splats.sort(this.camera, this._splatCollections);
  }

  /**
   * 运动模糊路径（`_motionBlurCfg` 非空时接管「场景 → 屏幕」）。
   *
   * 返回 false = 不能用（WebGL1 / 尺寸非法），调用方回退直渲 —— 配置保留不丢，
   * 上下文恢复成 WebGL2 后下一帧自动生效。
   * `damp: 'auto'` 在这里按实时 FPS 解析（fps 为 0 的启动阶段按 60fps 保守取值），
   * `maxOffset` 已在 `normalizeMotionBlur` 里归一化（默认 0.05，屏宽百分比）。
   */
  private _renderMotionBlur(width: number, height: number): boolean {
    const renderer = this.renderer;
    const scene = this.scene;
    const camera = this.camera;
    const cfg = this._motionBlurCfg;
    if (!renderer || !scene || !camera || !cfg) return false;
    this._motionBlur ||= new MotionBlurPass();
    if (!this._motionBlur.supported(renderer)) return false;
    this._motionBlur.render(renderer, scene, camera, width, height, {
      mode: cfg.mode,
      damp: cfg.damp === 'auto' ? autoMotionBlurDamp(this.fps) : cfg.damp,
      maxOffset: cfg.maxOffset,
      mvp: this._frameMvp,
      mvpInverse: camera.projectionMatrixInverse,
    });
    return true;
  }

  /**
   * 渲染一帧。所有宿主相关量都由调用方喂进来，viewer 不碰任何地图 API：
   *
   * @param mvp        宿主本帧的 world→clip 矩阵（列主序 16 元素）
   * @param cameraEnu  相机在场景 ENU 里的位置（米，相对场景锚点）
   * @param fovRad     垂直视场角（弧度），用于 LOD 屏幕误差
   * @param canvasHeight 绘图缓冲高度（像素），LOD 判定用
   * @returns 是否需要宿主继续驱动下一帧（动态着色 / 瓦片加载中 / LOD 发生变化）
   */
  /** 上一次统计到的 program 数（用来算新增编译次数） */
  private _lastProgramCount = 0;

  renderFrame(opts: {
    mvp: ArrayLike<number>;
    cameraEnu: [number, number, number];
    fovRad: number;
    canvasHeight: number;
  }): boolean {
    const t0 = performance.now();
    try {
      return this._renderFrame(opts);
    } finally {
      this._commits.recordFrameCost(performance.now() - t0);
    }
  }

  private _renderFrame(opts: {
    mvp: ArrayLike<number>;
    cameraEnu: [number, number, number];
    fovRad: number;
    canvasHeight: number;
  }): boolean {
    if (!this.renderer || !this.scene || !this.camera || !this.sceneAnchor || !this.canvas) return false;
    // 上下文丢失期间（丢失→恢复之间）不要尝试渲染，否则会刷一堆 GL 错误
    const gl = this.renderer.getContext() as WebGLRenderingContext | null;
    if (gl && typeof gl.isContextLost === 'function' && gl.isContextLost()) return false;

    // shading 预热期间材质是「另一种变体」，这一帧先不画：少画一两帧看不出来，
    // 把平滑的楼画成平面的一眼就能看出来。
    if (this._prewarming) return true;

    // draw call 统计按「渲染帧」而不是「单次 renderer.render()」汇总。
    //
    // three 默认在每次 render() 开头把 info.render.calls 清零，而一帧里本层会调多次
    // render（主场景 / 地面补层 / 覆盖物 / 后期通道），最后一次往往是只画一个全屏 quad
    // 的后期 pass —— 于是 info.render.calls 长期停在 1，HUD 上的 Draw Call 永远是 1。
    // 关掉自动清零、改成每帧开头手动 reset，读到的是这一帧真实的调用总数。
    // info.reset() 只清 render 计数，不动 memory（program / 纹理 / 几何驻留）。
    // 测试里的假渲染器没有 info，判空跳过。
    const info = (this.renderer as { info?: { autoReset: boolean; reset: () => void } }).info;
    if (info) {
      info.autoReset = false;
      info.reset();
    }

    // 交互期暂缓的瓦片与驱动侧并行着色器预编译统一交由 CommitScheduler 节流驱动
    const frameNow = performance.now();
    this._commits.beginFrame(frameNow);
    // 图集分带上传：每帧在预算内搬一点，落在渲染之前的空闲里，不挤占提交那一帧
    if (this.renderer) {
      pumpBandedUploads(this.renderer, this._commits.lastFrameMs > 20 ? 4 * 1024 * 1024 : undefined);
    }
    this._commits.flushHeldCommits();
    this._commits.pumpPrecompile(frameNow);

    // 先推进动画，再刷脏标记，最后渲染 —— 保证本帧画出来的是最新值
    const animating = this.animator.tick();
    // 覆盖物自己计时（rAF / 宿主帧率都不该影响它），顺带在这一帧完成锚点重锚补偿
    this.overlay.tick(performance.now());

    // 脏标记正常由微任务刷掉；这里再兜一次底，保证「本帧画出来的」一定是最新样式
    this.flushOverrides();

    const canvas = this.canvas;
    const sEast = this.sceneAnchor.meterInMercatorEast ?? this.sceneAnchor.meterInMercator;
    const sNorth = this.sceneAnchor.meterInMercatorNorth ?? this.sceneAnchor.meterInMercator;
    const sUp = this.sceneAnchor.meterInMercatorUp ?? sEast;

    // ENU → 世界坐标：x 向东，y 向北（墨卡托 y 朝南，所以取负），z 向上
    this._enuMatrix.set(
      sEast, 0, 0, this.sceneAnchor.x,
      0, -sNorth, 0, this.sceneAnchor.y,
      0, 0, sUp, this.sceneAnchor.z,
      0, 0, 0, 1
    );

    // 正交模式由宿主在传入 mvp 前自行替换（见 s3m-maplibre 的 S3MLayer._applyOrtho），
    // 视图矩阵是从宿主输入反推的（P⁻¹×MVP），不会和宿主的 pan/zoom/pitch 错位。
    const mvp = this._frameMvp.fromArray(opts.mvp as number[]);
    mvp.multiply(this._enuMatrix);
    this.camera.projectionMatrix.copy(mvp);
    this.camera.projectionMatrixInverse.copy(mvp).invert();

    // 相机在场景 ENU 中的位置
    const camEnu = opts.cameraEnu;

    // 相机的真实场景坐标（ENU 米）：给 LOD、物理地表、深度通道、泼溅排序用。
    this.camera.position.set(camEnu[0], camEnu[1], camEnu[2]);
    // **matrixWorld / matrixWorldInverse 必须是单位矩阵。**
    //
    // `projectionMatrix` 上面已经被换成完整的 `MVP · ENU`，world→clip 里已经含了视图分量；
    // three 渲染时的 `modelViewMatrix = matrixWorldInverse × object.matrixWorld`，所以再让
    // matrixWorldInverse 承担一次 `T(−camEnu)`，等于把模型整体平移 −camEnu（ENU 米）：
    //
    //     gl_Position = MVP·ENU · T(−camEnu) · v
    //
    // 旧实现在 camEnu≈0 的宿主（拿不到 FreeCameraOptions）上恰好无害，Mapbox 给出真实相机
    // 位置（实测 camEnu = [788, −1686, 1567] m，按 0.627 px/m 约 1167 px 水平偏移）后模型
    // 直接被推出画面 —— 同一个 bug 也是 `GeometryBuilder` 注释里 #36「视锥整体平移了相机到
    // 锚点距离」的来源。需要「视图空间」的内部模块请用 `camEnu` 自己构造，不要读 matrixWorld。
    this.camera.matrixWorld.identity();
    this.camera.matrixWorldInverse.identity();

    // 更新 3D 物理地表面中心随相机延伸
    this.groundManager.update(this.camera);

    // 弧度视场角。MapLibre v5 起 transform.fov 是「度」，当弧度用会让
    // LOD 屏幕误差算大 20% 以上（提前加载更细的瓦片）—— 换算由宿主负责。
    let tilesetChanged = false;
    // LOD 判定高度：默认就是绘图缓冲高度（物理像素，与官方口径一致）；
    // 配了 lodPixelRatioCap 才按 CSS 高度截断，默认状态下这两行不产生任何开销。
    const lodScreenHeight = this._lodScreenHeight(opts.canvasHeight);

    // 视锥始终按宿主 MVP 算，不再受 `cullRefine` 开关控制。
    // three 自己的视锥是错的：`camera.projectionMatrix` 被换成完整 MVP、`matrixWorldInverse`
    // 只是相机平移的逆，两者相乘得到的视锥整体平移了「相机到锚点」的距离（#36 实测平面常数差
    // 恰好等于该距离）。所以「画不画」和「要不要细化」都只信这一份。
    const frustum = (this._frustum ??= new THREE.Frustum());
    frustum.setFromProjectionMatrix(mvp);
    this._cullTestVec ??= new THREE.Vector3();
    this._activeMvpElems = mvp.elements;
    this._activeTanHalfFov =
      opts.fovRad > 0.05 && opts.fovRad < Math.PI - 0.05
        ? Math.tan(opts.fovRad * 0.5)
        : Math.tan(Math.PI / 8);
    const visOpts = this._visOptions;
    visOpts.refineCull = this._cullRefine;
    visOpts.visibleCull = true;
    const refinePolicy = this._commits.resolveRefinePolicy(this._maxEnqueuePerFrame);
    visOpts.pauseRefine = refinePolicy.pauseRefine;
    visOpts.foveatedCenterMinWeight = refinePolicy.foveatedCenterMinWeight;
    visOpts.maxEnqueuePerFrame = refinePolicy.maxEnqueuePerFrame;

    for (const entry of this.datasets.values()) {
      if (!entry.visible || !entry.tileset) continue;
      this._localCamEnu[0] = camEnu[0] - entry.offset[0];
      this._localCamEnu[1] = camEnu[1] - entry.offset[1];
      this._localCamEnu[2] = camEnu[2] - entry.offset[2];
      this._activeEntryOffset = entry.offset;

      if (
        entry.tileset.update(this._localCamEnu, opts.fovRad, lodScreenHeight, this._tileVisibilityTest, visOpts)
      ) {
        tilesetChanged = true;
      }
    }

    let hasTileAnimations = false;
    let hasAnimatedWater = false;
    for (const entry of this.datasets.values()) {
      if (!entry.visible || !entry.tileset) continue;
      for (const node of entry.tileset.nodes.values()) {
        if (!node.group?.visible) continue;
        const player = (node.group.userData as { animationPlayer?: { update(dt: number): boolean } })?.animationPlayer;
        if (player && player.update(0.016)) hasTileAnimations = true;
        if (!hasAnimatedWater) {
          for (const child of node.group.children) {
            const mat = (child as THREE.Mesh).material as THREE.Material | undefined;
            if (mat?.userData?.isAnimatedWater) {
              hasAnimatedWater = true;
              break;
            }
          }
        }
      }
    }

    if (this.style.mode === STYLE.DYNAMIC || hasAnimatedWater) {
      this.uniforms.uTime.value += 0.016 * (this.style.speed ?? 1);
    }

    this.gpuPathManager.updateUniforms(this.uniforms);
    const gpuPathActive = (this.uniforms.uPathTexActive?.value ?? 0) > 0;
    if (gpuPathActive && !this._customPathTime && this.uniforms.uPathTime) {
      this.uniforms.uPathTime.value += 0.016;
    }
    if (tilesetChanged || animating || gpuPathActive || hasTileAnimations) {
      this.picker?.invalidateCache();
    }

    this._updateLights();

    // 等宽棱线按设备像素撑开，分辨率每帧同步一次
    this._updateLineResolution(canvas);
    // 泼溅的最小像素半径 / 抗锯齿低通同样要把 ndc 换算成像素
    setSplatViewport(canvas.width, canvas.height);

    this.renderer.setViewport(0, 0, canvas.width, canvas.height);
    const effectiveDepthMode = (this.uniforms.uOpacity?.value ?? 1) > OPACITY_EPS
      ? this.resolveDepthMode()
      : 'scene';
    if (effectiveDepthMode === 'clear' && gl) {
      // gl.clear 受 depthMask 约束。上一帧若以 depthWrite=false 的材质收尾（棱线、半透明
      // 地表覆盖、半透明点云、泼溅），GL 的 depthMask 会停在 false —— three 帧末不恢复它，
      // 而 resetState 排在 clear 之后，救不了这一步。不自己打开就是一次静默的空操作：
      // 画面上的 z-fighting 原样保留，且没有任何报错可查。
      gl.depthMask(true);
      // 只清深度，不清颜色 —— 颜色是 MapLibre 已经画好的底图
      gl.clear(gl.DEPTH_BUFFER_BIT);
    }
    // 清完之后必须让 three 知道状态被外部改过，否则它的状态缓存会认为自己仍然正确
    this.renderer.resetState();
    // 完全透明时什么都不画：透明物体照样写深度，画了会在底图上挖出一个洞。
    // 这里跳过的是「本层的绘制」，宿主自己的清屏 / 底图照旧。
    if ((this.uniforms.uOpacity?.value ?? 1) > OPACITY_EPS) {
      this._sortSplats();
      // presenter 优先级最高：设了就由使用者接管「场景 → 屏幕」，库不再自己合成
      const presented = this._presenter
        ? this._presenterTarget.render(
            this.renderer,
            this.scene,
            this.camera,
            canvas.width,
            canvas.height,
            this._presenter
          )
        : false;
      if (presented) {
        // 场景已进 RT，上屏由 presenter 负责（见 PresenterTarget）
      } else if (this._motionBlurCfg && this._renderMotionBlur(canvas.width, canvas.height)) {
        // 运动模糊接管了「场景 → 屏幕」：场景进 RT，合成 quad 补回色调映射 / sRGB / 深度
      } else {
        this.renderer.render(this.scene, this.camera);
      }
      // GPU 描边必须画在主场景之后：它的全屏 quad 参与宿主深度测试，
      // 依赖本帧已经写好的深度（被地形挡住的地方不该描边）
      // clear 模式下宿主深度已清除，描边会穿透地形产生伪影，故只在非 clear 时画。
      if (effectiveDepthMode !== 'clear') {
        this._edges.renderGpuEdges(canvas);
      }
    }

    this._frame++;
    const now = performance.now();
    if (now - this._fps.last > 500) {
      this._fps.value = Math.round((this._frame * 1000) / (now - this._fps.last));
      this._frame = 0;
      this._fps.last = now;
    }

    // 动态着色 / 动画进行中 / 瓦片加载中 / 瓦片层级或可见性改变，都需要宿主继续驱动下一帧。
    // 动画结束那一帧必须精确回到 false，否则 MapLibre 会永远重绘（耗电、发热）。
    const needsNextFrame =
      animating ||
      hasTileAnimations ||
      hasAnimatedWater ||
      this.style.mode === STYLE.DYNAMIC ||
      gpuPathActive ||
      // 有动态覆盖物就必须继续驱动：它的 update 钩子还等着下一帧。
      // 静态覆盖物不参与，否则挂着 200 个 glb 地图就永远不空闲
      this.overlay.hasAnimated ||
      this._hasLoadingTiles() ||
      // `stats.loading` 只涵盖「正在飞的请求」。退避重试中的瓦片两边都不在，
      // 而 `update()` 要等下一帧才会把它们重新入队 —— 宿主若按需渲染（Mapbox），
      // 这里返回 false 就再没有下一帧，调度永久停在根级粗模。
      this._pendingTileWork() > 0 ||
      tilesetChanged;

    // 兜底：材质不是经 `_registerTile` 进来的路径（如原地重建材质）也能热一次。
    // 正常路径上 `_registerTile` 已经发起过，这里有 `_shadingPrewarmed` 挡着。
    this._prewarmShadingSoon();

    return needsNextFrame;
  }

  /**
   * 发起一次着色器预热（没有材质 / 没挂载就什么都不做）。
   *
   * 时机很要紧：`compileAsync` 内部只把 program 交给 GPU 进程去链（`linkProgram` 立即返回），
   * 真正的等待发生在 `compileAsync` 的轮询里，不占 JS。所以越早发起越好 —— 放在
   * `renderFrame` 末尾时那一帧已经画完了，首帧的 `useProgram` 仍要同步等链接完成
   * （实测主线程卡 ~300ms，CPU profile 里 `getProgramInfoLog` 独占 35%）。
   */
  private _prewarmShadingSoon(): void {
    if (!this._prewarmShadingEnabled || this._shadingPrewarmed) return;
    // `prewarmShading` 自己没有材质时也会安全返回，这里只做「开关 + 只热一次」的门禁
    void this.prewarmShading();
  }

  /* ---------------------------------------------------------------- 只读属性 */

  get fps(): number {
    return this._fps.value;
  }

  /**
   * 所有数据集还有多少「没跑完的瓦片工作」（排队 + 在途 + 退避待重试）。
   *
   * 只给 `renderFrame` 的续帧判定用：`stats.loading` 会漏掉退避重试，
   * 而按需渲染的宿主（Mapbox）一停帧就再也不会来推进调度。
   */
  private _pendingTileWork(): number {
    let total = 0;
    for (const entry of this.datasets.values()) {
      if (entry.visible === false) continue;
      total += entry.tileset?.pendingWork ?? 0;
    }
    return total;
  }

  /** 轻量检查是否有在途瓦片加载（避免每帧通过 `this.stats` getter 构造完整统计对象） */
  private _hasLoadingTiles(): boolean {
    for (const entry of this.datasets.values()) {
      if (entry.visible === false) continue;
      if ((entry.tileset?.stats?.loading ?? 0) > 0) return true;
    }
    return false;
  }

  get stats(): Stats {    const total: Stats = {
      tiles: 0,
      loading: 0,
      failed: 0,
      ready: 0,
      required: 0,
      meshes: 0,
      vertices: 0,
      triangles: 0,
      datasets: this.datasets.size,
      drawCalls: 0,
      programs: 0,
      textures: 0,
      geometries: 0,
      degradations: [],
    };
    let degradations: DegradationKind[] | null = null;
    for (const entry of this.datasets.values()) {
      const s = entry.tileset?.stats;
      if (!s) continue;
      total.tiles += s.tiles;
      total.loading += s.loading;
      total.failed += s.failed;
      // 进度按数据集求和：多数据集场景下宿主看到的是整体的「已就绪 / 还欠多少」
      total.ready += s.ready;
      total.required += s.required;
      total.meshes += s.meshes;
      total.vertices += s.vertices;
      total.triangles += s.triangles;
      // 降级项跨数据集去重：同一类只报一次给 UI
      if (s.degradations?.length) {
        degradations ??= [];
        for (const d of s.degradations) {
          if (!degradations.includes(d)) degradations.push(d);
        }
      }
    }
    if (degradations) total.degradations = degradations;
    // GPU 侧预算观测：draw call / program / 显存驻留。没有渲染器（未 mount /
    // 纯解析场景）时保持 0，不抛错。
    const info = this.renderer?.info;
    if (info) {
      total.drawCalls = info.render.calls;
      const programs = info.programs?.length ?? 0;
      total.programs = programs;
      // program 首次编译是同步的、会直接掉帧；统计新增数量供性能分析用
      perf.noteProgramCompiles(programs - this._lastProgramCount);
      this._lastProgramCount = programs;
      total.textures = info.memory.textures;
      total.geometries = info.memory.geometries;
    }
    return total;
  }

  /**
   * 当前渲染内核是否处于空闲稳定态（无手势/相机运动、无在途瓦片/初始化/提交闸门/分带纹理上传/瓦片淡入）。
   * 业务层的无限循环动画（如巡游路径）不阻塞此判据。
   */
  isIdle(): boolean {
    if (!this.scene && this._datasetQueue.length > 0) return false;
    if (this._commits.interacting || this._commits.cameraMoving || this._prewarming) return false;
    for (const entry of this.datasets.values()) {
      if (!entry.visible) continue;
      if (!entry.tileset) {
        if (!entry.error) return false;
        continue;
      }
      if (!entry.anchor && !entry.error) return false;
      if ((entry.tileset.pendingWork ?? 0) > 0) return false;
      const s = entry.tileset.stats;
      if (s && (s.loading > 0 || s.ready !== s.required)) return false;
    }
    if (this.renderer && hasPendingBandedUploads()) return false;
    if (this.animator.hasActivePrefix('tile.')) return false;
    return true;
  }

  /**
   * 等待当前视口下的瓦片加载、分带纹理上传与淡入动画全部完成并稳定。
   * 适合智能体或自动化截图流程；等待期间若发生用户拖拽，可通过 `onInteract` 选择
   * `'reset'`（默认，重置计时并等松手后新视口加载完）或 `'abort'`（立刻返回 `'interrupted'`）。
   */
  waitForIdle(options?: WaitForIdleOptions): Promise<WaitForIdleResult> {
    return this._idleWaiter.wait(options);
  }

  /** 所有数据集合并后的经纬度包围盒 */
  getBounds(): [[number, number], [number, number]] | null {
    return this._datasetManager.getBounds(false);
  }

  dispose(): void {
    this.unmount();
  }
}

export type {
  IdleInteractPolicy,
  WaitForIdleOptions,
  WaitForIdleResult,
  WaitForIdleStatus,
};
