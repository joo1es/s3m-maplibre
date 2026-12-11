import { describe, expect, it } from 'bun:test';
import * as THREE from 'three';
import { S3MTileset, s3m1ChildUrl } from '../../packages/s3m-three/src/tileset/S3MTileset.js';
import { TileBudget } from '../../packages/s3m-three/src/tileset/TileBudget.js';
import { TileVisibility } from '../../packages/s3m-three/src/tileset/TileVisibility.js';
import { BlockAtlas } from '../../packages/s3m-three/src/tileset/BlockAtlas.js';
import { resolveAnchor } from '../../packages/s3m-three/src/tileset/config.js';
import {
  predecodeAtlases,
  releasePredecodedAtlases,
  resetAtlasDecodeCache,
  setAtlasOffThreadDecode,
  takePredecodedAtlas,
} from '../../packages/s3m-three/src/core/atlasDecodeCache.js';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types.js';

function makeNode(url: string, opts: Partial<TileNode> = {}): TileNode {
  const group = opts.group ?? new THREE.Group();
  return {
    url,
    tile: {} as any,
    group,
    sphere: opts.sphere ?? { center: { x: 0, y: 0, z: 0 }, radius: 10 },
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

describe('Tileset & Budget implicit invariants (Batch 1)', () => {
  it('INV-T1.1: binary mode must not evict cross-fading parent in fallbackNodes', () => {
    const parent = makeNode('P', { childUrls: ['C'], childUrl: 'C' });
    const child = makeNode('C', { parentUrl: 'P' });
    parent.group.visible = true;
    child.group.visible = true;
    const nodes = new Map<string, TileNode>([
      ['P', parent],
      ['C', child],
    ]);
    const fallbackNodes = new Set<string>(['P']);
    const budget = new TileBudget({
      nodes,
      pending: new Set(),
      textureCache: new Map(),
      stats: { tiles: 2, loading: 0, failed: 0, ready: 0, required: 0, meshes: 2, vertices: 6, triangles: 2, datasets: 1, drawCalls: 0, programs: 0, textures: 0, geometries: 0, degradations: [] },
      parentOf: new Map([['C', 'P']]),
      fallbackNodes,
      onTileRemoved: () => {},
      maxTiles: () => 1,
      maxTriangles: () => Infinity,
      maxMemory: () => Infinity,
      hardCap: () => 10,
      lodTransition: () => 'binary',
    });

    expect(budget.pickVictim(true, false)).toBeNull();
    expect(budget.trimBudget()).toBe(false);
    expect(nodes.has('P')).toBe(true);
  });

  it('INV-T1.2: lazyRoots must not re-enqueue evicted root while its descendants are still loaded', () => {
    const ts = new S3MTileset({ configUrl: 'http://localhost/cfg.scp', maxTiles: 2, lazyRoots: true });
    const root = makeNode('http://localhost/R.s3mb', {
      childUrls: ['http://localhost/C1.s3mb', 'http://localhost/C2.s3mb'],
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
      rangeValue: 1,
    });
    const c1 = makeNode('http://localhost/C1.s3mb', { parentUrl: root.url, rangeValue: 999999 });
    const c2 = makeNode('http://localhost/C2.s3mb', { parentUrl: root.url, rangeValue: 999999 });
    root.group.visible = false;
    c1.group.visible = true;
    c2.group.visible = true;

    (ts as any)._rootUrlSet.add(root.url);
    ts.rootUrls.push(root.url);
    ts.nodes.set(root.url, root);
    ts.nodes.set(c1.url, c1);
    ts.nodes.set(c2.url, c2);
    (ts as any)._parentOf.set(c1.url, root.url);
    (ts as any)._parentOf.set(c2.url, root.url);
    (ts as any)._rootOf?.set(c1.url, root.url);
    (ts as any)._rootOf?.set(c2.url, root.url);

    // Prevent actual network fetch if _enqueue tries to load
    let enqueuedRoot = 0;
    const origLoad = (ts as any)._load.bind(ts);
    (ts as any)._load = async (url: string) => {
      if (url === root.url) enqueuedRoot++;
      return origLoad(url);
    };

    // First update: trimBudget evicts hidden refined root R and recycles it into _rootCandidates
    ts.update([0, 0, 5], Math.PI / 3, 800, () => true);
    expect(ts.nodes.has(root.url)).toBe(false);
    expect(ts.nodes.has(c1.url)).toBe(true);

    // Second update: R must NOT be re-enqueued while C1/C2 are still resident
    ts.update([0, 0, 5], Math.PI / 3, 800, () => true);
    expect(enqueuedRoot).toBe(0);
    ts.dispose();
  });

  it('INV-T1.3: _reclaimFarSubtiles relinks visible descendant to ancestor instead of orphaning it', () => {
    const ts = new S3MTileset({ configUrl: 'http://localhost/cfg.scp', lazyRoots: true, lodRangeScale: 1 });
    const root = makeNode('http://localhost/R.s3mb', { childUrls: ['http://localhost/M.s3mb'], rangeValue: 10 });
    const mid = makeNode('http://localhost/M.s3mb', {
      parentUrl: root.url,
      childUrls: ['http://localhost/L.s3mb'],
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
      rangeValue: 1000,
      childRangeValue: 500,
      rangeMode: 1,
    });
    const leaf = makeNode('http://localhost/L.s3mb', {
      parentUrl: mid.url,
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 5 },
      rangeValue: 10000,
      rangeMode: 1,
    });
    root.group.visible = false;
    mid.group.visible = false;
    leaf.group.visible = true;

    (ts as any)._rootUrlSet.add(root.url);
    ts.rootUrls.push(root.url);
    ts.nodes.set(root.url, root);
    ts.nodes.set(mid.url, mid);
    ts.nodes.set(leaf.url, leaf);
    (ts as any)._parentOf.set(mid.url, root.url);
    (ts as any)._parentOf.set(leaf.url, mid.url);

    // Trigger _reclaimFarSubtiles with distance making mid look "tooFar" while leaf is visible
    mid.distance = 100;
    (ts as any)._reclaimFarSubtiles([0, 0, 100], 1000, 1);
    expect(ts.nodes.has(mid.url)).toBe(false);
    expect(ts.nodes.has(leaf.url)).toBe(true);
    // Visible leaf must be relinked directly under root so root does not re-show or re-download mid
    expect(leaf.parentUrl).toBe(root.url);
    expect(root.childUrls).toEqual([leaf.url]);
    ts.dispose();
  });

  it('INV-T1.3b: _reclaimFarSubtiles evicting entire far subtree must preserve root.childUrls so zooming back in refines', () => {
    const ts = new S3MTileset({ configUrl: 'http://localhost/cfg.scp', lazyRoots: true, lodRangeScale: 1 });
    const root = makeNode('http://localhost/R.s3mb', { childUrls: ['http://localhost/M.s3mb'], rangeValue: 100 });
    const mid = makeNode('http://localhost/M.s3mb', {
      parentUrl: root.url,
      childUrls: ['http://localhost/L.s3mb'],
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
      rangeValue: 400,
      rangeMode: 1,
    });
    const leaf = makeNode('http://localhost/L.s3mb', {
      parentUrl: mid.url,
      childUrls: ['http://localhost/404.s3mb'],
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
      rangeValue: 800,
      rangeMode: 1,
    });
    // Zoomed out: root is visible, mid & leaf are hidden and far
    root.group.visible = true;
    mid.group.visible = false;
    leaf.group.visible = false;
    mid.distance = 2000;
    leaf.distance = 2000;

    (ts as any)._rootUrlSet.add(root.url);
    ts.rootUrls.push(root.url);
    ts.nodes.set(root.url, root);
    ts.nodes.set(mid.url, mid);
    ts.nodes.set(leaf.url, leaf);
    (ts as any)._parentOf.set(mid.url, root.url);
    (ts as any)._parentOf.set(leaf.url, mid.url);

    (ts as any)._reclaimFarSubtiles([0, 0, 2000], 1000, 1);
    expect(ts.nodes.has(mid.url)).toBe(false);
    expect(ts.nodes.has(leaf.url)).toBe(false);
    // CRITICAL: root.childUrls must STILL point to M.s3mb, NOT be overwritten with L.s3mb or 404.s3mb!
    expect(root.childUrls).toEqual([mid.url]);
    ts.dispose();
  });

  it('INV-T1.4: incremental mode must render shared DAG child when P1 is culled and P2 refines', () => {
    const p1 = makeNode('P1', {
      childUrls: ['C'],
      sphere: { center: { x: -1000, y: 0, z: 0 }, radius: 1 },
      needRefine: true,
    });
    const p2 = makeNode('P2', {
      childUrls: ['C'],
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
      rangeValue: 1,
      needRefine: true,
    });
    const c = makeNode('C', {
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 5 },
      needRefine: false,
    });
    const nodes = new Map<string, TileNode>([
      ['P1', p1],
      ['P2', p2],
      ['C', c],
    ]);
    const primaryNodes = new Set<string>();
    const fallbackNodes = new Set<string>();
    const vis = new TileVisibility({
      nodes,
      failed: new Set(),
      pending: new Set(),
      rootUrls: ['P1', 'P2'],
      parentOf: new Map(),
      primaryNodes,
      fallbackNodes,
      fallbackOffset: { factor: 1, units: 2 },
      lodRangeScale: () => 1,
      lodTransition: () => 'incremental',
      renderOrder: () => 0,
      beginFrame: () => 1,
      frame: () => 1,
      enqueue: () => false,
      trimBudget: () => false,
    });

    // P1 is culled (center.x < -500), P2 and C are visible
    vis.update([0, 0, 20], Math.PI / 3, 800, (center) => center.x > -500);
    expect(c.group.visible).toBe(true);
    expect(primaryNodes.has('C')).toBe(true);
  });

  it('INV-T2.2: registerTileTextures disposes replaced texture when refcount drops to 0', () => {
    let disposed = 0;
    const t1 = { dispose: () => { disposed++; } } as any;
    const t2 = { dispose: () => {} } as any;
    const textureCache = new Map<string, any>([
      ['t1', t1],
      ['t2', t2],
    ]);
    const budget = new TileBudget({
      nodes: new Map(),
      pending: new Set(),
      textureCache,
      stats: { tiles: 0, loading: 0, failed: 0, ready: 0, required: 0, meshes: 0, vertices: 0, triangles: 0, datasets: 1, drawCalls: 0, programs: 0, textures: 0, geometries: 0, degradations: [] },
      parentOf: new Map(),
      onTileRemoved: () => {},
      maxTiles: () => 64,
      maxTriangles: () => Infinity,
      maxMemory: () => Infinity,
      hardCap: () => 96,
      lodTransition: () => 'binary',
    });

    budget.registerTileTextures('tileA', ['t1']);
    budget.registerTileTextures('tileA', ['t2']);
    expect(disposed).toBe(1);
    expect(textureCache.has('t1')).toBe(false);
    expect(textureCache.has('t2')).toBe(true);
  });

  it('INV-T3.1: abandoned _retryAt entries expire after backoff so pendingWork returns to 0', () => {
    const ts = new S3MTileset({ configUrl: 'http://localhost/cfg.scp', lazyRoots: false });
    // Simulate a tile that failed transiently and whose retry window has already passed
    (ts as any)._retryAt.set('http://localhost/stale.s3mb', performance.now() - 100);
    expect(ts.pendingWork).toBe(1);

    // Camera moved away: update() runs and never re-enqueues stale.s3mb
    ts.update([0, 0, 100], Math.PI / 3, 800);
    expect(ts.pendingWork).toBe(0);
    ts.dispose();
  });

  it('INV-T4.2: dispose() prevents in-flight _load catch from mutating _retryAt/failed or calling onError', async () => {
    let errorCalled = 0;
    let rejectFetch!: (e: Error) => void;
    const ts = new S3MTileset({
      configUrl: 'http://localhost/cfg.scp',
      onError: () => { errorCalled++; },
    });
    (ts as any)._source.load = () => new Promise((_, rej) => { rejectFetch = rej; });

    const p = (ts as any)._load('http://localhost/a.s3mb');
    // Wait a microtask for breathe()
    await Promise.resolve();
    await Promise.resolve();
    ts.dispose();
    rejectFetch(new Error('network abort'));
    await p;

    expect(errorCalled).toBe(0);
    expect(ts.pendingWork).toBe(0);
    expect(ts.failed.size).toBe(0);
  });

  it('INV-T5.1 & INV-T5.2: BlockAtlas touches LRU on reads and does not poison externalAtlasCache on leaf eviction', async () => {
    const externalAtlasCache = new Map<string, any>();
    const leafRequestCache = new Map<string, any>();
    const atlas = new BlockAtlas({
      imageCacheLimit: () => 2,
      authenticate: undefined,
      externalAtlasCache,
      leafRequestCache,
      atlasUpgraded: new Set(),
      atlasUpgradeSkipped: new Map(),
    });

    // Put n1, n2; touch n1 via getLeafRecords; put n3 -> n2 should be evicted, not n1
    atlas.putLeafRecords('n1', []);
    atlas.putLeafRecords('n2', []);
    atlas.getLeafRecords('n1');
    atlas.putLeafRecords('n3', []);
    expect(leafRequestCache.has('n1')).toBe(true);
    expect(leafRequestCache.has('n2')).toBe(false);

    // INV-T5.2: if a plain stem is missing from leafRequestCache (evicted, not 404 null),
    // externalAtlasCache must NOT be permanently poisoned with null.
    const tile: any = {
      textures: {},
      atlasRects: {},
      texturePackage: {
        id1: {
          width: 64,
          height: 64,
          data: null,
          requestNames: ['missing_stem.texblock'],
          subTexInfos: [],
        },
      },
    };
    // Override fetchLeafFile to simulate fetch succeeding then immediately evicted by capacity
    (atlas as any).fetchLeafFile = async () => {};
    await atlas.fillExternalAtlases(tile, 'http://localhost/0.s3mblock');
    expect(externalAtlasCache.get('id1')).not.toBeNull();
  });

  it('INV-T5.3: releasePredecodedAtlases must not decrement another tile ref when granted is undefined', async () => {
    resetAtlasDecodeCache();
    const buf = new Uint8Array(16);
    const itemsA = [{ width: 4, height: 4, pixelFormat: 17, compressType: 14, data: buf }];
    const itemsB = [{ width: 4, height: 4, pixelFormat: 17, compressType: 14, data: buf }];

    setAtlasOffThreadDecode(async () => [{ rgba: new Uint8Array(64), topDown: true }]);
    await predecodeAtlases(itemsA);
    expect(takePredecodedAtlas(buf)).toBeDefined();

    // Off-thread worker turns off before Tile B calls predecodeAtlases
    setAtlasOffThreadDecode(null);
    await predecodeAtlases(itemsB);
    releasePredecodedAtlases(itemsB);

    // Tile A's predecoded buffer MUST still be alive!
    expect(takePredecodedAtlas(buf)).toBeDefined();

    // Calling release twice on itemsA also must not throw or underflow
    releasePredecodedAtlases(itemsA);
    expect(takePredecodedAtlas(buf)).toBeUndefined();
    releasePredecodedAtlases(itemsA);
    resetAtlasDecodeCache();
  });

  it('INV-T6.2 & INV-T6.3: s3m1ChildUrl strips query string with slashes, and resolveAnchor sanitizes NaN z', () => {
    const out = s3m1ChildUrl(
      'https://host/datas/Cfg/Tile_0/Tile_0.s3m?tok=a/b',
      'Tile_0_L16.osgb'
    );
    expect(out).toBe('https://host/datas/Cfg/data/path/Tile_0/Tile_0_L16.s3m');

    const anchor = resolveAnchor({ position: { x: 116, y: 39, z: NaN } });
    expect(anchor).toEqual({ lon: 116, lat: 39, height: 0 });
  });
});
