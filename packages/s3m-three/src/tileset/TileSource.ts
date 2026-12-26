/**
 * 瓦片取源与解析：URL 解引用、字节抓取、S3MBLOCK 组缓存、两类瓦片的 Worker 解析。
 *
 * 从 `S3MTileset.ts` 搬出来（issue #27 的 P5 阶段），行为逐字未变。
 *
 * 边界划在「拿到 ParsedTile」为止，往后组装节点、补图集、建几何都留在宿主 ——
 * 因为那些步骤要写节点表、写统计、发回调，属于宿主的状态，不属于取源。
 *
 * 两条不能动的语义：
 *   ① URL 里的 `#N` 是「同一个 .s3mblock 文件里的第 N 个 LOD 组」，不是 fragment。
 *      一个块文件打包了一整棵 LOD 子树，下层瓦片不是独立文件，命中缓存就零请求。
 *   ② Worker 崩溃（`WorkerDeadError`）是**永久**降级：把 client 置 null 之后不再重试，
 *      避免每块瓦片都浪费一次超时。瓦片本身解析失败仍然照常抛，交给宿主重试。
 */
import { parseS3MB } from '../core/S3MBParser.js';
import { authFetch } from '../core/AuthFetch.js';
import type { AuthenticateFn, AuthRequestContext } from '../core/AuthFetch.js';
import { parseS3MBlockGroups } from '../core/S3MBlockParser.js';
import type { S3MBlockGroupSet } from '../core/S3MBlockParser.js';
import type { ParsedTile } from '../core/types.js';
import type { AssembleOptions, TileGeometryData } from '../core/TileGeometry.js';
import { getSharedS3MWorker, S3MWorkerClient, WorkerDeadError } from '../worker/S3MWorkerClient.js';
import { IndexedDBTileCache } from '../core/TileCache.js';
import type { TileCache, TileCacheTier } from '../core/TileCache.js';
import type { BuildTileFn } from './types.js';

/** 内部哨兵：零拷贝 transfer 给 Worker 后 Worker 崩溃导致原 buffer 已 detach，需重新取源走主线程 */
class DetachedTransferFallbackError extends Error {
  constructor() {
    super('Transferred buffer detached after worker crash');
    this.name = 'DetachedTransferFallbackError';
  }
}

/**
 * 瓦片在服务器上根本不存在（HTTP 404 / 410）。
 *
 * 标 `permanent` 让调度器**不要**退避重试：S3M 数据集的 pageLOD 里常年引用
 * 「导出时就没有生成」的子块（CBD 样例的 `_0000_0000.s3mb` 就是一例），
 * 重试再多也只会把状态栏的「加载中」多拖 2.4 秒（800ms + 1600ms 两轮退避），
 * 最后仍要在「N 个瓦片失败」里报出来。缺块是确定性答案，一次请求记进 failed 即可。
 */
export class MissingTileError extends Error {
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = 'MissingTileError';
  }
}

/** 一次取源的产物：解析好的瓦片 + 它来自哪个块文件、是不是块容器 */
export interface LoadedTileSource {
  tile: ParsedTile;
  /** Worker 侧已组装好的纯数据几何（仅经典 `.s3mb` 路径） */
  geometry?: TileGeometryData;
  /** 块文件里全部 LOD 组的名字，用于把同文件内的子瓦指向 `#index` */
  groupNames: string[];
  /** 去掉 `#N` 之后的真实文件地址 */
  baseUrl: string;
  /** 是否 S3MBLOCK 容器 */
  isBlock: boolean;
}

