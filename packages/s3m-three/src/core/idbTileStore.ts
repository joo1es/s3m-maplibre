/**
 * 零 DOM 依赖的 IndexedDB 瓦片持久化底层（主线程与 Web Worker 通用）。
 *
 * 淘汰策略：**分层加权 LRU（Tiered Weighted LRU）**
 * - `tier = 2`：Root 根瓦片（体积小、每次开屏/全景/拖拽必用，淘汰时最后才动）；
 * - `tier = 1`：共享图集（`.texblock`，多瓦片复用，优先级次之）；
 * - `tier = 0`：深层精细叶子瓦片（体积大、仅贴脸局部可见，超限时最先按 LRU 淘汰）。
 *
 * IndexedDB 在 objectStore `'tiles'` 上建复合索引 `by_tier_atime: ['tier', 'atime']`，
 * 淘汰时沿该索引升序游标删除，天然实现「先清最旧叶子 → 再清最旧图集 → 最后才动根瓦片」，
 * 无需全表扫描排序，O(k) 完成裁剪。
 */

/** 缓存层级权重：0 = 普通子瓦片（最先淘汰），1 = 共享图集，2 = Root 根瓦片（最高保护） */
export type TileCacheTier = 0 | 1 | 2;

export const DEFAULT_STRIP_QUERY_PARAMS = ['token', 'access_token', 't', 'timestamp', '_'] as const;
export const DEFAULT_CACHE_DB_NAME = 's3m-tile-cache';
export const DEFAULT_CACHE_MAX_BYTES = 256 * 1024 * 1024; // 256 MB
export const DEFAULT_CACHE_VERSION = 'v1';

const STORE_NAME = 'tiles';
const INDEX_TIER_ATIME = 'by_tier_atime';
const DB_SCHEMA_VERSION = 1;

interface StoredTileRecord {
  key: string;
  bytes: ArrayBuffer;
  size: number;
  tier: TileCacheTier;
  atime: number;
}

export interface EvictionCandidate {
  key: string;
  size: number;
  tier: TileCacheTier;
  atime: number;
}

/**
 * 规范化缓存 Key：
 * 1. 剥离 `#N` 块组锚点；
 * 2. 剥离动态鉴权/防缓存参数（如 `token` / `access_token` / `timestamp`，大小写不敏感）；
 * 3. 对剩余有意义查询参数（如 `extratiles=...`）按键排序保证确定性；
 * 4. 拼接 `${version}::` 前缀，服务端模型更新时改 version 即可一键失效旧数据。
 */
export function normalizeCacheKey(
  url: string,
  version: string = DEFAULT_CACHE_VERSION,
  stripQueryParams: readonly string[] = DEFAULT_STRIP_QUERY_PARAMS
): string {
  const hashAt = url.indexOf('#');
  const noHash = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const qAt = noHash.indexOf('?');
  if (qAt < 0) return `${version}::${noHash}`;

  const base = noHash.slice(0, qAt);
  const query = noHash.slice(qAt + 1);
  if (!query) return `${version}::${base}`;

  const stripSet = new Set(stripQueryParams.map((p) => p.toLowerCase()));
  const kept: Array<[string, string]> = [];
  const params = new URLSearchParams(query);
  params.forEach((val, key) => {
    if (!stripSet.has(key.toLowerCase())) {
      kept.push([key, val]);
    }
  });
  if (kept.length === 0) return `${version}::${base}`;
  kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const normalizedQuery = new URLSearchParams(kept).toString();
  return `${version}::${base}?${normalizedQuery}`;
}

/**
 * 纯函数版分层加权 LRU 淘汰决策（先按 `tier` 升序，再按 `atime` 升序）。
 * 当总字节数超过 `maxBytes` 时，淘汰至 `targetBytes`（默认 `maxBytes * 0.85`）以内。
 */
export function selectEvictionKeys(
  entries: readonly EvictionCandidate[],
  maxBytes: number,
  targetRatio = 0.85
): string[] {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return [];
  let total = 0;
  for (let i = 0; i < entries.length; i++) total += entries[i]!.size;
  if (total <= maxBytes) return [];

  const target = Math.max(0, Math.floor(maxBytes * targetRatio));
  const sorted = [...entries].sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.atime - b.atime));
  const evict: string[] = [];
  for (let i = 0; i < sorted.length && total > target; i++) {
    const item = sorted[i]!;
    evict.push(item.key);
    total -= item.size;
  }
  return evict;
}

/* ------------------------------------------------------------------ IndexedDB 连接与事务操作 */

