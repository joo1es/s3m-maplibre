/**
 * S3M × MapLibre / Mapbox 图层（薄适配层）
 *
 * 这个文件只做「宿主协议 ↔ s3m-three 渲染内核」的翻译，不含任何渲染逻辑：
 *
 *   onAdd(map, gl)      → 建 GeoAdapter、经 HostRenderer.mountViewer 挂载内核、挂地图事件
 *   render(gl, arg)     → 从 MapLibre 每帧输入里抽出 world→clip 矩阵与相机位置
 *                         （近平面缩放 / 正交混合是 MapLibre 专属拼接），
 *                         交给 HostRenderer.driveFrame 喂内核并按需续帧
 *   click / projectiontransition → 转成 viewer 的拾取与锚点重算
 *
 * 宿主无关的部分（持有 S3MViewer、投影模式、近平面缩放、requestRepaint / getBearing
 * 钩子接线、生命周期 mount / unmount）全部在 s3m-three 的 HostRenderer 基类里；
 * 渲染、样式、拾取、选中、棱线、单体状态在 S3MViewer 里。
 * 接入其他地图（ArcGIS / Cesium…）时继承 HostRenderer，只补各家专属胶水。
 * 纯 three 宿主（不接地图）请直接用 S3MViewer。
 *
 * 兼容性：图层只依赖 `MapLike` 这组鸭子类型接口，MapLibre GL JS v4/v5 与
 * Mapbox GL JS v2/v3 都可以直接 `map.addLayer(layer)`，不引入任一方的类型依赖。
 */
import { HostRenderer } from 's3m-three';
import { resolveCameraEnu } from './cameraEnu.js';
import type { MapTransformLike } from './cameraEnu.js';
import type {
  S3MViewer,
  HostRendererOptions,
  InteractionKind,
  PickResult,
  DatasetAlignment,
  DepthMode,
  GeoAdapter,
  WaitForIdleOptions,
  WaitForIdleResult,
} from 's3m-three';
import { Matrix4 } from 'three';
import {
  buildBlendedMVP,
  buildNearScaledMVP,
  extractFovRadians,
  extractNearFar,
  extractProjectionMatrix,
} from 's3m-three';
import {
  DEFAULT_FOV,
  createMapLibreGeoAdapter,
  extractWorldCoordinateHelper,
  type MapLike,
  type MapMouseEventLike,
  type WorldCoordinateHelperLike,
} from './MapLibreGeoAdapter.js';
import { canvasPointFromClient } from './pickPoint.js';

/* 兼容再导出：0.2.x 起这些符号就从 s3m-maplibre 根出口暴露，老代码不用改 */
export * from 's3m-three';
export type { MapLike, MapMouseEventLike, WorldCoordinateHelperLike } from './MapLibreGeoAdapter.js';
export { DEFAULT_FOV, createMapLibreGeoAdapter, extractWorldCoordinateHelper } from './MapLibreGeoAdapter.js';

/** S3MLayer 构造选项：继承 HostRendererOptions，并支持自定义 GeoAdapter 接管投影换算 */
export interface S3MLayerOptions extends HostRendererOptions {
  /**
   * 自定义 GeoAdapter，完全接管「经纬度 → 宿主世界坐标」的换算。
   * 传入后不再从 MapLibre 自动推断投影，也不在 `projectiontransition` 时重建；
   * 不传则默认从 `map.transform` 的 WorldCoordinateHelper 推断。
   */
  geo?: GeoAdapter;
}

const CAMERA_ACTIVE_EVENTS = [
  'movestart', 'move',
  'zoomstart', 'zoom',
  'rotatestart', 'rotate',
  'pitchstart', 'pitch',
] as const;

const CAMERA_END_EVENTS = [
  'moveend', 'zoomend', 'rotateend', 'pitchend',
] as const;

/** 1:1 透传给 `this.viewer` 的方法名清单（运行时挂在原型，类型层靠同名 interface 合并） */
const VIEWER_METHODS = [
  'pick', 'pickPosition', 'drillPick', 'getRayAt', 'select', 'getFeatureBounds',
  'addDataset', 'removeDataset', 'clearDatasets', 'setDatasetVisible', 'setDatasetRenderOrder',
  'getDatasetHeight', 'setDatasetHeight', 'setDatasetAlign',
  'setLightingPreset', 'setLight', 'getLight', 'setToneMapping', 'getToneMapping',
  'setMaterialQuality', 'setLodTransition', 'setColorPipeline', 'setMotionBlur', 'setPresenter',
  'measureDistance', 'lngLatToPoint', 'pointToLngLat', 'measurePolyline', 'measurePolygon',
  'lineOfSight', 'setClipping', 'skyline', 'viewshed',
  'setOpacity', 'setStyle', 'getStyle', 'setEnvironment', 'setEdges',
  'prewarmShading', 'prewarmStyleVariants', 'loadCreases', 'clearCreases',
  'setFeatureStyle', 'setFeaturesStyle', 'moveFeature', 'moveFeatureBy',
  'rotateFeature', 'rotateFeatureBy', 'crossFadeStyles', 'animateFeature', 'animateFeatures',
  'setMode', 'followPath', 'stopPath',
  'registerGPUPath', 'unregisterGPUPath', 'getGPUPathManager',
  'bindGPUPath', 'unbindGPUPath', 'setGPUPathProgress', 'setGPUPathTime', 'getGPUPathTime',
  'getFeatureStyle', 'getFeatureStyles', 'removeFeatureStyle', 'clearFeatureStyles',
  'setAttributeSource', 'getLoadedSmids', 'auditBatches',
  'getThematicField', 'setThematicColors', 'clearThematic',
  'getFilterField', 'filterByField', 'clearFieldFilter',
  'getElevationField', 'elevateByField', 'setThematicElevation', 'clearThematicElevation',
  'colorByField', 'setFilter', 'getFilter', 'clearFilter',
  'setGroundMode', 'setGroundOpacity', 'setExcavationBounds', 'setGroundOcclude',
  'getAllMeshes', 'flushOverrides', '_applyOverridesToMesh',
  'setLodRangeScale', 'setCullRefine', 'setLodPixelRatioCap',
  'setMaxImageCache', 'setMaxTriangles', 'setMaxMemory', 'setMaxGlobalConcurrent', 'setTileTimeoutMs', 'setAnisotropyCap', 'setMaxTextureSize',
  'setPickCacheSize', 'invalidatePickCache',
  'setCalmWhileInteracting', 'setAdaptiveInteraction',
  'getBounds', 'getDiagnostics', 'clearTileCache', 'evictHidden', 'trimMemory',
] as const;

