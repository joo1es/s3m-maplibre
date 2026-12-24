/**
 * 单元测试：IndexedDB 双表架构（tiles + meta）与 QuotaExceededError 紧急裁剪
 *
 * 覆盖：
 * 1. v2 双表结构：tiles(key, bytes) + meta(key, size, tier, atime) 与 by_tier_atime 索引；
 * 2. v1 → v2 平滑升级重建；
 * 3. idbCacheGet 超过 10s 触发 atime touch 时，仅更新 meta 表，绝不重写 tiles 表的 ArrayBuffer；
 * 4. 每 16 次写入触发 idbCacheTrim 时，仅沿 meta 索引扫描（tiles 表读取次数为 0），同步清理双表并保护 tier=2 根瓦片；
 * 5. 低配额 QuotaExceededError（总占用 < maxBytes 时）主动紧急裁剪最旧 50% tier=0 叶子并重试写入成功；
 * 6. selectEmergencyEvictionKeys 纯函数边界归一。
 */
import { describe, expect, test } from 'bun:test';
import {
  idbCacheClear,
  idbCacheGet,
  idbCachePut,
  selectEmergencyEvictionKeys,
  type EvictionCandidate,
  type TileCacheTier,
} from '../../packages/s3m-three/src/core/idbTileStore.js';

interface MockStats {
  tilesPuts: number;
  tilesGets: number;
  tilesCursors: number;
  tilesDeletes: number;
  tilesRwTx: number;
  metaPuts: number;
  metaGets: number;
  metaCursors: number;
  metaGetAlls: number;
  metaRoTx: number;
  metaDeletes: number;
}

interface MockStore {
  name: string;
  keyPath: string;
  data: Map<string, any>;
  indexes: Map<string, string | string[]>;
}

