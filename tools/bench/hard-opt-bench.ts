/**
 * 硬优化前后对照基准（借鉴 deck.gl / luma.gl 渲染与内存优化）：
 *   1. TileGeometry.deinterleave —— 100k 交错顶点（f32×3 pos + f32×3 normal + f32×2 uv + u8×4 color）
 *   2. TileGeometry.assembleTileGeometry（单骨架补算法线 50k 顶点 / 100k 三角形）
 *   3. TileGeometry.assembleTileGeometry（16 Geode 非单位矩阵合批 100k 顶点）
 *   4. TileGeometry 顶点属性硬件归一化压缩（compressAttributes: false vs true，测 CPU 与显存占用）
 *   5. Picker.pick 悬停连续拾取（500 网格 × 60 次 hover，默认 vs cachePatchSize: 32）
 *
 * 运行：
 *   NODE_OPTIONS= bun run bench:hard-opt
 *   NODE_OPTIONS= bun run bench:hard-opt:check   # 超阈值退出码 1（CI 用）
 */
import * as THREE from 'three';
import {
  assembleTileGeometry,
  deinterleave,
  type PlainAttribute,
  type PrimitiveData,
} from '../../packages/s3m-three/src/core/TileGeometry';
import { Picker } from '../../packages/s3m-three/src/render/Picker';
import type { ParsedTile, VertexAttribute } from '../../packages/s3m-three/src/core/types';

const CHECK = process.argv.includes('--check');
const ROUNDS = 11;

function bench(name: string, fn: () => void, budgetMs?: number, rounds = ROUNDS): { ms: number; ok: boolean } {
  for (let i = 0; i < 3; i++) fn();
  const times: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const ms = times[rounds >> 1]!;
  const ok = budgetMs === undefined ? true : ms <= budgetMs;
  const mark = budgetMs === undefined ? '    ' : ok ? 'ok  ' : 'SLOW';
  const suffix = budgetMs === undefined ? '' : `   (预算 ${budgetMs} ms)`;
  console.log(`${mark} ${name.padEnd(50)} ${ms.toFixed(3).padStart(9)} ms${suffix}`);
  return { ms, ok };
}

function measurePrimitivesBytes(primitives: PrimitiveData[]): { total: number; attrs: Record<string, number> } {
  const attrs: Record<string, number> = {};
  let total = 0;
  for (const p of primitives) {
    for (const [k, v] of Object.entries(p.attributes) as Array<[string, PlainAttribute | undefined]>) {
      if (!v?.array) continue;
      const b = v.array.byteLength;
      attrs[k] = (attrs[k] ?? 0) + b;
      total += b;
    }
    if (p.index) {
      attrs.index = (attrs.index ?? 0) + p.index.byteLength;
      total += p.index.byteLength;
    }
  }
  return { total, attrs };
}

/* ---------------------------------------------------------- 构造确定性测试数据 */

/** 1. 100k 交错顶点（stride = 36 B: pos f32×3 + normal f32×3 + uv f32×2 + color u8×4） */
function makeInterleavedStreams(vertexCount: number): {
  pos: VertexAttribute;
  normal: VertexAttribute;
  uv: VertexAttribute;
  color: VertexAttribute;
} {
  const stride = 36;
  const buf = new ArrayBuffer(vertexCount * stride);
  const dv = new DataView(buf);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < vertexCount; i++) {
    const o = i * stride;
    dv.setFloat32(o, (i % 500) * 0.5, true);
    dv.setFloat32(o + 4, ((i / 500) | 0) * 0.5, true);
    dv.setFloat32(o + 8, (i % 37) * 0.3, true);
    dv.setFloat32(o + 12, 0.57735, true);
    dv.setFloat32(o + 16, 0.57735, true);
    dv.setFloat32(o + 20, 0.57735, true);
    dv.setFloat32(o + 24, (i % 64) / 64, true);
    dv.setFloat32(o + 28, ((i >> 6) % 64) / 64, true);
    bytes[o + 32] = (i * 17) & 255;
    bytes[o + 33] = (i * 31) & 255;
    bytes[o + 34] = (i * 47) & 255;
    bytes[o + 35] = 255;
  }
  return {
    pos: { semantic: 'position', components: 3, dtype: 'f32', stride, offsetInBytes: 0, data: bytes },
    normal: { semantic: 'normal', components: 3, dtype: 'f32', stride, offsetInBytes: 12, data: bytes },
    uv: { semantic: 'uv', components: 2, dtype: 'f32', stride, offsetInBytes: 24, data: bytes },
    color: { semantic: 'color', components: 4, dtype: 'u8', stride, offsetInBytes: 32, data: bytes },
  };
}

