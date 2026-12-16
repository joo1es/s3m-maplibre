import { describe, expect, it } from 'bun:test';
import * as THREE from 'three';
import { S3MTileset, s3m1ChildUrl } from '../../packages/s3m-three/src/tileset/S3MTileset.js';
import { TileBudget } from '../../packages/s3m-three/src/tileset/TileBudget.js';
import {
  TileVisibility,
  computeLodMetric,
  computeLodThreshold,
  getNodeChildUrls,
  isLodTooFar,
} from '../../packages/s3m-three/src/tileset/TileVisibility.js';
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

  it('INV-T1.2: trimBudget must not evict refined root while descendants exist, and manual root eviction respects activeRoots', () => {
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

    // First update: trimBudget must keep refined root R as topology anchor while C1/C2 are resident
    ts.update([0, 0, 5], Math.PI / 3, 800, () => true);
    expect(ts.nodes.has(root.url)).toBe(true);
    expect(ts.nodes.has(c1.url)).toBe(true);
    expect(ts.nodes.has(c2.url)).toBe(true);

    // Even if R is manually evicted, _pumpRoots must not re-enqueue R while descendants are still resident
    (ts as any)._budget.evictTileNode(root);
    expect(ts.nodes.has(root.url)).toBe(false);
    ts.update([0, 0, 5], Math.PI / 3, 800, () => true);
    expect(enqueuedRoot).toBe(0);
    ts.dispose();
  });

  it('INV-T1.2b: direct children of refining parent stay protected (no blurry fallback regression), while off-screen grandchildren evict and reload cleanly on pan-back', () => {
    const ts = new S3MTileset({
      configUrl: 'http://localhost/cfg.scp',
      maxTiles: 4,
      lazyRoots: true,
      lodTransition: 'incremental',
    });
    const root = makeNode('http://localhost/R.s3mb', {
      childUrls: ['http://localhost/C1.s3mb', 'http://localhost/C2.s3mb'],
      declaredChildUrls: ['http://localhost/C1.s3mb', 'http://localhost/C2.s3mb'],
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 100 },
      rangeValue: 1,
    });
    const c1 = makeNode('http://localhost/C1.s3mb', {
      parentUrl: root.url,
      sphere: { center: { x: -50, y: 0, z: 0 }, radius: 40 },
      rangeValue: 999999,
    });
    const c2 = makeNode('http://localhost/C2.s3mb', {
      parentUrl: root.url,
      childUrls: ['http://localhost/G2.s3mb'],
      declaredChildUrls: ['http://localhost/G2.s3mb'],
      sphere: { center: { x: 50, y: 0, z: 0 }, radius: 40 },
      rangeValue: 1,
    });
    const g2 = makeNode('http://localhost/G2.s3mb', {
      parentUrl: c2.url,
      sphere: { center: { x: 50, y: 0, z: 0 }, radius: 20 },
      rangeValue: 999999,
    });

    (ts as any)._rootUrlSet.add(root.url);
    ts.rootUrls.push(root.url);
    ts.nodes.set(root.url, root);
    ts.nodes.set(c1.url, c1);
    ts.nodes.set(c2.url, c2);
    ts.nodes.set(g2.url, g2);
    (ts as any)._parentOf.set(c1.url, root.url);
    (ts as any)._parentOf.set(c2.url, root.url);
    (ts as any)._parentOf.set(g2.url, c2.url);
    (ts as any)._rootOf.set(c1.url, root.url);
    (ts as any)._rootOf.set(c2.url, root.url);
    (ts as any)._rootOf.set(g2.url, root.url);

    const requested: string[] = [];
    (ts as any)._load = async (url: string) => {
      requested.push(url);
    };

    // Step 1: All in view → R stays as anchor, C1 & G2 visible
    ts.update([0, 0, 50], Math.PI / 3, 800, () => true, { visibleCull: true, refineCull: true });
    expect(ts.nodes.has(root.url)).toBe(true);
    expect(c1.group.visible).toBe(true);
    expect(g2.group.visible).toBe(true);

    // Step 2: Pan left so C2 & G2 are frustum-culled while R and C1 stay in view (budget tightens to 3):
    // - C2 stays resident (parent R.needRefine === true → R does NOT regress to blurry fallback over C1!)
    // - G2 IS evicted (parent C2.needRefine === false because C2 is off-screen!)
    ts.maxTiles = 3;
    ts.update(
      [-50, 0, 50],
      Math.PI / 3,
      800,
      (center) => center.x <= 0,
      { visibleCull: true, refineCull: true }
    );
    expect(ts.nodes.has(g2.url)).toBe(false);
    expect(ts.nodes.has(c2.url)).toBe(true);
    expect(ts.nodes.has(c1.url)).toBe(true);
    expect(ts.nodes.has(root.url)).toBe(true);
    expect(root.group.visible).toBe(false);
    expect(c1.group.visible).toBe(true);

    // Step 3: Pan back so C2 re-enters view → C2 displays immediately & re-enqueues G2!
    requested.length = 0;
    ts.update([0, 0, 50], Math.PI / 3, 800, () => true, { visibleCull: true, refineCull: true });
    expect(c2.group.visible).toBe(true);
    expect(requested).toContain(g2.url);

    // Step 4: Pan away to another root (root2 in view, R/C1/C2 all culled) → C1/C2 evicted first, then R evicted as leaf & recycled
    ts.pending.clear();
    (ts as any)._queue.length = 0;
    (ts as any)._queueSet.clear();
    const root2 = makeNode('http://localhost/R2.s3mb', {
      sphere: { center: { x: 5000, y: 0, z: 0 }, radius: 100 },
      rangeValue: 999999,
    });
    (ts as any)._rootUrlSet.add(root2.url);
    ts.rootUrls.push(root2.url);
    ts.nodes.set(root2.url, root2);
    ts.maxTiles = 1;
    ts.update(
      [5000, 0, 50],
      Math.PI / 3,
      800,
      (center) => center.x > 1000,
      { visibleCull: true, refineCull: true }
    );
    expect(ts.nodes.has(c1.url)).toBe(false);
    expect(ts.nodes.has(c2.url)).toBe(false);
    expect(ts.nodes.has(root.url)).toBe(false);
    expect(ts.nodes.has(root2.url)).toBe(true);
    expect((ts as any)._rootCandidates.some((c: { url: string }) => c.url === root.url)).toBe(true);

    // Step 5: Pan back into view → _pumpRoots re-enqueues R cleanly!
    ts.maxTiles = 10;
    requested.length = 0;
    ts.update([0, 0, 50], Math.PI / 3, 800, () => true, { visibleCull: true, refineCull: true });
    expect(requested).toContain(root.url);
    ts.dispose();
  });

  it('INV-T1.2c: _recycleRoot uses cullSphere/fallback volume and deduplicates candidates', () => {
    const ts = new S3MTileset({ configUrl: 'http://localhost/cfg.scp', lazyRoots: true });
    const rootUrl = 'http://localhost/R-nos.s3mb';
    (ts as any)._rootUrlSet.add(rootUrl);
    (ts as any)._rootVolumeMap.set(rootUrl, {
      url: rootUrl,
      center: { x: 10, y: 20, z: 30 },
      radius: 120,
      rangeValue: 120,
    });
    const rootNoSphere = makeNode(rootUrl, { sphere: null as any, cullSphere: undefined });
    ts.nodes.set(rootUrl, rootNoSphere);

    (ts as any)._budget.evictTileNode(rootNoSphere);
    (ts as any)._recycleRoot(rootNoSphere);
    const cands = (ts as any)._rootCandidates as Array<{ url: string; radius: number }>;
    expect(cands.filter((c) => c.url === rootUrl)).toHaveLength(1);
    expect(cands[0]!.radius).toBe(120);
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

  it('INV-T7.1: rangeMode=2 (GeometricError) refines by SSE in pixels rather than radius/dist', () => {
    const ts = new S3MTileset({ configUrl: 'http://localhost/cfg.scp', lazyRoots: true, lodRangeScale: 2.5 });
    const node = makeNode('http://localhost/L1.s3mb', {
      childUrls: ['http://localhost/L2.s3mb'],
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 100 },
      rangeMode: 2,
      rangeValue: 9, // 9m geometric error
    });
    (ts as any)._rootUrlSet.add(node.url);
    ts.rootUrls.push(node.url);
    ts.nodes.set(node.url, node);

    // Far (d=3500m, screenHeight=800): SSE ≈ 966 * (9/3500) ≈ 2.48px < 15px (6*2.5) → must NOT refine
    ts.update([0, 0, 3500], Math.PI / 4, 800);
    expect(node.needRefine).toBe(false);

    // Close (d=400m, screenHeight=800): SSE ≈ 966 * (9/400) ≈ 21.7px > 15px → MUST refine
    ts.update([0, 0, 400], Math.PI / 4, 800);
    expect(node.needRefine).toBe(true);
    ts.dispose();
  });

  it('INV-T7.2: update() immediately prunes stale _queue entries and aborts culled in-flight requests', () => {
    const ts = new S3MTileset({ configUrl: 'http://localhost/cfg.scp', lazyRoots: true, lodRangeScale: 2.5 });
    const parent = makeNode('http://localhost/P.s3mb', {
      childUrls: ['http://localhost/C1.s3mb', 'http://localhost/C2.s3mb'],
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 50 },
      rangeMode: 2,
      rangeValue: 9,
    });
    (ts as any)._rootUrlSet.add(parent.url);
    ts.rootUrls.push(parent.url);
    ts.nodes.set(parent.url, parent);
    (ts as any)._parentOf.set('http://localhost/C1.s3mb', parent.url);
    (ts as any)._parentOf.set('http://localhost/C2.s3mb', parent.url);

    // Seed C1 in _queue and C2 as in-flight AbortController
    (ts as any)._queue.push('http://localhost/C1.s3mb');
    (ts as any)._queueSet.add('http://localhost/C1.s3mb');
    const ctrl = new AbortController();
    (ts as any)._tileAborts.set('http://localhost/C2.s3mb', ctrl);

    // Camera far away / culled → parent.needRefine becomes false
    ts.update([0, 0, 4000], Math.PI / 4, 800, () => false);
    expect(parent.needRefine).toBe(false);
    expect((ts as any)._queue.length).toBe(0);
    expect(ctrl.signal.aborted).toBe(true);
    ts.dispose();
  });

  it('INV-T7.3: rangeMode 0/1/2 single-source LOD helpers keep refine & far-reclaim symmetric and warn once on unknown mode', () => {
    const screenFactor = 800 / Math.tan(Math.PI / 8);
    const scale = 2.0;
    const slack = 0.8;

    // rangeMode = 0 (Distance_From_EyePoint)
    const n0 = makeNode('http://localhost/m0.s3mb', { rangeMode: 0, rangeValue: 200, sphere: { center: { x: 0, y: 0, z: 0 }, radius: 50 } });
    expect(computeLodMetric(0, 50, 200, 150, screenFactor)).toBe(150);
    expect(computeLodThreshold(0, 200, scale)).toBe(400);
    expect(isLodTooFar(n0, 300, screenFactor, scale, slack)).toBe(false); // 300 <= 400 / 0.8 (500)
    expect(isLodTooFar(n0, 600, screenFactor, scale, slack)).toBe(true);  // 600 > 500

    // rangeMode = 1 (Pixel_Size_On_Screen)
    const n1 = makeNode('http://localhost/m1.s3mb', { rangeMode: 1, rangeValue: 100, sphere: { center: { x: 0, y: 0, z: 0 }, radius: 50 } });
    const m1Close = computeLodMetric(1, 50, 100, 200, screenFactor);
    expect(m1Close).toBeCloseTo(screenFactor * (50 / 200), 6);
    expect(computeLodThreshold(1, 100, scale)).toBe(200);
    expect(isLodTooFar(n1, 200, screenFactor, scale, slack)).toBe(false);
    expect(isLodTooFar(n1, 5000, screenFactor, scale, slack)).toBe(true);

    // rangeMode = 2 (GeometricError SSE)
    const n2 = makeNode('http://localhost/m2.s3mb', { rangeMode: 2, rangeValue: 10, sphere: { center: { x: 0, y: 0, z: 0 }, radius: 100 } });
    expect(computeLodMetric(2, 100, 10, 400, screenFactor)).toBeCloseTo(screenFactor * 0.5 * (10 / 400), 6);
    expect(computeLodThreshold(2, 10, scale)).toBe(12); // 6 * scale
    expect(isLodTooFar(n2, 400, screenFactor, scale, slack)).toBe(false);
    expect(isLodTooFar(n2, 4000, screenFactor, scale, slack)).toBe(true);

    // Unknown rangeMode warns once and falls back to mode 1
    const origWarn = console.warn;
    let warns = 0;
    console.warn = () => { warns++; };
    try {
      const mUnknown1 = computeLodMetric(99, 50, 100, 200, screenFactor);
      const mUnknown2 = computeLodMetric(99, 50, 100, 200, screenFactor);
      expect(mUnknown1).toBeCloseTo(m1Close, 6);
      expect(mUnknown2).toBeCloseTo(m1Close, 6);
      expect(warns).toBe(1);
    } finally {
      console.warn = origWarn;
    }
  });

  it('INV-T8.1: seeded random camera + tight-budget fuzz trajectory preserves root conservation, topology, stale-queue hygiene, and pan-back convergence', () => {
    const ts = new S3MTileset({
      configUrl: 'http://localhost/cfg.scp',
      maxTiles: 6,
      lazyRoots: true,
      lodTransition: 'incremental',
      lodRangeScale: 2.0,
    });

    // Build a 3-root × 2-child × 2-grandchild catalog (21 tiles total) across X = -400, 0, +400
    interface TileSpec {
      url: string;
      parentUrl?: string;
      rootUrl: string;
      children: string[];
      center: { x: number; y: number; z: number };
      radius: number;
      rangeValue: number;
    }
    const catalog = new Map<string, TileSpec>();
    const rootCenters = [-400, 0, 400];
    for (let r = 0; r < rootCenters.length; r++) {
      const rx = rootCenters[r]!;
      const rUrl = `http://localhost/R${r}.s3mb`;
      const cUrls = [`http://localhost/R${r}_C0.s3mb`, `http://localhost/R${r}_C1.s3mb`];
      catalog.set(rUrl, {
        url: rUrl,
        rootUrl: rUrl,
        children: cUrls,
        center: { x: rx, y: 0, z: 0 },
        radius: 160,
        rangeValue: 180,
      });
      for (let c = 0; c < 2; c++) {
        const cx = rx + (c === 0 ? -70 : 70);
        const cUrl = cUrls[c]!;
        const gUrls = [`http://localhost/R${r}_C${c}_G0.s3mb`, `http://localhost/R${r}_C${c}_G1.s3mb`];
        catalog.set(cUrl, {
          url: cUrl,
          parentUrl: rUrl,
          rootUrl: rUrl,
          children: gUrls,
          center: { x: cx, y: 0, z: 0 },
          radius: 75,
          rangeValue: 260,
        });
        for (let g = 0; g < 2; g++) {
          const gx = cx + (g === 0 ? -30 : 30);
          const gUrl = gUrls[g]!;
          catalog.set(gUrl, {
            url: gUrl,
            parentUrl: cUrl,
            rootUrl: rUrl,
            children: [],
            center: { x: gx, y: 0, z: 0 },
            radius: 35,
            rangeValue: 999999,
          });
        }
      }
    }

    // Register roots with initial volume map
    for (let r = 0; r < rootCenters.length; r++) {
      const spec = catalog.get(`http://localhost/R${r}.s3mb`)!;
      (ts as any)._rootUrlSet.add(spec.url);
      ts.rootUrls.push(spec.url);
      (ts as any)._rootVolumeMap.set(spec.url, {
        url: spec.url,
        center: { ...spec.center },
        radius: spec.radius,
        rangeValue: spec.radius,
      });
      (ts as any)._rootCandidates.push({
        url: spec.url,
        center: { ...spec.center },
        radius: spec.radius,
        rangeValue: spec.radius,
      });
    }

    // Intercept _load to simulate synchronous/deferred tile landings without network
    const inFlight: string[] = [];
    (ts as any)._load = async (url: string) => {
      if (!inFlight.includes(url)) inFlight.push(url);
    };

    const landTile = (url: string) => {
      if (ts.nodes.has(url)) return;
      const spec = catalog.get(url);
      if (!spec) return;
      const node = makeNode(url, {
        parentUrl: spec.parentUrl,
        childUrls: [...spec.children],
        declaredChildUrls: [...spec.children],
        sphere: { center: { ...spec.center }, radius: spec.radius },
        rangeValue: spec.rangeValue,
        rangeMode: 1,
      });
      ts.nodes.set(url, node);
      if (spec.parentUrl) {
        (ts as any)._parentOf.set(url, spec.parentUrl);
      }
      (ts as any)._rootOf.set(url, spec.rootUrl);
      ts.pending.delete(url);
    };

    const assertTilesetInvariants = (step: number) => {
      const rootSet = (ts as any)._rootUrlSet as Set<string>;
      const rootCands = (ts as any)._rootCandidates as Array<{ url: string }>;
      const queueSet = (ts as any)._queueSet as Set<string>;
      const parentOf = (ts as any)._parentOf as Map<string, string>;

      // 1. No duplicate candidates in _rootCandidates
      const candUrls = new Set<string>();
      for (const c of rootCands) {
        expect(candUrls.has(c.url), `step ${step}: duplicate root candidate ${c.url}`).toBe(false);
        candUrls.add(c.url);
      }

      // 2. Root conservation: every root is either loaded, pending/queued/inFlight, or recyclable in _rootCandidates
      for (const rUrl of rootSet) {
        const accounted =
          ts.nodes.has(rUrl) ||
          ts.pending.has(rUrl) ||
          queueSet.has(rUrl) ||
          inFlight.includes(rUrl) ||
          candUrls.has(rUrl);
        expect(accounted, `step ${step}: root ${rUrl} vanished from tileset state`).toBe(true);
      }

      // 3. Topology integrity: no root with resident descendants is evicted; fan-out <= 16
      for (const [url, node] of ts.nodes) {
        expect(getNodeChildUrls(node).length, `step ${step}: fan-out explosion on ${url}`).toBeLessThanOrEqual(16);
        const spec = catalog.get(url);
        if (spec && spec.rootUrl !== url) {
          expect(ts.nodes.has(spec.rootUrl), `step ${step}: root ${spec.rootUrl} evicted while descendant ${url} resident`).toBe(true);
        }
      }

      // 4. Stale queue hygiene: no queued non-root child belongs to a resident parent with needRefine === false
      for (const qUrl of (ts as any)._queue as string[]) {
        if (rootSet.has(qUrl)) continue;
        const pUrl = parentOf.get(qUrl);
        if (!pUrl) continue;
        const pNode = ts.nodes.get(pUrl);
        if (pNode) {
          expect(pNode.needRefine, `step ${step}: stale child ${qUrl} still queued for non-refining parent ${pUrl}`).not.toBe(false);
        }
      }
    };

    // Deterministic LCG PRNG for reproducible fuzzing
    let seed = 0x5f092a7;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let step = 0; step < 120; step++) {
      // Randomly move camera across the 3 roots and zoom between close (60m) and far (2500m)
      const camX = -650 + rand() * 1300;
      const camZ = 60 + Math.pow(rand(), 2) * 2400;
      const halfFrustum = 140 + camZ * 0.6;
      // Dynamically vary budget between tight (4) and relaxed (12)
      ts.maxTiles = 4 + Math.floor(rand() * 9);

      const isVisible = (center: { x: number; y: number; z: number }, radius: number) =>
        Math.abs(center.x - camX) <= halfFrustum + radius;

      ts.update([camX, 0, camZ], Math.PI / 3, 800, isVisible, { visibleCull: true, refineCull: true });
      assertTilesetInvariants(step);

      // Land up to 2 in-flight tiles to simulate staggered async arrivals
      for (let k = 0; k < 2 && inFlight.length > 0; k++) {
        const nextUrl = inFlight.shift()!;
        landTile(nextUrl);
      }
    }

    // Pan-back convergence check: relax budget, place camera covering all 3 roots, drain in-flight, verify all 3 roots render with zero permanent holes
    ts.maxTiles = 30;
    for (let settle = 0; settle < 12; settle++) {
      ts.update([0, 0, 1200], Math.PI / 3, 800, () => true, { visibleCull: true, refineCull: true });
      while (inFlight.length > 0) landTile(inFlight.shift()!);
      assertTilesetInvariants(120 + settle);
    }

    for (let r = 0; r < rootCenters.length; r++) {
      const rUrl = `http://localhost/R${r}.s3mb`;
      expect(ts.nodes.has(rUrl), `pan-back: root ${rUrl} missing after convergence`).toBe(true);
      const anyVisibleInSubtree = [...ts.nodes.values()].some(
        (n) => catalog.get(n.url)?.rootUrl === rUrl && n.group.visible
      );
      expect(anyVisibleInSubtree, `pan-back: subtree ${rUrl} has permanent hole`).toBe(true);
    }
    ts.dispose();
  });
});