/** `TileSource` 需要的宿主状态 */
export interface TileSourceHost {
  /** 鉴权适配函数 */
  readonly authenticate: AuthenticateFn | undefined;
  /** 块 URL → 该文件里的全部 LOD 组（LRU，实例由宿主持有） */
  readonly groupCache: Map<string, S3MBlockGroupSet>;
  /** 块组缓存上限（默认 24，运行时可调） */
  groupCacheLimit?(): number;
  /** 是否允许走 Worker 解析（`useWorker` 选项） */
  useWorker(): boolean;
  /** 是否启用硬件归一化顶点属性压缩（默认 false） */
  compressAttributes?(): boolean;
  /** config 里声明的顶点属性语义，透传给解析器 */
  vertexAttributeDescript(): ParsedTile['vertexAttributeDescript'];
  /** 可选本地持久化瓦片缓存（默认 null = 不启用） */
  tileCache?(): TileCache | null;
  /**
   * 经典 `.s3mb` 解析入口，**由宿主回注**而不是直接调 `parseClassicTile`。
   *
   * 单测把 `tileset._parseClassicTile` 整个替换成 stub 来喂假瓦片（`degradations.test.ts`），
   * 走内部方法会绕过这个替换点 —— 和 `S3MViewer` 里 `triggerRepaint` 是同一类接缝，
   * 绕过去测试当场变瞎。默认实现就是宿主那次转发，最终仍是本类的 `parseClassicTile`。
   */
  classicParser(buffer: ArrayBuffer): Promise<{ tile: ParsedTile; geometry?: TileGeometryData }>;
  /**
   * S3MBLOCK 容器解析入口，同样**由宿主回注**而不是直接调 `parseBlockGroups`。
   * 与 classicParser 一个理由：单测要把 `tileset._parseBlockGroups` 整个替换成 stub
   * 喂假瓦片，走内部方法会绕过这个替换点（AGENTS.md「单测的接缝不能被绕开」）。
   */
  blockParser(buffer: ArrayBuffer): Promise<S3MBlockGroupSet>;
}

export class TileSource {
  /** 经典 .s3mb 的 Worker 解析客户端；undefined = 尚未尝试创建，null = 不可用/已降级 */
  private _workerClient: S3MWorkerClient | null | undefined;
  /** 几何构建器（懒加载 `render/GeometryBuilder`，测试可注入） */
  private _buildTile: BuildTileFn | null;
  /** 标记由本类 fetch 新分配的一次性缓冲：Worker 已验证存活时可安全走零拷贝 transfer */
  private readonly _freshBuffers = new WeakSet<ArrayBuffer>();

  constructor(
    private readonly host: TileSourceHost,
    buildTile: BuildTileFn | null
  ) {
    this._buildTile = buildTile;
  }