/** 轻量内存 IndexedDB 模拟器：支持多表事务、复合索引游标、升级事件、以及配额字节硬顶 */
function createMockIDBFactory(opts?: {
  quotaBytes?: number;
  disableGetAll?: boolean;
  preseedV1?: { dbName: string; records: Array<{ key: string; bytes: ArrayBuffer; size: number; tier: number; atime: number }> };
}) {
  const dbs = new Map<string, { version: number; stores: Map<string, MockStore> }>();
  const stats: MockStats = {
    tilesPuts: 0,
    tilesGets: 0,
    tilesCursors: 0,
    tilesDeletes: 0,
    tilesRwTx: 0,
    metaPuts: 0,
    metaGets: 0,
    metaCursors: 0,
    metaGetAlls: 0,
    metaRoTx: 0,
    metaDeletes: 0,
  };
  let quotaBytes = opts?.quotaBytes ?? Infinity;

  if (opts?.preseedV1) {
    const v1Store: MockStore = {
      name: 'tiles',
      keyPath: 'key',
      data: new Map(),
      indexes: new Map([['by_tier_atime', ['tier', 'atime']]]),
    };
    for (const r of opts.preseedV1.records) v1Store.data.set(r.key, r);
    dbs.set(opts.preseedV1.dbName, { version: 1, stores: new Map([['tiles', v1Store]]) });
  }

  function currentUsedBytes(dbState: { stores: Map<string, MockStore> }): number {
    const tiles = dbState.stores.get('tiles');
    if (!tiles) return 0;
    let sum = 0;
    for (const rec of tiles.data.values()) {
      if (rec?.bytes instanceof ArrayBuffer) sum += rec.bytes.byteLength;
    }
    return sum;
  }

  function makeQuotaError(): Error {
    const err = new Error('The quota has been exceeded.');
    err.name = 'QuotaExceededError';
    return err;
  }

  function open(dbName: string, version = 1) {
    const req: any = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
    queueMicrotask(() => {
      let state = dbs.get(dbName);
      const isNew = !state;
      if (!state) {
        state = { version: 0, stores: new Map() };
        dbs.set(dbName, state);
      }

      const dbObj: any = {
        get objectStoreNames() {
          const names = Array.from(state!.stores.keys());
          return {
            contains: (n: string) => state!.stores.has(n),
            length: names.length,
          };
        },
        createObjectStore(name: string, options?: { keyPath?: string }) {
          const store: MockStore = {
            name,
            keyPath: options?.keyPath ?? 'key',
            data: new Map(),
            indexes: new Map(),
          };
          state!.stores.set(name, store);
          return {
            createIndex(idxName: string, keyPath: string | string[]) {
              store.indexes.set(idxName, keyPath);
              return {};
            },
          };
        },
        deleteObjectStore(name: string) {
          state!.stores.delete(name);
        },
        close() {},
        transaction(storeNames: string | string[], mode: 'readonly' | 'readwrite' = 'readonly') {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          if (mode === 'readwrite' && names.includes('tiles')) stats.tilesRwTx++;
          if (mode === 'readonly' && names.includes('meta')) stats.metaRoTx++;
          const tx: any = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            _aborted: false,
            _pending: 0,
            _doneScheduled: false,
            _scheduleDone() {
              if (tx._doneScheduled) return;
              tx._doneScheduled = true;
              queueMicrotask(() => {
                if (tx._aborted) {
                  tx.onerror?.();
                  tx.onabort?.();
                } else if (tx._pending === 0) {
                  tx.oncomplete?.();
                } else {
                  tx._doneScheduled = false;
                }
              });
            },
            objectStore(name: string) {
              if (!names.includes(name)) throw new Error(`Store ${name} not in transaction`);
              const st = state!.stores.get(name);
              if (!st) throw new Error(`Store ${name} does not exist`);

              const wrapReq = (exec: () => any) => {
                const r: any = { result: undefined, error: null, onsuccess: null, onerror: null };
                tx._pending++;
                queueMicrotask(() => {
                  tx._pending--;
                  if (tx._aborted) return;
                  try {
                    r.result = exec();
                    r.onsuccess?.();
                  } catch (e: any) {
                    r.error = e;
                    tx.error = e;
                    tx._aborted = true;
                    r.onerror?.();
                  }
                  tx._scheduleDone();
                });
                return r;
              };

              const openCursorOn = (records: any[]) => {
                const r: any = { result: null, error: null, onsuccess: null, onerror: null };
                let idx = 0;
                const step = () => {
                  tx._pending++;
                  queueMicrotask(() => {
                    tx._pending--;
                    if (tx._aborted) return;
                    if (idx < records.length) {
                      const val = records[idx++];
                      r.result = {
                        value: val,
                        key: val?.[st.keyPath],
                        primaryKey: val?.[st.keyPath],
                        continue: () => step(),
                      };
                    } else {
                      r.result = null;
                    }
                    r.onsuccess?.();
                    if (r.result === null) tx._scheduleDone();
                  });
                };
                step();
                return r;
              };

              return {
                get(key: string) {
                  return wrapReq(() => {
                    if (name === 'tiles') stats.tilesGets++;
                    if (name === 'meta') stats.metaGets++;
                    const v = st.data.get(key);
                    if (!v) return undefined;
                    return v.bytes instanceof ArrayBuffer ? { ...v, bytes: v.bytes.slice(0) } : { ...v };
                  });
                },
                put(value: any) {
                  return wrapReq(() => {
                    if (name === 'tiles') {
                      stats.tilesPuts++;
                      const prev = st.data.get(value.key);
                      const prevLen = prev?.bytes instanceof ArrayBuffer ? prev.bytes.byteLength : 0;
                      const nextLen = value?.bytes instanceof ArrayBuffer ? value.bytes.byteLength : 0;
                      if (currentUsedBytes(state!) - prevLen + nextLen > quotaBytes) {
                        throw makeQuotaError();
                      }
                    }
                    if (name === 'meta') stats.metaPuts++;
                    const stored =
                      value.bytes instanceof ArrayBuffer ? { ...value, bytes: value.bytes.slice(0) } : { ...value };
                    st.data.set(value[st.keyPath], stored);
                    return value[st.keyPath];
                  });
                },
                delete(key: string) {
                  return wrapReq(() => {
                    if (name === 'tiles') stats.tilesDeletes++;
                    if (name === 'meta') stats.metaDeletes++;
                    st.data.delete(key);
                  });
                },
                clear() {
                  return wrapReq(() => {
                    st.data.clear();
                  });
                },
                index(idxName: string) {
                  const kp = st.indexes.get(idxName);
                  if (!kp) throw new Error(`Index ${idxName} not found on ${name}`);
                  const sortRecords = () =>
                    Array.from(st.data.values()).sort((a, b) => {
                      if (Array.isArray(kp)) {
                        for (const field of kp) {
                          if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
                        }
                        return 0;
                      }
                      return a[kp] < b[kp] ? -1 : a[kp] > b[kp] ? 1 : 0;
                    });
                  const idxObj: Record<string, unknown> = {
                    openCursor() {
                      if (name === 'tiles') stats.tilesCursors++;
                      if (name === 'meta') stats.metaCursors++;
                      return openCursorOn(sortRecords());
                    },
                  };
                  if (!opts?.disableGetAll) {
                    idxObj.getAll = () =>
                      wrapReq(() => {
                        if (name === 'meta') stats.metaGetAlls++;
                        return sortRecords().map((v) => ({ ...v }));
                      });
                  }
                  return idxObj;
                },
              };
            },
          };
          return tx;
        },
      };

      req.result = dbObj;
      if (isNew || version > state.version) {
        const oldVersion = state.version;
        state.version = version;
        req.onupgradeneeded?.({ oldVersion, newVersion: version });
      }
      req.onsuccess?.();
    });
    return req;
  }

  return {
    factory: { open } as unknown as IDBFactory,
    stats,
    dbs,
    setQuota(bytes: number) {
      quotaBytes = bytes;
    },
  };
}

