/**
 * 数据集管理器
 *
 * 负责：
 * 1. 多 S3M 数据集的注册、加载、卸载与生命周期维护
 * 2. 数据集锚点对齐、场景主锚点维护与 RTC 局部坐标偏移
 * 3. 语义高程对齐（align: 'top' | 'bottom' | 'center'）与垂直高程偏移计算
 * 4. 多数据集全局经纬度包围盒计算（getBounds）
 */
import * as THREE from 'three';
import { S3MTileset, usableGeoBounds } from '../tileset/S3MTileset.js';
import { GlobalConcurrencyPool, type ConcurrencyPool } from '../tileset/concurrency.js';
import type { TileCache, TileCacheOption } from '../core/TileCache.js';
import type { AnchorOverride } from '../tileset/types.js';
import type { AuthenticateFn } from '../core/AuthFetch.js';
import type { Anchor } from '../core/types.js';
import type { StyleUniforms } from '../core/types.js';
import type { UnsupportedPolicy } from '../core/degradations.js';
import { worldFromLngLat, worldOffsetToEnu, type GeoAdapter } from './GeoAdapter.js';
import type { SceneAnchorLike } from './tilePlacement.js';
import type { TextureCreateOptions } from './TextureFactory.js';
import type { S3MStyle } from './StyleMaterial.js';
import type { DepthMode, S3MViewerOptions } from './viewer/types.js';

export type DatasetAlignment = 'origin' | 'bottom' | 'top' | 'center';

/**
 * 把 `S3MViewerOptions` 里的数据集声明归一成 `S3MDatasetOptions[]`。
 *
 * 两种写法：`datasets: [...]` 多数据集（只留带 configUrl 的），或单个 `configUrl`
 * （合成一个 id = 'default' 的数据集）。`polygonOffset` 是图层级默认值，数据集自己
 * 指定了就用自己的。纯函数，不碰任何状态 —— 从 `S3MViewer` 搬过来（issue #27 第二轮）。
 */
export function normalizeDatasetOptions(options: S3MViewerOptions): S3MDatasetOptions[] {
  if (Array.isArray(options.datasets))
    return options.datasets
      .filter((d) => !!d?.configUrl)
      .map((d) => ({ ...d, polygonOffset: d.polygonOffset ?? options.polygonOffset }));
  if (options.configUrl)
    return [{
      id: 'default',
      name: '默认数据集',
      configUrl: options.configUrl,
      useWorker: options.useWorker,
      polygonOffset: options.polygonOffset,
      lodTransition: options.lodTransition,
      fallbackOffset: options.fallbackOffset,
      // 图层级锚点只给单数据集简写用：多数据集时逐个在 datasets 里指定，
      // 否则一个锚点会把所有（含正常经纬度）数据集一起搬走。
      ...(options.anchorOverride ? { anchorOverride: options.anchorOverride } : {}),
      ...(options.autoProjectCrs !== undefined ? { autoProjectCrs: options.autoProjectCrs } : {}),
      ...(options.waterAnimation !== undefined ? { waterAnimation: options.waterAnimation } : {}),
    }];
  return [];
}


