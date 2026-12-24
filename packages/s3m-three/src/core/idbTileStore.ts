/**
 * 零 DOM 依赖的 IndexedDB 瓦片持久化底层（主线程与 Web Worker 通用）。
 *
 * 双表架构（v2）：
 * - `tiles`：`{ key, bytes: ArrayBuffer }` —— 只存大块二进制字节，不建多余索引；
 * - `meta`：`{ key, size, tier, atime }` —— 仅几十字节元数据，建复合索引 `by_tier_atime: ['tier', 'atime']`。
 *
 * 相比单表的好处：
 * 1. 命中刷新 `atime`（touch）只写 `meta` 的几十字节，彻底消除整块 `ArrayBuffer` 重序列化写放大；
 * 2. 常规容量裁剪与低配额紧急裁剪只沿 `meta.index('by_tier_atime')` 游标扫描，**零 `ArrayBuffer` 反序列化**，
 *    避免满库时卡住 Worker 槽位 0；
 * 3. `QuotaExceededError`（本机剩余配额 < `maxBytes` 时）：主动紧急裁掉最旧 50% 的 `tier=0` 叶子瓦片
 *    （不足时顺延 `tier=1` 图集，保护 `tier=2` 根瓦片）后重试一次写入，打破低配额永久写失败死锁。
 *
 * 淘汰策略：**分层加权 LRU（Tiered Weighted LRU）**
 * - `tier = 2`：Root 根瓦片（体积小、每次开屏/全景/拖拽必用，淘汰时最后才动）；
 * - `tier = 1`：共享图集（`.texblock`，多瓦片复用，优先级次之）；
 * - `tier = 0`：深层精细叶子瓦片（体积大、仅贴脸局部可见，超限时最先按 LRU 淘汰）。
 */

/** 缓存层级权重：0 = 普通子瓦片（最先淘汰），1 = 共享图集，2 = Root 根瓦片（最高保护） */
export type TileCacheTier = 0 | 1 | 2;

export const DEFAULT_STRIP_QUERY_PARAMS = ['token', 'access_token', 't', 'timestamp', '_'] as const;
export const DEFAULT_CACHE_DB_NAME = 's3m-tile-cache';
export const DEFAULT_CACHE_MAX_BYTES = 256 * 1024 * 1024; // 256 MB
export const DEFAULT_CACHE_VERSION = 'v1';

const STORE_TILES = 'tiles';
const STORE_META = 'meta';
const INDEX_TIER_ATIME = 'by_tier_atime';
const DB_SCHEMA_VERSION = 2;

interface StoredTileBytesRecord {
  key: string;
  bytes: ArrayBuffer;
}