/** 2. 单骨架无预算法线（grid 网格，约 50k 顶点 / ~100k 三角形） */
function makeGridTileNoNormal(nx: number, ny: number): ParsedTile {
  const vCount = nx * ny;
  const pos = new Float32Array(vCount * 3);
  const uv = new Float32Array(vCount * 2);
  const color = new Uint8Array(vCount * 4);
  const batch = new Float32Array(vCount);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      pos[i * 3] = x * 0.5;
      pos[i * 3 + 1] = y * 0.5;
      pos[i * 3 + 2] = Math.sin(x * 0.1) * Math.cos(y * 0.1) * 4;
      uv[i * 2] = x / nx;
      uv[i * 2 + 1] = y / ny;
      color[i * 4] = (x * 3) & 255;
      color[i * 4 + 1] = (y * 5) & 255;
      color[i * 4 + 2] = 200;
      color[i * 4 + 3] = 255;
      batch[i] = i % 512;
    }
  }
  const triCount = (nx - 1) * (ny - 1) * 2;
  const idx = new Uint32Array(triCount * 3);
  let w = 0;
  for (let y = 0; y < ny - 1; y++) {
    for (let x = 0; x < nx - 1; x++) {
      const a = y * nx + x;
      const b = a + 1;
      const c = a + nx;
      const d = c + 1;
      idx[w++] = a; idx[w++] = b; idx[w++] = d;
      idx[w++] = a; idx[w++] = d; idx[w++] = c;
    }
  }
  return {
    version: 3,
    compressedType: 0,
    options: 0,
    groupNode: { pageLods: [{ geodes: [{ matrix: null, skeletonNames: ['grid'] }] }] },
    geoPackage: {
      grid: {
        vertexPackage: {
          verticesCount: vCount,
          vertexAttributes: [
            { semantic: 'position', components: 3, dtype: 'f32', stride: 12, offsetInBytes: 0, data: new Uint8Array(pos.buffer) },
            { semantic: 'uv', components: 2, dtype: 'f32', stride: 8, offsetInBytes: 0, data: new Uint8Array(uv.buffer) },
            { semantic: 'color', components: 4, dtype: 'u8', stride: 4, offsetInBytes: 0, data: color },
            { semantic: 'batchId', components: 1, dtype: 'f32', stride: 4, offsetInBytes: 0, data: new Uint8Array(batch.buffer) },
          ],
          instanceIndex: -1,
        },
        indexPackages: [
          { primitiveType: 4, indexCount: idx.length, indexType: 1, useIndex: 1, indices: new Uint8Array(idx.buffer), passNames: ['M0'] },
        ],
      },
    },
    textures: {},
    materials: { materials: [{ material: { id: 'M0', textureStates: [] } }] },
    pickInfo: {},
    bytesRead: 0,
    bytesTotal: 0,
  } as unknown as ParsedTile;
}