  /**
   * 取一块瓦片：命中块缓存就直接取组，否则抓字节再解析。
   *
   * 不在这里补图集、不在这里建几何 —— 那两步要写宿主状态。
   */
  async load(
    url: string,
    signal?: AbortSignal,
    cacheTier: TileCacheTier = 0,
    authContext?: AuthRequestContext,
    hooks?: { onActivity?: () => void; onBytesReady?: () => void }
  ): Promise<LoadedTileSource> {
    // URL 里的 `#N` 表示「同一个 .s3mblock 文件里的第 N 个 LOD 组」。
    // 一个块文件打包的是一整棵 LOD 子树（6_01 → 6_0100 → 6_010000 → …），
    // 这些下层瓦片**不是独立文件**，用 `#N` 直接命中已缓存的组，不再发请求。
    const hashAt = url.indexOf('#');
    const baseUrl = hashAt >= 0 ? url.slice(0, hashAt) : url;
    const groupIndex = hashAt >= 0 ? Number(url.slice(hashAt + 1)) || 0 : 0;
    const isBlock = /\.s3mblock($|\?)/i.test(baseUrl);

    const cachedSet = this.host.groupCache.get(baseUrl);
    if (cachedSet) {
      // 刷新 LRU 热度，避免热点块文件因 FIFO 被最早逐出
      this.host.groupCache.delete(baseUrl);
      this.host.groupCache.set(baseUrl, cachedSet);
      hooks?.onBytesReady?.();
      return {
        tile: cachedSet.tiles[groupIndex] ?? cachedSet.tiles[0]!,
        groupNames: cachedSet.names,
        baseUrl,
        isBlock,
      };
    }

    const tileCache = this.host.tileCache?.() ?? null;
    const fetchFresh = async (): Promise<ArrayBuffer> => {
      const res = await authFetch(
        baseUrl,
        this.host.authenticate,
        'tile',
        signal ? { signal } : undefined,
        undefined,
        authContext
      );
      hooks?.onActivity?.();
      if (!res.ok) {
        const message = `HTTP ${res.status} 加载瓦片失败: ${baseUrl}`;
        // 404 / 410 = 服务器明确说「没有这块」，退避重试不会把它变成 200。
        // 其余状态码（5xx、429、401 过期刷新后的重试）仍按瞬时故障走退避，并附带 status 供重试时传给 authenticate。
        const err = (res.status === 404 || res.status === 410 ? new MissingTileError(message) : new Error(message)) as Error & {
          status?: number;
        };
        err.status = res.status;
        throw err;
      }
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      if (ctype.includes('text/html')) {
        throw new Error(`瓦片请求返回了 HTML 页面（通常为 404/500 服务端拦截）: ${baseUrl}`);
      }
      // 活跃流式保活：大瓦片（如寿宁阁 40MB 3DGS / 城市白膜）在慢速网络下持续传输可达 20~30s，
      // 每收到分块即重置静默超时定时器，只中止真正半开卡死的连接，不误杀健康大文件下载。
      if (hooks?.onActivity && res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        const onAbort = (): void => {
          void reader.cancel().catch(() => {});
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          while (true) {
            if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              hooks.onActivity();
              chunks.push(value);
              total += value.byteLength;
            }
          }
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
        if (
          chunks.length === 1 &&
          chunks[0]!.buffer instanceof ArrayBuffer &&
          chunks[0]!.byteOffset === 0 &&
          chunks[0]!.byteLength === chunks[0]!.buffer.byteLength
        ) {
          return chunks[0]!.buffer;
        }
        const merged = new Uint8Array(total);
        let off = 0;
        for (let i = 0; i < chunks.length; i++) {
          const c = chunks[i]!;
          merged.set(c, off);
          off += c.byteLength;
        }
        return merged.buffer as ArrayBuffer;
      }
      return res.arrayBuffer();
    };

    let buffer: ArrayBuffer | null = null;
    if (tileCache) {
      buffer = await tileCache.get(baseUrl);
      if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    }

    if (!buffer) {
      buffer = await fetchFresh();
      // 异步 fire-and-forget 落盘：自定义内存缓存可能直接保存原引用，在下游 Worker transfer 前先拷贝
      // （内置 IndexedDBTileCache 内部已同步 slice(0)，避免重复拷贝）。
      if (tileCache) {
        const toStore = tileCache instanceof IndexedDBTileCache ? buffer : buffer.slice(0);
        tileCache.put(baseUrl, toStore, cacheTier);
      }
      // 只有本次新取回的独占缓冲才允许零拷贝 transfer；tileCache.get() 命中的外部缓冲绝不 detach
      this._freshBuffers.add(buffer);
    }

    // 网络字节已完整落地，立即通知宿主清掉网络静默超时定时器（后续 Worker 解压/组装属本地 CPU 工作）
    hooks?.onBytesReady?.();

    const reloadForFallback = async (): Promise<ArrayBuffer> => {
      if (tileCache) {
        const cached = await tileCache.get(baseUrl);
        if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
        if (cached && cached.byteLength > 0) return cached;
      }
      return fetchFresh();
    };

    // S3MBLOCK（TextureSharing / 单文件存储）走专用解析：容器 + 内嵌 v2 瓦片体 + 图集纹理
    if (isBlock) {
      let set: S3MBlockGroupSet;
      try {
        set = await this.host.blockParser(buffer);
      } catch (e) {
        if (!(e instanceof DetachedTransferFallbackError)) throw e;
        set = await this.host.blockParser(await reloadForFallback());
      }
      this.rememberGroups(baseUrl, set);
      return {
        tile: set.tiles[groupIndex] ?? set.tiles[0]!,
        groupNames: set.names,
        baseUrl,
        isBlock,
      };
    }

    let parsed: { tile: ParsedTile; geometry?: TileGeometryData };
    try {
      parsed = await this.host.classicParser(buffer);
    } catch (e) {
      if (!(e instanceof DetachedTransferFallbackError)) throw e;
      parsed = await this.host.classicParser(await reloadForFallback());
    }
    return { tile: parsed.tile, geometry: parsed.geometry, groupNames: [], baseUrl, isBlock };
  }

  /** 懒加载几何构建器：没有注入时动态 import，避免 Node 环境下拉进 three 渲染层 */
  async builder(): Promise<BuildTileFn> {
    if (!this._buildTile) {
      const mod = await import('../render/GeometryBuilder.js');
      this._buildTile = mod.buildTileObjects as unknown as BuildTileFn;
    }
    return this._buildTile;
  }

  /**
   * 共享的解析 Worker：与纹理解码共用进程级单例，避免每个数据集各起一个 Worker。
   * undefined = 还没试过创建；null = 环境不可用或已崩溃，永久降级不再重试。
   *
   * `useWorker()` 在这里统一判定：开关关闭时，即便已经创建过 client 也不再使用。
   * 旧写法只在「还没创建过」时看开关，先开 Worker 再关掉时仍会继续复用，等于开关不生效。
   */
  private _worker(): S3MWorkerClient | null {
    if (!this.host.useWorker()) return null;
    if (this._workerClient === undefined) this._workerClient = getSharedS3MWorker();
    return this._workerClient ?? null;
  }

