/**
 * 解析 Worker 的主线程客户端。
 *
 * 生命周期约定（由 S3MTileset 使用）：
 * - `create()` 返回 null = 环境不可用（无 Worker / 脚本同步创建失败），调用方直接走主线程解析；
 * - `parseTile()` 抛 `WorkerDeadError` = Worker 脚本加载失败或已崩溃，调用方应**永久**
 *   退回主线程解析（不要再给这个 client 发活，也别让每块瓦片都白白失败两轮重试）；
 * - 抛普通 Error = Worker 活着、但解析本身失败（网络字节坏了 / S3M1 容器永久错误等），
 *   语义与主线程 `parseS3MB` 抛错完全一致，原样向上传。
 */
import type { ParsedTile, S3MTexture } from '../core/types.js';
import type { DecodedTextureData } from '../core/TextureDecode.js';
import type { AssembleOptions, TileGeometryData } from '../core/TileGeometry.js';
import type { S3MBlockAtlasImage, S3MBlockGroupSet } from '../core/S3MBlockParser.js';
import type { AtlasDecodeItem, AtlasDecodeResult } from '../core/atlasDecodeCache.js';

/** Worker 崩溃 / 不可用 —— 与「瓦片数据本身有问题」区分开，调用方据此决定降级还是重试 */
export class WorkerDeadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerDeadError';
  }
}

type OkResponse =
  | { id: number; ok: true; tile: ParsedTile; geometry?: TileGeometryData }
  | { id: number; ok: true; geometry: TileGeometryData }
  | { id: number; ok: true; data: DecodedTextureData }
  | { id: number; ok: true; set: S3MBlockGroupSet }
  | { id: number; ok: true; segments: S3MBlockAtlasImage[][] }
  | { id: number; ok: true; images: Array<AtlasDecodeResult | null> }
  | { id: number; ok: true; order: Float32Array }
  | { id: number; ok: true; unregistered: true }
  | { id: number; ok: true; cacheHit: ArrayBuffer | null }
  | { id: number; ok: true; cacheWrote: boolean }
  | { id: number; ok: true; cacheCleared: true };

type Response = OkResponse | { id: number; ok: false; message: string; permanent: boolean };

export class S3MWorkerClient {
  private readonly _worker: Worker;
  private _seq = 0;
  private readonly _pending = new Map<number, { resolve: (v: unknown) => void; reject: (err: unknown) => void }>();
  /** true = 已崩溃 / 已终止，后续请求直接拒绝 */
  dead = false;
  /** true = 至少成功往返过一次（脚本已加载且运行正常），后续新抓的临时缓冲可安全走零拷贝 transfer */
  verified = false;

  /** 当前在途请求数，供 WorkerPool 按最小负载调度 */
  get pendingCount(): number {
    return this._pending.size;
  }

  /** 创建失败返回 null（不抛），调用方据此走主线程解析 */
  static create(): S3MWorkerClient | null {
    if (typeof Worker === 'undefined') return null;
    try {
      // 路径锚定本模块的编译产物（dist/worker/s3mWorker.js）；
      // Vite 打包时会把这个 pattern 转成独立 worker 资产，IIFE 直引场景由死锁降级兜底
      const worker = new Worker(new URL('./s3mWorker.js', import.meta.url), { type: 'module' });
      return new S3MWorkerClient(worker);
    } catch {
      return null;
    }
  }

