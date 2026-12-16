import { describe, expect, it } from 'bun:test';
import * as THREE from 'three';
import {
  IndexedDBTileCache,
  normalizeCacheKey,
  resolveTileCache,
  selectEvictionKeys,
  type TileCache,
  type TileCacheTier,
} from '../../packages/s3m-three/src/core/TileCache.js';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset.js';
import { TileSource } from '../../packages/s3m-three/src/tileset/TileSource.js';
import { BlockAtlas } from '../../packages/s3m-three/src/tileset/BlockAtlas.js';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer.js';

/** 轻量内存缓存，用于验证 TileSource / BlockAtlas / S3MViewer 端到端集成 */
function makeMemoryCache(): TileCache & { store: Map<string, ArrayBuffer>; cleared: number } {
  const store = new Map<string, ArrayBuffer>();
  let hits = 0;
  let misses = 0;
  let writes = 0;
  const cache = {
    store,
    cleared: 0,
    async get(url: string): Promise<ArrayBuffer | null> {
      const key = normalizeCacheKey(url, 'v1');
      const hit = store.get(key);
      if (hit) {
        hits++;
        return hit.slice(0);
      }
      misses++;
      return null;
    },
    put(url: string, buffer: ArrayBuffer): void {
      const key = normalizeCacheKey(url, 'v1');
      writes++;
      store.set(key, buffer.slice(0));
    },
    async clear(): Promise<void> {
      cache.cleared++;
      store.clear();
    },
    getStats() {
      return {
        enabled: true,
        backend: 'custom' as const,
        dbName: 'memory-test',
        version: 'v1',
        maxBytes: Infinity,
        hits,
        misses,
        writes,
        errors: 0,
      };
    },
  };
  return cache;
}