const VIEWER_READONLY_PROPS = [
  'lodTransition', 'materialQuality', 'colorPipeline', 'depthMode', 'motionBlur', 'presenter',
  'overlay', 'clipping', 'groundManager',
  'lodRangeScale', 'lodPixelRatioCap', 'maxImageCache', 'maxTriangles', 'maxMemory', 'maxGlobalConcurrent', 'tileTimeoutMs',
  'anisotropyCap', 'maxTextureSize', 'pickCacheSize',
  'renderer', 'scene', 'camera', 'picker', 'uniforms', 'style',
  'outlineMaterial', 'lineShared', 'edgeMaterial', 'selectionEdgeMaterial',
  'datasets', 'attributeQuery', 'fps', 'stats',
] as const;

const VIEWER_RW_PROPS = ['cullRefine', 'sceneAnchor', 'calmWhileInteracting', 'adaptiveInteraction'] as const;


/**
 * MapLibre GL JS / Mapbox GL JS 原生自定义三维图层。
 * 封装墨卡托投影换算、逐帧相机同步、正交投影、近裁剪面自适应与交互拾取，并完整透传 S3MViewer 内核能力。
 */
export class S3MLayer extends HostRenderer {
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  /** 用户注入的 GeoAdapter（options.geo / setGeoAdapter）。非空时完全接管投影换算 */
  private _userGeo: GeoAdapter | null = null;

  /** 宿主地图。赋值时自动同步 viewer 的地理坐标适配器（0.2.x 允许直接赋值的兼容行为） */
  private _map: MapLike | null = null;

  get map(): MapLike | null {
    return this._map;
  }

  set map(map: MapLike | null) {
    this._map = map;
    this.viewer.geo = this._userGeo ?? (map ? createMapLibreGeoAdapter(map) : null);
  }

  /**
   * 运行时替换 / 清除自定义 GeoAdapter（对应 `options.geo` 的运行时入口）。
   *
   * - 传自定义 adapter：完全接管投影换算，后续不再从宿主自动推断。
   * - 传 `null`：恢复为自动从宿主 `transform` 的 WorldCoordinateHelper 推断。
   *
   * 切换后立即按当前 map 重建或保留 adapter，并重算锚点。
   */
  setGeoAdapter(geo: GeoAdapter | null): void {
    this._userGeo = geo;
    this.viewer.geo = geo ?? (this.map ? createMapLibreGeoAdapter(this.map) : null);
    this.viewer.recomputeAnchors();
  }

  private readonly _onProjectionChange = (): void => {
    // MapLibre v6 起 setProjection() 会 fire 'projectiontransition'。
    // CRS 换了，世界坐标体系也换了。
    // 用户自定义 geo 时由调用方自行处理投影变化（不自动重建），仅重算锚点；
    // 否则从宿主 helper 重建适配器 + 重算锚点。
    if (this._userGeo) {
      this.viewer.recomputeAnchors();
      return;
    }
    if (this.map) this.viewer.geo = createMapLibreGeoAdapter(this.map);
    this.viewer.recomputeAnchors();
  };

  /**
   * WebGL 上下文是否处于丢失状态（丢失→恢复之间为 true）。
   * 期间 render 会被 S3MViewer 内部短路，避免刷一堆 GL 错误。
   */
  private _contextLost = false;

  /** 地图事件监听器是否已挂载，避免上下文恢复重加图层时重复绑定 */
  private _listenersAttached = false;

  /** 宿主 camera/transform 缺失或结构异常时只告警一次 */
  private _transformWarned = false;

  /**
   * 手势状态：**只看原始输入，用时间窗，不做事件配对**。
   *
   * 判据：`interacting = 最近 260ms 内有过 wheel / 按下 / 按着移动 / 触摸`。
   * 程序相机（easeTo / flyTo）永远不产生这些 DOM 输入，所以镜头巡游不会被误判。
   *
   * `cameraMoving` 另外看 `map.isMoving()`：程序飞行期间它为真，
   * 加载照样按「相机在动」的低预算走。
   */
  /** 「交互中」窗口截止时间：最后一次原始输入 + 150ms（松手事件会立刻归零） */
  private _gestureUntil = 0;
  private _gestureTimer: ReturnType<typeof setTimeout> | null = null;
  private _interactionKind: InteractionKind = 'idle';

