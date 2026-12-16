import { describe, expect, it } from 'bun:test';
import * as THREE from 'three';
import { BlockAtlas } from '../../packages/s3m-three/src/tileset/BlockAtlas.js';
import { GlobalConcurrencyPool } from '../../packages/s3m-three/src/tileset/concurrency.js';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset.js';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer.js';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types.js';

function makeNode(url: string, opts: Partial<TileNode> = {}): TileNode {
  return {
    url,
    tile: {} as any,
    group: opts.group ?? new THREE.Group(),
    sphere: opts.sphere ?? { center: { x: 0, y: 0, z: 0 }, radius: 20 },
    rangeValue: opts.rangeValue ?? 100,
    rangeMode: opts.rangeMode ?? 1,
    childUrl: opts.childUrl ?? null,
    childUrls: opts.childUrls ?? [],
    parentUrl: opts.parentUrl,
    state: 'ready',
    stats: opts.stats ?? { meshes: 1, vertices: 3, triangles: 1, memory: 64 },
    ...opts,
  };
}

describe('Adversarial production resilience', () => {
  it('BlockAtlas fetchLeafFile aborts stalled half-open connections after timeout and clears _leafPending without poisoning cache', async () => {
    const externalAtlasCache = new Map<string, any>();
    const leafRequestCache = new Map<string, any>();
    const origFetch = globalThis.fetch;
    const origWarn = console.warn;
    let aborted = false;

    globalThis.fetch = ((_input: any, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const sig = init?.signal;
        if (sig) {
          sig.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }
      })) as any;
    console.warn = () => {};

    try {
      const atlas = new BlockAtlas({
        imageCacheLimit: () => 16,
        authenticate: undefined,
        externalAtlasCache,
        leafRequestCache,
        atlasUpgraded: new Set(),
        atlasUpgradeSkipped: new Map(),
        timeoutMs: 30,
      });

      await atlas.ensureLeafFetch('stuck_stem', () =>
        atlas.fetchLeafFile('http://localhost/0.s3mblock', 'stuck_stem')
      );

      expect(aborted).toBe(true);
      // 必须清理 _leafPending，不能让后续瓦片继续复用死 Promise
      expect((atlas as any)._leafPending.size).toBe(0);
      // 超时属于瞬态故障，绝不能写 null 永久毒化缓存
      expect(leafRequestCache.has('stuck_stem')).toBe(false);
      // 应进入瞬态冷却窗口
      expect((atlas as any)._leafCooldown.has('stuck_stem')).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      console.warn = origWarn;
    }
  });

  it('GlobalConcurrencyPool enforces global cap across multiple datasets, prioritizes higher-score datasets, and cleans up on dispose', async () => {
    const pool = new GlobalConcurrencyPool(3);
    expect(pool.maxConcurrent).toBe(3);
    expect(pool.active).toBe(0);

    let peakGlobalActive = 0;
    let currentGlobalActive = 0;
    const startOrder: string[] = [];
    const resolvers: Array<() => void> = [];

    const makeTileset = (id: string) => {
      const ts = new S3MTileset({
        configUrl: `http://localhost/${id}/cfg.scp`,
        maxConcurrent: 4,
        concurrencyPool: pool,
      });
      (ts as any)._load = async (url: string) => {
        currentGlobalActive++;
        if (currentGlobalActive > peakGlobalActive) peakGlobalActive = currentGlobalActive;
        startOrder.push(`${id}:${url.split('/').pop()}`);
        await new Promise<void>((r) => resolvers.push(r));
        currentGlobalActive--;
      };
      return ts;
    };

    const dsA = makeTileset('A');
    const dsB = makeTileset('B');
    const dsC = makeTileset('C');

    // A 先占满 3 个全局槽位，同时 A/B/C 各有排队任务，其中 C 优先级最高
    for (let i = 0; i < 4; i++) dsA._enqueue(`http://localhost/A/t${i}.s3mb`, undefined, 10);
    for (let i = 0; i < 3; i++) dsB._enqueue(`http://localhost/B/t${i}.s3mb`, undefined, 20);
    for (let i = 0; i < 2; i++) dsC._enqueue(`http://localhost/C/t${i}.s3mb`, undefined, 500);

    // 任意时刻全局在途数不得超过 3
    expect(currentGlobalActive).toBe(3);
    expect(pool.active).toBe(3);
    expect(peakGlobalActive).toBe(3);

    // 释放 1 个槽位：最高优先级的 C 必须抢先拿到槽位
    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(startOrder[3]).toMatch(/^C:/);
    expect(peakGlobalActive).toBeLessThanOrEqual(3);

    // dispose B 不影响其余数据集排空
    dsB.dispose();
    while (resolvers.length > 0) {
      resolvers.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(currentGlobalActive).toBe(0);
    expect(pool.active).toBe(0);
    expect(peakGlobalActive).toBeLessThanOrEqual(3);
    dsA.dispose();
    dsC.dispose();
  });

  it('Adversarial out-of-order + transient 503 + timeout storm converges cleanly with zero leaked slots or textures', async () => {
    const ts = new S3MTileset({
      configUrl: 'http://localhost/cfg.scp',
      maxConcurrent: 3,
      maxTiles: 4,
    });

    const origWarn = console.warn;
    console.warn = () => {};
    try {
      // 模拟乱序返回 + 偶发 503 失败：验证 _active 最终归零、不死锁
      let callIdx = 0;
      (ts as any)._source.load = async (url: string) => {
        const idx = callIdx++;
        const delayMs = ((idx * 7) % 5) * 4;
        await new Promise((r) => setTimeout(r, delayMs));
        if (idx % 3 === 0) {
          throw new Error('HTTP 503 Service Unavailable');
        }
        return {
          tile: {
            boundingSphere: { center: { x: idx * 10, y: 0, z: 0 }, radius: 10 },
            groupNode: { pageLods: [] },
            meshes: [],
            textures: {},
          },
          geometry: undefined,
          groupNames: [],
          baseUrl: url,
          isBlock: false,
        };
      };

      for (let i = 0; i < 9; i++) {
        ts._enqueue(`http://localhost/tile_${i}.s3mb`, undefined, 100 - i);
      }

      // 等待全部并发任务收敛
      const deadline = performance.now() + 2000;
      while (((ts as any)._active > 0 || (ts as any)._queue.length > 0) && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }

      expect((ts as any)._active).toBe(0);
      expect((ts as any)._queue.length).toBe(0);
      expect(ts.pending.size).toBe(0);
      // 成功的瓦片进入 nodes，失败的进入 _retryAt（非永久错误）
      expect(ts.nodes.size).toBeGreaterThan(0);
      expect((ts as any)._retryAt.size).toBeGreaterThan(0);

      // 验证纹理引用计数在预算淘汰后归零并释放，无泄漏
      let disposedTextures = 0;
      const texA = { dispose: () => { disposedTextures++; } } as any;
      ts.textureCache.set('tex_a', texA);
      const firstNode = [...ts.nodes.values()][0]!;
      ts.registerTileTextures(firstNode.url, ['tex_a']);
      (ts as any)._evictTileNode(firstNode);
      expect(disposedTextures).toBe(1);
      expect(ts.textureCache.has('tex_a')).toBe(false);
    } finally {
      console.warn = origWarn;
      ts.dispose();
    }
  });

  it('S3MViewer.getDiagnostics() reports per-dataset counters and global concurrency state accurately, with default maxGlobalConcurrent=Infinity', () => {
    const v = new S3MViewer({ canvas: null, container: null } as never);
    // 不变式 ①：默认不限制全局并发
    expect(v.maxGlobalConcurrent).toBe(Infinity);

    v.setMaxGlobalConcurrent(6);
    expect(v.maxGlobalConcurrent).toBe(6);

    // 边界归一：0 / 负数 / NaN 归一为 Infinity（不限制）
    v.setMaxGlobalConcurrent(0);
    expect(v.maxGlobalConcurrent).toBe(Infinity);
    v.setMaxGlobalConcurrent(-5);
    expect(v.maxGlobalConcurrent).toBe(Infinity);
    v.setMaxGlobalConcurrent(NaN);
    expect(v.maxGlobalConcurrent).toBe(Infinity);
    v.setMaxGlobalConcurrent(8);
    expect(v.maxGlobalConcurrent).toBe(8);

    // 挂载一个真实 tileset 检验诊断快照字段
    const ts = new S3MTileset({ configUrl: 'http://localhost/cfg.scp', maxTiles: 12 });
    const n1 = makeNode('http://localhost/R.s3mb');
    ts.nodes.set(n1.url, n1);
    ts.primaryNodes.add(n1.url);
    (ts as any)._queue.push('http://localhost/C1.s3mb');
    (ts as any)._queueSet.add('http://localhost/C1.s3mb');
    (ts as any)._timedOutCount = 2;
    (ts as any)._prunedStaleCount = 5;
    (ts as any)._hardCapBlockedCount = 1;

    (v as any)._datasetManager.datasets.set('buildings', {
      id: 'buildings',
      name: '建筑白模',
      root: new THREE.Group(),
      options: { id: 'buildings', configUrl: 'http://localhost/cfg.scp' },
      visible: true,
      error: null,
      tileset: ts,
    });

    const diag = v.getDiagnostics();
    expect(diag.maxGlobalConcurrent).toBe(8);
    expect(diag.globalActive).toBe(0);
    expect(diag.datasets).toHaveLength(1);
    const d = diag.datasets[0]!;
    expect(d.id).toBe('buildings');
    expect(d.nodes).toBe(1);
    expect(d.primary).toBe(1);
    expect(d.queued).toBe(1);
    expect(d.timedOut).toBe(2);
    expect(d.prunedStale).toBe(5);
    expect(d.hardCapBlocked).toBe(1);
    expect(d.maxTiles).toBe(12);
    expect(d.error).toBeNull();

    v.dispose();
  });
});