export interface S3MDatasetOptions {
  id: string;
  name?: string;
  configUrl: string;
  /**
   * 显式锚点覆盖：给没有地理参考的局部米数据指定经纬度（度 / 米）。
   * 默认关闭，不传时 config 与锚点的解析与旧版逐字一致。见 S3MTilesetOptions.anchorOverride。
   */
  anchorOverride?: AnchorOverride;
  /** 自动反算受支持的投影坐标系（默认 false），见 S3MTilesetOptions.autoProjectCrs */
  autoProjectCrs?: boolean;
  visible?: boolean;
  maxTiles?: number;
  /** 该数据集驻留三角形总数的软上限（默认跟随图层级设置；都不传则不限制） */
  maxTriangles?: number;
  /** 该数据集驻留显存/内存字节数的软上限（默认跟随图层级设置；都不传则不限制） */
  maxMemory?: number;
  /** 该数据集的纹理缓存条数上限（默认跟随图层级设置，图层不传则 128） */
  maxImageCache?: number;
  /** 该数据集的 .s3mblock 块文件组缓存 LRU 上限（不传则默认 24） */
  maxGroupCache?: number;
  /** 本数据集专属本地持久化瓦片缓存（不填则继承图层级 `tileCache`） */
  tileCache?: TileCacheOption;
  /** 本数据集专属单瓦片/子图集超时（毫秒，不填则继承图层级 `tileTimeoutMs`，默认 15000） */
  tileTimeoutMs?: number;
  lodRangeScale?: number;
  /**
   * 垂直对齐基准（默认 'origin'）：
   * - 'origin': 忠实使用数据源原生 position.z 原点
   * - 'top':    将模型顶部对齐地表 Z=0（整体沉入地下，适合地下工程、地铁站、地下管线）
   * - 'bottom': 将模型底部对齐地表 Z=0（消除模型深埋或浮空，适合地上建筑）
   * - 'center': 将几何中心对齐地表 Z=0
   */
  align?: DatasetAlignment;
  /** 垂直高度偏移（米），在 align 对齐基准上的额外偏移，正数抬升，负数下降，默认 0 */
  heightOffset?: number;
  /** 是否用 Web Worker 解析经典 .s3mb 瓦片（默认开，崩溃自动降级主线程），见 S3MTilesetOptions.useWorker */
  useWorker?: boolean;
  /**
   * 是否读取本数据集的水面特效配置（config 的 `*.water` 附件），默认关。
   * 打开后水面用配置里的基色 / 亮度 / 不透明度渲染，而不是内置常量色。
   * 见 `S3MTilesetOptions.waterEffect`。
   */
  waterEffect?: boolean;
  /** 开启内置动态波纹水面着色器（默认 false），见 S3MTilesetOptions.waterAnimation */
  waterAnimation?: boolean;
  /** 非阻塞初始化：解析完 config 即返回，首块根瓦片异步流式加载。见 `S3MTilesetOptions.nonBlockingInit`。 */
  nonBlockingInit?: boolean;
  /**
   * 本数据集推荐的深度模式（'scene' | 'clear' | 'auto'）。
   * 当图层/Viewer 的 depthMode 为 'auto' 时，若任一可见数据集标注为 'clear'，则整层以 'clear' 绘制。
   */
  depthMode?: DepthMode;
  /** 三角面材质深度偏移（共面摩尔纹 / 重合面归属），见 BuildTileOptions.polygonOffset */
  polygonOffset?: { factor: number; units: number };
  /**
   * 本数据集的光照模型档位（不填则用图层级设置）。
   * 只影响该数据集**之后创建**的材质。
   */
  materialQuality?: 'pbr' | 'lambert';
  bakeMercator?: boolean;
  /** 本数据集是否启用硬件归一化顶点属性压缩（不填则继承图层级 `compressAttributes`，默认 false） */
  compressAttributes?: boolean;
  /**
   * 是否对该数据集生成几何棱线（CPU 端 EdgesGeometry）。
   * - 不填：跟随全局 `style.edges`
   * - true / false：强制开 / 关（例如地形、绿地、道路只显示材质、不描边）
   */
  enableEdges?: boolean;
  /**
   * 本数据集专属的鉴权适配函数（不填则用图层级的 `authenticate`）。
   * 适合多数据集走不同网关 / 不同 token 的场景。见 `AuthenticateFn`。
   */
  authenticate?: AuthenticateFn;
  /**
   * 本数据集遇到「解析得了但画不出该有的样子」时怎么办（默认 `'warn'`）。
   * 目前只有 3DGS：按点渲染，做不出泼溅。见 `S3MTilesetOptions.unsupported`。
   */
  unsupported?: UnsupportedPolicy;
  /**
   * LOD 细化过渡策略：
   * - 'binary'（默认）：整节点二值切换
   * - 'incremental'：增量细化（primary / fallback 双列表 + LEQUAL 深度推移）
   */
  lodTransition?: 'binary' | 'incremental';
  fallbackOffset?: { factor?: number; units?: number };
  /**
   * 本数据集的外观覆盖（patch 合并）。
   *
   * 数据集写过的字段优先，没写的继续跟随图层级 `setStyle` —— 实现上只有被覆盖的
   * 键才分裂出独立的 uniform，其余仍与图层共用同一个 `{ value }` 对象。
   *
   * 只支持「改一个 uniform 就生效」的项：`mode` / `colorA` / `colorB` / `colorC` /
   * `floorHeight` / `texMix` / `roofThreshold` / `ambientGain` / `metalness` /
   * `roughness` / `opacity` / `dimFactor` / `shading`。
   * `edges` 与选中态（`selectColor` / `selectMode` / `outline*` / `dimOthers`）是
   * 图层级共享材质，仍跟图层走。
   *
   * 注意这是**静态配置**：图层 `setStyle` 不会改它已覆盖的键。见 `createDatasetUniforms`。
   */
  style?: Partial<S3MStyle>;
  /**
   * 跨数据集加载与提交优先级（默认 0，数值越大越优先抢占全局并发槽位与软提交名额）。
   * 适合多要素城市场景：如主体建筑 100、地面/桥梁 35~40、植被/小品 5~10。
   */
  loadPriority?: number;
  /**
   * 本数据集在图层内的绘制顺序（默认 0 = 现状），数值越大越后画。
   *
   * 只在**同一透明度批次内部**有效：three 先画不透明物体再画透明物体，
   * `renderOrder` 跨不过这个批次（不透明数据集永远画在透明数据集之前）。
   */
  renderOrder?: number;
}