interface StoredTileMetaRecord {
  key: string;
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

/**
 * 纯函数版低配额紧急淘汰决策（`QuotaExceededError` 场景）：
 * 1. 优先淘汰最旧的 50% `tier = 0` 叶子瓦片（向上取整，至少 1 条）；
 * 2. 若指定了 `minBytesToFree` 且已选条目释放量不足，继续从剩余 `tier = 0` 补足；
 * 3. 若根本没有 `tier = 0` 或全部 `tier = 0` 仍不足以释放 `minBytesToFree`，再顺延淘汰最旧 50% `tier = 1` 图集；
 * 4. 绝不触碰 `tier = 2` 根瓦片（留给用户显式清库或浏览器的整库淘汰）。
 */
export function selectEmergencyEvictionKeys(
  entries: readonly EvictionCandidate[],
  minBytesToFree = 0
): string[] {
  if (entries.length === 0) return [];
  const needBytes = Number.isFinite(minBytesToFree) && minBytesToFree > 0 ? minBytesToFree : 0;

  const leaves = entries.filter((e) => e.tier === 0).sort((a, b) => a.atime - b.atime);
  const atlases = entries.filter((e) => e.tier === 1).sort((a, b) => a.atime - b.atime);

  const evict: string[] = [];
  let freed = 0;

  if (leaves.length > 0) {
    const half = Math.max(1, Math.ceil(leaves.length * 0.5));
    for (let i = 0; i < leaves.length; i++) {
      if (i >= half && freed >= needBytes) break;
      const item = leaves[i]!;
      evict.push(item.key);
      freed += Math.max(0, item.size);
    }
  }

  // 没有可裁的叶子，或全部叶子释放量仍不够塞下新瓦片时，顺延裁 tier=1 共享图集
  if ((evict.length === 0 || freed < needBytes) && atlases.length > 0) {
    const half = Math.max(1, Math.ceil(atlases.length * 0.5));
    for (let i = 0; i < atlases.length; i++) {
      if (i >= half && freed >= needBytes) break;
      const item = atlases[i]!;
      evict.push(item.key);
      freed += Math.max(0, item.size);
    }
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

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number; message?: string };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    (typeof e.message === 'string' && /quota/i.test(e.message))
  );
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
        // 从 v1 单表升级到 v2 双表：缓存可重建，直接重建干净双表避免全库迁移拷贝 ArrayBuffer
        if (db.objectStoreNames.contains(STORE_TILES) && !db.objectStoreNames.contains(STORE_META)) {
          db.deleteObjectStore(STORE_TILES);
        }
        if (!db.objectStoreNames.contains(STORE_TILES)) {
          db.createObjectStore(STORE_TILES, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          const metaStore = db.createObjectStore(STORE_META, { keyPath: 'key' });
          metaStore.createIndex(INDEX_TIER_ATIME, ['tier', 'atime'], { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbCache.delete(dbName);
        };
        // 浏览器因站点清理/磁盘回收/移动端后台挂起异常关闭连接时触发 onclose，必须清缓存以支持自愈重连
        db.onclose = () => {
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

/** 从 IndexedDB 读取单条瓦片字节；命中时异步仅刷新 `meta.atime`（不重写 `tiles` 的 ArrayBuffer） */
export async function idbCacheGet(dbName: string, key: string): Promise<ArrayBuffer | null> {
  const db = await openDB(dbName);
  if (!db) return null;
  return new Promise<ArrayBuffer | null>((resolve) => {
    try {
      const tx = db.transaction([STORE_TILES, STORE_META], 'readonly');
      const tileReq = tx.objectStore(STORE_TILES).get(key);
      const metaReq = tx.objectStore(STORE_META).get(key);
      let tileRec: StoredTileBytesRecord | undefined;
      let metaRec: StoredTileMetaRecord | undefined;
      let settled = 0;

      const finish = (): void => {
        if (++settled < 2) return;
        if (!tileRec || !(tileRec.bytes instanceof ArrayBuffer)) {
          resolve(null);
          return;
        }
        // 后台异步只更新 meta 表的几十字节 atime（fire-and-forget，绝不重写 tiles 表 ArrayBuffer）
        const now = Date.now();
        if (!metaRec || now - metaRec.atime > 10_000) {
          try {
            const touchTx = db.transaction(STORE_META, 'readwrite');
            const nextMeta: StoredTileMetaRecord = {
              key,
              size: metaRec?.size ?? tileRec.bytes.byteLength,
              tier: metaRec?.tier ?? 0,
              atime: now,
            };
            touchTx.objectStore(STORE_META).put(nextMeta);
          } catch {
            /* 忽略 touch 失败 */
          }
        }
        resolve(tileRec.bytes);
      };

      tileReq.onsuccess = () => {
        tileRec = tileReq.result as StoredTileBytesRecord | undefined;
        finish();
      };
      metaReq.onsuccess = () => {
        metaRec = metaReq.result as StoredTileMetaRecord | undefined;
        finish();
      };
      tileReq.onerror = () => resolve(null);
      metaReq.onerror = () => {
        metaRec = undefined;
        finish();
      };
    } catch {
      resolve(null);
    }
  });
}

type PutAttemptResult = 'ok' | 'quota' | 'error';

function putDualRecord(
  db: IDBDatabase,
  key: string,
  buffer: ArrayBuffer,
  tier: TileCacheTier
): Promise<PutAttemptResult> {
  return new Promise<PutAttemptResult>((resolve) => {
    let done = false;
    let quotaHit = false;
    const finish = (res: PutAttemptResult): void => {
      if (done) return;
      done = true;
      resolve(res);
    };
    try {
      const tx = db.transaction([STORE_TILES, STORE_META], 'readwrite');
      const tileRec: StoredTileBytesRecord = { key, bytes: buffer };
      const metaRec: StoredTileMetaRecord = {
        key,
        size: buffer.byteLength,
        tier,
        atime: Date.now(),
      };
      const tileReq = tx.objectStore(STORE_TILES).put(tileRec);
      const metaReq = tx.objectStore(STORE_META).put(metaRec);
      tileReq.onerror = () => {
        if (isQuotaError(tileReq.error)) quotaHit = true;
      };
      metaReq.onerror = () => {
        if (isQuotaError(metaReq.error)) quotaHit = true;
      };
      tx.oncomplete = () => finish('ok');
      tx.onerror = () => finish(quotaHit || isQuotaError(tx.error) ? 'quota' : 'error');
      tx.onabort = () => finish(quotaHit || isQuotaError(tx.error) ? 'quota' : 'error');
    } catch (e) {
      finish(isQuotaError(e) ? 'quota' : 'error');
    }
  });
}

/**
 * 写入单条瓦片字节并按需执行分层加权 LRU 淘汰。
 * - 单个超过 `maxBytes` 的巨型文件跳过写入，避免为了一块瓦片把整库清空；
 * - 遇到 `QuotaExceededError` 时主动紧急裁掉最旧 50% 的 `tier=0` 叶子瓦片后重试一次写入。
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

  let result = await putDualRecord(db, key, buffer, tier);
  if (result === 'quota') {
    const freedCount = await idbCacheEmergencyTrim(db, buffer.byteLength);
    if (freedCount > 0) {
      result = await putDualRecord(db, key, buffer, tier);
    }
  }
  if (result !== 'ok') return false;

  // 每写入 16 次做一次轻量容量巡检（仅扫 meta 表，零 ArrayBuffer 反序列化）
  const count = (writeCounters.get(dbName) ?? 0) + 1;
  writeCounters.set(dbName, count);
  if (Number.isFinite(maxBytes) && count % 16 === 0) {
    await idbCacheTrim(db, maxBytes);
  }
  return true;
}

/** 按 `by_tier_atime` 索引顺序一次性读取全部轻量元数据（优先单次 `getAll()` 省去逐条游标 IPC，缺省时回退 `openCursor()`） */
function readAllMetaOrdered(db: IDBDatabase): Promise<EvictionCandidate[]> {
  return new Promise<EvictionCandidate[]>((resolve) => {
    try {
      const tx = db.transaction(STORE_META, 'readonly');
      const index = tx.objectStore(STORE_META).index(INDEX_TIER_ATIME);
      const toCandidate = (rec: StoredTileMetaRecord): EvictionCandidate => ({
        key: rec.key,
        size: typeof rec.size === 'number' && rec.size > 0 ? rec.size : 0,
        tier: rec.tier ?? 0,
        atime: rec.atime ?? 0,
      });

      if (typeof index.getAll === 'function') {
        const req = index.getAll();
        req.onsuccess = () => {
          const rows = (req.result as StoredTileMetaRecord[] | undefined) ?? [];
          const out = new Array<EvictionCandidate>(rows.length);
          for (let i = 0; i < rows.length; i++) out[i] = toCandidate(rows[i]!);
          resolve(out);
        };
        req.onerror = () => resolve([]);
        return;
      }

      const entries: EvictionCandidate[] = [];
      const cursorReq = index.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          entries.push(toCandidate(cursor.value as StoredTileMetaRecord));
          cursor.continue();
          return;
        }
        resolve(entries);
      };
      cursorReq.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

/** 同步删除双表中指定 key 列表，返回实际提交删除的条数 */
function deleteDualKeys(db: IDBDatabase, keys: readonly string[]): Promise<number> {
  if (keys.length === 0) return Promise.resolve(0);
  return new Promise<number>((resolve) => {
    try {
      const tx = db.transaction([STORE_META, STORE_TILES], 'readwrite');
      const metaStore = tx.objectStore(STORE_META);
      const tilesStore = tx.objectStore(STORE_TILES);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        metaStore.delete(k);
        tilesStore.delete(k);
      }
      tx.oncomplete = () => resolve(keys.length);
      tx.onerror = () => resolve(0);
      tx.onabort = () => resolve(0);
    } catch {
      resolve(0);
    }
  });
}

/**
 * 仅沿 `meta` 表的 `by_tier_atime` 索引以 `readonly` 批量读取元数据（零 `ArrayBuffer` 反序列化、
 * 未超限时完全不锁 `tiles` 表）；仅在超过 `maxBytes` 时才开 `readwrite` 事务同步删双表淘汰项。
 */
async function idbCacheTrim(db: IDBDatabase, maxBytes: number): Promise<void> {
  const entries = await readAllMetaOrdered(db);
  if (entries.length === 0) return;
  let total = 0;
  for (let i = 0; i < entries.length; i++) total += entries[i]!.size;
  if (total <= maxBytes) return;

  const targetBytes = Math.max(0, Math.floor(maxBytes * 0.85));
  const victims: string[] = [];
  for (let i = 0; i < entries.length && total > targetBytes; i++) {
    const victim = entries[i]!;
    victims.push(victim.key);
    total -= victim.size;
  }
  await deleteDualKeys(db, victims);
}

/** 低配额紧急裁剪：仅以 `readonly` 读 `meta` 选出最旧 50% `tier=0` 叶子（不足顺延 `tier=1`），再同步删双表 */
async function idbCacheEmergencyTrim(db: IDBDatabase, minBytesToFree: number): Promise<number> {
  const entries = await readAllMetaOrdered(db);
  if (entries.length === 0) return 0;
  const victims = selectEmergencyEvictionKeys(entries, minBytesToFree);
  return deleteDualKeys(db, victims);
}

/** 清空指定 IndexedDB 瓦片缓存库（双表原子清空） */
export async function idbCacheClear(dbName: string): Promise<void> {
  const db = await openDB(dbName);
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([STORE_TILES, STORE_META], 'readwrite');
      tx.objectStore(STORE_TILES).clear();
      tx.objectStore(STORE_META).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