/** 3. 16 Geode 非单位矩阵合批（总计 100k 顶点，带 pos + normal + uv + color + batchId） */
function makeMultiGeodeTile(geodeCount: number, vertsPerGeode: number): ParsedTile {
  const geoPackage: Record<string, unknown> = {};
  const geodes: Array<{ matrix: number[]; skeletonNames: string[] }> = [];

  for (let g = 0; g < geodeCount; g++) {
    const pos = new Float32Array(vertsPerGeode * 3);
    const norm = new Float32Array(vertsPerGeode * 3);
    const uv = new Float32Array(vertsPerGeode * 2);
    const col = new Uint8Array(vertsPerGeode * 4);
    const bid = new Float32Array(vertsPerGeode);
    const idx = new Uint16Array(vertsPerGeode);
    for (let i = 0; i < vertsPerGeode; i++) {
      pos[i * 3] = (i % 80) * 0.4;
      pos[i * 3 + 1] = ((i / 80) | 0) * 0.4;
      pos[i * 3 + 2] = (i % 11) * 0.2;
      norm[i * 3] = 0.267261;
      norm[i * 3 + 1] = 0.534522;
      norm[i * 3 + 2] = 0.801784;
      uv[i * 2] = (i % 80) / 80;
      uv[i * 2 + 1] = ((i / 80) | 0) / 80;
      col[i * 4] = 220;
      col[i * 4 + 1] = 210;
      col[i * 4 + 2] = 200;
      col[i * 4 + 3] = 255;
      bid[i] = g * 64 + (i % 64);
      idx[i] = i;
    }
    const name = `skel_${g}`;
    geoPackage[name] = {
      vertexPackage: {
        verticesCount: vertsPerGeode,
        vertexAttributes: [
          { semantic: 'position', components: 3, dtype: 'f32', stride: 12, offsetInBytes: 0, data: new Uint8Array(pos.buffer) },
          { semantic: 'normal', components: 3, dtype: 'f32', stride: 12, offsetInBytes: 0, data: new Uint8Array(norm.buffer) },
          { semantic: 'uv', components: 2, dtype: 'f32', stride: 8, offsetInBytes: 0, data: new Uint8Array(uv.buffer) },
          { semantic: 'color', components: 4, dtype: 'u8', stride: 4, offsetInBytes: 0, data: col },
          { semantic: 'batchId', components: 1, dtype: 'f32', stride: 4, offsetInBytes: 0, data: new Uint8Array(bid.buffer) },
        ],
        instanceIndex: -1,
      },
      indexPackages: [
        { primitiveType: 4, indexCount: idx.length, indexType: 0, useIndex: 1, indices: new Uint8Array(idx.buffer), passNames: ['M_SHARED'] },
      ],
    };
    const angle = g * 0.2;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    // 非单位旋转 + 平移矩阵（列主序）
    geodes.push({
      matrix: [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, g * 40, g * 15, 0, 1],
      skeletonNames: [name],
    });
  }

  return {
    version: 3,
    compressedType: 0,
    options: 0,
    groupNode: { pageLods: [{ geodes }] },
    geoPackage,
    textures: {},
    materials: { materials: [{ material: { id: 'M_SHARED', textureStates: [] } }] },
    pickInfo: {},
    bytesRead: 0,
    bytesTotal: 0,
  } as unknown as ParsedTile;
}