export interface S3MDatasetEntry {
  id: string;
  name: string;
  options: S3MDatasetOptions;
  root: THREE.Group;
  tileset: S3MTileset | null;
  anchor: Anchor | null;
  /** 语义对齐方式计算出的基础偏移（米） */
  baseAlignOffset: number;
  /** 应用层设置的额外垂直偏移（米，贴地高程 / 手动微调），与对齐基准相互独立 */
  userOffset: number;
  /** 最终垂直高度偏移（米）= baseAlignOffset + userOffset */
  heightOffset: number;
  /** 相对场景锚点的偏移（米） */
  offset: [number, number, number];
  visible: boolean;
  error: unknown;
  /**
   * 本数据集实际使用的 uniform（`style` 有覆盖时是分裂出来的一份，否则与图层同一引用）。
   *
   * 材质重建（切光照档位 / 颜色管线）时要按它重建，否则覆盖项会在重建后丢回图层级。
   */
  uniforms?: StyleUniforms;
}

export interface DatasetManagerCallbacks {
  onTile: (node: any, entry: S3MDatasetEntry) => void;
  onTileRemoved: (node: any, entry: S3MDatasetEntry) => void;
  onStats: () => void;
  onError: (err: unknown) => void;
  onReady: (entry: S3MDatasetEntry) => void;
  triggerRepaint: () => void;
}

export class DatasetManager {
  readonly datasets = new Map<string, S3MDatasetEntry>();
  sceneAnchor: SceneAnchorLike | null = null;
  totalMaxTiles: number = 0;
  /** 跨数据集共享的全局并发调度池（默认新建 maxConcurrent = Infinity；支持外部注入跨 S3MViewer 共享） */
  concurrencyPool: ConcurrencyPool = new GlobalConcurrencyPool(Infinity);
  /** 图层级共享的本地持久化瓦片缓存（默认 null = 关闭） */
  tileCache: TileCache | null = null;
  /** 图层级默认单瓦片/子图集超时（毫秒，undefined = 跟随 S3MTileset 默认 15000） */
  defaultTileTimeoutMs: number | undefined = undefined;
  /**
   * 图层级默认光照模型档位（`undefined` = 跟随模块级默认）。
   * 数据集自己指定了 `materialQuality` 就用自己的。
   */
  defaultMaterialQuality: 'pbr' | 'lambert' | undefined = undefined;
  defaultLodTransition: 'binary' | 'incremental' = 'binary';
  defaultFallbackOffset?: { factor?: number; units?: number };