async function withMockIDB<T>(mock: ReturnType<typeof createMockIDBFactory>, fn: () => Promise<T>): Promise<T> {
  const prev = (globalThis as any).indexedDB;
  (globalThis as any).indexedDB = mock.factory;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete (globalThis as any).indexedDB;
    else (globalThis as any).indexedDB = prev;
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 15));

describe('IndexedDB 双表架构（tiles + meta）与低配额紧急裁剪', () => {
  test('1. 双表写入、命中 touch 仅写 meta 表（零 ArrayBuffer 写放大）', async () => {
    const dbName = `dual-touch-${Date.now()}-${Math.random()}`;
    const mock = createMockIDBFactory();
    const origNow = Date.now;
    let now = 100_000;
    Date.now = () => now;

    try {
      await withMockIDB(mock, async () => {
        const buf = new Uint8Array([10, 20, 30, 40]).buffer;
        const ok = await idbCachePut(dbName, 'v1::tileA', buf, 1024 * 1024, 0);
        expect(ok).toBe(true);

        // 验证数据库确实建立了 tiles + meta 双表，且 tiles 表不存 atime/tier，meta 表不存 bytes
        const state = mock.dbs.get(dbName)!;
        expect(state.version).toBe(2);
        expect(state.stores.has('tiles')).toBe(true);
        expect(state.stores.has('meta')).toBe(true);
        expect(state.stores.get('meta')!.indexes.has('by_tier_atime')).toBe(true);
        expect(state.stores.get('tiles')!.data.get('v1::tileA').atime).toBeUndefined();
        expect(state.stores.get('meta')!.data.get('v1::tileA').bytes).toBeUndefined();

        const putsBefore = mock.stats.tilesPuts;
        const metaPutsBefore = mock.stats.metaPuts;

        // 20 秒后命中读取 → 触发 touch 刷新 atime，但绝不重写 tiles 表的 ArrayBuffer
        now += 20_000;
        const hit = await idbCacheGet(dbName, 'v1::tileA');
        await flush();

        expect(hit).not.toBeNull();
        expect(Array.from(new Uint8Array(hit!))).toEqual([10, 20, 30, 40]);
        expect(mock.stats.tilesPuts).toBe(putsBefore);
        expect(mock.stats.metaPuts).toBe(metaPutsBefore + 1);
        expect(state.stores.get('meta')!.data.get('v1::tileA').atime).toBe(now);
      });
    } finally {
      Date.now = origNow;
    }
  });

  test('2. 每 16 次写入触发裁剪时仅扫 meta 游标（零 tiles 反序列化），并同步删双表保护 Root', async () => {
    const dbName = `dual-trim-${Date.now()}-${Math.random()}`;
    const mock = createMockIDBFactory();
    const origNow = Date.now;
    let now = 200_000;
    Date.now = () => (now += 100);

    try {
      await withMockIDB(mock, async () => {
        // 写入 1 块 tier=2 Root（100B）+ 15 块 tier=0 叶子（每块 100B），第 16 次写入触发裁剪
        // maxBytes = 1000，总计 1600B → 需裁至 <= 850B（留 8 块），Root 必须存活
        await idbCachePut(dbName, 'v1::root', new ArrayBuffer(100), 1000, 2);
        for (let i = 0; i < 15; i++) {
          await idbCachePut(dbName, `v1::leaf_${i}`, new ArrayBuffer(100), 1000, 0);
        }
        await flush();

        expect(mock.stats.metaGetAlls).toBeGreaterThanOrEqual(1);
        expect(mock.stats.metaCursors).toBe(0);
        expect(mock.stats.tilesCursors).toBe(0);
        expect(mock.stats.tilesGets).toBe(0);

        const state = mock.dbs.get(dbName)!;
        const tilesMap = state.stores.get('tiles')!.data;
        const metaMap = state.stores.get('meta')!.data;
        // 双表条目必须完全一致，无孤儿记录
        expect(tilesMap.size).toBe(metaMap.size);
        expect(tilesMap.size).toBeLessThanOrEqual(8);
        // Root 必须被保住，最旧的 leaf_0 已被淘汰，最新的 leaf_14 存活
        expect(tilesMap.has('v1::root')).toBe(true);
        expect(tilesMap.has('v1::leaf_0')).toBe(false);
        expect(tilesMap.has('v1::leaf_14')).toBe(true);

        await idbCacheClear(dbName);
        expect(tilesMap.size).toBe(0);
        expect(metaMap.size).toBe(0);
      });
    } finally {
      Date.now = origNow;
    }
  });

  test('3. v1 旧单表库自动平滑升级到 v2 双表且不报错', async () => {
    const dbName = `dual-upgrade-${Date.now()}-${Math.random()}`;
    const mock = createMockIDBFactory({
      preseedV1: {
        dbName,
        records: [{ key: 'v1::legacy', bytes: new ArrayBuffer(32), size: 32, tier: 0, atime: 1 }],
      },
    });
    await withMockIDB(mock, async () => {
      const ok = await idbCachePut(dbName, 'v1::fresh', new Uint8Array([7, 8]).buffer, 1024, 2);
      expect(ok).toBe(true);
      const hit = await idbCacheGet(dbName, 'v1::fresh');
      expect(hit).not.toBeNull();
      expect(Array.from(new Uint8Array(hit!))).toEqual([7, 8]);
      expect(mock.dbs.get(dbName)!.stores.has('meta')).toBe(true);
    });
  });

  test('4. 磁盘剩余配额 < maxBytes 触发 QuotaExceededError 时，紧急裁掉最旧 50% tier=0 叶子并重试成功', async () => {
    const dbName = `dual-quota-${Date.now()}-${Math.random()}`;
    // 物理磁盘配额只有 450B，但配置 maxBytes = 256MB（常规裁剪永远不会触发）
    const mock = createMockIDBFactory({ quotaBytes: 450 });
    const origNow = Date.now;
    let now = 300_000;
    Date.now = () => (now += 100);

    try {
      await withMockIDB(mock, async () => {
        const bigMax = 256 * 1024 * 1024;
        // 写入 1 个 Root(50B) + 4 个 tier=0 叶子(各 100B) = 450B 刚好打满物理配额
        expect(await idbCachePut(dbName, 'v1::root', new ArrayBuffer(50), bigMax, 2)).toBe(true);
        for (let i = 0; i < 4; i++) {
          expect(await idbCachePut(dbName, `v1::leaf_${i}`, new ArrayBuffer(100), bigMax, 0)).toBe(true);
        }

        // 第 5 个叶子(100B) 触发 QuotaExceededError → 紧急裁掉最旧 50% 的 tier=0（leaf_0, leaf_1 共 200B）→ 重试成功！
        const wrote = await idbCachePut(dbName, 'v1::leaf_new', new ArrayBuffer(100), bigMax, 0);
        expect(wrote).toBe(true);

        const state = mock.dbs.get(dbName)!;
        const tilesMap = state.stores.get('tiles')!.data;
        const metaMap = state.stores.get('meta')!.data;
        expect(tilesMap.size).toBe(metaMap.size);
        expect(tilesMap.has('v1::root')).toBe(true);
        expect(tilesMap.has('v1::leaf_0')).toBe(false);
        expect(tilesMap.has('v1::leaf_1')).toBe(false);
        expect(tilesMap.has('v1::leaf_2')).toBe(true);
        expect(tilesMap.has('v1::leaf_3')).toBe(true);
        expect(tilesMap.has('v1::leaf_new')).toBe(true);
      });
    } finally {
      Date.now = origNow;
    }
  });

  test('5. selectEmergencyEvictionKeys 纯函数边界：优先裁最旧 50% tier=0，不足时顺延 tier=1，保护 tier=2', () => {
    expect(selectEmergencyEvictionKeys([])).toEqual([]);

    const entries: EvictionCandidate[] = [
      { key: 'root', size: 100, tier: 2 as TileCacheTier, atime: 10 },
      { key: 'atlas_0', size: 100, tier: 1 as TileCacheTier, atime: 20 },
      { key: 'atlas_1', size: 100, tier: 1 as TileCacheTier, atime: 30 },
      { key: 'leaf_0', size: 100, tier: 0 as TileCacheTier, atime: 40 },
      { key: 'leaf_1', size: 100, tier: 0 as TileCacheTier, atime: 50 },
      { key: 'leaf_2', size: 100, tier: 0 as TileCacheTier, atime: 60 },
      { key: 'leaf_3', size: 100, tier: 0 as TileCacheTier, atime: 70 },
    ];
    // 4 个 tier=0 → 裁最旧 50% = 2 个
    expect(selectEmergencyEvictionKeys(entries)).toEqual(['leaf_0', 'leaf_1']);

    // 若新写入需要释放 250B（2 个 tier=0 只释放 200B），继续顺延裁到满足
    expect(selectEmergencyEvictionKeys(entries, 250)).toEqual(['leaf_0', 'leaf_1', 'leaf_2']);

    // 只有 tier=1 与 tier=2 时，裁最旧 50% tier=1，绝不动 tier=2
    const noLeaves = entries.filter((e) => e.tier > 0);
    expect(selectEmergencyEvictionKeys(noLeaves)).toEqual(['atlas_0']);

    // 只有 tier=2 时不裁
    const onlyRoots = entries.filter((e) => e.tier === 2);
    expect(selectEmergencyEvictionKeys(onlyRoots)).toEqual([]);
  });

  test('6. 未超限时第 16 次巡检仅开 meta 的 readonly 事务并走单次 getAll()，不锁 tiles 表', async () => {
    const dbName = `dual-readonly-trim-${Date.now()}-${Math.random()}`;
    const mock = createMockIDBFactory();
    await withMockIDB(mock, async () => {
      for (let i = 0; i < 16; i++) {
        await idbCachePut(dbName, `v1::small_${i}`, new ArrayBuffer(64), 1024 * 1024, 0);
      }
      await flush();

      expect(mock.stats.metaGetAlls).toBe(1);
      expect(mock.stats.metaCursors).toBe(0);
      expect(mock.stats.metaRoTx).toBe(1);
      // 16 次写入各占 1 次 tiles readwrite，未超限巡检绝不再加 tiles 写锁
      expect(mock.stats.tilesRwTx).toBe(16);
    });
  });

  test('7. 环境不支持 index.getAll() 时平滑回退 openCursor() 完成淘汰', async () => {
    const dbName = `dual-cursor-fallback-${Date.now()}-${Math.random()}`;
    const mock = createMockIDBFactory({ disableGetAll: true });
    await withMockIDB(mock, async () => {
      for (let i = 0; i < 16; i++) {
        await idbCachePut(dbName, `v1::fb_${i}`, new ArrayBuffer(100), 1000, 0);
      }
      await flush();

      expect(mock.stats.metaGetAlls).toBe(0);
      expect(mock.stats.metaCursors).toBeGreaterThanOrEqual(1);
      const state = mock.dbs.get(dbName)!;
      expect(state.stores.get('tiles')!.data.size).toBeLessThanOrEqual(8);
    });
  });
});
