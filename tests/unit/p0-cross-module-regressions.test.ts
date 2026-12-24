/**
 * 回归测试：系统性排查确认的 9 项 P0 缺陷（含跨模块 A → B 组合与单模块核心缺陷）
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';

import { packAtlases } from '../../packages/s3m-three/src/core/AtlasPack';
import { rebuildBlockTextureState, type S3MBlockTile } from '../../packages/s3m-three/src/core/S3MBlockParser';
import { TextureCompress, PixelFormat } from '../../packages/s3m-three/src/core/TextureFormat';
import { easing } from '../../packages/s3m-three/src/anim/easing';
import { MeshBVH } from '../../packages/s3m-three/src/render/MeshBVH';
import { OverlayLayer, type OverlayAnchorLike, type OverlayHost } from '../../packages/s3m-three/src/render/overlay/OverlayLayer';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer';
import { TileSource } from '../../packages/s3m-three/src/tileset/TileSource';
import { TileBudget } from '../../packages/s3m-three/src/tileset/TileBudget';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import { WorkerDeadError } from '../../packages/s3m-three/src/worker/S3MWorkerClient';
import type { TileCache } from '../../packages/s3m-three/src/core/TileCache';
import type { ParsedTile } from '../../packages/s3m-three/src/core/types';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types';

function makeMinimalTile(texCode = 'tex0', width = 4, height = 4, texmod?: number[]): ParsedTile {
  const rgba = new Uint8Array(width * height * 4);
  rgba.fill(200);
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const uvs = new Float32Array([0, 0, 1, 0, 0, 1]);
  return {
    version: 2,
    compressedType: 0,
    options: 0,
    groupNode: {
      pageLods: [
        {
          rangeMode: 1,
          rangeValue: 100,
          boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
          geodes: [
            {
              matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
              skeletonNames: ['skel0'],
            },
          ],
        },
      ],
    },
    geoPackage: {
      skel0: {
        vertexPackage: {
          verticesCount: 3,
          vertexAttributes: [
            {
              semantic: 'position',
              components: 3,
              type: 'f32',
              data: new Uint8Array(positions.buffer),
            },
            {
              semantic: 'texCoord0',
              components: 2,
              type: 'f32',
              data: new Uint8Array(uvs.buffer),
            },
          ],
        },
        indexPackages: [
          {
            indexCount: 3,
            indexType: 0,
            operationType: 4,
            passNames: ['mat0'],
            indices: new Uint16Array([0, 1, 2]),
          },
        ],
      },
    },
    textures: {
      [texCode]: {
        id: texCode,
        width,
        height,
        pixelFormat: PixelFormat.RGBA,
        compressType: 0,
        data: rgba,
      },
    },
    materials: {
      materials: [
        {
          material: {
            id: 'mat0',
            name: 'mat0',
            diffuse: { r: 1, g: 1, b: 1, a: 1 },
            textureunitstates: [
              {
                textureunitstate: {
                  id: texCode,
                  ...(texmod ? { texmodmatrix: texmod } : {}),
                },
              },
            ],
          },
        },
      ],
    },
    bytesRead: 0,
    bytesTotal: 0,
  } as unknown as ParsedTile;
}

describe('P0-1 & P0-2: TileSource × RAM TileCache × Worker Transferable', () => {
  test('P0-1: 自定义内存型 TileCache 存入与二次命中缓冲不被 Worker transfer detach', async () => {
    const store = new Map<string, ArrayBuffer>();
    const ramCache: TileCache = {
      async get(key) {
        return store.get(key) ?? null;
      },
      put(key, buf) {
        store.set(key, buf);
      },
      async clear() {
        store.clear();
      },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      const ab = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
      return new Response(ab, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }) as unknown as typeof fetch;

    try {
      const transferredLengths: number[] = [];
      const fakeWorker = {
        verified: true,
        async parseTile(buf: ArrayBuffer, _a: boolean, _b: boolean, _desc: unknown, transfer?: boolean) {
          transferredLengths.push(buf.byteLength);
          if (transfer) {
            // 模拟 postMessage(..., [buf]) 同步 detach ArrayBuffer
            structuredClone(buf, { transfer: [buf] });
          }
          return { tile: makeMinimalTile() };
        },
      };

      const source = new TileSource({
        groupCache: new Map(),
        useWorker: () => true,
        vertexAttributeDescript: () => undefined,
        tileCache: () => ramCache,
        classicParser: (b) => source.parseClassicTile(b),
        blockParser: (b) => source.parseBlockGroups(b),
      });
      (source as unknown as { _workerClient: unknown })._workerClient = fakeWorker;

      // 首次 fetch + put(ramCache) + Worker transfer
      await source.load('https://example.com/tileA.s3mb');
      expect(store.get('https://example.com/tileA.s3mb')?.byteLength).toBe(8);

      // 二次命中 ramCache.get() + Worker 解析：缓存里的 buffer 不应被 detach
      await source.load('https://example.com/tileA.s3mb');
      expect(store.get('https://example.com/tileA.s3mb')?.byteLength).toBe(8);
      expect(transferredLengths).toEqual([8, 8]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('P0-2: Worker verified 且零拷贝 transfer 后崩溃，主线程自动重取源并成功解析', async () => {
    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCount++;
      const ab = new Uint8Array([9, 8, 7, 6]).buffer;
      return new Response(ab, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }) as unknown as typeof fetch;

    try {
      const seenFallbackBytes: number[] = [];
      const fakeWorker = {
        verified: true,
        async parseTile(buf: ArrayBuffer, _a: boolean, _b: boolean, _desc: unknown, transfer?: boolean) {
          if (transfer) structuredClone(buf, { transfer: [buf] });
          throw new WorkerDeadError('worker crashed mid-parse');
        },
      };

      const source = new TileSource({
        groupCache: new Map(),
        useWorker: () => true,
        vertexAttributeDescript: () => undefined,
        classicParser: async (b) => {
          // 如果直接走 source.parseClassicTile 且 worker 已死，会在主线程拿到完整字节
          const w = (source as unknown as { _workerClient: unknown })._workerClient;
          if (w) return source.parseClassicTile(b);
          seenFallbackBytes.push(b.byteLength);
          if (b.byteLength === 0) throw new Error('detached 0-byte buffer');
          return { tile: makeMinimalTile() };
        },
        blockParser: (b) => source.parseBlockGroups(b),
      });
      (source as unknown as { _workerClient: unknown })._workerClient = fakeWorker;

      const res = await source.load('https://example.com/crash.s3mb');
      expect(res.tile).toBeDefined();
      expect(fetchCount).toBe(2);
      expect(seenFallbackBytes).toEqual([4]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('P0-3: GeometryBuilder 异步切片 × TileBudget 纹理引用计数竞态与高分替换泄漏', () => {
  test('异步切片 breathe 间隙旧瓦片淘汰，不误 dispose 正在构建瓦片所用的共享纹理', async () => {
    const textureCache = new Map<string, THREE.Texture>();
    const nodes = new Map<string, TileNode>();
    const budget = new TileBudget({
      nodes,
      parentOf: new Map(),
      rootOf: new Map(),
      textureCache,
      primaryNodes: new Set(),
      fallbackNodes: new Set(),
      stats: { tiles: 0, meshes: 0, vertices: 0, triangles: 0, loading: 0, failed: 0, ready: 0, required: 0 },
      maxTiles: 10,
      maxTriangles: Infinity,
      maxMemory: Infinity,
      onTileRemoved: () => {},
    });

    // 瓦片 A 构建并注册
    const tileA = makeMinimalTile('sharedTex', 4, 4);
    const resA = await buildTileObjects(tileA, { textureCache });
    const texA = textureCache.get('sharedTex')!;
    let disposeCount = 0;
    const origDispose = texA.dispose.bind(texA);
    texA.dispose = () => {
      disposeCount++;
      origDispose();
    };
    const nodeA = { url: 'tileA', group: resA.group, tile: tileA, state: 'ready', sphere: null, rangeValue: 0, rangeMode: 1, childUrl: null, childUrls: [], stats: { meshes: 1, vertices: 3, triangles: 1, memory: 100 } } as unknown as TileNode;
    nodes.set('tileA', nodeA);
    budget.registerTileTextures('tileA', resA.textureKeys, resA.textures);

    // 瓦片 B 开始构建，但在 breathe() 间隙瓦片 A 被预算淘汰
    const tileB = makeMinimalTile('sharedTex', 4, 4);
    let evicted = false;
    const resB = await buildTileObjects(tileB, {
      textureCache,
      pinTexture: (t) => budget.pinTexture(t),
      unpinTexture: (t) => budget.unpinTexture(t),
      onTextureReplaced: (k, prev) => budget.onTextureReplaced(k, prev),
      slicer: {
        breathe: async () => {
          if (!evicted) {
            evicted = true;
            budget.evictTileNode(nodeA);
          }
        },
      } as unknown as { breathe: () => Promise<void> },
    });

    // 瓦片 B 仍在构建并引用 texA，淘汰 A 时绝不能 dispose texA
    expect(disposeCount).toBe(0);

    const nodeB = { url: 'tileB', group: resB.group, tile: tileB, state: 'ready', sphere: null, rangeValue: 0, rangeMode: 1, childUrl: null, childUrls: [], stats: { meshes: 1, vertices: 3, triangles: 1, memory: 100 } } as unknown as TileNode;
    nodes.set('tileB', nodeB);
    budget.registerTileTextures('tileB', resB.textureKeys, resB.textures);
    for (const t of resB.textures ?? []) budget.unpinTexture(t);
    expect(disposeCount).toBe(0);

    // 瓦片 B 也淘汰后，texA 引用归零并被正确释放
    budget.evictTileNode(nodeB);
    expect(disposeCount).toBe(1);
  });

  test('高分图集替换同 key 纹理时，旧低分纹理在旧瓦片淘汰后释放、不泄漏，且不误释放新高分纹理', async () => {
    const textureCache = new Map<string, THREE.Texture>();
    const nodes = new Map<string, TileNode>();
    const budget = new TileBudget({
      nodes,
      parentOf: new Map(),
      rootOf: new Map(),
      textureCache,
      primaryNodes: new Set(),
      fallbackNodes: new Set(),
      stats: { tiles: 0, meshes: 0, vertices: 0, triangles: 0, loading: 0, failed: 0, ready: 0, required: 0 },
      maxTiles: 10,
      maxTriangles: Infinity,
      maxMemory: Infinity,
      onTileRemoved: () => {},
    });

    const tileLo = makeMinimalTile('atlas1', 4, 4);
    const resLo = await buildTileObjects(tileLo, {
      textureCache,
      pinTexture: (t) => budget.pinTexture(t),
      unpinTexture: (t) => budget.unpinTexture(t),
      onTextureReplaced: (k, prev) => budget.onTextureReplaced(k, prev),
    });
    const texLo = textureCache.get('atlas1')!;
    let loDisposed = 0;
    texLo.dispose = () => { loDisposed++; };

    const nodeLo = { url: 'lo', group: resLo.group, tile: tileLo, state: 'ready', sphere: null, rangeValue: 0, rangeMode: 1, childUrl: null, childUrls: [], stats: { meshes: 1, vertices: 3, triangles: 1, memory: 100 } } as unknown as TileNode;
    nodes.set('lo', nodeLo);
    budget.registerTileTextures('lo', resLo.textureKeys, resLo.textures);
    for (const t of resLo.textures ?? []) budget.unpinTexture(t);

    // 高分瓦片替换同 key 纹理（8x8 > 4x4）
    const tileHi = makeMinimalTile('atlas1', 8, 8);
    const resHi = await buildTileObjects(tileHi, {
      textureCache,
      pinTexture: (t) => budget.pinTexture(t),
      unpinTexture: (t) => budget.unpinTexture(t),
      onTextureReplaced: (k, prev) => budget.onTextureReplaced(k, prev),
    });
    const texHi = textureCache.get('atlas1')!;
    expect(texHi).not.toBe(texLo);
    let hiDisposed = 0;
    texHi.dispose = () => { hiDisposed++; };

    const nodeHi = { url: 'hi', group: resHi.group, tile: tileHi, state: 'ready', sphere: null, rangeValue: 0, rangeMode: 1, childUrl: null, childUrls: [], stats: { meshes: 1, vertices: 3, triangles: 1, memory: 100 } } as unknown as TileNode;
    nodes.set('hi', nodeHi);
    budget.registerTileTextures('hi', resHi.textureKeys, resHi.textures);
    for (const t of resHi.textures ?? []) budget.unpinTexture(t);

    // 此时 nodeLo 仍存活，texLo 不能被提前释放
    expect(loDisposed).toBe(0);
    expect(hiDisposed).toBe(0);

    // 淘汰 nodeLo：texLo 必须被释放（不能永久泄漏），且 texHi 不受影响
    budget.evictTileNode(nodeLo);
    expect(loDisposed).toBe(1);
    expect(hiDisposed).toBe(0);
    expect(textureCache.get('atlas1')).toBe(texHi);
  });
});

describe('P0-4: ownedClones 纹理 × StyleController.rebuildStyledMaterials()', () => {
  test('切换 materialQuality 不销毁新材质正在引用的克隆纹理，且新材质销毁时正确释放', async () => {
    const texmod = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 0.25, 0.5, 0, 1];
    const tile = makeMinimalTile('texMod', 4, 4, texmod);
    const { group } = await buildTileObjects(tile);

    let mesh: THREE.Mesh | null = null;
    group.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) mesh = o as THREE.Mesh;
    });
    expect(mesh).not.toBeNull();
    const oldMat = mesh!.material as THREE.MeshStandardMaterial;
    const clonedMap = oldMat.map!;
    expect(clonedMap).toBeDefined();

    let cloneDisposed = 0;
    const origDispose = clonedMap.dispose.bind(clonedMap);
    clonedMap.dispose = () => {
      cloneDisposed++;
      origDispose();
    };

    const viewer = new S3MViewer();
    const picks = (viewer as unknown as { _picks: { pickables: Map<number, unknown> } })._picks;
    picks.pickables.set(1, { datasetId: 'ds1', mesh: mesh!, tile, skeletonName: 'skel0' });

    // 运行时切换材质档位：oldMat 被 dispose，但 fresh.map 复用了 clonedMap，绝不能销毁 clonedMap
    viewer.setMaterialQuality('lambert');
    const freshMat = mesh!.material as THREE.MeshLambertMaterial;
    expect(freshMat).not.toBe(oldMat);
    expect(freshMat.map).toBe(clonedMap);
    expect(cloneDisposed).toBe(0);

    // 最终释放新材质时，clonedMap 必须被回收（零泄漏）
    freshMat.dispose();
    expect(cloneDisposed).toBe(1);
  });
});

describe('P0-5: OverlayLayer 重锚点后 refresh() 不应双倍叠加锚点位移', () => {
  test('重锚后调用 handle.refresh() 保持正确世界位置，不偏移 2 倍距离', () => {
    const scene = new THREE.Scene();
    const anchor: OverlayAnchorLike = { x: 0, y: 0, z: 0, altitude: 0, meterInMercator: 1 };
    const host: OverlayHost = {
      get scene() { return scene; },
      getAnchor: () => anchor,
      lngLatToPoint: (p) => [
        (p.lng * 1000 - anchor.x) / (anchor.meterInMercatorEast ?? anchor.meterInMercator),
        -((p.lat * 1000 - anchor.y) / (anchor.meterInMercatorNorth ?? anchor.meterInMercator)),
        (p.altitude ?? 0) - (anchor.altitude ?? 0),
      ],
      requestRepaint: () => {},
    };

    const layer = new OverlayLayer(host);
    const obj = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    const h = layer.add({ object: obj, anchor: [0, 0, 0], scale: 1 });
    layer.tick(0);

    // 锚点右移 100m → 覆盖物世界坐标应为 -100
    anchor.x = 100;
    layer.tick(16);
    const afterReanchor = obj.getWorldPosition(new THREE.Vector3());
    expect(afterReanchor.x).toBeCloseTo(-100, 6);

    // 重锚后调用 refresh()（如调整缩放/旋转）：世界坐标仍应保持 -100，而非 -200
    h.refresh();
    const afterRefresh = obj.getWorldPosition(new THREE.Vector3());
    expect(afterRefresh.x).toBeCloseTo(-100, 6);
  });
});

describe('P0-6: S3MTileset 根瓦片遭遇瞬时网络失败后应能退避重试而非永久丢失', () => {
  test('懒根模式下非首块根瓦片首次 503 退避后，update() 重新拉取并成功落地', async () => {
    let r2Calls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (u.endsWith('config.scp')) {
        const cfg = {
          asset: 'SuperMap',
          position: { x: 116.4, y: 39.9, z: 0 },
          rootTiles: [
            { url: 'r1.s3mb', boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 } },
            { url: 'r2.s3mb', boundingSphere: { center: { x: 50, y: 0, z: 0 }, radius: 10 } },
          ],
        };
        return new Response(JSON.stringify(cfg), { status: 200 });
      }
      if (u.endsWith('r2.s3mb')) {
        r2Calls++;
        if (r2Calls === 1) return new Response('Service Unavailable', { status: 503 });
      }
      return new Response(new Uint8Array([1, 2, 3, 4]).buffer, { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const ts = new S3MTileset({
        configUrl: 'https://example.com/ds/config.scp',
        useWorker: false,
        lazyRoots: true,
        buildTile: async () => ({
          group: new THREE.Group(),
          stats: { meshes: 1, vertices: 3, triangles: 1, textures: 0, skipped: [] },
          textureKeys: [],
        }),
      });
      (ts as unknown as { _parseClassicTile: () => Promise<{ tile: ParsedTile }> })._parseClassicTile = async () => ({
        tile: makeMinimalTile(),
      });

      await ts.init();
      // r1 已加载，r2 仍在 _rootCandidates
      expect(ts.nodes.has('https://example.com/ds/r1.s3mb')).toBe(true);
      expect(ts.nodes.has('https://example.com/ds/r2.s3mb')).toBe(false);

      // 第 1 次 update：触发 r2 入队并首次请求返回 503（进入 _retryAt 退避）
      ts.update([0, 0, 100], Math.PI / 4, 800, () => true);
      await new Promise((r) => setTimeout(r, 30));
      expect(r2Calls).toBe(1);
      expect(ts.nodes.has('https://example.com/ds/r2.s3mb')).toBe(false);

      // 快进退避时间戳，模拟退避期满
      const retryAt = (ts as unknown as { _retryAt: Map<string, number> })._retryAt;
      for (const k of retryAt.keys()) retryAt.set(k, performance.now() - 10);

      // 第 2 次 update：r2 必须被重新拉取，而不是直接被删掉永久空洞
      ts.update([0, 0, 100], Math.PI / 4, 800, () => true);
      await new Promise((r) => setTimeout(r, 30));
      expect(r2Calls).toBe(2);
      expect(ts.nodes.has('https://example.com/ds/r2.s3mb')).toBe(true);
      ts.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('P0-7: AtlasPack DXT1 块直拼在 compressType === 0 时不误标为 RGBA8', () => {
  test('多张 DXT1 (compressType=0, pixelFormat=17) 拼图保留压缩标记，不被 S3MBlockParser 改写为 RGBA8', () => {
    const dxt1Block = new Uint8Array(8);
    dxt1Block.fill(0xaa);
    const tp = {
      a: { id: 'a', width: 4, height: 4, compressType: 0, pixelFormat: PixelFormat.DXT1, data: new Uint8Array(dxt1Block), subTexInfos: [] },
      b: { id: 'b', width: 4, height: 4, compressType: 0, pixelFormat: PixelFormat.DXT1, data: new Uint8Array(dxt1Block), subTexInfos: [] },
    };

    const packed = packAtlases(tp);
    expect(packed).not.toBeNull();
    expect(packed!.compressType).toBe(TextureCompress.DXT1_RGBA);
    expect(packed!.pixelFormat).toBe(PixelFormat.DXT1);

    const tile = {
      texturePackage: tp,
      textures: {},
      atlasRects: {},
      geoPackage: {},
      materials: { materials: [] },
    } as unknown as S3MBlockTile;
    rebuildBlockTextureState(tile);

    expect(tp.a.pixelFormat).toBe(PixelFormat.DXT1);
    expect(tp.a.compressType).toBe(TextureCompress.DXT1_RGBA);
    expect(tp.a.flipY).toBe(true);
  });
});

describe('P0-8: MeshBVH 轴对齐射线擦过 AABB 上界不漏检', () => {
  test('垂直向下射线 (dx=0, dy=0, dz=-1) 擦过 AABB maxX/maxY 边界时正确命中三角形', () => {
    const pos = new Float32Array([0, 0, 0, 10, 0, 0, 10, 10, 0]);
    const bvh = new MeshBVH(pos, 3, null, 1);

    // 射线起点 ox = 10（精确落在 AABB 的 maxX 边界上），垂直向下射向 z = 0
    const hit = bvh.raycastFirst(10, 5, 20, 0, 0, -1, 100, THREE.DoubleSide);
    expect(hit).not.toBeNull();
    expect(hit!.distance).toBeCloseTo(20, 5);
    expect(hit!.z).toBeCloseTo(0, 5);
  });
});

describe('P0-9: easing("easeInOutBounce") 公式正确（两端弹跳，非中点弹跳）', () => {
  test('easeInOutBounce 与标准 easeOutBounce 对称组合一致', () => {
    const out = easing('easeOutBounce');
    const inOut = easing('easeInOutBounce');
    for (const t of [0, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 1]) {
      const expected = t < 0.5 ? (1 - out(1 - 2 * t)) / 2 : (1 + out(2 * t - 1)) / 2;
      expect(inOut(t)).toBeCloseTo(expected, 10);
    }
  });
});
