/**
 * 单元测试：P0 + P1 稳定性与资源控制特性
 *
 * 覆盖：
 * 1. tileTimeoutMs（默认 15000ms、边界归一、透传 S3MTileset + BlockAtlas、运行时 setTileTimeoutMs）；
 * 2. Draco vendor 清理 node:fs（消除下游 Vite externalized 警告）；
 * 3. 跨 S3MViewer / S3MLayer 共享 ConcurrencyPool 注入与隔离销毁；
 * 4. 隐藏态显存回收 evictHidden() / trimMemory() 及二次显示自动重载根瓦片。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer.js';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset.js';
import { GlobalConcurrencyPool } from '../../packages/s3m-three/src/tileset/concurrency.js';
import { S3MLayer } from '../../packages/s3m-maplibre/src/S3MLayer.js';

describe('P0-2: tileTimeoutMs 单瓦片超时配置', () => {
  test('默认值为 15000ms，非法边界值归一为 15000ms（不变式①）', () => {
    const tsDefault = new S3MTileset({ configUrl: 'http://localhost/cfg.scp' });
    expect(tsDefault.tileTimeoutMs).toBe(15_000);
    tsDefault.dispose();

    for (const bad of [0, -100, NaN, Infinity]) {
      const ts = new S3MTileset({ configUrl: 'http://localhost/cfg.scp', tileTimeoutMs: bad });
      expect(ts.tileTimeoutMs).toBe(15_000);
      ts.dispose();
    }

    const viewer = new S3MViewer();
    expect(viewer.tileTimeoutMs).toBe(15_000);
    viewer.setTileTimeoutMs(0);
    expect(viewer.tileTimeoutMs).toBe(15_000);
    viewer.setTileTimeoutMs(6500);
    expect(viewer.tileTimeoutMs).toBe(6500);
    viewer.dispose();
  });

  test('自定义 tileTimeoutMs 同时生效于 S3MTileset 瓦片下载与 BlockAtlas .texblock 下载', async () => {
    const origFetch = globalThis.fetch;
    let tileAborted = false;
    let texblockAborted = false;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          if (url.includes('.texblock')) texblockAborted = true;
          else tileAborted = true;
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    }) as unknown as typeof fetch;

    try {
      const ts = new S3MTileset({
        configUrl: 'http://localhost/cfg.scp',
        tileTimeoutMs: 40,
        maxRetries: 0,
        useWorker: false,
        onError: () => {},
      });
      expect(ts.tileTimeoutMs).toBe(40);

      const t0 = performance.now();
      await (ts as any)._load('http://localhost/hang.s3mb');
      const elapsedTile = performance.now() - t0;
      expect(tileAborted).toBe(true);
      expect(elapsedTile).toBeLessThan(1500);
      expect(ts._getDiagnostics().timedOut).toBe(1);

      // BlockAtlas 同样使用 40ms 超时
      const t1 = performance.now();
      await (ts as any)._atlas.fetchLeafFile('http://localhost/0.s3mblock', 'leaf_hang');
      const elapsedTex = performance.now() - t1;
      expect(texblockAborted).toBe(true);
      expect(elapsedTex).toBeLessThan(1500);

      // 运行时调整立即反映给 BlockAtlas
      ts.setTileTimeoutMs(7000);
      expect(ts.tileTimeoutMs).toBe(7000);
      expect((ts as any)._atlas.host.timeoutMs).toBe(7000);

      ts.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('S3MLayer 转发 tileTimeoutMs getter 与 setTileTimeoutMs 方法', () => {
    const layer = new S3MLayer({ id: 'test-timeout', tileTimeoutMs: 6000 });
    expect(layer.tileTimeoutMs).toBe(6000);
    layer.setTileTimeoutMs(8000);
    expect(layer.tileTimeoutMs).toBe(8000);
  });
});

describe('P0-3: Draco vendor 移除 node:fs 消除下游 Vite 警告', () => {
  test('draco_decoder.module.js 不包含 node:fs 引用', () => {
    const dracoPath = join(process.cwd(), 'packages/s3m-three/src/vendor/draco_decoder.module.js');
    const code = readFileSync(dracoPath, 'utf8');
    expect(code).not.toContain('node:fs');
    expect(code).not.toContain('require("fs")');
    expect(code).not.toContain("require('fs')");
  });
});

describe('P1-1: 跨 S3MViewer / S3MLayer 共享 ConcurrencyPool', () => {
  test('不传 concurrencyPool 时各实例独立且默认 Infinity（不变式①）', () => {
    const v1 = new S3MViewer();
    const v2 = new S3MViewer();
    expect(v1.maxGlobalConcurrent).toBe(Infinity);
    expect(v2.maxGlobalConcurrent).toBe(Infinity);
    v1.setMaxGlobalConcurrent(4);
    expect(v2.maxGlobalConcurrent).toBe(Infinity);
    v1.dispose();
    v2.dispose();
  });

  test('两个 S3MViewer 共享同一个 GlobalConcurrencyPool 时严格共用并发额度，且单方 dispose 不破坏对方', async () => {
    const sharedPool = new GlobalConcurrencyPool(2);
    const v1 = new S3MViewer({ concurrencyPool: sharedPool });
    const v2 = new S3MViewer({ concurrencyPool: sharedPool });

    // 未传 maxGlobalConcurrent 时不得覆盖外部池已有上限
    expect(v1.maxGlobalConcurrent).toBe(2);
    expect(v2.maxGlobalConcurrent).toBe(2);
    expect(v1.getDiagnostics().maxGlobalConcurrent).toBe(2);

    let inflight = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    const origFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('.scp')) {
        return new Response(JSON.stringify({ rootTiles: [{ url: 'r0.s3mb' }] }), { status: 200 });
      }
      inflight++;
      peak = Math.max(peak, inflight);
      await new Promise<void>((r) => resolvers.push(r));
      inflight--;
      return new Response(new Uint8Array([1, 2, 3, 4]).buffer, { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const ts1 = new S3MTileset({
        configUrl: 'http://localhost/a/cfg.scp',
        concurrencyPool: (v1 as any)._datasetManager.concurrencyPool,
        maxConcurrent: 4,
        useWorker: false,
      });
      const ts2 = new S3MTileset({
        configUrl: 'http://localhost/b/cfg.scp',
        concurrencyPool: (v2 as any)._datasetManager.concurrencyPool,
        maxConcurrent: 4,
        useWorker: false,
      });
      for (const ts of [ts1, ts2]) {
        (ts as any)._parseClassicTile = async () => ({
          tile: { groupNode: { pageLods: [] }, meshes: [], textures: {} },
        });
        (ts as any)._source._buildTile = () => ({
          group: new THREE.Group(),
          stats: { meshes: 0, vertices: 0, triangles: 0, memory: 0 },
        });
      }

      // 两个实例同时派发 4 块瓦片（总计 4 个并发需求），但共享池上限为 2
      (ts1 as any)._enqueue('http://localhost/a/t1.s3mb');
      (ts1 as any)._enqueue('http://localhost/a/t2.s3mb');
      (ts2 as any)._enqueue('http://localhost/b/t1.s3mb');
      (ts2 as any)._enqueue('http://localhost/b/t2.s3mb');

      await new Promise((r) => setTimeout(r, 20));
      expect(peak).toBe(2);
      expect(sharedPool.active).toBe(2);
      expect(v1.getDiagnostics().globalActive).toBe(2);
      expect(v2.getDiagnostics().globalActive).toBe(2);

      // 销毁 v1（与 ts1），放行在途后，ts2 必须继续把剩余瓦片跑完
      ts1.dispose();
      v1.dispose();
      while (resolvers.length > 0 || sharedPool.active > 0) {
        const next = resolvers.shift();
        if (next) next();
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(ts2.nodes.size).toBe(2);
      expect(sharedPool.active).toBe(0);

      ts2.dispose();
      v2.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('P1-2: 隐藏态显存回收 evictHidden() / trimMemory()', () => {
  function attachFakeDataset(
    viewer: S3MViewer,
    id: string,
    visible: boolean
  ): { tileset: S3MTileset; rootGroup: THREE.Group; texDisposed: { count: number } } {
    const texDisposed = { count: 0 };
    const rootGroup = new THREE.Group();
    const tileset = new S3MTileset({
      configUrl: `http://localhost/${id}/cfg.scp`,
      useWorker: false,
      onTileRemoved: (node) => {
        if (node.group.parent) node.group.parent.remove(node.group);
      },
    });
    const rootUrl = `http://localhost/${id}/root.s3mb`;
    const childUrl = `http://localhost/${id}/child.s3mb`;
    tileset.rootUrls.push(rootUrl);
    (tileset as any)._rootUrlSet.add(rootUrl);
    (tileset as any)._parentOf.set(childUrl, rootUrl);

    const makeNode = (url: string, childUrls: string[]) => {
      const g = new THREE.Group();
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
      const mat = new THREE.MeshBasicMaterial();
      const mesh = new THREE.Mesh(geom, mat);
      g.add(mesh);
      rootGroup.add(g);
      return {
        url,
        tile: { groupNode: { pageLods: [] }, geoPackage: {}, textures: {}, materials: { materials: [] } } as any,
        group: g,
        sphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
        rangeValue: 16,
        rangeMode: 1,
        childUrl: childUrls[0] ?? null,
        childUrls,
        declaredChildUrls: [...childUrls],
        parentUrl: url === childUrl ? rootUrl : undefined,
        state: 'ready' as const,
        stats: { meshes: 1, vertices: 3, triangles: 1, memory: 1024 },
      };
    };

    const rootNode = makeNode(rootUrl, [childUrl]);
    const childNode = makeNode(childUrl, []);
    tileset.nodes.set(rootUrl, rootNode);
    tileset.nodes.set(childUrl, childNode);
    tileset.primaryNodes.add(childUrl);

    const fakeTex: any = {
      dispose() {
        texDisposed.count++;
      },
    };
    tileset.textureCache.set(`${id}_tex`, fakeTex);
    tileset.registerTileTextures(childUrl, [`${id}_tex`]);
    tileset.externalAtlasCache.set('ext1', null);
    tileset.leafRequestCache.set('leaf1', null);

    (viewer as any)._datasetManager.datasets.set(id, {
      id,
      name: id,
      options: { id, configUrl: `http://localhost/${id}/cfg.scp`, visible },
      root: rootGroup,
      tileset,
      anchor: null,
      baseAlignOffset: 0,
      userOffset: 0,
      heightOffset: 0,
      offset: [0, 0, 0],
      visible,
      error: null,
    });
    rootGroup.visible = visible;
    return { tileset, rootGroup, texDisposed };
  }

  test('evictHidden() 默认彻底回收隐藏数据集全部瓦片与缓存，不动可见数据集，且二次显示可重新拉回根瓦片', () => {
    const viewer = new S3MViewer();
    const hidden = attachFakeDataset(viewer, 'ds-hidden', false);
    const visible = attachFakeDataset(viewer, 'ds-visible', true);

    const evicted = viewer.evictHidden();
    expect(evicted).toBe(2);
    expect(hidden.tileset.nodes.size).toBe(0);
    expect(hidden.tileset.externalAtlasCache.size).toBe(0);
    expect(hidden.tileset.leafRequestCache.size).toBe(0);
    expect(hidden.texDisposed.count).toBe(1);
    // 根瓦片已自动回池，再次显示后第一帧 update() 即可重新入队加载
    expect(hidden.tileset._getDiagnostics().rootCandidates).toBe(1);

    // 可见数据集完好无损
    expect(visible.tileset.nodes.size).toBe(2);
    expect(visible.texDisposed.count).toBe(0);

    viewer.dispose();
  });

  test('evictHidden({ keepRoots: true }) 保留根瓦片轮廓并释放全部子瓦片与外部图集缓存', () => {
    const viewer = new S3MViewer();
    const hidden = attachFakeDataset(viewer, 'ds-hidden', false);

    const evicted = viewer.evictHidden({ keepRoots: true });
    expect(evicted).toBe(1);
    expect(hidden.tileset.nodes.size).toBe(1);
    expect(hidden.tileset.nodes.has('http://localhost/ds-hidden/root.s3mb')).toBe(true);
    expect(hidden.tileset.nodes.has('http://localhost/ds-hidden/child.s3mb')).toBe(false);
    expect(hidden.tileset.nodes.get('http://localhost/ds-hidden/root.s3mb')!.group.visible).toBe(true);
    expect(hidden.texDisposed.count).toBe(1);

    viewer.dispose();
  });

  test('trimMemory({ datasetId }) 定向回收指定数据集，S3MLayer 正确转发', () => {
    const layer = new S3MLayer({ id: 'layer-trim' });
    const ds = attachFakeDataset(layer.viewer, 'target', true);

    expect(layer.trimMemory({ datasetId: 'target' })).toBe(2);
    expect(ds.tileset.nodes.size).toBe(0);
    layer.viewer.dispose();
  });
});