  /** 优先走 Worker，脚本加载失败/崩溃时永久降级回主线程；瓦片字节错误照常抛出 */
  private async _withWorker<T>(run: (client: S3MWorkerClient) => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    const client = this._worker();
    if (client) {
      try {
        return await run(client);
      } catch (e) {
        if (e instanceof WorkerDeadError) this._workerClient = null;
        else throw e;
      }
    }
    return fallback();
  }

  /** 经典 `.s3mb` 瓦片解析（优先 Worker 一次往返带回 tile + 纯数据几何） */
  async parseClassicTile(buffer: ArrayBuffer): Promise<{ tile: ParsedTile; geometry?: TileGeometryData }> {
    const desc = this.host.vertexAttributeDescript();
    const canTransfer = this._freshBuffers.has(buffer);
    const compress = this.host.compressAttributes?.() === true;
    return this._withWorker(
      (c) =>
        c.parseTile(
          buffer,
          true,
          true,
          desc,
          canTransfer && Boolean((c as { verified?: boolean }).verified),
          compress
        ),
      async () => {
        if (buffer.byteLength === 0 && canTransfer) throw new DetachedTransferFallbackError();
        return { tile: await parseS3MB(buffer, { vertexAttributeDescript: desc }) };
      }
    );
  }

  /** S3MBLOCK 容器解析（#35，优先 Worker） */
  async parseBlockGroups(buffer: ArrayBuffer): Promise<S3MBlockGroupSet> {
    const canTransfer = this._freshBuffers.has(buffer);
    return this._withWorker(
      (c) => c.parseBlock(buffer, canTransfer && Boolean((c as { verified?: boolean }).verified)),
      () => {
        if (buffer.byteLength === 0 && canTransfer) throw new DetachedTransferFallbackError();
        return parseS3MBlockGroups(buffer);
      }
    );
  }

  /**
   * S3MBLOCK 二阶段几何组装：在主线程补齐 `.texblock` 图集的 `atlasRects` 后，
   * 把解交错 / 法线计算 / 共面去重 / 同材质合批派给 Worker 池执行；Worker 不可用时返回 undefined 由主线程兜底。
   */
  async assembleBlockGeometry(tile: ParsedTile, options?: AssembleOptions): Promise<TileGeometryData | undefined> {
    if (!tile.geoPackage || Object.keys(tile.geoPackage).length === 0) return undefined;
    const client = this._worker();
    if (!client || typeof client.assembleTile !== 'function') return undefined;
    try {
      return await client.assembleTile(tile, {
        ...options,
        vertexAttributeDescript: options?.vertexAttributeDescript ?? this.host.vertexAttributeDescript(),
      });
    } catch (e) {
      if (e instanceof WorkerDeadError) this._workerClient = null;
      return undefined;
    }
  }

  /**
   * 记住一个块文件里解析出来的全部 LOD 组。
   *
   * 一棵 LOD 子树的几层几何加图集动辄好几 MB，全数据集都留着会把内存吃光，
   * 所以只保留最近 24 个块（LRU 足够：相机在附近移动时命中的永远是同几个块）。
   */
  rememberGroups(baseUrl: string, set: S3MBlockGroupSet): void {
    const cache = this.host.groupCache;
    const rawLimit = this.host.groupCacheLimit?.();
    const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0 ? Math.floor(rawLimit) : 24;
    cache.delete(baseUrl);
    if (limit === 0) {
      cache.clear();
      return;
    }
    cache.set(baseUrl, set);
    while (cache.size > limit) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  /**
   * 释放本数据集的引用（`dispose()` 里调）。
   *
   * **不能**在这里 `dispose()` 共享的 client：`_worker()` 拿的是 `getSharedS3MWorker()`
   * 的进程级单例，`dispose()` → `_die('dispose')` 会终止 Worker、拒绝**所有**
   * 数据集的在途请求，并把 `dead` 置 true —— 而 `getSharedS3MWorker()` 见到 dead
   * 之后永久返回 null，整个页面（含之后新加的数据集）从此全部退回主线程解析。
   *
   * 只解除本数据集的引用：单例的生命周期由页面持有，`Worker` 随页面销毁即可。
   */
  dispose(): void {
    this._workerClient = null;
  }
}
