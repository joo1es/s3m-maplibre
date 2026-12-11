/**
 * 专项深挖基准对比：
 *   1. 大合批网格（10 万面 / 40 万面）CPU 射线求交：原生 THREE.Raycaster vs PickService (BVH + 球粗筛 + 早停)
 *   2. 棱线位置→batchId 建表与查询（5 万顶点 + 2 万棱线段）：Map<string, number> vs Int32SpatialMap
 *   3. pickPoint.canvasPointFromClient 在 CSS transform 下连续 100 次 hover
 */
import * as THREE from 'three';
import { PickService } from '../../packages/s3m-three/src/render/viewer/PickService';
import { FeatureStyleManager } from '../../packages/s3m-three/src/render/FeatureStyleManager';
import { buildPositionBatchMap, buildPositionBatchLookup } from '../../packages/s3m-three/src/render/EdgeLines';
import { positionQuantKey } from '../../packages/s3m-three/src/render/MergeVertices';

function bench(name: string, fn: () => void, rounds = 15): number {
  for (let i = 0; i < 3; i++) fn();
  const t: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    fn();
    t.push(performance.now() - t0);
  }
  t.sort((a, b) => a - b);
  const ms = t[rounds >> 1]!;
  console.log(`${name.padEnd(50)} ${ms.toFixed(3).padStart(9)} ms`);
  return ms;
}

/* 1. 大合批瓦片网格（模拟真实倾斜摄影 / BIM 合批：200 块 × 2,000 面 = 400,000 面） */
const scene = new THREE.Scene();
const fsm = new FeatureStyleManager(() => 3.2, () => {}, () => {});
const picks = new PickService({
  picker: null,
  camera: null,
  scene,
  canvas: null,
  style: { floorHeight: 3.2 },
  sceneAnchor: null,
  datasets: new Map(),
  featureStyleManager: fsm,
  smidMeshes: new Map(),
  lngLatFromWorld: () => [0, 0],
  toCanonicalScene: (p) => p,
  gpuPathPoseAt: () => null,
  isFeatureHidden: () => false,
});

// 每块网格 ~2048 个三角形，200 块共 ~409,600 个三角形
const sharedGeo = new THREE.SphereGeometry(12, 32, 32);
const mat = new THREE.MeshBasicMaterial();
const allMeshes: THREE.Mesh[] = [];
for (let i = 0; i < 200; i++) {
  const m = new THREE.Mesh(sharedGeo, mat);
  m.position.set((i % 20) * 30 - 300, Math.floor(i / 20) * 30 - 150, 0);
  m.updateMatrixWorld(true);
  scene.add(m);
  picks.pickables.set(i, { datasetId: 'ds', mesh: m, tile: 't', skeletonName: 's' });
  allMeshes.push(m);
}

// 100k 面单块大合批瓦片（用于 intersectMeshAtRay）
const bigTileGeo = new THREE.SphereGeometry(50, 224, 224); // ~100,352 tris
const bigTileMesh = new THREE.Mesh(bigTileGeo, mat);
bigTileMesh.updateMatrixWorld(true);
const singleRay = new THREE.Ray(new THREE.Vector3(-120, 0, 5), new THREE.Vector3(1, 0.05, 0).normalize());

const rcNative = new THREE.Raycaster();
const origin: [number, number, number] = [-350, -30, 2];
const dir: [number, number, number] = [1, 0.12, 0];

console.log('\n=== 专项 A：CPU 射线求交（BVH + 世界包围球排序早停） ===');
const tNative400k = bench('原生 THREE.Raycaster (410k 面 · 200 网格)', () => {
  rcNative.set(new THREE.Vector3(...origin), new THREE.Vector3(...dir).normalize());
  rcNative.near = 0;
  rcNative.far = 800;
  rcNative.intersectObjects(allMeshes, false);
});
const tBvh400k = bench('PickService.raycastDistance (410k 面 · BVH)', () => {
  picks.raycastDistance(origin, dir, 800);
});
console.log(`→ 加速倍数: ${(tNative400k / tBvh400k).toFixed(1)}×\n`);

const tNative100k = bench('原生 THREE.Raycaster 单块 100k 面瓦片', () => {
  rcNative.ray.copy(singleRay);
  rcNative.near = 0;
  rcNative.far = Infinity;
  rcNative.intersectObject(bigTileMesh, false);
});
const tBvh100k = bench('PickService.intersectMeshAtRay (100k 面 · BVH)', () => {
  picks.intersectMeshAtRay(bigTileMesh, singleRay);
});
console.log(`→ 加速倍数: ${(tNative100k / tBvh100k).toFixed(1)}×\n`);

/* 2. 棱线位置→batchId 建表 + 20k 棱线段查询 */
console.log('=== 专项 B：棱线 batchId 回填（Int32SpatialMap） ===');
const vCount = 50_000;
const pos = new Float32Array(vCount * 3);
const bid = new Float32Array(vCount);
for (let i = 0; i < vCount; i++) {
  pos[i * 3] = (i % 500) * 0.5;
  pos[i * 3 + 1] = Math.floor(i / 500) * 0.5;
  pos[i * 3 + 2] = (i % 13) * 0.25;
  bid[i] = i % 200;
}
const edgeGeo = new THREE.BufferGeometry();
edgeGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
edgeGeo.setAttribute('aBatchId', new THREE.BufferAttribute(bid, 1));
const segCount = 20_000;
const segs = new Float32Array(segCount * 6);
for (let i = 0; i < segCount; i++) {
  const v = (i * 2) % vCount;
  segs[i * 6] = pos[v * 3]!;
  segs[i * 6 + 1] = pos[v * 3 + 1]!;
  segs[i * 6 + 2] = pos[v * 3 + 2]!;
}
const TOL = 0.005;
const tEdgeStr = bench('旧版 buildPositionBatchMap + positionQuantKey', () => {
  const m = buildPositionBatchMap(edgeGeo, TOL)!;
  let sum = 0;
  for (let i = 0; i < segCount; i++) {
    const s = i * 6;
    sum += m.get(positionQuantKey(segs[s]!, segs[s + 1]!, segs[s + 2]!, 1 / TOL)) ?? -1;
  }
  return sum;
}, 9);
const tEdgeInt = bench('新版 buildPositionBatchLookup (Int32SpatialMap)', () => {
  const m = buildPositionBatchLookup(edgeGeo, TOL)!;
  let sum = 0;
  for (let i = 0; i < segCount; i++) {
    const s = i * 6;
    sum += m.get(segs[s]!, segs[s + 1]!, segs[s + 2]!) ?? -1;
  }
  return sum;
}, 9);
console.log(`→ 加速倍数: ${(tEdgeStr / tEdgeInt).toFixed(1)}×\n`);
