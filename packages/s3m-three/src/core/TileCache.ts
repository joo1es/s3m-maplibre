/**
 * 可选的 S3M 瓦片持久化本地缓存（IndexedDB + Web Worker 异步落盘 + 分层加权 LRU）。
 *
 * 设计原则：
 * 1. **默认关闭（不变式 ①）**：不配置 `tileCache` 时零开销、零磁盘占用；
 * 2. **Worker 离线读写 + 异步落盘**：优先复用共享 `S3MWorkerPool` 固定槽位在 Worker 线程内
 *    执行全部 IndexedDB 事务，主线程零阻塞；`put()` 始终 fire-and-forget，不阻塞当前帧渲染；
 * 3. **Root 根瓦片最高权重保护**：通过 `tier`（`2` = Root、`1` = 共享图集、`0` = 深层叶子）
 *    让根瓦片在容量满时最后才被淘汰，二次打开秒出轮廓；
 * 4. **完全透明可控**：`getStats()` 暴露 `dbName / backend / version / hits / misses / writes / errors`，
 *    `clear()` 一键清空，彻底告别黑盒缓存难排查。
 */
import { getSharedS3MWorkerPool, WorkerDeadError } from '../worker/S3MWorkerClient.js';
import {
  DEFAULT_CACHE_DB_NAME,
  DEFAULT_CACHE_MAX_BYTES,
  DEFAULT_CACHE_VERSION,
  DEFAULT_STRIP_QUERY_PARAMS,
  idbCacheClear,
  idbCacheGet,
  idbCachePut,
  isIDBAvailable,
  normalizeCacheKey,
  selectEmergencyEvictionKeys,
  selectEvictionKeys,
  type EvictionCandidate,
  type TileCacheTier,
} from './idbTileStore.js';

export {
  DEFAULT_CACHE_DB_NAME,
  DEFAULT_CACHE_MAX_BYTES,
  DEFAULT_CACHE_VERSION,
  DEFAULT_STRIP_QUERY_PARAMS,
  normalizeCacheKey,
  selectEmergencyEvictionKeys,
  selectEvictionKeys,
  type EvictionCandidate,
  type TileCacheTier,
};

export interface TileCacheStats {
  enabled: boolean;
  backend: 'worker-idb' | 'idb' | 'custom' | 'none';
  dbName: string;
  version: string;
  maxBytes: number;
  hits: number;
  misses: number;
  writes: number;
  errors: number;
}

export interface TileCache {
  /** 按 URL 读原始字节；未命中或异常返回 null（绝不抛错阻断渲染） */
  get(url: string): Promise<ArrayBuffer | null>;
  /** 异步落盘（fire-and-forget，不阻塞渲染）；`tier`: 2=Root, 1=共享图集, 0=普通子瓦片 */
  put(url: string, buffer: ArrayBuffer, tier?: TileCacheTier): void;
  /** 清空本地缓存 */
  clear(): Promise<void>;
  /** 返回透明可观测的缓存状态与命中统计 */
  getStats(): TileCacheStats;
}

export interface IndexedDBTileCacheOptions {
  /** IndexedDB 数据库名，默认 `'s3m-tile-cache'` */
  dbName?: string;
  /** 容量上限（字节），默认 256MB；超限时按「叶子(0) → 图集(1) → 根瓦片(2)」分层 LRU 自动淘汰 */
  maxBytes?: number;
  /** 缓存版本前缀，默认 `'v1'`；服务端模型更新时改版本号即可一键失效旧缓存 */
  version?: string;
  /** 计算 Key 时剥离的动态查询参数（默认 `['token', 'access_token', 't', 'timestamp', '_']`） */
  stripQueryParams?: string[];
  /** 是否优先把 IndexedDB 读写放到共享 Worker 线程执行（默认 `true`，主线程零 IDB 事务开销） */
  useWorker?: boolean;
}

export type TileCacheOption = boolean | IndexedDBTileCacheOptions | TileCache;

export class IndexedDBTileCache implements TileCache {
  private readonly _dbName: string;
  private readonly _maxBytes: number;
  private readonly _version: string;
  private readonly _stripParams: readonly string[];
  private _useWorker: boolean;
  private _hits = 0;
  private _misses = 0;
  private _writes = 0;
  private _errors = 0;