  setDefaultLodTransition(mode: 'binary' | 'incremental'): void {
    this.defaultLodTransition = mode;
    for (const entry of this.datasets.values()) {
      entry.tileset?.setLodTransition(mode);
    }
  }
  defaultBakeMercator: boolean | undefined = undefined;
  /** 图层级默认的硬件归一化顶点属性压缩开关（数据集显式指定时优先生效） */
  defaultCompressAttributes: boolean | undefined = undefined;

  /**
   * 图层档位变更：同步给已存在的数据集（它们之后加载的瓦片才用新档位；
   * 场上已有材质由 `S3MViewer._rebuildStyledMaterials` 原位重建）。
   *
   * 数据集自己指定过档位的不动 —— 那是它显式要的，不该被图层级设置覆盖。
   */
  setDefaultMaterialQuality(q: 'pbr' | 'lambert' | undefined): void {
    this.defaultMaterialQuality = q;
    for (const entry of this.datasets.values()) {
      if (entry.options.materialQuality) continue;
      entry.tileset?.setMaterialQuality(q);
    }
  }

  /**
   * 图层级渲染 profile 默认值（颜色管线 / 纹理参数）。
   * 与 `defaultMaterialQuality` 不同，它没有数据集级覆盖 —— 管线和纹理解码是
   * 图层级的观感设定，逐数据集混着来只会让同一屏出现两套色彩空间。
   */
  defaultColorPipeline: 'linear' | 'direct' | undefined = undefined;
  defaultTextureOptions: TextureCreateOptions | undefined = undefined;

  /** 图层 profile 变更：同步给已存在的数据集（之后加载的瓦片才用新参数） */
  setRenderProfile(p: { colorPipeline?: 'linear' | 'direct'; textureOptions?: TextureCreateOptions }): void {
    if (p.colorPipeline !== undefined) this.defaultColorPipeline = p.colorPipeline;
    if (p.textureOptions !== undefined) this.defaultTextureOptions = p.textureOptions;
    for (const entry of this.datasets.values()) {
      entry.tileset?.setRenderProfile(p);
    }
  }

  get(id: string): S3MDatasetEntry | undefined {
    return this.datasets.get(id);
  }

  values(): IterableIterator<S3MDatasetEntry> {
    return this.datasets.values();
  }

  private _createEntry(options: S3MDatasetOptions, uniforms?: StyleUniforms): S3MDatasetEntry {
    const root = new THREE.Group();
    root.name = `s3m-dataset:${options.id}`;
    root.visible = options.visible !== false;
    const entry: S3MDatasetEntry = {
      id: options.id,
      name: options.name ?? options.id,
      options,
      root,
      tileset: null,
      anchor: null,
      baseAlignOffset: 0,
      userOffset: options.heightOffset ?? 0,
      heightOffset: options.heightOffset ?? 0,
      offset: [0, 0, 0],
      visible: options.visible !== false,
      error: null,
      ...(uniforms ? { uniforms } : {}),
    };
    this.datasets.set(options.id, entry);
    return entry;
  }

  /** 同步预注册数据集（用于提前建立条目与预算平衡） */
  registerDataset(options: S3MDatasetOptions): S3MDatasetEntry {
    const existing = this.datasets.get(options.id);
    if (existing) return existing;
    const entry = this._createEntry(options);
    this.rebalanceBudgets();
    return entry;
  }