  /**
   * 打点：**只有真正的输入才算**。
   *
   * 踩过的三个坑，决定了实现方式：
   *   ① MapLibre 的 zoomstart 在滚轮缩放时不带 originalEvent；
   *   ② 触摸打断程序相机时，movestart 与 moveend 同一毫秒成对出现（顺序还是反的）；
   *   ③ 拖拽过程中的 move 事件也不带 originalEvent，长拖拽过半之后「近期输入」会过期。
   * 三条加起来说明：**不能靠地图事件的配对或字段来判断手势**，只能看 DOM 输入本身。
   */
  private _bumpInput(kind: InteractionKind = 'pan'): void {
    this._gestureUntil = performance.now() + 150;
    this._interactionKind = kind;
    this.viewer.setInteracting(true, kind);
    this.viewer.setCameraMoving(true);
    this._releaseWhenIdle();
  }

  private readonly _onZoomInput = (): void => { this._bumpInput('zoom'); };
  private readonly _onPanInput = (): void => { this._bumpInput('pan'); };

  /** 触摸手势：双指捏合归类为 zoom，单指拖拽归类为 pan */
  private readonly _onTouchInput = (e: TouchEvent): void => {
    const fingers = e?.touches?.length ?? 1;
    this._bumpInput(fingers >= 2 ? 'zoom' : 'pan');
  };

  /** 键盘缩放（+/-）归类为 zoom，方向键平移归类为 pan */
  private readonly _onKeyInput = (e: KeyboardEvent): void => {
    const k = e?.key;
    const isZoomKey = k === '+' || k === '=' || k === '-' || k === '_';
    this._bumpInput(isZoomKey ? 'zoom' : 'pan');
  };

  /** 松手 / 触摸结束：立刻结束手势窗口，不再硬等 150ms 才放开细化 */
  private readonly _onUserInputEnd = (): void => {
    this._gestureUntil = 0;
    this._interactionKind = 'idle';
    this._checkIdle();
  };

  /** 指针移动只在「按着」时算输入：单纯鼠标划过画布不能把瓦片闸门关掉 */
  private readonly _onPointerMove = (e: PointerEvent): void => {
    if (e.pointerType === 'touch' || e.buttons !== 0) this._bumpInput('pan');
  };

  /** 相机运动中事件：只用来驱动 cameraMoving（程序飞行也要降预算），不再参与 interacting 判定 */
  private readonly _onCameraActivity = (): void => {
    // 当帧就置位。旧实现只排一个 120ms 后的轮询，手势**开头**那两帧仍按全量提交 ——
    // 而那两帧恰恰是最卡的（新瓦片进场景 + program 首编译）。
    this.viewer.setCameraMoving(true);
    this._releaseWhenIdle();
  };

  /** 相机结束事件（moveend / zoomend…）：立刻复核空闲状态，而不是反过来再置一次 true */
  private readonly _onCameraEnd = (): void => {
    this._checkIdle();
  };

  /** 立即检查是否已空闲；未空闲时按剩余窗口排下一次检查（不再硬等 120ms） */
  private _checkIdle(): void {
    const now = performance.now();
    const hostMap = this.map as unknown as { isMoving?: () => boolean } | null;
    const moving = typeof hostMap?.isMoving === 'function' ? hostMap.isMoving() : false;
    const remaining = this._gestureUntil - now;
    const active = remaining > 0;
    if (!active) this._interactionKind = 'idle';
    this.viewer.setInteracting(active, active ? this._interactionKind : 'idle');
    this.viewer.setCameraMoving(active || moving);
    if (this._gestureTimer !== null) {
      clearTimeout(this._gestureTimer);
      this._gestureTimer = null;
    }
    if (!active && !moving) return;
    const delay = active ? Math.max(16, Math.min(50, Math.ceil(remaining))) : 50;
    this._gestureTimer = setTimeout(() => {
      this._gestureTimer = null;
      this._checkIdle();
    }, delay);
  }

  /** 轮询式收尾：没有新输入、且宿主相机也不在动时才清状态 */
  private _releaseWhenIdle(): void {
    if (this._gestureTimer !== null) return;
    this._gestureTimer = setTimeout(() => {
      this._gestureTimer = null;
      this._checkIdle();
    }, 50);
  }

  private readonly _onContextLost = (): void => {
    this._contextLost = true;
  };

  /** 上下文恢复期间挂接的 `style.load` 一次性监听，供 onRemove / 切图时及时清理 */
  private _pendingStyleLoad: { map: MapLike; fn: () => void } | null = null;

  private _clearPendingStyleLoad(): void {
    const pending = this._pendingStyleLoad;
    if (!pending) return;
    this._pendingStyleLoad = null;
    pending.map.off?.('style.load', pending.fn);
  }