describe('TileCache (IndexedDB + Worker async offload)', () => {
  it('normalizeCacheKey strips dynamic auth tokens and fragments while preserving meaningful params and version', () => {
    const k1 = normalizeCacheKey('https://gis.example.com/data/Tile_0.s3mb?token=aaa&foo=1#2', 'v1');
    const k2 = normalizeCacheKey('https://gis.example.com/data/Tile_0.s3mb?foo=1&TOKEN=bbb&timestamp=999', 'v1');
    const k3 = normalizeCacheKey('https://gis.example.com/data/Tile_0.s3mb?foo=1', 'v2');
    const k4 = normalizeCacheKey('https://gis.example.com/data/0.texblock?extratiles=a;b&t=123', 'v1');
    const k5 = normalizeCacheKey('https://gis.example.com/data/0.texblock?extratiles=a;b&t=456', 'v1');

    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k4).toBe(k5);
    expect(k4).toContain('extratiles=a%3Bb');
  });

  it('resolveTileCache defaults to null when omitted or false (Invariant ①)', () => {
    expect(resolveTileCache(undefined)).toBeNull();
    expect(resolveTileCache(false)).toBeNull();

    const cache = resolveTileCache(true);
    expect(cache).toBeInstanceOf(IndexedDBTileCache);
    expect(cache!.getStats().dbName).toBe('s3m-tile-cache');
    expect(cache!.getStats().version).toBe('v1');
  });

  it('IndexedDBTileCache degrades gracefully when indexedDB is unavailable (Node/privacy mode)', async () => {
    const cache = new IndexedDBTileCache({ useWorker: false, dbName: 'test-no-idb', maxBytes: 1024 });
    // Bun/Node 环境下没有 globalThis.indexedDB，绝不抛错
    expect(await cache.get('http://localhost/a.s3mb')).toBeNull();
    expect(() => cache.put('http://localhost/a.s3mb', new ArrayBuffer(16))).not.toThrow();
    await expect(cache.clear()).resolves.toBeUndefined();
    expect(cache.getStats().backend).toBe('none');
  });

  it('TileSource.load hits TileCache on second load with zero network requests and strips dynamic tokens', async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;

    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(payload.slice(0), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    }) as any;

    try {
      const memCache = makeMemoryCache();
      let parsedSizes: number[] = [];
      const source = new TileSource(
        {
          authenticate: undefined,
          groupCache: new Map(),
          useWorker: () => false,
          vertexAttributeDescript: () => undefined,
          tileCache: () => memCache,
          classicParser: async (buf) => {
            parsedSizes.push(buf.byteLength);
            return { tile: { groupNode: { pageLods: [] }, meshes: [], textures: {} } as any };
          },
          blockParser: async () => ({ tiles: [], names: [] }),
        },
        null
      );

      // 第 1 次加载：未命中缓存 → 走网络并异步写入缓存
      await source.load('http://localhost/Tile_0.s3mb?token=first_tok');
      expect(fetchCalls).toBe(1);
      expect(parsedSizes).toEqual([8]);
      expect(memCache.getStats().writes).toBe(1);
      expect(memCache.getStats().misses).toBe(1);

      // 第 2 次加载（换了动态 token）：命中缓存 → 零网络请求
      await source.load('http://localhost/Tile_0.s3mb?token=second_tok');
      expect(fetchCalls).toBe(1);
      expect(parsedSizes).toEqual([8, 8]);
      expect(memCache.getStats().hits).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('BlockAtlas hits TileCache for .texblock fetches and avoids duplicate network requests', async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    // 构造最小非法/空 texblock 字节或 0 段合法字节（4 字节段数 = 0）
    const emptyTexblock = new Uint8Array(4).buffer;

    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(emptyTexblock.slice(0), { status: 200 });
    }) as any;

    try {
      const memCache = makeMemoryCache();
      const makeAtlas = () =>
        new BlockAtlas({
          imageCacheLimit: () => 16,
          authenticate: undefined,
          externalAtlasCache: new Map(),
          leafRequestCache: new Map(),
          atlasUpgraded: new Set(),
          atlasUpgradeSkipped: new Map(),
          tileCache: () => memCache,
        });

      const a1 = makeAtlas();
      await a1.fetchLeafFile('http://localhost/0.s3mblock', 'leaf_0');
      expect(fetchCalls).toBe(1);
      expect(memCache.getStats().writes).toBe(1);

      // 模拟页面刷新（全新 BlockAtlas 实例）再次请求同一 .texblock → 命中缓存，零网络请求
      const a2 = makeAtlas();
      await a2.fetchLeafFile('http://localhost/0.s3mblock', 'leaf_0');
      expect(fetchCalls).toBe(1);
      expect(memCache.getStats().hits).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('S3MViewer exposes transparent tileCache diagnostics and clearTileCache(), default off', async () => {
    const vDefault = new S3MViewer({ canvas: null, container: null } as never);
    expect(vDefault.getDiagnostics().tileCache).toBeNull();
    await expect(vDefault.clearTileCache()).resolves.toBeUndefined();
    vDefault.dispose();

    const memCache = makeMemoryCache();
    memCache.put('http://localhost/a.s3mb', new ArrayBuffer(32));
    const vCached = new S3MViewer({ canvas: null, container: null, tileCache: memCache } as never);
    const diag = vCached.getDiagnostics();
    expect(diag.tileCache).not.toBeNull();
    expect(diag.tileCache!.enabled).toBe(true);
    expect(diag.tileCache!.writes).toBe(1);

    await vCached.clearTileCache();
    expect(memCache.cleared).toBe(1);
    expect(memCache.store.size).toBe(0);
    vCached.dispose();
  });

  it('selectEvictionKeys protects Root tiles (tier=2) and shared atlases (tier=1) while evicting oldest leaf tiles (tier=0) first', () => {
    const entries = [
      // Root 访问最早（atime=100），但权重 tier=2 最高，绝不能先被淘汰
      { key: 'root_old', size: 100, tier: 2 as TileCacheTier, atime: 100 },
      // 共享图集（tier=1）
      { key: 'atlas_old', size: 100, tier: 1 as TileCacheTier, atime: 200 },
      // 深层叶子（tier=0），即使访问时间更新（atime=500/600），超限时也必须最先被淘汰
      { key: 'leaf_older', size: 150, tier: 0 as TileCacheTier, atime: 500 },
      { key: 'leaf_newer', size: 150, tier: 0 as TileCacheTier, atime: 600 },
    ];
    // 总字节 500 > maxBytes 350，目标裁剪到 <= 297（350 * 0.85）→ 应只删两块叶子（500 - 300 = 200 <= 297），完整保住 Root 和 Atlas
    const evicted = selectEvictionKeys(entries, 350);
    expect(evicted).toEqual(['leaf_older', 'leaf_newer']);
    expect(evicted).not.toContain('root_old');
    expect(evicted).not.toContain('atlas_old');
  });

  it('S3MTileset tags Root tiles with tier=2 and child tiles with tier=0 when writing to TileCache', async () => {
    const origFetch = globalThis.fetch;
    const writtenTiers = new Map<string, TileCacheTier>();
    const spyCache: TileCache = {
      async get() {
        return null;
      },
      put(url, _buf, tier = 0) {
        writtenTiers.set(url, tier);
      },
      async clear() {},
      getStats() {
        return {
          enabled: true,
          backend: 'custom',
          dbName: 'spy',
          version: 'v1',
          maxBytes: Infinity,
          hits: 0,
          misses: 0,
          writes: writtenTiers.size,
          errors: 0,
        };
      },
    };

    globalThis.fetch = (async () =>
      new Response(new Uint8Array([1, 2, 3, 4]).buffer, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      })) as any;

    try {
      const ts = new S3MTileset({
        configUrl: 'http://localhost/cfg.scp',
        tileCache: spyCache,
        useWorker: false,
      });
      (ts as any)._rootUrlSet.add('http://localhost/Root.s3mb');
      (ts as any)._parseClassicTile = async () => ({
        tile: { groupNode: { pageLods: [] }, meshes: [], textures: {} },
      });
      (ts as any)._source._buildTile = () => ({ group: new THREE.Group(), stats: { meshes: 0, vertices: 0, triangles: 0, memory: 0 } });

      await (ts as any)._load('http://localhost/Root.s3mb');
      await (ts as any)._load('http://localhost/Child.s3mb');

      expect(writtenTiers.get('http://localhost/Root.s3mb')).toBe(2);
      expect(writtenTiers.get('http://localhost/Child.s3mb')).toBe(0);
      ts.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