  /**
   * 全局多数据集预算再平衡：在所有可见数据集之间均衡分配 maxTiles
   */
  rebalanceBudgets(totalMaxTiles?: number): void {
    const budget = totalMaxTiles ?? this.totalMaxTiles;
    if (!budget || budget <= 0) return;
    this.totalMaxTiles = budget;

    const visibleEntries = Array.from(this.datasets.values()).filter((d) => d.visible && d.tileset);
    const count = Math.max(1, visibleEntries.length);
    const perDataset = Math.max(8, Math.floor(budget / count));

    for (const entry of this.datasets.values()) {
      if (!entry.tileset) continue;
      if (entry.visible) {
        entry.tileset.maxTiles = perDataset;
        entry.tileset.hardCap = perDataset + Math.max(4, Math.ceil(perDataset * 0.5));
      } else {
        // 隐藏数据集仅保留极低配额（防止占着显存）
        entry.tileset.maxTiles = Math.min(4, entry.tileset.maxTiles);
        entry.tileset.hardCap = Math.min(6, entry.tileset.hardCap);
      }
    }
  }

  /** 根据语义对齐方式（'top' | 'bottom' | 'center'）和数据源高度范围计算基准高度偏移 */
  computeAlignOffset(tileset: S3MTileset | null, align?: DatasetAlignment): number {
    if (!align || align === 'origin' || !tileset) return 0;
    const hr = tileset.heightRange;
    if (!hr) return 0;
    switch (align) {
      case 'top':
        return -hr.max;
      case 'bottom':
        return -hr.min;
      case 'center':
        return -(hr.min + hr.max) / 2;
      default:
        return 0;
    }
  }

  /**
   * 注册并加载数据集
   */
  async addDataset(
    ds: S3MDatasetOptions,
    scene: THREE.Scene,
    geo: GeoAdapter | null,
    uniforms: any,
    defaultLodRangeScale: number,
    buildTile: any,
    maxTiles: number,
    maxConcurrent: number,
    callbacks: DatasetManagerCallbacks,
    maxTriangles: number = Infinity,
    maxImageCache: number = 128,
    authenticate?: AuthenticateFn,
    maxMemory: number = Infinity
  ): Promise<S3MDatasetEntry> {
    const existing = this.datasets.get(ds.id);
    if (existing) {
      // registerDataset() 会先占坑（tileset = null 的空壳）；这里不能直接返回，
      // 否则同 ID 的 addDataset 永远不会真正加载。空壳就让位给真正的加载流程
      if (!existing.tileset) {
        this.datasets.delete(ds.id);
      } else {
        return existing;
      }
    }

    const entry = this._createEntry(ds, uniforms as StyleUniforms);
    const root = entry.root;
    scene.add(root);

    const tileset = new S3MTileset({
      configUrl: ds.configUrl,
      anchorOverride: ds.anchorOverride,
      autoProjectCrs: ds.autoProjectCrs,
      maxTiles: ds.maxTiles ?? maxTiles,
      maxConcurrent: maxConcurrent,
      loadPriority: ds.loadPriority,
      concurrencyPool: this.concurrencyPool,
      tileCache: ds.tileCache ?? this.tileCache ?? undefined,
      ...(ds.tileTimeoutMs !== undefined
        ? { tileTimeoutMs: ds.tileTimeoutMs }
        : this.defaultTileTimeoutMs !== undefined
          ? { tileTimeoutMs: this.defaultTileTimeoutMs }
          : {}),
      maxTriangles: ds.maxTriangles ?? maxTriangles,
      maxMemory: ds.maxMemory ?? maxMemory,
      maxImageCache: ds.maxImageCache ?? maxImageCache,
      ...(ds.maxGroupCache !== undefined ? { maxGroupCache: ds.maxGroupCache } : {}),
      lodRangeScale: ds.lodRangeScale ?? defaultLodRangeScale,
      lodTransition: ds.lodTransition ?? this.defaultLodTransition,
      fallbackOffset: ds.fallbackOffset ?? this.defaultFallbackOffset,
      // 数据集之间的绘制顺序；不传 = 0，瓦片级 order 与改动前逐字一致
      renderOrder: ds.renderOrder,
      buildTile: buildTile ?? null,
      polygonOffset: ds.polygonOffset,
      // 数据集 > 图层 > 模块级默认（undefined 一路传下去，由 createStyledMaterial 回落）
      materialQuality: ds.materialQuality ?? this.defaultMaterialQuality,
      // 颜色管线 / 纹理参数只有图层级（见 setRenderProfile 注释）
      colorPipeline: this.defaultColorPipeline,
      textureOptions: this.defaultTextureOptions,
      useWorker: ds.useWorker,
      // 水面特效：该数据集显式开启才多读一个 .water 附件
      waterEffect: ds.waterEffect,
      waterAnimation: ds.waterAnimation,
      nonBlockingInit: ds.nonBlockingInit,
      bakeMercator: ds.bakeMercator ?? this.defaultBakeMercator,
      compressAttributes: ds.compressAttributes ?? this.defaultCompressAttributes,
      authenticate: ds.authenticate ?? authenticate,
      unsupported: ds.unsupported,
      uniforms: uniforms,
      onTile: (node) => {
        callbacks.onTile(node, entry);
      },
      onTileRemoved: (node) => {
        callbacks.onTileRemoved(node, entry);
      },
      onProgress: () => {
        callbacks.onStats();
        callbacks.triggerRepaint();
      },
      onError: (e) => {
        entry.error = e;
        callbacks.onError(e);
        callbacks.onStats();
      },
    });
    entry.tileset = tileset;
    this.rebalanceBudgets();

    try {
      await tileset.init();
    } catch (e) {
      entry.error = e;
      callbacks.onError(e);
      return entry;
    }

    // `init()` 是异步的（拉 .scp → 解析 → 可能已经加载了根瓦片）。等它回来时数据集
    // 可能已经被 removeDataset / clearDatasets / 图层卸载拿走了：此时 entry 已从表里
    // 摘掉、root 已从场景移除、tileset 也已 dispose。继续往下走会往死 entry 写锚点、
    // 对着已销毁的 tileset 算 align、甚至给使用者回调 onReady（表现是「删掉的数据集
    // 又冒出来一个 ready」）。发现被拿走了就自己收尾，不再碰任何共享状态。
    if (this.datasets.get(ds.id) !== entry) {
      tileset.dispose();
      return entry;
    }

    entry.anchor = tileset.anchor;
    entry.baseAlignOffset = this.computeAlignOffset(tileset, ds.align);
    entry.userOffset = ds.heightOffset ?? 0;
    entry.heightOffset = entry.baseAlignOffset + entry.userOffset;
    this.layoutDataset(entry, geo);
    callbacks.onReady(entry);
    callbacks.triggerRepaint();
    return entry;
  }