  private readonly _onContextRestored = (): void => {
    this._contextLost = false;
    const map = this.map;
    if (!map) return;
    // MapLibre 在 webglcontextlost 时销毁 style 并丢弃自定义图层（自定义图层
    // 无法序列化进 style），恢复后不会自动加回。这里手动重新 addLayer；onAdd 会识别
    // 「已挂载」并原地换新 renderer，保留已加载的瓦片，不重新拉取。
    try {
      const getLayer = map.getLayer;
      const addLayer = map.addLayer;
      const has = typeof getLayer === 'function' ? getLayer.call(map, this.id) : undefined;
      if (!has) {
        // style 被销毁后重新 addLayer 必须等 style 就绪：MapLibre 的 `'load'` 全生命周期只触发一次，
        // 上下文恢复后 setStyle() 完成触发的是 `'style.load'`。用 on/off 保存句柄便于 onRemove 清理。
        const isReady =
          typeof (map as unknown as { isStyleLoaded?: () => boolean }).isStyleLoaded === 'function'
            ? (map as unknown as { isStyleLoaded: () => boolean }).isStyleLoaded()
            : true;
        if (isReady || typeof addLayer !== 'function') {
          if (typeof addLayer === 'function') addLayer.call(map, this);
        } else {
          this._clearPendingStyleLoad();
          const onStyleLoad = (): void => {
            this._clearPendingStyleLoad();
            if (this._map !== map) return;
            try {
              const stillMissing = typeof getLayer === 'function' ? !getLayer.call(map, this.id) : true;
              if (stillMissing && typeof addLayer === 'function') addLayer.call(map, this);
              map.triggerRepaint();
            } catch (e2) {
              console.warn('[s3m] style 就绪后重加图层失败，请手动 map.addLayer(layer)', e2);
            }
          };
          this._pendingStyleLoad = { map, fn: onStyleLoad };
          map.on?.('style.load', onStyleLoad);
        }
      } else {
        // 极端情况下图层仍在（理论上不会）：确保 renderer 指向新上下文
        const gl = this._mapGl();
        if (gl) this.viewer.restoreContext(gl);
      }
    } catch (e) {
      console.warn('[s3m] WebGL 上下文恢复后重加图层失败，请手动 map.addLayer(layer)', e);
    }
    map.triggerRepaint();
  };

  /** 从画布取回当前的 WebGL 上下文（恢复后已是新上下文） */
  private _mapGl(): WebGLRenderingContext | WebGL2RenderingContext | null {
    const canvas = this.map?.getCanvas?.();
    if (!canvas) return null;
    return (
      (canvas.getContext('webgl2') as WebGL2RenderingContext | null) ??
      (canvas.getContext('webgl') as WebGLRenderingContext | null)
    );
  }

  /**
   * 构造适配器。所有渲染内核选项与宿主开关（id / projection / nearPlaneScale）
   * 都上抛给 `HostRenderer` 基类：基类会创建 `S3MViewer` 并把宿主能力钩子
   * （requestRepaint / getBearing）注入内核，内核不碰任何地图 API。
   */
  constructor(options: S3MLayerOptions = {}) {
    super(options);
    this._userGeo = options.geo ?? null;
    if (this._userGeo) this.viewer.geo = this._userGeo;
    // 用户显式给过 depthMode 就一直以他为准：宿主契约的自动修正只补默认值
    this._depthModeExplicit = (options as { depthMode?: unknown }).depthMode != null;
  }

  /** 深度模式是否被用户显式指定（构造参数或 setDepthMode），见 _syncHostDepthContract */
  private _depthModeExplicit = false;

  /** 宿主深度契约是否已判定过（只判一次，避免每帧覆盖用户手改） */
  private _hostDepthSynced = false;

  /**
   * 宿主深度契约：**Mapbox GL v3 在调用自定义层之前会 `setDepthMode(disabled)` 且不清深度缓冲。**
   *
   * mapbox-gl 3.35 dist 里 custom 图层的 translucent 分支：
   *
   *     o.setDepthMode(e.a3.disabled),
   *     o.setStencilMode(e.a4.disabled),
   *     o.setColorMode(t.colorModeForRenderPass()),
   *     t.setCustomLayerDefaults();
   *     i.call(n, o.gl, a, l)      // ← 本层 render()
   *
   * 也就是"深度你自己管"。若沿用 `'scene'`，three 会重新打开 DEPTH_TEST，拿一个本层从未
   * 初始化的深度缓冲去比 LEQUAL：缓冲里是 1.0 就全可见，是残留值就斑驳、部分被遮挡。
   *
   * **但这里不再自动切成 `'clear'`（0.4.42 起）**：自动切会连带两个副作用 ——
   * 每帧清掉底图/地形已写的深度（地形遮挡失效）、GPU 描边整段被跳过。而当初触发这条
   * workaround 的"模型消失"实测根因是渲染矩阵多乘了一次 `T(−camEnu)`（camEnu 非零的
   * 宿主上模型整体出画），与深度无关。所以现在只判定一次、只告警一次，把选择权交回去：
   * 真的出现残留深度遮挡，显式 `depthMode: 'clear'` 即可。
   *
   * 识别依据：第 2 参是裸矩阵（MapLibre 传的是带 modelViewProjectionMatrix 的对象），
   * 且第 8 参（rest[5]）是 renderParameters（含 projectionMatrix / viewMatrix）。
   */
  private _syncHostDepthContract(arg: unknown, rest: unknown[]): void {
    if (this._hostDepthSynced) return;
    const params = rest[5];
    // Mapbox v3 传的第 2 参可能是 TypedArray，也可能是普通 Array —— 只查 isView
    // 会让 Array 矩阵绕过深度契约的判定，告警永远不出现
    const isMatrixArg = ArrayBuffer.isView(arg) || Array.isArray(arg);
    const isRenderParameters =
      rest.length >= 6 &&
      params !== null &&
      typeof params === 'object' &&
      'projectionMatrix' in (params as object);
    if (!isMatrixArg || !isRenderParameters) return;

    this._hostDepthSynced = true;
    if (this._depthModeExplicit) return;
    console.warn(
      '[s3m] 检测到 Mapbox v3 的自定义层契约（调用前关闭深度测试且不清深度缓冲）。' +
        '默认不再自动切 clear：那会连带清掉底图/地形深度并跳过 GPU 描边。' +
        '若确实出现模型被残留深度遮挡（斑驳 / 整片消失），请显式 new S3MLayer({ depthMode: \'clear\' })。',
    );
  }

  /** 宿主能力钩子：请求下一帧重绘（MapLibre / Mapbox → triggerRepaint） */
  protected requestRepaint(): void {
    this.map?.triggerRepaint();
  }