/** 5. Picker 悬停基准（500 网格场景 + Mock WebGLRenderer 统计 render/readPixels 次数） */
function makePickerBench(meshCount: number, cachePatchSize?: number) {
  let renderCalls = 0;
  let readPixelsCalls = 0;
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  const viewport = new THREE.Vector4(0, 0, 1920, 1080);
  const clearColor = new THREE.Color(0, 0, 0);
  let clearAlpha = 0;

  const mockRenderer = {
    domElement: { width: 1920, height: 1080, clientWidth: 1920, clientHeight: 1080 },
    toneMapping: THREE.NoToneMapping,
    outputColorSpace: THREE.SRGBColorSpace,
    autoClear: true,
    getRenderTarget: () => currentTarget,
    setRenderTarget: (t: THREE.WebGLRenderTarget | null) => { currentTarget = t; },
    getViewport: (out: THREE.Vector4) => out.copy(viewport),
    setViewport: (v: THREE.Vector4) => { viewport.copy(v); },
    getClearColor: (out: THREE.Color) => out.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: (c: THREE.Color | number, a = 1) => {
      if (typeof c === 'number') clearColor.setHex(c);
      else clearColor.copy(c);
      clearAlpha = a;
    },
    clear: () => {},
    resetState: () => {},
    render: (_scene: THREE.Scene, _camera: THREE.Camera) => { renderCalls++; },
    readRenderTargetPixels: (
      _rt: THREE.WebGLRenderTarget,
      _x: number,
      _y: number,
      width: number,
      height: number,
      out: Uint8Array
    ) => {
      readPixelsCalls++;
      // 写入确定性的合法编码 (objectId = 42, batchId = 7)
      const n = width * height;
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        out[o] = 43;
        out[o + 1] = 0;
        out[o + 2] = 8;
        out[o + 3] = 0;
      }
    },
  } as unknown as THREE.WebGLRenderer;

  const scene = new THREE.Scene();
  const geo = new THREE.BoxGeometry(10, 10, 20);
  geo.computeBoundingSphere();
  const mat = new THREE.MeshBasicMaterial();
  for (let i = 0; i < meshCount; i++) {
    const m = new THREE.Mesh(geo, mat);
    m.position.set((i % 25) * 20 - 250, ((i / 25) | 0) * 20 - 200, 0);
    m.updateMatrixWorld(true);
    m.userData = { pickId: i, sphereTrusted: true };
    // 挂一个不可拾取的棱线子对象（模拟真实城市瓦片）
    const edge = new THREE.Mesh(geo, mat);
    m.add(edge);
    scene.add(m);
  }

  const camera = new THREE.PerspectiveCamera(45, 1920 / 1080, 1, 5000);
  camera.position.set(0, -300, 250);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();

  const opts: Record<string, unknown> = {};
  if (cachePatchSize && cachePatchSize > 0) opts.cachePatchSize = cachePatchSize;
  const picker = new Picker(mockRenderer, opts as { size?: number });

  return {
    picker,
    scene,
    camera,
    resetCounters: () => { renderCalls = 0; readPixelsCalls = 0; },
    getCounters: () => ({ renderCalls, readPixelsCalls }),
  };
}

/* ---------------------------------------------------------- 运行基准 */

console.log('\n==================== Hard Optimization Benchmark ====================');
let allOk = true;

console.log('\n[1] TileGeometry.deinterleave（100k 交错顶点，stride=36B）');
const streams = makeInterleavedStreams(100_000);
allOk =
  bench(
    'deinterleave pos(f32×3)+norm(f32×3)+uv(f32×2)+col(u8×4)',
    () => {
      deinterleave(streams.pos);
      deinterleave(streams.normal);
      deinterleave(streams.uv);
      deinterleave(streams.color);
    },
    25
  ).ok && allOk;

console.log('\n[2] assembleTileGeometry — 单骨架无预算法线（224×224 = 50k 顶点 / 100k 面）');
const gridTile = makeGridTileNoNormal(224, 224);
let gridRes = assembleTileGeometry(gridTile, { dedupeCoincident: false });
allOk =
  bench(
    '默认模式 (Float32 attrs, dedupe=false)',
    () => {
      gridRes = assembleTileGeometry(gridTile, { dedupeCoincident: false });
    },
    30
  ).ok && allOk;
const gridMemDefault = measurePrimitivesBytes(gridRes.primitives);
console.log(`    → 显存占用: ${(gridMemDefault.total / 1024 / 1024).toFixed(2)} MB`, gridMemDefault.attrs);

let gridResComp = assembleTileGeometry(gridTile, { dedupeCoincident: false, compressAttributes: true });
allOk =
  bench(
    '压缩模式 (compressAttributes=true)',
    () => {
      gridResComp = assembleTileGeometry(gridTile, { dedupeCoincident: false, compressAttributes: true });
    },
    30
  ).ok && allOk;
const gridMemComp = measurePrimitivesBytes(gridResComp.primitives);
const gridSaveRatio = 1 - gridMemComp.total / gridMemDefault.total;
if (gridSaveRatio < 0.2) allOk = false;
console.log(
  `    → 显存占用: ${(gridMemComp.total / 1024 / 1024).toFixed(2)} MB (节省 ${(gridSaveRatio * 100).toFixed(1)}%)`,
  gridMemComp.attrs
);

console.log('\n[3] assembleTileGeometry — 16 Geode 矩阵合批（100k 顶点）');
const multiTile = makeMultiGeodeTile(16, 6_250);
let multiRes = assembleTileGeometry(multiTile, { dedupeCoincident: false });
allOk =
  bench(
    '默认模式 (Float32 attrs, 16 geodes → 1 mesh)',
    () => {
      multiRes = assembleTileGeometry(multiTile, { dedupeCoincident: false });
    },
    45
  ).ok && allOk;
