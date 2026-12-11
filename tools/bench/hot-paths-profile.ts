/**
 * 综合 CPU 热路径基准测试：用于量化算法/数据结构优化前后的真实提速倍数。
 *
 *   NODE_OPTIONS= bun run tools/bench/hot-paths-profile.ts
 */
import * as THREE from 'three';
import { dropCoincidentTriangles } from '../../packages/s3m-three/src/core/TileGeometry';
import DXTTextureDecode from '../../packages/s3m-three/src/core/DXTTextureDecode';
import { bakeMercatorOffsets } from '../../packages/s3m-three/src/core/BakeMercator';
import { decodeScale, decodeRotation } from '../../packages/s3m-three/src/core/GaussianSplat';
import { mergeVerticesByPosition } from '../../packages/s3m-three/src/render/MergeVertices';
import { PickService } from '../../packages/s3m-three/src/render/viewer/PickService';
import { FeatureStyleManager } from '../../packages/s3m-three/src/render/FeatureStyleManager';
import { createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial';
import { TileVisibility } from '../../packages/s3m-three/src/tileset/TileVisibility';
import { TileBudget } from '../../packages/s3m-three/src/tileset/TileBudget';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types';

const ROUNDS = 9;

function bench(name: string, fn: () => void, rounds = ROUNDS): number {
  for (let i = 0; i < 2; i++) fn();
  const times: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const ms = times[rounds >> 1]!;
  console.log(`${name.padEnd(46)} ${ms.toFixed(3).padStart(9)} ms`);
  return ms;
}

/* 1. dropCoincidentTriangles (100k tris) */
function makeOverlapTile(tris: number) {
  const verts = tris * 3;
  const pos = new Float32Array(verts * 3);
  const index = new Uint32Array(verts);
  const batchIds = new Float32Array(verts);
  for (let t = 0; t < tris; t++) {
    const src = t - (t % 3);
    const shift = t % 3;
    const b = (t / 30) | 0;
    for (let k = 0; k < 3; k++) {
      const v = t * 3 + k;
      const s = src * 3 + ((k + shift) % 3);
      index[v] = v;
      pos[v * 3] = s * 0.37;
      pos[v * 3 + 1] = s * 0.11;
      pos[v * 3 + 2] = s * 0.53;
      batchIds[v] = b;
    }
  }
  return { pos, index, batchIds };
}

/* 2. DXT5 1024x1024 */
function makeDxt5(w: number, h: number) {
  const blocks = new Uint8Array((w / 4) * (h / 4) * 16);
  for (let i = 0; i < blocks.length; i++) blocks[i] = (i * 131 + 17) & 0xff;
  const out = new Uint8Array(w * h * 4);
  return { blocks, out, w, h };
}

/* 3. bakeMercatorOffsets (100k verts) */
function makePositions(count: number) {
  const pos = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    pos[i * 3] = (i % 1000) * 50 - 25000;
    pos[i * 3 + 1] = ((i / 1000) | 0) * 50 - 2500;
    pos[i * 3 + 2] = (i % 100) * 1.5;
  }
  return pos;
}

/* 4. GaussianSplat (100k splats) */
function makeSplatBytes(count: number) {
  const b = new Uint8Array(count * 4);
  for (let i = 0; i < b.length; i++) b[i] = (i * 73 + 19) & 0xff;
  return b;
}