  /** 宿主方位角（度）：MapLibre v5+ 跟随视角，灯光随之旋转 */
  protected override getBearing(): number {
    return this.map?.getBearing?.() ?? 0;
  }

  /* ---------------------------------------------------------------- 生命周期 */

  /** 统一挂/摘地图与容器事件，避免 onAdd / onRemove 两处重复维护事件清单 */
  private _toggleListeners(map: MapLike | null, on: boolean): void {
    if (!map) return;
    const toggle = on ? map.on : map.off;
    if (typeof toggle === 'function') {
      toggle.call(map, 'click', this._onClick);
      toggle.call(map, 'projectiontransition', this._onProjectionChange);
      toggle.call(map, 'webglcontextlost', this._onContextLost);
      toggle.call(map, 'webglcontextrestored', this._onContextRestored);
      for (const ev of CAMERA_ACTIVE_EVENTS) toggle.call(map, ev, this._onCameraActivity);
      for (const ev of CAMERA_END_EVENTS) toggle.call(map, ev, this._onCameraEnd);
    }
    // 原始输入打点：滚轮 / 指针按下 / 按着移动 / 触摸，不依赖地图事件的先后顺序；passive 不拖慢滚动
    const container = (map as unknown as { getCanvasContainer?: () => HTMLElement }).getCanvasContainer?.();
    const domToggle = on ? container?.addEventListener : container?.removeEventListener;
    if (container && typeof domToggle === 'function') {
      const passive = on ? ({ passive: true } as AddEventListenerOptions) : undefined;
      domToggle.call(container, 'wheel', this._onZoomInput, passive);
      domToggle.call(container, 'pointerdown', this._onPanInput, passive);
      domToggle.call(container, 'pointermove', this._onPointerMove as EventListener, passive);
      domToggle.call(container, 'pointerup', this._onUserInputEnd, passive);
      domToggle.call(container, 'pointercancel', this._onUserInputEnd, passive);
      domToggle.call(container, 'touchstart', this._onTouchInput as EventListener, passive);
      domToggle.call(container, 'touchmove', this._onTouchInput as EventListener, passive);
      domToggle.call(container, 'touchend', this._onUserInputEnd, passive);
      domToggle.call(container, 'touchcancel', this._onUserInputEnd, passive);
      domToggle.call(container, 'keydown', this._onKeyInput as EventListener);
    }
  }

  onAdd(map: MapLike, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    // 没走 onRemove 就直接挂到另一张地图上（宿主复用图层对象）：旧 map 上的监听器
    // 必须在这里摘掉，否则它跟着旧地图活到进程结束，还会往这个图层推事件。
    const prev = this._map;
    if (prev && prev !== map && this._listenersAttached) {
      this._toggleListeners(prev, false);
      this._listenersAttached = false;
    }
    // setter 会顺带把宿主地理坐标能力（MapLibre v5+ 任意 CRS / 自定义投影，老版本回退墨卡托）同步进 viewer
    this.map = map;
    // mountViewer 内部处理「上下文恢复（已挂载则原地换新 renderer，保留瓦片）」与「首次挂载」两条路径
    this.mountViewer(map.getCanvas(), gl);
    // 监听器只在首次挂载时绑定一次；上下文恢复重加图层时不重复绑定
    if (!this._listenersAttached) {
      this._toggleListeners(map, true);
      this._listenersAttached = true;
    }
  }

  onRemove(): void {
    this._clearPendingStyleLoad();
    this._toggleListeners(this.map, false);
    this._listenersAttached = false;
    this._contextLost = false;
    // 手势收尾是自续的 setTimeout 链：不清掉就会在图层摘掉之后每 120ms 醒一次，
    // 一直对（可能已卸载的）内核写 interacting / cameraMoving，永不停止。
    if (this._gestureTimer !== null) {
      clearTimeout(this._gestureTimer);
      this._gestureTimer = null;
      // 链在跑说明它刚把 interacting 置过 true，这里要复位，否则内核会一直按
      // 「手势进行中」的低预算走（瓦片永远不放出来）。
      const v = this.viewer as Partial<S3MViewer>;
      v.setInteracting?.(false);
      v.setCameraMoving?.(false);
    }
    this._gestureUntil = 0;
    this.unmountViewer();
    // 共享 S3MViewer 场景下，如果其他图层仍在使用该 viewer（renderer 尚未卸载），
    // 只清本地 _map 引用，绝不能经由 `this.map = null` 把共用 viewer.geo 覆写为 null。
    if (this.viewer.renderer) {
      this._map = null;
    } else {
      this.map = null;
    }
  }

  /* ---------------------------------------------------------------- 渲染 */

  /** 从 render 参数里取出 world→clip 矩阵，兼容 MapLibre v4 / v5 与 Mapbox 两种签名 */
  private _extractMatrix(arg: unknown): ArrayLike<number> | null {
    if (Array.isArray(arg)) return arg as number[];
    if (arg instanceof Float64Array || arg instanceof Float32Array) return arg;
    const o = arg as
      | { defaultProjectionData?: { mainMatrix?: ArrayLike<number> }; modelViewProjectionMatrix?: ArrayLike<number> }
      | null
      | undefined;
    return o?.defaultProjectionData?.mainMatrix ?? o?.modelViewProjectionMatrix ?? null;
  }