const multiMemDefault = measurePrimitivesBytes(multiRes.primitives);
console.log(`    → 显存占用: ${(multiMemDefault.total / 1024 / 1024).toFixed(2)} MB`, multiMemDefault.attrs);

let multiResComp = assembleTileGeometry(multiTile, { dedupeCoincident: false, compressAttributes: true });
allOk =
  bench(
    '压缩模式 (compressAttributes=true, 16 geodes)',
    () => {
      multiResComp = assembleTileGeometry(multiTile, { dedupeCoincident: false, compressAttributes: true });
    },
    55
  ).ok && allOk;
const multiMemComp = measurePrimitivesBytes(multiResComp.primitives);
const multiSaveRatio = 1 - multiMemComp.total / multiMemDefault.total;
if (multiSaveRatio < 0.3) allOk = false;
console.log(
  `    → 显存占用: ${(multiMemComp.total / 1024 / 1024).toFixed(2)} MB (节省 ${(multiSaveRatio * 100).toFixed(1)}%)`,
  multiMemComp.attrs
);

console.log('\n[4] Picker.pick — 500 网格场景 × 60 次 Hover 拾取');
// 模式 A：鼠标从 (960, 540) 附近 24×24 像素范围内微移 60 次（典型悬停查看单体属性）
const hoverLocal: Array<[number, number]> = [[960, 540]];
for (let i = 1; i < 60; i++) {
  hoverLocal.push([960 + ((i * 7) % 24) - 12, 540 + ((i * 5) % 24) - 12]);
}
// 模式 B：鼠标连续横扫 60 像素（每帧 1px 移动）
const hoverSweep: Array<[number, number]> = [];
for (let i = 0; i < 60; i++) hoverSweep.push([900 + i, 540 + (i % 5)]);

const pBase = makePickerBench(500);
bench('默认模式 (无缓存, 60 次局部 hover)', () => {
  for (const [x, y] of hoverLocal) pBase.picker.pick(pBase.scene, pBase.camera, x, y);
});
pBase.resetCounters();
for (const [x, y] of hoverLocal) pBase.picker.pick(pBase.scene, pBase.camera, x, y);
console.log('    → 默认模式 GPU 统计:', pBase.getCounters());

const pCache = makePickerBench(500, 32);
allOk =
  bench(
    '区域缓存 (cachePatchSize=32, 60 次局部 hover)',
    () => {
      pCache.picker.invalidateCache();
      for (const [x, y] of hoverLocal) pCache.picker.pick(pCache.scene, pCache.camera, x, y);
    },
    5
  ).ok && allOk;
pCache.picker.invalidateCache();
pCache.resetCounters();
for (const [x, y] of hoverLocal) pCache.picker.pick(pCache.scene, pCache.camera, x, y);
const localCounts = pCache.getCounters();
if (localCounts.renderCalls !== 1 || localCounts.readPixelsCalls !== 1) allOk = false;
console.log('    → 局部 hover GPU 统计:', localCounts);

allOk =
  bench(
    '区域缓存 (cachePatchSize=32, 60px 连续横扫)',
    () => {
      pCache.picker.invalidateCache();
      for (const [x, y] of hoverSweep) pCache.picker.pick(pCache.scene, pCache.camera, x, y);
    },
    15
  ).ok && allOk;
pCache.picker.invalidateCache();
pCache.resetCounters();
for (const [x, y] of hoverSweep) pCache.picker.pick(pCache.scene, pCache.camera, x, y);
const sweepCounts = pCache.getCounters();
if (sweepCounts.renderCalls > 5 || sweepCounts.readPixelsCalls > 5) allOk = false;
console.log('    → 连续横扫 GPU 统计:', sweepCounts);

if (CHECK && !allOk) {
  console.error('\n有硬优化基准超出预算或未达显存/GPU 减负不变量。');
  process.exit(1);
}
console.log(allOk ? '\n全部在预算内。' : '\n有项目超出预算（未开 --check，仅提示）。');