  constructor(options: IndexedDBTileCacheOptions = {}) {
    this._dbName = options.dbName?.trim() || DEFAULT_CACHE_DB_NAME;
    this._maxBytes =
      typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.floor(options.maxBytes)
        : DEFAULT_CACHE_MAX_BYTES;
    this._version = options.version ?? DEFAULT_CACHE_VERSION;
    this._stripParams = options.stripQueryParams ?? DEFAULT_STRIP_QUERY_PARAMS;
    this._useWorker = options.useWorker !== false;
  }

  private _worker() {
    if (!this._useWorker) return null;
    const pool = getSharedS3MWorkerPool();
    // 固定绑定到槽位 0，避免多个 Worker 并发抢同一 IndexedDB 连接锁
    return pool?.acquirePinned(0) ?? null;
  }

  private _backend(): TileCacheStats['backend'] {
    if (this._worker()) return 'worker-idb';
    return isIDBAvailable() ? 'idb' : 'none';
  }

  async get(url: string): Promise<ArrayBuffer | null> {
    const key = normalizeCacheKey(url, this._version, this._stripParams);
    const worker = this._worker();
    if (worker) {
      try {
        const hit = await worker.cacheGet(this._dbName, key);
        if (hit) {
          this._hits++;
          return hit;
        }
        this._misses++;
        return null;
      } catch (e) {
        if (e instanceof WorkerDeadError) this._useWorker = false;
        else {
          this._errors++;
          this._misses++;
          return null;
        }
      }
    }
    try {
      const hit = await idbCacheGet(this._dbName, key);
      if (hit) {
        this._hits++;
        return hit;
      }
      this._misses++;
      return null;
    } catch {
      this._errors++;
      this._misses++;
      return null;
    }
  }

  put(url: string, buffer: ArrayBuffer, tier: TileCacheTier = 0): void {
    if (!buffer || buffer.byteLength === 0 || buffer.byteLength > this._maxBytes) return;
    const key = normalizeCacheKey(url, this._version, this._stripParams);
    const worker = this._worker();
    if (worker) {
      // 拷贝独立副本并零拷贝 transfer 给 Worker，完全不阻塞主线程也不影响调用方后续使用原 buffer
      const copy = buffer.slice(0);
      void worker
        .cachePut(this._dbName, key, copy, this._maxBytes, tier)
        .then((ok) => {
          if (ok) this._writes++;
          else this._errors++;
        })
        .catch((e) => {
          if (e instanceof WorkerDeadError) this._useWorker = false;
          this._errors++;
        });
      return;
    }
    if (!isIDBAvailable()) return;
    const copy = buffer.slice(0);
    void idbCachePut(this._dbName, key, copy, this._maxBytes, tier)
      .then((ok) => {
        if (ok) this._writes++;
        else this._errors++;
      })
      .catch(() => {
        this._errors++;
      });
  }

  async clear(): Promise<void> {
    const worker = this._worker();
    if (worker) {
      try {
        await worker.cacheClear(this._dbName);
        return;
      } catch (e) {
        if (e instanceof WorkerDeadError) this._useWorker = false;
        else {
          this._errors++;
          return;
        }
      }
    }
    try {
      await idbCacheClear(this._dbName);
    } catch {
      this._errors++;
    }
  }

  getStats(): TileCacheStats {
    return {
      enabled: true,
      backend: this._backend(),
      dbName: this._dbName,
      version: this._version,
      maxBytes: this._maxBytes,
      hits: this._hits,
      misses: this._misses,
      writes: this._writes,
      errors: this._errors,
    };
  }
}

/** 将 `TileCacheOption` 归一化为 `TileCache | null`（默认关闭，不传或 false 返回 null） */
export function resolveTileCache(option: TileCacheOption | null | undefined): TileCache | null {
  if (!option) return null;
  if (option === true) return new IndexedDBTileCache();
  if (typeof (option as TileCache).get === 'function' && typeof (option as TileCache).put === 'function') {
    return option as TileCache;
  }
  return new IndexedDBTileCache(option as IndexedDBTileCacheOptions);
}