  private constructor(worker: Worker) {
    this._worker = worker;
    worker.onmessage = (e: MessageEvent<Response>) => {
      const msg = e.data as Response | null | undefined;
      // 结构化克隆失败 / 空帧：`e.data` 可能是 null，直接读 `msg.id` 会抛在
      // 事件处理器里（异常被吞、Promise 永不 settle），表现为「加载卡住」。
      if (!msg || typeof msg !== 'object') return;
      const waiter = this._pending.get(msg.id);
      if (!waiter) return;
      this._pending.delete(msg.id);
      if (!msg.ok) {
        this.verified = true;
        // 还原主线程 parseS3MB 的错误形状：permanent 标记驱动瓦片级的「永久失败」分支
        const err = new Error(msg.message);
        (err as { permanent?: boolean }).permanent = msg.permanent;
        waiter.reject(err);
      } else if ('tile' in msg) {
        this.verified = true;
        waiter.resolve({ tile: msg.tile, geometry: msg.geometry });
      } else if ('geometry' in msg) {
        this.verified = true;
        waiter.resolve(msg.geometry);
      } else if ('set' in msg) {
        this.verified = true;
        waiter.resolve(msg.set);
      } else if ('segments' in msg) {
        this.verified = true;
        waiter.resolve(msg.segments);
      } else if ('images' in msg) {
        this.verified = true;
        waiter.resolve(msg.images);
      } else if ('order' in msg) {
        this.verified = true;
        waiter.resolve(msg.order);
      } else if ('unregistered' in msg) {
        this.verified = true;
        waiter.resolve(true);
      } else if ('cacheHit' in msg) {
        this.verified = true;
        waiter.resolve(msg.cacheHit);
      } else if ('cacheWrote' in msg) {
        this.verified = true;
        waiter.resolve(msg.cacheWrote);
      } else if ('cacheCleared' in msg) {
        this.verified = true;
        waiter.resolve(true);
      } else {
        this.verified = true;
        waiter.resolve(msg.data);
      }
    };
    worker.onerror = () => this._die('s3m 解析 Worker 加载失败/崩溃');
    worker.onmessageerror = () => this._die('s3m 解析 Worker 消息无法反序列化');
  }

