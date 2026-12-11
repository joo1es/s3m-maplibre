import { describe, expect, it } from 'bun:test';
import * as THREE from 'three';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset.js';
import { TileBudget } from '../../packages/s3m-three/src/tileset/TileBudget.js';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer.js';
import { createSharedUniforms, createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial.js';
import { PICK_VERT } from '../../packages/s3m-three/src/render/Picker.js';
import { createOutlineMaterial } from '../../packages/s3m-three/src/render/material/outlineMaterial.js';
import { createThickLineMaterial } from '../../packages/s3m-three/src/render/EdgeLines.js';
import { mercatorFromLngLat, worldOffsetToEnu } from '../../packages/s3m-three/src/render/GeoAdapter.js';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types.js';

function mkNode(url: string, opts: Partial<TileNode> = {}): TileNode {
  const childUrls = opts.childUrls ?? [];
  return {
    url,
    tile: {} as any,
    group: opts.group ?? new THREE.Group(),
    sphere: opts.sphere ?? { center: { x: 0, y: 0, z: 0 }, radius: 10 },
    rangeValue: opts.rangeValue ?? 100,
    rangeMode: opts.rangeMode ?? 1,
    childUrl: opts.childUrl ?? childUrls[0] ?? null,
    childUrls,
    declaredChildUrls: [...childUrls],
    parentUrl: opts.parentUrl,
    state: 'ready',
    stats: { meshes: 1, vertices: 3, triangles: 1, memory: 64 },
    ...opts,
  };
}

describe('Multi-step state-machine round-trip invariants', () => {
  it('Round-trip 1: zoom-in → zoom-out reclaim → zoom-in again still refines full LOD chain', () => {
    const ts = new S3MTileset({ configUrl: 'http://localhost/cfg.scp', lazyRoots: true, lodRangeScale: 1 });
    const root = mkNode('http://localhost/R.s3mb', { childUrls: ['http://localhost/M.s3mb'], rangeValue: 50 });
    const mid = mkNode('http://localhost/M.s3mb', {
      parentUrl: root.url,
      childUrls: ['http://localhost/L.s3mb'],
      rangeValue: 200,
    });
    const leaf = mkNode('http://localhost/L.s3mb', {
      parentUrl: mid.url,
      childUrls: ['http://localhost/404.s3mb'],
      rangeValue: 800,
    });
    ts.failed.add('http://localhost/404.s3mb');
    (ts as any)._rootUrlSet.add(root.url);
    ts.rootUrls.push(root.url);
    ts.nodes.set(root.url, root);
    ts.nodes.set(mid.url, mid);
    ts.nodes.set(leaf.url, leaf);
    (ts as any)._parentOf.set(mid.url, root.url);
    (ts as any)._parentOf.set(leaf.url, mid.url);

    // Step 1: Zoom in close → leaf visible
    ts.update([0, 0, 20], Math.PI / 4, 800, () => true);
    expect(leaf.group.visible).toBe(true);
    expect(root.group.visible).toBe(false);

    // Step 2: Zoom far out → root visible, mid & leaf reclaimed
    ts.update([0, 0, 5000], Math.PI / 4, 800, () => true);
    expect(root.group.visible).toBe(true);
    expect(ts.nodes.has(mid.url)).toBe(false);
    expect(ts.nodes.has(leaf.url)).toBe(false);
    expect(root.childUrls).toEqual([mid.url]);

    // Step 3: Zoom back in → root MUST re-enqueue mid (not stuck at 404!)
    const requested: string[] = [];
    (ts as any)._load = async (u: string) => { requested.push(u); };
    ts.update([0, 0, 20], Math.PI / 4, 800, () => true);
    expect(requested).toContain(mid.url);
    ts.dispose();
  });

  it('Round-trip 2: intermediate eviction relinks child, then evicting child restores declaredChildUrls on parent', () => {
    const root = mkNode('R', { childUrls: ['M'] });
    const mid = mkNode('M', { parentUrl: 'R', childUrls: ['L'] });
    const leaf = mkNode('L', { parentUrl: 'M', childUrls: ['404'] });
    root.group.visible = false;
    mid.group.visible = false;
    leaf.group.visible = true;

    const nodes = new Map<string, TileNode>([['R', root], ['M', mid], ['L', leaf]]);
    const parentOf = new Map<string, string>([['M', 'R'], ['L', 'M']]);
    const budget = new TileBudget({
      nodes,
      pending: new Set(),
      textureCache: new Map(),
      stats: { tiles: 3, loading: 0, failed: 0, ready: 0, required: 0, meshes: 3, vertices: 9, triangles: 3, datasets: 1, drawCalls: 0, programs: 0, textures: 0, geometries: 0, degradations: [] },
      parentOf,
      onTileRemoved: () => {},
      maxTiles: () => 2,
      maxTriangles: () => Infinity,
      maxMemory: () => Infinity,
      hardCap: () => 10,
      lodTransition: () => 'binary',
    });

    // Evict intermediate M while L stays → R temporarily points to L
    budget.evictAndRelink(mid);
    expect(root.childUrls).toEqual(['L']);
    expect(leaf.parentUrl).toBe('R');

    // Later zoom out: L becomes invisible and is evicted → R automatically restores declaredChildUrls ['M']
    leaf.group.visible = false;
    budget.evictAndRelink(leaf);
    expect(nodes.has('L')).toBe(false);
    expect(root.childUrls).toEqual(['M']);
  });

  it('Round-trip 3: edges + materialQuality rebuild preserves batchUniforms identity & removeDataset cleans all registries', () => {
    const viewer = new S3MViewer();
    viewer.scene = new THREE.Scene();
    viewer.setEdges(['line', 'hull']);

    const entry = (viewer as any)._datasetManager.registerDataset({ id: 'rt-ds' });
    entry.anchor = { lon: 116, lat: 39, height: 0 };
    entry.offset = [0, 0, 0];
    entry.tileset = { dispose: () => {}, setMaterialQuality: () => {} };

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 10, 0, 0, 0, 10, 10], 3));
    geo.computeBoundingBox();
    const mat = createStyledMaterial({ uniforms: viewer.uniforms, color: new THREE.Color(0xffffff) });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.updateMatrixWorld(true);
    entry.root.add(mesh);

    const pickId = (viewer as any)._picks.allocPickId();
    mesh.userData.pickId = pickId;
    (viewer as any)._picks.pickables.set(pickId, { mesh, datasetId: 'rt-ds' });
    (viewer as any)._heights.add(mesh);
    (viewer as any)._edges.autoDecorate(mesh, '');

    const origBatchTex = mat.userData.uBatchTex;
    const hull = (mesh.userData as any).edgeHull as THREE.Mesh;
    expect(hull).toBeDefined();
    expect((hull.material as THREE.ShaderMaterial).uniforms.uBatchTex).toBe(origBatchTex);

    // Rebuild PBR -> Lambert -> PBR: batchUniforms reference stays strictly identical without rebind patches
    viewer.setMaterialQuality('lambert');
    const lambertMat = mesh.material as any;
    expect(lambertMat.userData.uBatchTex).toBe(origBatchTex);
    expect((hull.material as THREE.ShaderMaterial).uniforms.uBatchTex).toBe(origBatchTex);

    viewer.setMaterialQuality('pbr');
    expect((mesh.material as any).userData.uBatchTex).toBe(origBatchTex);

    // Remove dataset: every auxiliary registry & decoration must be completely emptied
    viewer.removeDataset('rt-ds');
    expect((viewer as any)._picks.pickables.size).toBe(0);
    expect((viewer as any)._heights.size).toBe(0);
    expect((mesh.userData as any).edgeHull).toBeNull();
    expect((mesh.userData as any).edges).toBeFalsy();
  });

  it('Round-trip 4: shader vertex pipeline parity & worldOffsetToEnu single source of truth', () => {
    const shared = createSharedUniforms();
    const outline = createOutlineMaterial(shared);
    const thick = createThickLineMaterial({
      uResolution: { value: new THREE.Vector2(800, 600) },
      uDpr: { value: 1 },
    });

    // All vertex shaders share s3mSampleBatchRow0 for hidden sentinel parity
    expect(PICK_VERT).toContain('s3mSampleBatchRow0(');
    expect(outline.vertexShader).toContain('s3mSampleBatchRow0(');
    expect(thick.vertexShader).toContain('s3mSampleBatchRow0(');

    // Picker & Outline share S3M_BAKED_MERCATOR reconstruction
    expect(PICK_VERT).toContain('S3M_BAKED_MERCATOR');
    expect(outline.vertexShader).toContain('S3M_BAKED_MERCATOR');
    outline.dispose();
    thick.dispose();

    // worldOffsetToEnu: Web Mercator wraps across ±180°, planar CRS does not wrap modulo 1
    const aMerc = mercatorFromLngLat(179.99, 0, 0);
    const bMerc = mercatorFromLngLat(-179.99, 0, 0);
    const [dxMerc] = worldOffsetToEnu(null, aMerc, bMerc);
    expect(dxMerc).toBeGreaterThan(2000);
    expect(dxMerc).toBeLessThan(2500);

    const planarAnchor = { x: 500000, y: 4000000, z: 0, meterInMercator: 1 };
    const planarTarget = { x: 500123.5, y: 4000000, z: 10 };
    const [dxPlanar, , dzPlanar] = worldOffsetToEnu({} as any, planarAnchor, planarTarget);
    expect(dxPlanar).toBeCloseTo(123.5, 6);
    expect(dzPlanar).toBeCloseTo(10, 6);
  });
});