  /**
   * 移除指定数据集
   */
  private _teardownEntry(
    entry: S3MDatasetEntry,
    scene: THREE.Scene,
    cleanTileMeshes: (entry: S3MDatasetEntry) => void
  ): void {
    cleanTileMeshes(entry);
    entry.tileset?.dispose();
    scene.remove(entry.root);
  }

  /** 移除指定数据集 */
  removeDataset(
    id: string,
    scene: THREE.Scene,
    geo: GeoAdapter | null,
    cleanTileMeshes: (entry: S3MDatasetEntry) => void
  ): boolean {
    const entry = this.datasets.get(id);
    if (!entry) return false;

    this._teardownEntry(entry, scene, cleanTileMeshes);
    this.datasets.delete(id);
    this.rebalanceBudgets();

    if (this.datasets.size > 0) this.recomputeAnchors(geo);
    else this.sceneAnchor = null;
    return true;
  }

  /** 清空所有数据集 */
  clearDatasets(scene: THREE.Scene, cleanTileMeshes: (entry: S3MDatasetEntry) => void): void {
    for (const entry of this.datasets.values()) this._teardownEntry(entry, scene, cleanTileMeshes);
    this.datasets.clear();
    this.sceneAnchor = null;
  }

  /**
   * 布局数据集局部 ENU 与场景锚点对齐
   */
  layoutDataset(entry: S3MDatasetEntry, geo: GeoAdapter | null): void {
    if (!entry.anchor) return;
    if (!this.sceneAnchor) {
      this.sceneAnchor = worldFromLngLat(geo, entry.anchor.lon, entry.anchor.lat, entry.anchor.height ?? 0);
    }
    const a = worldFromLngLat(geo, entry.anchor.lon, entry.anchor.lat, entry.anchor.height ?? 0);
    const [ex, ey, ez] = worldOffsetToEnu(geo, this.sceneAnchor, a);
    entry.offset = [ex, ey, ez + (entry.heightOffset ?? 0)];
    entry.root.position.set(entry.offset[0], entry.offset[1], entry.offset[2]);
    entry.root.updateMatrixWorld(true);
  }