  /**
   * 正交模式：把透视 MVP 换成同视角正交 MVP（支持 t 混合）。
   * 返回 null = 本帧保持透视（拿不到独立投影矩阵 / 矩阵不同源），只告警一次。
   */
  private _applyOrtho(arg: unknown, mvp: Matrix4, t = 1): Matrix4 | null {
    if (t <= 0) return mvp;
    const { nearZ, farZ } = extractNearFar(arg);
    const projectionMatrix = extractProjectionMatrix(arg);
    if (!projectionMatrix) {
      this._warnOrtho('render() 输入里没有独立的投影矩阵（需要 MapLibre ≥ 5）');
      return null;
    }
    const transform = this._getTransform();
    const built = buildBlendedMVP(
      { projectionMatrix, mvp: mvp.elements, nearZ, farZ },
      {
        distance: transform?.cameraToCenterDistance ?? 0,
        fov: this._frameFov(arg),
        aspect: this._canvasAspect(),
      },
      t
    );
    if (!built) {
      this._warnOrtho('拿到的投影矩阵与 MVP 不同源（反推结果不是仿射变换）');
      return null;
    }
    return built.matrix;
  }

  /** 获取宿主地图的 transform（兼容 MapLibre v5、v6.0 `_camera.transform`、v6.20+ `_camera.projectedCamera` 与 Mapbox） */
  private _getTransform(): any {
    const map = this.map as any;
    const cam = map?._camera;
    const t = cam?.projectedCamera ?? cam?.transform ?? map?.transform;
    if (map && !this._transformWarned) {
      const valid =
        t != null &&
        (typeof t.worldSize === 'number' ||
          typeof t.cameraToCenterDistance === 'number' ||
          typeof t.fovInRadians === 'number' ||
          typeof t._fov === 'number' ||
          typeof t.fov === 'number' ||
          typeof t.width === 'number');
      if (!valid) {
        this._transformWarned = true;
        console.warn(
          '[s3m] 未能在宿主地图上读取到有效的 camera/transform（可能为上游 MapLibre/Mapbox 内部字段变更），请检查宿主版本兼容性'
        );
      }
    }
    return t;
  }

  /** 正交不可用只告警一次，不每帧刷屏 */
  private _warnOrtho(reason: string): void {
    if (this._orthoWarned) return;
    this._orthoWarned = true;
    console.warn(`[s3m] 正交模式不可用：${reason}，本帧保持透视`);
  }

  /**
   * 宿主 transform 的 fov 兜底（弧度）。
   * 1. MapLibre v5+ / v6+ 官方公开属性：fovInRadians（弧度）
   * 2. MapLibre 1.x~4.x 以及 Mapbox 全系（1.x~3.x）底层字段：_fov（弧度）
   * 3. 宿主若提供 getFov()：其返回值为度数，换算为弧度
   * 注意：在 MapLibre（3.x~6.x）与 Mapbox（2.x~3.x）中，transform.fov 均为 getter 返回的「度数」，
   * 绝不能直接作为弧度消费（即使度数恰好在 (0, π) 小范围也不行，否则如 fov=2° 会被误认为 2 弧度/114.6°）。
   */
  private _fallbackFov(): number | undefined {
    const transform = this._getTransform();
    if (!transform) return undefined;
    if (typeof transform.fovInRadians === 'number' && Number.isFinite(transform.fovInRadians)) {
      return transform.fovInRadians;
    }
    if (typeof transform._fov === 'number' && Number.isFinite(transform._fov)) {
      return transform._fov;
    }
    const mapObj = this.map as unknown as { getFov?: () => number } | null;
    if (typeof transform.getFov === 'function' || typeof mapObj?.getFov === 'function') {
      // 旧写法在「只有 map.getFov、没有 transform.getFov」时去读 `transform.fov` ——
      // 那个字段不存在，于是恒返回 undefined，静默退回默认 60°，真实 fov 被完全忽略。
      const fovDeg =
        typeof transform.getFov === 'function'
          ? transform.getFov()
          : typeof mapObj?.getFov === 'function'
            ? mapObj.getFov()
            : transform.fov;
      if (typeof fovDeg === 'number' && Number.isFinite(fovDeg) && fovDeg > 0) {
        return (fovDeg * Math.PI) / 180;
      }
    }
    return undefined;
  }

  /**
   * 本帧垂直视场角（弧度）。取 render() 入参的 fov（≥5 直接给弧度），
   * 兜底依次退回 transform.fovInRadians（MapLibre 5+）、_fov / fov（Mapbox）。
   */
  private _frameFov(arg: unknown): number {
    return extractFovRadians(arg, this._fallbackFov()) ?? DEFAULT_FOV;
  }

  private _canvasAspect(): number {
    const canvas = this.map?.getCanvas?.();
    if (!canvas || !canvas.height) return 1;
    return canvas.width / canvas.height;
  }