  private _call<T>(payload: Record<string, unknown>, transfer?: Transferable[]): Promise<T> {
    if (this.dead) return Promise.reject(new WorkerDeadError('s3m 解析 Worker 已终止'));
    const id = ++this._seq;
    return new Promise<T>((resolve, reject) => {
      this._pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        if (transfer && transfer.length > 0) {
          this._worker.postMessage({ ...payload, id }, transfer);
        } else {
          this._worker.postMessage({ ...payload, id });
        }
      } catch (e) {
        // `postMessage` 会**同步**抛出（DataCloneError / 已终止的 Worker）。
        // 旧实现把 `_pending` 留在表里：这条请求的 Promise 永远不 settle，
        // 调用方的 `await` 挂死，而 `_pending` 还占着一个 id。
        this._pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /**
   * 解析一块瓦片。默认保留原 buffer 以便崩溃后降级重解；当 `transfer = true` 时零拷贝转移 buffer。
   * assemble = true 时顺带在 Worker 里做纯数据几何组装，返回 { tile, geometry } 一次带回。
   */
  parseTile(
    buffer: ArrayBuffer,
    assemble = false,
    batching = true,
    vertexAttributeDescript?: unknown,
    transfer = false,
    compressAttributes = false
  ): Promise<{ tile: ParsedTile; geometry?: TileGeometryData }> {
    return this._call(
      { type: 'parse', buffer, assemble, batching, vertexAttributeDescript, compressAttributes },
      transfer ? [buffer] : undefined
    );
  }

  /**
   * 解析一个 `.s3mblock` 容器里的全部 LOD 组（#35）。
   * 默认结构化克隆（兼容既有调用方复用 buffer），传 `transfer = true` 时零拷贝转移入参 buffer。
   */
  parseBlock(buffer: ArrayBuffer, transfer = false): Promise<S3MBlockGroupSet> {
    return this._call({ type: 'block', buffer }, transfer ? [buffer] : undefined);
  }

  /**
   * 离线解析 `.texblock`（含 zlib 解压与 CRN WASM 转码），避免在主线程阻塞渲染帧。
   */
  parseTexblock(buffer: ArrayBuffer, transfer = false): Promise<S3MBlockAtlasImage[][]> {
    return this._call({ type: 'texblock', buffer }, transfer ? [buffer] : undefined);
  }

  /**
   * 在 Worker 内执行纯数据几何组装（供 `.s3mblock` 在补齐 `.texblock` 的 `atlasRects` 后脱离主线程组装）。
   * 只发送几何与 atlasRects 投影视图，不拷贝重型纹理/图集像素，也不 detach 主线程原 `tile.geoPackage`。
   */
  assembleTile(tile: ParsedTile, options?: AssembleOptions): Promise<TileGeometryData> {
    const slim: ParsedTile = {
      version: tile.version,
      compressedType: tile.compressedType,
      options: tile.options,
      groupNode: tile.groupNode,
      geoPackage: tile.geoPackage,
      textures: {},
      materials: { materials: [] },
      pickInfo: {},
      ...(tile.atlasRects ? { atlasRects: tile.atlasRects } : {}),
      ...(tile.vertexAttributeDescript !== undefined
        ? { vertexAttributeDescript: tile.vertexAttributeDescript }
        : {}),
      bytesRead: tile.bytesRead,
      bytesTotal: tile.bytesTotal,
    };
    return this._call({ type: 'assemble', tile: slim, options });
  }

  /** 解码一张纹理（DXT / CRN / WEBP / RGB 系）；`maxSize` 也在 Worker 侧收口。 */
  decodeTexture(
    tex: S3MTexture,
    compressed = false,
    maxSize?: number,
    opts?: { allowCompressedFlipY?: boolean; onlyLevel0?: boolean }
  ): Promise<DecodedTextureData> {
    return this._call({ type: 'tex', tex, compressed, maxSize, opts });
  }

  /** 批量解块图集（DXT 族）；返回顺序与入参一致，`null` = 这条不需要解。 */
  decodeAtlases(items: AtlasDecodeItem[]): Promise<Array<AtlasDecodeResult | null>> {
    return this._call({ type: 'atlas', items });
  }

  /**
   * 离线计算 3DGS 深度排序下标（直接返回可写进 `iOrder` 的 `Float32Array` 零拷贝缓冲）。
   * 首次传入 `positions` 时拷贝独立缓冲并 transfer 到该 Worker 驻留（不 detach 主线程 `iCenter`），
   * 后续旋转传 `undefined` 仅发 ~64B 视线参数即可。
   */
  sortSplats(
    meshId: number,
    positions: Float32Array | undefined,
    count: number,
    r0: number,
    r1: number,
    r2: number,
    r3 = 0
  ): Promise<Float32Array> {
    if (positions) {
      const len = Math.min(positions.length, Math.max(0, count * 3));
      const copy = new Float32Array(len);
      copy.set(positions.subarray(0, len));
      return this._call({ type: 'sortSplats', meshId, positions: copy, count, r0, r1, r2, r3 }, [copy.buffer]);
    }
    return this._call({ type: 'sortSplats', meshId, count, r0, r1, r2, r3 });
  }

  /** 瓦片卸载时通知 Worker 释放驻留的泼溅中心坐标 */
  unregisterSplats(meshId: number): Promise<boolean> {
    return this._call({ type: 'unregisterSplats', meshId });
  }

  /** Worker 侧读取 IndexedDB 瓦片缓存（零拷贝传回主线程） */
  cacheGet(dbName: string, key: string): Promise<ArrayBuffer | null> {
    return this._call({ type: 'cacheGet', dbName, key });
  }

  /** Worker 侧异步写入 IndexedDB 瓦片缓存（零拷贝转移 buffer 副本，主线程零阻塞） */
  cachePut(dbName: string, key: string, buffer: ArrayBuffer, maxBytes: number, tier: 0 | 1 | 2): Promise<boolean> {
    return this._call({ type: 'cachePut', dbName, key, buffer, maxBytes, tier }, [buffer]);
  }

  /** Worker 侧清空 IndexedDB 瓦片缓存 */
  cacheClear(dbName: string): Promise<boolean> {
    return this._call({ type: 'cacheClear', dbName });
  }

  dispose(): void {
    this._die('dispose');
  }

  private _die(reason: string): void {
    if (this.dead) return;
    this.dead = true;
    try {
      this._worker.terminate();
    } catch {
      /* 已死的 worker terminate 不会再抛 */
    }
    const err = new WorkerDeadError(`${reason}，退回主线程解析`);
    for (const waiter of this._pending.values()) waiter.reject(err);
    this._pending.clear();
  }
}

/* ------------------------------------------------------------------ Worker 池与共享单例 */

/**
 * 轻量多 Worker 并发池（与 `S3MWorkerClient` 暴露一致的调度面）。
 *
 * 按「当前最小在途队列 `pendingCount`」把解析、几何组装、纹理/图集解码分发到多个线程，
 * 消除多数据集并发加载时单 Worker 串行排队的队头阻塞。池成员按需懒扩容至 `maxWorkers`。
 */
export class S3MWorkerPool {
  private readonly _workers: S3MWorkerClient[] = [];
  private readonly _maxWorkers: number;
  private readonly _factory: () => S3MWorkerClient | null;
  dead = false;

  constructor(
    maxWorkers?: number,
    factory: () => S3MWorkerClient | null = () => S3MWorkerClient.create()
  ) {
    const hc =
      typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
        ? navigator.hardwareConcurrency
        : 4;
    const autoSize = Math.max(2, Math.min(4, hc - 1));
    this._maxWorkers =
      typeof maxWorkers === 'number' && Number.isFinite(maxWorkers) && maxWorkers >= 1
        ? Math.floor(maxWorkers)
        : autoSize;
    this._factory = factory;
  }

  /** 挑出当前在途任务最少的存活 Worker；现有全忙且未达上限时懒扩容一个新线程 */
  private _acquire(): S3MWorkerClient | null {
    if (this.dead) return null;
    for (let i = 0; i < this._workers.length; i++) {
      if (this._workers[i]?.dead) this._workers[i] = null as unknown as S3MWorkerClient;
    }

    let best: S3MWorkerClient | null = null;
    let emptySlot = -1;
    for (let i = 0; i < this._workers.length; i++) {
      const w = this._workers[i];
      if (!w) {
        if (emptySlot < 0) emptySlot = i;
        continue;
      }
      if (!best || w.pendingCount < best.pendingCount) {
        best = w;
        if (best.pendingCount === 0) return best;
      }
    }

    if (emptySlot >= 0 || this._workers.length < this._maxWorkers) {
      const created = this._factory();
      if (created && !created.dead) {
        if (emptySlot >= 0) this._workers[emptySlot] = created;
        else this._workers.push(created);
        return created;
      }
      if (!best) {
        this.dead = true;
        return null;
      }
    }

    return best;
  }

  get verified(): boolean {
    return this._workers.some((w) => !!w && !w.dead && w.verified);
  }

  get pendingCount(): number {
    let sum = 0;
    for (const w of this._workers) if (w && !w.dead) sum += w.pendingCount;
    return sum;
  }

  private async _dispatch<T>(fn: (w: S3MWorkerClient) => Promise<T>): Promise<T> {
    const worker = this._acquire();
    if (!worker) throw new WorkerDeadError('s3m 解析 Worker 池不可用，退回主线程解析');
    const wasVerified = worker.verified;
    try {
      return await fn(worker);
    } catch (e) {
      if (e instanceof WorkerDeadError) {
        // 未曾成功往返过的 Worker 脚本加载/初始化失败（404 / CSP / 语法错），直接熔断退回主线程，避免无限重建循环
        const alive = this._workers.some((w) => !!w && !w.dead);
        if (!alive && (!wasVerified || this._workers.length >= this._maxWorkers)) {
          this.dead = true;
        }
      }
      throw e;
    }
  }

  parseTile(
    buffer: ArrayBuffer,
    assemble = false,
    batching = true,
    vertexAttributeDescript?: unknown,
    transfer = false,
    compressAttributes = false
  ): Promise<{ tile: ParsedTile; geometry?: TileGeometryData }> {
    return this._dispatch((w) =>
      w.parseTile(buffer, assemble, batching, vertexAttributeDescript, transfer && w.verified, compressAttributes)
    );
  }

  parseBlock(buffer: ArrayBuffer, transfer = false): Promise<S3MBlockGroupSet> {
    return this._dispatch((w) => w.parseBlock(buffer, transfer && w.verified));
  }

  parseTexblock(buffer: ArrayBuffer, transfer = false): Promise<S3MBlockAtlasImage[][]> {
    return this._dispatch((w) => w.parseTexblock(buffer, transfer && w.verified));
  }

  assembleTile(tile: ParsedTile, options?: AssembleOptions): Promise<TileGeometryData> {
    return this._dispatch((w) => w.assembleTile(tile, options));
  }

  decodeTexture(
    tex: S3MTexture,
    compressed = false,
    maxSize?: number,
    opts?: { allowCompressedFlipY?: boolean; onlyLevel0?: boolean }
  ): Promise<DecodedTextureData> {
    return this._dispatch((w) => w.decodeTexture(tex, compressed, maxSize, opts));
  }

  decodeAtlases(items: AtlasDecodeItem[]): Promise<Array<AtlasDecodeResult | null>> {
    return this._dispatch((w) => w.decodeAtlases(items));
  }

  /**
   * 为需要跨帧驻留状态的任务（如 3DGS 瓦片中心坐标）按槽位绑定固定 Worker，
   * 既把不同瓦片均匀摊到多核并行排序，又保证同一 `meshId` 始终命中缓存过它的线程。
   */
  acquirePinned(slot: number): S3MWorkerClient | null {
    if (this.dead) return null;
    const targetIdx = Math.abs(slot) % this._maxWorkers;
    // 定长槽位就地替换，绝不 splice，保证其他已绑定 3DGS meshId 的槽位下标不偏移
    while (this._workers.length <= targetIdx) {
      this._workers.push(null as unknown as S3MWorkerClient);
    }
    const existing = this._workers[targetIdx];
    if (existing && !existing.dead) return existing;
    const created = this._factory();
    if (created && !created.dead) {
      this._workers[targetIdx] = created;
      return created;
    }
    this._workers[targetIdx] = null as unknown as S3MWorkerClient;
    for (const w of this._workers) {
      if (w && !w.dead) return w;
    }
    this.dead = true;
    return null;
  }

  dispose(): void {
    this.dead = true;
    for (const w of this._workers) w?.dispose();
    this._workers.length = 0;
  }
}

/**
 * 进程级共享的解析 Worker 池（解析 + 几何组装 + 纹理解码按最小在途负载调度，
 * 既利用多核并行，又限制总线程数上限为 2~4，避免多图层把线程打爆）。
 */
let sharedPool: S3MWorkerPool | null | undefined;

export function getSharedS3MWorkerPool(): S3MWorkerPool | null {
  if (sharedPool === undefined) {
    const first = S3MWorkerClient.create();
    if (!first) {
      sharedPool = null;
    } else {
      let seeded = false;
      sharedPool = new S3MWorkerPool(undefined, () => {
        if (!seeded) {
          seeded = true;
          return first;
        }
        return S3MWorkerClient.create();
      });
    }
  }
  if (sharedPool && sharedPool.dead) return null;
  return sharedPool ?? null;
}

export function getSharedS3MWorker(): S3MWorkerClient | null {
  return (getSharedS3MWorkerPool() as unknown as S3MWorkerClient) ?? null;
}

async function withSharedWorker<T>(fn: (client: S3MWorkerClient) => Promise<T>): Promise<T | null> {
  const client = getSharedS3MWorker();
  if (!client) return null;
  try {
    return await fn(client);
  } catch {
    return null;
  }
}

/** 纹理解码的「Worker 优先」入口（永不 reject，失败返回 null 由主线程兜底） */
export function decodeTextureWithWorker(
  tex: S3MTexture,
  compressed: boolean,
  maxSize?: number,
  opts?: { allowCompressedFlipY?: boolean; onlyLevel0?: boolean }
): Promise<DecodedTextureData | null> {
  return withSharedWorker((c) => c.decodeTexture(tex, compressed, maxSize, opts));
}

/** 块图集解码的「Worker 优先」入口（永不 reject，失败返回 null 由主线程兜底） */
export function decodeAtlasesWithWorker(
  items: AtlasDecodeItem[]
): Promise<Array<AtlasDecodeResult | null> | null> {
  return withSharedWorker((c) => c.decodeAtlases(items));
}

/** `.texblock` 容器解析与 CRN 转码的「Worker 优先」入口（永不 reject，失败返回 null 由主线程兜底） */
export function parseTexblockWithWorker(
  buffer: ArrayBuffer,
  transfer = false
): Promise<S3MBlockAtlasImage[][] | null> {
  return withSharedWorker((c) => c.parseTexblock(buffer, transfer));
}