  /**
   * 当地图投影或主锚点变化时，重新对齐所有数据集
   */
  recomputeAnchors(geo: GeoAdapter | null): void {
    if (this.datasets.size === 0) return;
    this.sceneAnchor = null;
    for (const entry of this.datasets.values()) {
      this.layoutDataset(entry, geo);
    }
  }

  /**
   * 获取指定数据集的应用层附加垂直偏移（米，不含 align 基准）
   */
  getDatasetHeight(id?: string): number {
    const targetId = id ?? this.datasets.keys().next().value;
    return targetId ? this.datasets.get(targetId)?.userOffset ?? 0 : 0;
  }

  /**
   * 设置应用层附加垂直偏移（米）
   *
   * 语义为「在当前 align 基准之上再抬升/下沉多少米」，
   * 与 align 基准解耦：贴地（把模型抬到真实地面高程）不会破坏 align 语义。
   */
  setDatasetHeight(id: string, height: number, geo: GeoAdapter | null): void {
    const entry = this.datasets.get(id);
    if (!entry) return;
    entry.userOffset = height;
    entry.heightOffset = entry.baseAlignOffset + height;
    this.layoutDataset(entry, geo);
  }

  /**
   * 动态设置指定数据集的垂直对齐基准（'origin' | 'bottom' | 'top' | 'center'）
   *
   * 只更换 align 基准，应用层附加偏移（userOffset）保持不变。
   */
  setDatasetAlign(id: string, align: DatasetAlignment, geo: GeoAdapter | null): void {
    const entry = this.datasets.get(id);
    if (!entry) return;
    const manualOffset = entry.heightOffset - entry.baseAlignOffset;
    entry.baseAlignOffset = this.computeAlignOffset(entry.tileset, align);
    entry.userOffset = manualOffset;
    entry.heightOffset = entry.baseAlignOffset + manualOffset;
    entry.options.align = align;
    this.layoutDataset(entry, geo);
  }

  /**
   * 设置可见性
   */
  setDatasetVisible(id: string, visible: boolean): void {
    const entry = this.datasets.get(id);
    if (!entry) return;
    entry.visible = visible;
    entry.root.visible = visible;
    this.rebalanceBudgets();
  }

  /**
   * 获取数据集的经纬度边界包围盒 [[minLon, minLat], [maxLon, maxLat]]
   * @param visibleOnly true（默认）仅统计可见数据集；false 统计全部数据集
   */
  getBounds(visibleOnly = true): [[number, number], [number, number]] | null {
    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;
    let found = false;

    for (const entry of this.datasets.values()) {
      if ((visibleOnly && !entry.visible) || !entry.tileset?.config) continue;
      // 只认「确实是一张经纬度范围」的 geoBounds：OSGB/SuperMapCache 那类配置只给米制
      // 局部包围盒，全 0 的退化框拿去 fitBounds 会把视角甩到几内亚湾
      const b = usableGeoBounds(entry.tileset.config.geoBounds);
      if (b) {
        minLon = Math.min(minLon, b.left);
        minLat = Math.min(minLat, b.bottom);
        maxLon = Math.max(maxLon, b.right);
        maxLat = Math.max(maxLat, b.top);
        found = true;
      }
    }
    return found
      ? [
          [minLon, minLat],
          [maxLon, maxLat],
        ]
      : null;
  }
}