  private readonly _mvpScratch = new Matrix4();

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, arg: unknown, ...rest: unknown[]): void {
    const map = this.map;
    const anchor = this.viewer.sceneAnchor;
    if (!map || !anchor) return;

    // 深度契约必须在任何绘制之前判定（Mapbox 在调用本层前把 depth test 关了且不清深度）
    this._syncHostDepthContract(arg, rest);
    // 上下文丢失期间（丢失→恢复之间）不要渲染：renderer 指向失效的 gl，
    // 真正恢复由 _onContextRestored → restoreContext 接管。
    if (this._contextLost) return;

    const matrix = this._extractMatrix(arg);
    if (!matrix) return;

    let mvpMat = this._mvpScratch.fromArray(matrix as number[]);

    // 宿主输入参数归一化：
    // - MapLibre 5.x / 6.x：第 2 参为 input 对象；
    // - MapLibre 4.x：第 2 参为 matrix，第 3 参 (rest[0]) 为 input 对象；
    // - Mapbox 3.32+：第 2 参为 matrix，第 8 参 (rest[5]) 为 renderParameters（含 projectionMatrix/viewMatrix）。
    const inputArg = (
      arg && typeof arg === 'object' && !Array.isArray(arg) && !(ArrayBuffer.isView(arg) && !(arg instanceof DataView))
        ? arg
        : rest[0] && typeof rest[0] === 'object' && ('projectionMatrix' in rest[0] || 'defaultProjectionData' in rest[0])
          ? rest[0]
          : rest[5] && typeof rest[5] === 'object' && 'projectionMatrix' in rest[5]
            ? rest[5]
            : null
    );

    // 近平面缩放：MapLibre 的 nearZ 是写死的 canvasHeight/50，贴近模型时会把
    // 整面墙裁掉。这里只在纯透视下换一个 near 更小的投影矩阵，fov / far 不动，
    // 画面与原画面逐点重合；正交模式的 near 由 buildOrthoMVP 自己决定。
    if (this._nearPlaneScale < 1 && this._projectionT < 0.0001) {
      const scaled = buildNearScaledMVP(
        {
          projectionMatrix: extractProjectionMatrix(inputArg),
          mvp: mvpMat.elements,
          ...extractNearFar(inputArg),
        },
        this._nearPlaneScale
      );
      if (scaled) mvpMat = scaled;
    }

    // 正交模式：视图矩阵从 MapLibre 输入反推（P⁻¹×MVP），不是自建相机，
    // 支持按 _projectionT 在透视与正交之间平滑插值过渡。
    if (this._projectionT > 0.0001) {
      mvpMat = this._applyOrtho(inputArg, mvpMat, this._projectionT) ?? mvpMat;
    }

    const canvas = map.getCanvas();
    const sEast = anchor.meterInMercatorEast ?? anchor.meterInMercator;
    const sNorth = anchor.meterInMercatorNorth ?? anchor.meterInMercator;
    const sUp = sEast;

    // 相机在场景 ENU 中的位置。
    //
    // 不能再用 `getFreeCameraOptions`：maplibre-gl 5.24 **没有这个方法**（d.ts 与
    // 运行时都搜不到），旧写法永远拿到 undefined，camEnu 恒为 [0,0,0] —— 于是每块
    // 瓦片的距离都变成「离数据集原点多远」，与相机彻底脱钩。症状是全套 LOD 判据失灵：
    // 拉远不回收材质、缩到哪儿都在请求子瓦片、回收掉的瓦片当帧又被判回"近处"装回来。
    // 改用 transform 的公开字段反算，公式与依据见 cameraEnu.ts。
    const camEnu: [number, number, number] =
      resolveCameraEnu({
        // 走 `_getTransform()` 而不是直读 `map.transform`：MapLibre v6 起真源是
        // `map._camera.transform`，`map.transform` 在部分构建里已经不存在 / 是过期快照，
        // 直读会拿到 undefined → camEnu 静默退化成 [0,0,0]（LOD 全套判据失灵，
        // 症状见 cameraEnu.ts 的注释）。本文件其它取 transform 的地方也都走这个入口。
        transform: this._getTransform() as MapTransformLike | undefined,
        anchor,
        sEast,
        sNorth,
        worldFromLngLat: this.viewer.geo
          ? typeof this.viewer.geo.worldPointFromLngLat === 'function'
            ? (lng, lat, alt) => this.viewer.geo!.worldPointFromLngLat!(lng, lat, alt)
            : typeof this.viewer.geo.worldFromLngLat === 'function'
              ? (lng, lat, alt) => this.viewer.geo!.worldFromLngLat!(lng, lat, alt)
              : undefined
          : undefined,
      }) ?? [0, 0, 0];

    // 矩阵拼接（近缩放 / 正交混合 / 相机 ENU 反推）是 MapLibre 专属，留在上面；
    // 「喂内核 + 按需请求下一帧」是宿主无关逻辑，交给基类的 driveFrame——
    // 内部 requestRepaint() 即本适配器的 map.triggerRepaint()。
    // 动态着色 / 瓦片加载中 / 瓦片层级或可见性改变时内核会要求继续驱动。
    this.driveFrame({
      mvp: mvpMat.elements,
      cameraEnu: camEnu,
      fovRad: this._frameFov(inputArg ?? arg),
      canvasHeight: canvas.height,
    });
  }

  /* ---------------------------------------------------------------- 事件与拾取 */

  private _onClick = (e: MapMouseEventLike): void => {
    if (!this.pickable) return;
    const hit = this.pickFromEvent(e);
    if (!hit) {
      this.select(null);
      return;
    }
    this.select(hit);
    this.onPick(hit);
  };

  /**
   * 事件对象（宿主 MouseEvent 或原生事件）→ 拾取结果。
   *
   * 坐标换算在 `pickPoint.ts`：父级只是 `translate`/`scale` 时按 rect 还原，
   * 带 `rotate` / `skew` / `perspective` 时 rect 已经不是那个盒子了（宽度里混进了高度），
   * 必须量四个角点再做单应反解。无 transform 时与历史实现逐像素一致。
   */
  pickFromEvent(e: MapMouseEventLike | MouseEvent): PickResult | null {
    // 上下文丢失期间 renderer 已经失效，拾取会对着作废的 GL 对象渲染 —— 直接不响应
    if (this._contextLost) return null;
    const canvas = this.map?.getCanvas();
    if (!canvas) return null;
    const ev = e as MapMouseEventLike & {
      point?: { x: number; y: number };
      originalEvent?: MouseEvent & { touches?: TouchList; changedTouches?: TouchList };
    };
    // 优先从原生事件的 clientX/clientY（含触摸事件）经 canvasPointFromClient 反解，
    // 这样当外层容器存在 CSS rotate / skew / perspective 时也能准确命中；
    // 拿不到有效 client 坐标（如程序合成仅含 ev.point 的事件）时再回退到 ev.point。
    const oe = (ev.originalEvent ?? (e as MouseEvent)) as
      | (MouseEvent & { touches?: TouchList; changedTouches?: TouchList })
      | undefined;
    if (oe) {
      const touch = oe.touches?.[0] ?? oe.changedTouches?.[0];
      const cx = touch ? touch.clientX : oe.clientX;
      const cy = touch ? touch.clientY : oe.clientY;
      if (Number.isFinite(cx) && Number.isFinite(cy)) {
        const p = canvasPointFromClient(canvas, cx, cy);
        if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
          return this.viewer.pick(p.x, p.y);
        }
      }
    }
    const pt = ev.point;
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      return this.viewer.pick(pt.x, pt.y);
    }
    return null;
  }

  /**
   * 视角聚焦飞向指定 SMID 单体。
   * @param smid 单体 SMID
   * @param options 传给宿主 map.fitBounds 的参数（如 padding, maxZoom, duration 等）
   * @returns 是否成功找到并触发飞向
   */
  flyToFeature(smid: number, options?: Record<string, unknown>): boolean {
    const bounds = this.viewer.getFeatureBounds(smid);
    if (!bounds || !this.map) return false;
    const mapAny = this.map as unknown as {
      fitBounds?: (bounds: [[number, number], [number, number]], opts?: Record<string, unknown>) => void;
    };
    if (typeof mapAny.fitBounds !== 'function') return false;
    mapAny.fitBounds(bounds, { padding: 50, maxZoom: 19, duration: 1200, ...options });
    return true;
  }

  /** @internal 语义高度对齐计算代理，供内部与测试使用 */
  _computeAlignOffset(tileset: unknown, align?: DatasetAlignment): number {
    return this.viewer.computeAlignOffset(tileset as never, align);
  }

  /** 运行时修改深度处理策略（'scene' | 'clear' | 'auto'），用户显式设置后宿主契约不再接管 */
  setDepthMode(mode: DepthMode): void {
    this._depthModeExplicit = true;
    this.viewer.setDepthMode(mode);
  }

  /** 动画调度器：取消 / 直跳 / 改预算都走这里 */
  get animation(): S3MViewer['animator'] {
    return this.viewer.animator;
  }

  /** 宿主地图是否处于稳定就绪态（无上下文丢失、底图已加载、相机静止） */
  private _isHostReady(): boolean {
    if (this._contextLost) return false;
    const hostMap = this.map as unknown as {
      loaded?: () => boolean;
      isMoving?: () => boolean;
    } | null;
    if (hostMap) {
      if (typeof hostMap.loaded === 'function' && !hostMap.loaded()) return false;
      if (typeof hostMap.isMoving === 'function' && hostMap.isMoving()) return false;
    }
    return true;
  }

  /** 联合判定宿主地图与 S3M 内核是否都已空闲稳定 */
  isIdle(): boolean {
    return this._isHostReady() && this.viewer.isIdle();
  }

  /**
   * 等待宿主底图与 S3M 瓦片、纹理上传、淡入动画全部完成并稳定。
   * 等待期间若用户拖拽地图：默认 `onInteract: 'reset'` 会重置计时并等松手后新视口载完
   * （结果中 `interacted: true`）；传 `onInteract: 'abort'` 会在用户介入瞬间返回 `'interrupted'`。
   */
  waitForIdle(options?: WaitForIdleOptions): Promise<WaitForIdleResult> {
    const userHostReady = options?.hostReady;
    return this.viewer.waitForIdle({
      ...options,
      hostReady: () => this._isHostReady() && (userHostReady ? userHostReady() : true),
    });
  }

  dispose(): void {
    this.onRemove();
  }

  // 把 1:1 透传给 this.viewer 的方法/属性统一挂到原型上；写在 static 块里可避免
  // package.json 的 sideEffects: false 触发 tree-shake 把原型绑定裁掉。
  static {
    const proto = S3MLayer.prototype as unknown as Record<string, unknown>;
    for (const name of VIEWER_METHODS) {
      Object.defineProperty(proto, name, {
        configurable: true,
        writable: true,
        value(this: S3MLayer, ...args: unknown[]) {
          return (this.viewer as unknown as Record<string, (...a: unknown[]) => unknown>)[name](...args);
        },
      });
    }
    for (const name of VIEWER_READONLY_PROPS) {
      Object.defineProperty(proto, name, {
        configurable: true,
        get(this: S3MLayer) {
          return (this.viewer as unknown as Record<string, unknown>)[name];
        },
      });
    }
    for (const name of VIEWER_RW_PROPS) {
      Object.defineProperty(proto, name, {
        configurable: true,
        get(this: S3MLayer) {
          return (this.viewer as unknown as Record<string, unknown>)[name];
        },
        set(this: S3MLayer, v: unknown) {
          (this.viewer as unknown as Record<string, unknown>)[name] = v;
        },
      });
    }
  }
}

export interface S3MLayer
  extends Pick<S3MViewer, (typeof VIEWER_METHODS)[number] | (typeof VIEWER_RW_PROPS)[number]>,
    Readonly<Pick<S3MViewer, (typeof VIEWER_READONLY_PROPS)[number]>> {}

export { S3MLayer as default };