const dbCache = new Map<string, Promise<IDBDatabase | null>>();
const writeCounters = new Map<string, number>();

function getIDBFactory(): IDBFactory | null {
  try {
    return typeof globalThis !== 'undefined' && 'indexedDB' in globalThis && globalThis.indexedDB
      ? globalThis.indexedDB
      : null;
  } catch {
    return null;
  }
}

export function isIDBAvailable(): boolean {
  return getIDBFactory() !== null;
}

function openDB(dbName: string): Promise<IDBDatabase | null> {
  const existing = dbCache.get(dbName);
  if (existing) return existing;
  const idb = getIDBFactory();
  if (!idb) return Promise.resolve(null);

  const p = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = idb.open(dbName, DB_SCHEMA_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          store.createIndex(INDEX_TIER_ATIME, ['tier', 'atime'], { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbCache.delete(dbName);
        };
        resolve(db);
      };
      req.onerror = () => {
        dbCache.delete(dbName);
        resolve(null);
      };
      req.onblocked = () => {
        dbCache.delete(dbName);
        resolve(null);
      };
    } catch {
      dbCache.delete(dbName);
      resolve(null);
    }
  });
  dbCache.set(dbName, p);
  return p;
}

/** 从 IndexedDB 读取单条瓦片字节；命中时异步刷新 `atime`（不阻塞本次返回） */
export async function idbCacheGet(dbName: string, key: string): Promise<ArrayBuffer | null> {
  const db = await openDB(dbName);
  if (!db) return null;
  return new Promise<ArrayBuffer | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const rec = req.result as StoredTileRecord | undefined;
        if (!rec || !(rec.bytes instanceof ArrayBuffer)) {
          resolve(null);
          return;
        }
        // 后台异步刷新 atime（fire-and-forget，绝不拖慢本次读取）
        const now = Date.now();
        if (now - rec.atime > 10_000) {
          try {
            const touchTx = db.transaction(STORE_NAME, 'readwrite');
            touchTx.objectStore(STORE_NAME).put({ ...rec, atime: now });
          } catch {
            /* 忽略 touch 失败 */
          }
        }
        resolve(rec.bytes);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/**
 * 写入单条瓦片字节并按需执行分层加权 LRU 淘汰。
 * 单个超过 `maxBytes` 的巨型文件跳过写入，避免为了一块瓦片把整库清空。
 */
export async function idbCachePut(
  dbName: string,
  key: string,
  buffer: ArrayBuffer,
  maxBytes: number,
  tier: TileCacheTier = 0
): Promise<boolean> {
  if (buffer.byteLength === 0 || (Number.isFinite(maxBytes) && buffer.byteLength > maxBytes)) {
    return false;
  }
  const db = await openDB(dbName);
  if (!db) return false;

  const wrote = await new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const rec: StoredTileRecord = {
        key,
        bytes: buffer,
        size: buffer.byteLength,
        tier,
        atime: Date.now(),
      };
      tx.objectStore(STORE_NAME).put(rec);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });

  if (!wrote) return false;

  // 每写入 16 次做一次轻量容量巡检（避免每次写入都扫游标）
  const count = (writeCounters.get(dbName) ?? 0) + 1;
  writeCounters.set(dbName, count);
  if (Number.isFinite(maxBytes) && count % 16 === 0) {
    await idbCacheTrim(db, maxBytes);
  }
  return true;
}

/** 沿 `['tier', 'atime']` 复合索引升序裁剪：先删最旧叶子(0) → 图集(1) → 根瓦片(2) */
async function idbCacheTrim(db: IDBDatabase, maxBytes: number): Promise<void> {
  const targetBytes = Math.max(0, Math.floor(maxBytes * 0.85));
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index(INDEX_TIER_ATIME);
      const entries: EvictionCandidate[] = [];
      let total = 0;

      const cursorReq = index.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          const rec = cursor.value as StoredTileRecord;
          const sz = typeof rec.size === 'number' ? rec.size : rec.bytes?.byteLength ?? 0;
          total += sz;
          entries.push({ key: rec.key, size: sz, tier: rec.tier ?? 0, atime: rec.atime ?? 0 });
          cursor.continue();
          return;
        }
        if (total > maxBytes) {
          for (let i = 0; i < entries.length && total > targetBytes; i++) {
            const victim = entries[i]!;
            store.delete(victim.key);
            total -= victim.size;
          }
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** 清空指定 IndexedDB 瓦片缓存库 */
export async function idbCacheClear(dbName: string): Promise<void> {
  const db = await openDB(dbName);
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