/* 5. mergeVerticesByPosition (50k verts) */
function makeUnweldedGeo(verts: number) {
  const pos = new Float32Array(verts * 3);
  for (let i = 0; i < verts; i++) {
    const cell = i % 8000;
    pos[i * 3] = (cell % 100) * 1.25;
    pos[i * 3 + 1] = ((cell / 100) | 0) * 1.25;
    pos[i * 3 + 2] = (cell % 17) * 0.5;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  return geo;
}

/* 6. PickService.getFeatureBounds (5,000 meshes, 100 calls) */
function makePickService(meshCount: number) {
  const smidMeshes = new Map<number, Set<THREE.Mesh>>();
  const fsm = new FeatureStyleManager(() => 3.2, () => {}, () => {});
  const picks = new PickService({
    picker: null,
    camera: null,
    scene: null,
    canvas: null,
    style: { floorHeight: 3.2 },
    sceneAnchor: {
      x: 0.823,
      y: 0.378,
      altitude: 0,
      meterInMercator: 3.25e-8,
      meterInMercatorEast: 3.25e-8,
      meterInMercatorNorth: 3.25e-8,
    },
    datasets: new Map(),
    featureStyleManager: fsm,
    smidMeshes,
    lngLatFromWorld: (x, y) => [x * 360 - 180, 90 - y * 180],
    toCanonicalScene: (p) => p,
    gpuPathPoseAt: () => null,
    isFeatureHidden: () => false,
  });

  const sharedGeo = new THREE.BoxGeometry(10, 10, 20);
  const mat = new THREE.MeshBasicMaterial();
  for (let i = 0; i < meshCount; i++) {
    const m = new THREE.Mesh(sharedGeo, mat);
    m.position.set(i * 15, 0, 0);
    m.updateMatrixWorld();
    const smid = i + 1;
    m.userData = {
      pickId: i,
      geoRef: {
        pickInfo: {
          [smid]: { batchId: 0, segments: [{ vertexOffset: 0, vertexCount: 24 }] },
        },
      },
    };
    picks.pickables.set(i, { datasetId: 'ds', mesh: m, tile: 't', skeletonName: 's' });
    smidMeshes.set(smid, new Set([m]));
  }
  return picks;
}

/* 7. FeatureStyleManager filter.predicate + include (400 SMIDs, 24k tris) */
function makeFeatureStyleBench(smidCount: number) {
  const vertsPerSmid = 24;
  const trisPerSmid = 12;
  const totalVerts = smidCount * vertsPerSmid;
  const totalIdx = smidCount * trisPerSmid * 3;
  const pos = new Float32Array(totalVerts * 3);
  const idx = new Uint32Array(totalIdx);
  const pickInfo: Record<number, { batchId: number; segments: Array<{ vertexOffset: number; vertexCount: number }> }> = {};

  for (let s = 0; s < smidCount; s++) {
    const vOff = s * vertsPerSmid;
    const h = 10 + (s % 50);
    for (let k = 0; k < vertsPerSmid; k++) {
      pos[(vOff + k) * 3] = s * 10 + (k & 1);
      pos[(vOff + k) * 3 + 1] = (k >> 1) & 1;
      pos[(vOff + k) * 3 + 2] = (k & 4) ? h : 0;
    }
    const iOff = s * trisPerSmid * 3;
    for (let t = 0; t < trisPerSmid; t++) {
      idx[iOff + t * 3] = vOff + (t % vertsPerSmid);
      idx[iOff + t * 3 + 1] = vOff + ((t + 1) % vertsPerSmid);
      idx[iOff + t * 3 + 2] = vOff + ((t + 2) % vertsPerSmid);
    }
    pickInfo[s + 1] = { batchId: s, segments: [{ vertexOffset: vOff, vertexCount: vertsPerSmid }] };
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  const mat = createStyledMaterial({});
  const mesh = new THREE.Mesh(geo, mat);
  mesh.userData.geoRef = { pickInfo };

  const fsm = new FeatureStyleManager(() => 3.2, () => {}, () => {});
  const include = Array.from({ length: smidCount >> 1 }, (_, i) => i * 2 + 1);
  fsm.filter = {
    include,
    predicate: (a) => ((a.height as number) ?? 0) > 25,
  };
  return { fsm, mesh };
}

/* 8. TileVisibility (1,000 nodes steady-state) & TileBudget (2,000 -> 1,500) */
function makeVisibilityBench(nodeCount: number) {
  const nodes = new Map<string, TileNode>();
  const parentOf = new Map<string, string>();
  const rootUrls = ['tile_0'];
  for (let i = 0; i < nodeCount; i++) {
    const url = `tile_${i}`;
    const group = new THREE.Group();
    const m = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    m.material.userData = { uTileFade: { value: 1 } };
    group.add(m);
    const c1 = 2 * i + 1;
    const c2 = 2 * i + 2;
    const childUrls: string[] = [];
    if (c1 < nodeCount) { childUrls.push(`tile_${c1}`); parentOf.set(`tile_${c1}`, url); }
    if (c2 < nodeCount) { childUrls.push(`tile_${c2}`); parentOf.set(`tile_${c2}`, url); }
    nodes.set(url, {
      url,
      group,
      sphere: { center: { x: (i % 50) * 20, y: ((i / 50) | 0) * 20, z: 0 }, radius: 30 },
      rangeMode: 1,
      rangeValue: 16,
      childUrl: childUrls[0] ?? null,
      childUrls,
      parentUrl: i > 0 ? `tile_${(i - 1) >> 1}` : undefined,
      needRefine: childUrls.length > 0,
      lastSeen: 1,
      distance: 100,
    });
  }
  let frame = 0;
  const vis = new TileVisibility({
    nodes,
    failed: new Set(),
    pending: new Set(),
    rootUrls,
    parentOf,
    primaryNodes: new Set(),
    fallbackNodes: new Set(),
    fallbackOffset: { factor: 1, units: 1 },
    lodRangeScale: () => 1,
    lodTransition: () => 'binary',
    renderOrder: () => 0,
    beginFrame: () => ++frame,
    frame: () => frame,
    enqueue: () => false,
    trimBudget: () => false,
  });
  return vis;
}

function makeBudgetBench(totalNodes: number, targetCap: number) {
  return () => {
    const nodes = new Map<string, TileNode>();
    const parentOf = new Map<string, string>();
    for (let i = 0; i < totalNodes; i++) {
      const url = `n_${i}`;
      const group = new THREE.Group();
      group.visible = i < targetCap;
      nodes.set(url, {
        url,
        group,
        sphere: { center: { x: i, y: 0, z: 0 }, radius: 10 },
        rangeMode: 1,
        rangeValue: 16,
        childUrl: null,
        childUrls: [],
        needRefine: false,
        lastSeen: i,
        distance: totalNodes - i,
        stats: { meshes: 1, vertices: 300, triangles: 100, memory: 4096 },
      });
    }
    const budget = new TileBudget({
      nodes,
      pending: new Set(),
      textureCache: new Map(),
      stats: { tiles: totalNodes, meshes: totalNodes, vertices: totalNodes * 300, triangles: totalNodes * 100, loading: 0, memory: 0, degradations: [] },
      parentOf,
      onTileRemoved: () => {},
      maxTiles: () => targetCap,
      maxTriangles: () => Infinity,
      maxMemory: () => Infinity,
      hardCap: () => targetCap + 100,
      lodTransition: () => 'binary',
    });
    budget.trimBudget();
  };
}

console.log('\n=== S3M Hot-Path Profile ===');
const overlap = makeOverlapTile(100_000);
bench('1. dropCoincidentTriangles (100k tris)', () => dropCoincidentTriangles(overlap.index, overlap.pos, overlap.batchIds));

const dxt5 = makeDxt5(1024, 1024);
bench('2. DXT5 decode (1024x1024)', () => DXTTextureDecode.decode(dxt5.out, dxt5.w, dxt5.h, dxt5.blocks, 21));

const pos100k = makePositions(100_000);
const outMerc = new Float32Array(100_000 * 3);
bench('3. bakeMercatorOffsets (100k verts)', () =>
  bakeMercatorOffsets(pos100k, 100_000, { lon: 116.39, lat: 39.9, height: 50 }, { x: 0, y: 0, z: 0 }, 3, outMerc)
);

const splatBytes = makeSplatBytes(100_000);
bench('4a. GaussianSplat.decodeScale (100k)', () => decodeScale(splatBytes, 4, 0, 100_000));
bench('4b. GaussianSplat.decodeRotation (100k)', () => decodeRotation(splatBytes, 4, 0, 100_000));

const unwelded = makeUnweldedGeo(50_000);
bench('5. mergeVerticesByPosition (50k verts)', () => mergeVerticesByPosition(unwelded, 1e-4));

const pickSvc = makePickService(5_000);
bench('6. PickService.getFeatureBounds (5k×100)', () => {
  for (let i = 0; i < 100; i++) pickSvc.getFeatureBounds(2500 + i);
});

const fsmBench = makeFeatureStyleBench(400);
bench('7. FeatureStyleManager filter.predicate (400)', () => {
  fsmBench.fsm.applyOverridesToMesh(fsmBench.mesh);
}, 5);

const visBench = makeVisibilityBench(1_000);
bench('8. TileVisibility.update (1k nodes × 10)', () => {
  for (let i = 0; i < 10; i++) visBench.update([200, 200, 150], Math.PI / 4, 900, () => true, { visibleCull: true });
});

const budgetRun = makeBudgetBench(2_000, 1_500);
bench('9. TileBudget.trimBudget (2000→1500)', budgetRun, 5);
