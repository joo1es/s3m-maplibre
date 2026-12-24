/**
 * P0 + P1 性能优化专项基准（优化前/后量化对比）：
 *
 *   NODE_OPTIONS= bun run tools/bench/p0-p1-perf-bench.ts
 *
 * 覆盖全部 P0 + P1 优化项：
 *   P0.1  驻留瓦片 userData 引用保留的原始解压字节（tileRef / geoRef.vertexPackage）
 *   P0.2  DXT5 2048×2048 压缩直传判定与主线程解码往返（是否误入 Worker 克隆）
 *   P0.4  S3MBLOCK 100k 顶点非烘焙瓦片：buildAtlasRects + assembleTileGeometry 耗时与总字节占用
 *   P0.5  3DGS 100k 泼溅：buildSplatMesh 显存占用、quad 顶点数、SplatLayer 静止态 100 帧耗时、SplatSort 100k 耗时
 *   P1.6  S3MViewer.resolveDepthMode('auto') 10 数据集 × 1000 帧耗时
 *   P1.7  TileVisibility.update（1000 节点挂棱线子对象，稳态 × 20 帧）耗时
 *   P1.8  GpuEdgePass 片元纹理采样次数 + auxScenePass（500 静态网格 + 1 InstancedMesh × 50 帧）耗时
 *   P1.9  FeatureStyleManager 单体 60fps 动画（500 SMID 网格每帧改 1 个 SMID × 60 帧）耗时
 *   P1.10 EdgeDecorator.ensureEdges（50k 顶点合批网格：焊合 + 提棱 + batchId 回填）耗时
 *   P1.11 TileBudget.trimBudget（2000 节点有限内存/面数预算稳态 × 100 帧）+ 队列清理 500 条耗时
 */
import * as THREE from 'three';
import { rebuildBlockTextureState, type S3MBlockTile } from '../../packages/s3m-three/src/core/S3MBlockParser.js';
import { assembleTileGeometry } from '../../packages/s3m-three/src/core/TileGeometry.js';
import { textureDecodeIsTrivial } from '../../packages/s3m-three/src/core/TextureDecode.js';
import { createTexture, setCompressedTexturesSupported, setTextureOffThreadDecode } from '../../packages/s3m-three/src/render/TextureFactory.js';
import { buildSplatMesh } from '../../packages/s3m-three/src/render/SplatBuilder.js';
import { createQuadGeometry } from '../../packages/s3m-three/src/render/SplatMaterial.js';
import { SplatLayer } from '../../packages/s3m-three/src/render/viewer/SplatLayer.js';
import { splatDepthOrderAxis } from '../../packages/s3m-three/src/core/SplatSort.js';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer.js';
import { TileVisibility } from '../../packages/s3m-three/src/tileset/TileVisibility.js';
import { TileBudget, estimateObjectGeometryBytes } from '../../packages/s3m-three/src/tileset/TileBudget.js';
import { GpuEdgePass } from '../../packages/s3m-three/src/render/GpuEdgePass.js';
import { runWithAuxSceneMaterials } from '../../packages/s3m-three/src/render/analysis/auxScenePass.js';
import { FeatureStyleManager } from '../../packages/s3m-three/src/render/FeatureStyleManager.js';
import { createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial.js';
import { EdgeDecorator } from '../../packages/s3m-three/src/render/viewer/EdgeDecorator.js';
import { Animator } from '../../packages/s3m-three/src/anim/Animator.js';
import { createSharedUniforms, DEFAULT_STYLE } from '../../packages/s3m-three/src/render/StyleMaterial.js';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset.js';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types.js';
import type { ParsedTile } from '../../packages/s3m-three/src/core/types.js';

function benchSync(name: string, fn: () => void, rounds = 11, warmups = 2): number {
  for (let i = 0; i < warmups; i++) fn();
  const times: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const ms = times[rounds >> 1]!;
  console.log(`  ${name.padEnd(56)} ${ms.toFixed(3).padStart(9)} ms`);
  return ms;
}

async function benchAsync(name: string, fn: () => Promise<void>, rounds = 9, warmups = 2): Promise<number> {
  for (let i = 0; i < warmups; i++) await fn();
  const times: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const ms = times[rounds >> 1]!;
  console.log(`  ${name.padEnd(56)} ${ms.toFixed(3).padStart(9)} ms`);
  return ms;
}

const fmtMB = (b: number) => `${(b / (1024 * 1024)).toFixed(2)} MB`;

console.log('\n==================== P0 Benchmarks ====================');

/* ---- P0.1: S3MTileset 驻留瓦片原始缓冲滞留检查 ---- */
{
  const rawBuf = new ArrayBuffer(2 * 1024 * 1024); // 2 MB 原始 S3MB 缓冲模拟
  const rawPos = new Float32Array(rawBuf, 0, 300);
  const rawTex = new Uint8Array(rawBuf, 4096, 1024 * 1024);
  const fakeTile: ParsedTile = {
    version: 3,
    compressedType: 0,
    options: 1,
    groupNode: {
      pageLods: [
        {
          rangeMode: 1,
          rangeValue: 16,
          boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
          childTile: '',
          geodes: [{ matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['sk0'] }],
        },
      ],
    },
    geoPackage: {
      sk0: {
        vertexPackage: {
          verticesCount: 100,
          vertexAttributes: [
            { semantic: 'position', components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32', data: new Uint8Array(rawPos.buffer, 0, 1200) },
          ],
          attrLocation: { position: 0 },
          instanceCount: 0,
          instanceMode: 0,
          instanceIndex: -1,
        },
        indexPackages: [
          { indexCount: 3, indexType: 0, useIndex: 1, primitiveType: 4, indices: new Uint8Array(new Uint16Array([0, 1, 2]).buffer), passNames: ['m0'] },
        ],
        pickInfo: { 101: { batchId: 0, segments: [{ vertexOffset: 0, vertexCount: 100 }] } },
      },
    },
    textures: {
      t0: { code: 't0', level: 1, width: 512, height: 512, compressType: 14, pixelFormat: 21, data: rawTex },
    },
    materials: { materials: [{ material: { id: 'm0', textureStates: [] } }] },
    pickInfo: {},
    bytesRead: rawBuf.byteLength,
    bytesTotal: rawBuf.byteLength,
  };

  let builtNode: TileNode | null = null;
  const ts = new S3MTileset({
    configUrl: 'http://localhost/scp',
    useWorker: false,
    onTile: (n) => {
      builtNode = n;
    },
  });
  (ts as any)._source.load = async () => ({
    tile: fakeTile,
    groupNames: [],
    baseUrl: 'http://localhost/tile0.s3mb',
    isBlock: false,
  });
  await (ts as any)._load('http://localhost/tile0.s3mb');
  let pinnedTileRef = 0;
  let pinnedVertexPkg = 0;
  builtNode!.group.traverse((o: any) => {
    if (o.userData?.tileRef?.textures && Object.keys(o.userData.tileRef.textures).length > 0) pinnedTileRef++;
    if (o.userData?.geoRef?.vertexPackage) pinnedVertexPkg++;
  });
  console.log(`  P0.1 驻留瓦片残留引用 (越低越好): tileRef.textures=${pinnedTileRef}, geoRef.vertexPackage=${pinnedVertexPkg}`);
  ts.dispose();
}

/* ---- P0.2: DXT5 2048×2048 压缩直传是否误派 Worker ---- */
{
  setCompressedTexturesSupported(true);
  let workerCalls = 0;
  // 模拟 structured clone 拷贝开销（真实 postMessage 无 transfer 时会整块复制）
  setTextureOffThreadDecode(async (tex, compressed, maxSize, opts) => {
    workerCalls++;
    const cloned = new Uint8Array(tex.data); // 模拟 structured clone memcpy
    return {
      kind: 'dxt5(c)',
      width: tex.width,
      height: tex.height,
      rgba: null,
      bitmap: null,
      hasAlpha: true,
      blocks: cloned,
      blockFormat: 'dxt5',
    };
  });
  const dxt2k = {
    code: 'atlas2k',
    level: 1,
    width: 2048,
    height: 2048,
    compressType: 14,
    pixelFormat: 21,
    flipY: true,
    data: new Uint8Array((2048 >> 2) * (2048 >> 2) * 16), // 4 MB
  };
  const trivial = textureDecodeIsTrivial(dxt2k, { compressed: true, allowCompressedFlipY: true } as any);
  workerCalls = 0;
  await benchAsync('P0.2 createTexture 2048² DXT5 压缩直传 (×16张)', async () => {
    for (let i = 0; i < 16; i++) {
      const r = await createTexture(dxt2k);
      r.texture?.dispose();
    }
  }, 7, 1);
  console.log(`    → textureDecodeIsTrivial=${trivial}, workerCalls(含预热)=${workerCalls}`);
  setTextureOffThreadDecode(null);
  setCompressedTexturesSupported(false);
}

/* ---- P0.4: S3MBLOCK 100k 顶点非烘焙瓦片构建耗时与属性字节 ---- */
{
  const V = 100_000;
  const posBytes = new Uint8Array(new Float32Array(V * 3).buffer);
  const uvBytes = new Uint8Array(new Float32Array(V * 2).buffer);
  const idxBytes = new Uint8Array(new Uint32Array(V).map((_, i) => i).buffer);

  const makeBlockTile = (): S3MBlockTile => ({
    version: 2.1,
    blockVersion: 2.1,
    blockName: 'bench',
    compressedType: 0,
    options: 0,
    groupNode: {
      pageLods: [
        {
          rangeMode: 1,
          rangeValue: 16,
          boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 100 },
          childTile: '',
          geodes: [
            { matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['g0'] },
            { matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['g1'] },
          ],
        },
      ],
    },
    geoPackage: {
      g0: {
        vertexPackage: {
          verticesCount: V >> 1,
          vertexAttributes: [
            { semantic: 'position', components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32', data: posBytes.subarray(0, (V >> 1) * 12) },
            { semantic: 'uv', components: 2, stride: 8, offsetInBytes: 0, dtype: 'f32', data: uvBytes.subarray(0, (V >> 1) * 8) },
          ],
          attrLocation: { position: 0, uv: 1 },
          instanceCount: 0,
          instanceMode: 0,
          instanceIndex: -1,
        },
        indexPackages: [
          { indexCount: V >> 1, indexType: 1, useIndex: 1, primitiveType: 4, indices: idxBytes.subarray(0, (V >> 1) * 4), passNames: ['m0'] },
        ],
      },
      g1: {
        vertexPackage: {
          verticesCount: V >> 1,
          vertexAttributes: [
            { semantic: 'position', components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32', data: posBytes.subarray(0, (V >> 1) * 12) },
            { semantic: 'uv', components: 2, stride: 8, offsetInBytes: 0, dtype: 'f32', data: uvBytes.subarray(0, (V >> 1) * 8) },
          ],
          attrLocation: { position: 0, uv: 1 },
          instanceCount: 0,
          instanceMode: 0,
          instanceIndex: -1,
        },
        indexPackages: [
          { indexCount: V >> 1, indexType: 1, useIndex: 1, primitiveType: 4, indices: idxBytes.subarray(0, (V >> 1) * 4), passNames: ['m0'] },
        ],
      },
    },
    texturePackage: {
      tex0: {
        id: 'tex0',
        level: 0,
        width: 512,
        height: 512,
        compressType: 14,
        pixelFormat: 21,
        data: new Uint8Array((512 >> 2) * (512 >> 2) * 16),
        childTexNames: [],
        requestNames: [],
        subTexInfos: [
          {
            subName: 's0',
            offsetX: 0,
            offsetY: 0,
            width: 512,
            height: 512,
            bindings: [
              { geoName: 'g0', vertexOffset: 0, vertexCount: V >> 1, texUnitIndex: 0 },
              { geoName: 'g1', vertexOffset: 0, vertexCount: V >> 1, texUnitIndex: 0 },
            ],
          },
        ],
      },
    },
    textures: {},
    materials: { materials: [] },
    pickInfo: {},
    bytesRead: 0,
    bytesTotal: 0,
  });

  let rectBytes = 0;
  let asmAttrBytes = 0;
  benchSync('P0.4 S3MBLOCK rebuildBlockTextureState + assemble (100k)', () => {
    const t = makeBlockTile();
    rebuildBlockTextureState(t);
    let rb = 0;
    for (const r of Object.values(t.atlasRects ?? {})) {
      if (r.uv) rb += r.uv.byteLength;
      if (r.uv2) rb += r.uv2.byteLength;
      if (r.group) rb += r.group.byteLength;
      if (r.groupDim) rb += r.groupDim.byteLength;
    }
    rectBytes = rb;
    const asm = assembleTileGeometry(t, { batching: true, dedupeCoincident: false });
    let ab = 0;
    for (const p of asm.primitives) {
      for (const a of Object.values(p.attributes)) {
        if (a?.array) ab += a.array.byteLength;
      }
    }
    asmAttrBytes = ab;
  }, 7, 1);
  console.log(`    → atlasRects=${fmtMB(rectBytes)}, assembledAttrs=${fmtMB(asmAttrBytes)}`);
}

/* ---- P0.5: 3DGS 100k 泼溅显存、顶点数、SplatLayer 静止态、SplatSort ---- */
{
  const N = 100_000;
  const pos = new Float32Array(N * 3);
  const scaleBytes = new Uint8Array(N * 4);
  const rotBytes = new Uint8Array(N * 4);
  const colorBytes = new Uint8Array(N * 4);
  for (let i = 0; i < N; i++) {
    pos[i * 3] = Math.sin(i * 1.1) * 50;
    pos[i * 3 + 1] = Math.cos(i * 1.7) * 50;
    pos[i * 3 + 2] = (i % 100) * 0.2;
    scaleBytes[i * 4] = 128;
    scaleBytes[i * 4 + 1] = 128;
    scaleBytes[i * 4 + 2] = 128;
    rotBytes[i * 4] = 255;
    rotBytes[i * 4 + 1] = 128;
    rotBytes[i * 4 + 2] = 128;
    rotBytes[i * 4 + 3] = 128;
    colorBytes[i * 4] = 200;
    colorBytes[i * 4 + 1] = 150;
    colorBytes[i * 4 + 2] = 100;
    colorBytes[i * 4 + 3] = 255;
  }
  const built = buildSplatMesh(
    {
      skeletonName: 'sp',
      geoNames: ['sp'],
      primitiveType: 1,
      passNames: [],
      matrix: null,
      vertexCount: N,
      indexCount: 0,
      attributes: {
        position: { array: pos, components: 3, normalized: false },
        aColor: { array: new Float32Array(0), components: 4, normalized: false },
        aBatchId: { array: new Float32Array(0), components: 1, normalized: false },
      },
      index: null,
      bounds: { boxMin: [-50, -50, 0], boxMax: [50, 50, 20], sphereCenter: [0, 0, 10], sphereRadius: 75 },
    },
    {
      verticesCount: N,
      vertexAttributes: [
        { semantic: 'gsScale', components: 4, stride: 4, offsetInBytes: 0, dtype: 'u8', data: scaleBytes },
        { semantic: 'gsRotation', components: 4, stride: 4, offsetInBytes: 0, dtype: 'u8', data: rotBytes },
        { semantic: 'color', components: 4, stride: 4, offsetInBytes: 0, dtype: 'u8', data: colorBytes },
      ],
      attrLocation: {},
      instanceCount: 0,
      instanceMode: 0,
      instanceIndex: -1,
    },
    undefined,
    1001
  )!;
  const quad = createQuadGeometry();
  const quadVerts = quad.getAttribute('position').count;
  const quadIndexed = quad.index != null;
  const splatBytes = estimateObjectGeometryBytes(built.mesh);
  console.log(
    `  P0.5 3DGS (100k): quadVerts=${quadVerts} (indexed=${quadIndexed}), ` +
      `isInstancedMesh=${Boolean((built.mesh as any).isInstancedMesh)}, geoBytes=${fmtMB(splatBytes)}`
  );
  built.mesh.geometry.dispose();
  (built.mesh.material as THREE.Material).dispose();
  (built.mesh.userData.splatTexture as THREE.Texture)?.dispose();
  quad.dispose();

  // SplatLayer 静止态 100 帧（200 个可见泼溅瓦片）
  const splatLayer = new SplatLayer(() => {});
  const splatMeshes: THREE.Object3D[] = [];
  const tinyGeo = createQuadGeometry();
  tinyGeo.instanceCount = 4;
  tinyGeo.setAttribute('iCenter', new THREE.InstancedBufferAttribute(new Float32Array(12), 3));
  tinyGeo.setAttribute('iOrder', new THREE.InstancedBufferAttribute(new Float32Array([0, 1, 2, 3]), 1));
  const tinyMat = new THREE.MeshBasicMaterial();
  for (let i = 0; i < 200; i++) {
    const m = new THREE.Mesh(tinyGeo, tinyMat);
    m.userData.isGaussianSplat = true;
    m.updateMatrixWorld(true);
    splatMeshes.push(m);
  }
  const cam = new THREE.PerspectiveCamera(45, 1, 1, 5000);
  cam.position.set(100, 100, 100);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  const cols = [splatMeshes];
  splatLayer.sort(cam, cols); // 首帧排好
  benchSync('P0.5 SplatLayer.sort 静止态 (200瓦片 × 100帧)', () => {
    for (let f = 0; f < 100; f++) splatLayer.sort(cam, cols);
  }, 11, 2);

  // SplatSort 100k 点轴排序
  const outIdx = new Uint32Array(N);
  benchSync('P0.5 SplatSort.splatDepthOrderAxis (100k splats)', () => {
    splatDepthOrderAxis(pos, N, 0.577, 0.577, -0.577, 0, outIdx);
  }, 15, 3);
}

console.log('\n==================== P1 Benchmarks ====================');

/* ---- P1.6: S3MViewer.resolveDepthMode('auto') ---- */
{
  const viewer = new S3MViewer({ depthMode: 'auto' });
  for (let i = 0; i < 10; i++) {
    viewer.datasets.set(`ds_${i}`, {
      id: `ds_${i}`,
      name: `ds_${i}`,
      visible: true,
      options: { configUrl: `http://localhost/bldg_${i}/config` },
      tileset: {
        isS3MV1: false,
        config: { fileType: 'S3MB', dataType: 'Model', datasetType: 'Building', cacheType: 'S3MBLOCK', fileExtentName: 's3mblock' },
      } as any,
      root: new THREE.Group(),
      offset: [0, 0, 0],
      anchor: null,
      error: null,
    } as any);
  }
  benchSync('P1.6 S3MViewer.resolveDepthMode(auto, 10ds × 1000帧)', () => {
    for (let f = 0; f < 1000; f++) viewer.resolveDepthMode();
  }, 11, 2);
}

/* ---- P1.7: TileVisibility.update 挂棱线子对象稳态 ---- */
{
  const nodeCount = 1000;
  const nodes = new Map<string, TileNode>();
  const parentOf = new Map<string, string>();
  const rootUrls = ['tile_0'];
  const edgeGeo = new THREE.BufferGeometry();
  const edgeMat = new THREE.MeshBasicMaterial();
  for (let i = 0; i < nodeCount; i++) {
    const url = `tile_${i}`;
    const group = new THREE.Group();
    const m = new THREE.Mesh(edgeGeo, new THREE.MeshBasicMaterial());
    m.material.userData = { uTileFade: { value: 1 } };
    // 挂棱线子对象：模拟开启 edges 后的真实场景结构（原扁平快路径会在此击穿）
    const edgeChild = new THREE.Mesh(edgeGeo, edgeMat);
    edgeChild.userData.isThickEdge = true;
    m.add(edgeChild);
    group.add(m);
    group.userData._fadingMeshes = 0;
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
  benchSync('P1.7 TileVisibility.update (1k含棱线子对象 × 20帧)', () => {
    for (let f = 0; f < 20; f++) {
      vis.update([200, 200, 150], Math.PI / 4, 900, () => true, { visibleCull: true });
    }
  }, 9, 2);
}

/* ---- P1.8: GpuEdgePass 片元采样数 + auxScenePass 每帧遍历 ---- */
{
  const pass = new GpuEdgePass();
  const fs = pass.material.fragmentShader;
  const texFetches = (fs.match(/texture\s*\(/g) ?? []).length;
  // 注意：normalDelta/depthDelta 被各调 4 次，静态统计调用点次数
  const normalCalls = (fs.match(/normalDelta\s*\(/g) ?? []).length - 1;
  const depthCalls = (fs.match(/depthDelta\s*\(/g) ?? []).length - 1;
  const hasHoistedCenter = fs.includes('nc =') || fs.includes('vec3 nc');
  console.log(`  P1.8 GpuEdgePass shader: texture()定义=${texFetches}, normalDelta调用=${Math.max(0, normalCalls)}, depthDelta调用=${Math.max(0, depthCalls)}, centerHoisted=${hasHoistedCenter}`);
  pass.dispose();

  const scene = new THREE.Scene();
  const baseGeo = new THREE.BoxGeometry(1, 1, 1);
  const baseMat = createStyledMaterial({});
  for (let i = 0; i < 500; i++) {
    scene.add(new THREE.Mesh(baseGeo, baseMat));
  }
  // 加 1 个无单体状态变化的普通 InstancedMesh
  const inst = new THREE.InstancedMesh(baseGeo, baseMat, 10);
  scene.add(inst);
  const normalMat = new THREE.MeshNormalMaterial();
  let usedOverride = false;
  benchSync('P1.8 auxScenePass (500静态 + 1静态Instanced × 50帧)', () => {
    for (let f = 0; f < 50; f++) {
      runWithAuxSceneMaterials(scene, normalMat, { mode: 'normal' }, () => {
        usedOverride = scene.overrideMaterial === normalMat;
      });
    }
  }, 9, 2);
  console.log(`    → usedOverrideMaterialFastPath=${usedOverride}`);
}

/* ---- P1.9: FeatureStyleManager 500 SMID 网格单 SMID 60fps 动画 ---- */
{
  const smidCount = 500;
  const pickInfo: Record<number, { batchId: number; segments: Array<{ vertexOffset: number; vertexCount: number }> }> = {};
  for (let i = 0; i < smidCount; i++) {
    pickInfo[i + 1] = { batchId: i, segments: [{ vertexOffset: i * 4, vertexCount: 4 }] };
  }
  const mat = createStyledMaterial({});
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
  mesh.userData.geoRef = { pickInfo };
  const fsm = new FeatureStyleManager(
    () => 3.2,
    () => {},
    () => {},
    () => [mesh],
    (m) => fsm.applyOverridesToMesh(m)
  );
  // 预先给 50 个建筑上色，模拟真实场景已有静态样式
  for (let i = 1; i <= 50; i++) fsm.setFeatureStyle(i, { color: '#38bdf8' }, [mesh]);
  fsm.applyOverridesToMesh(mesh);

  benchSync('P1.9 FeatureStyleManager 单SMID动画 (500SMID × 60帧)', () => {
    for (let f = 0; f < 60; f++) {
      fsm.setFeatureStyle(100, { translation: [f * 0.1, f * 0.05, 0] }, [mesh]);
      fsm.flushOverrides();
    }
  }, 11, 2);
}

/* ---- P1.10: EdgeDecorator.ensureEdges (50k 顶点合批网格) ---- */
{
  // 构造 200 栋盒子建筑合批成的 ~48k 顶点网格（带 aBatchId）
  const boxes = 2000;
  const boxGeo = new THREE.BoxGeometry(10, 10, 20);
  const bPos = boxGeo.getAttribute('position') as THREE.BufferAttribute;
  const bIdx = boxGeo.index!;
  const vPerBox = bPos.count; // 24
  const iPerBox = bIdx.count; // 36
  const pos = new Float32Array(boxes * vPerBox * 3);
  const bid = new Float32Array(boxes * vPerBox);
  const idx = new Uint32Array(boxes * iPerBox);
  for (let b = 0; b < boxes; b++) {
    const ox = (b % 50) * 15;
    const oy = ((b / 50) | 0) * 15;
    const vOff = b * vPerBox;
    for (let v = 0; v < vPerBox; v++) {
      pos[(vOff + v) * 3] = bPos.getX(v) + ox;
      pos[(vOff + v) * 3 + 1] = bPos.getY(v) + oy;
      pos[(vOff + v) * 3 + 2] = bPos.getZ(v);
      bid[vOff + v] = b;
    }
    const iOff = b * iPerBox;
    for (let k = 0; k < iPerBox; k++) {
      idx[iOff + k] = bIdx.getX(k) + vOff;
    }
  }
  const bigGeo = new THREE.BufferGeometry();
  bigGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  bigGeo.setAttribute('aBatchId', new THREE.BufferAttribute(bid, 1));
  bigGeo.setIndex(new THREE.BufferAttribute(idx, 1));

  const uniforms = createSharedUniforms();
  const decorator = new EdgeDecorator({
    uniforms,
    style: { ...DEFAULT_STYLE, edges: true },
    styleTarget: { ...DEFAULT_STYLE, edges: true },
    animator: new Animator(),
    pickables: new Map(),
    scene: null,
    renderer: null,
    camera: null,
    authenticate: undefined,
    requestRepaint: () => {},
  });
  decorator.setEdges(true);

  benchSync('P1.10 EdgeDecorator.ensureEdges (48k顶点/24k面)', () => {
    const m = new THREE.Mesh(bigGeo, createStyledMaterial({ uniforms }));
    decorator.ensureEdges(m);
    decorator.removeEdges(m);
    (m.material as THREE.Material).dispose();
  }, 7, 1);
}

/* ---- P1.11: TileBudget 有限预算稳态 + S3MTileset 队列批量清理 ---- */
{
  const totalNodes = 2000;
  const nodes = new Map<string, TileNode>();
  const parentOf = new Map<string, string>();
  const texCache = new Map<string, THREE.Texture>();
  for (let i = 0; i < 200; i++) {
    const dt = new THREE.DataTexture(new Uint8Array(64 * 64 * 4), 64, 64);
    texCache.set(`t_${i}`, dt);
  }
  for (let i = 0; i < totalNodes; i++) {
    const url = `n_${i}`;
    const group = new THREE.Group();
    group.visible = true;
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
      distance: i,
      stats: { meshes: 1, vertices: 300, triangles: 100, memory: 4096 },
    });
  }
  const budget = new TileBudget({
    nodes,
    pending: new Set(),
    textureCache: texCache,
    stats: { tiles: totalNodes, meshes: totalNodes, vertices: totalNodes * 300, triangles: totalNodes * 100, loading: 0, failed: 0, ready: 0, required: 0, datasets: 1, drawCalls: 0, programs: 0, textures: 0, geometries: 0, degradations: [] },
    parentOf,
    onTileRemoved: () => {},
    maxTiles: () => 5000,
    maxTriangles: () => 500_000,
    maxMemory: () => 512 * 1024 * 1024,
    hardCap: () => 7500,
    lodTransition: () => 'binary',
  });
  benchSync('P1.11a TileBudget.trimBudget 稳态 (2000节点 × 100帧)', () => {
    for (let f = 0; f < 100; f++) budget.trimBudget();
  }, 11, 2);

  // P1.11b: S3MTileset._pruneStaleRequests 清理 500 条过时排队
  const ts = new S3MTileset({ configUrl: 'http://localhost/scp', maxTiles: 2000 });
  const parentNode: TileNode = {
    url: 'http://localhost/root.s3mb',
    group: new THREE.Group(),
    sphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
    rangeMode: 1,
    rangeValue: 16,
    childUrl: null,
    childUrls: [],
    needRefine: false,
  };
  ts.nodes.set(parentNode.url, parentNode);
  benchSync('P1.11b S3MTileset._pruneStaleRequests (500过时队列)', () => {
    const q = (ts as any)._queue as string[];
    const qs = (ts as any)._queueSet as Set<string>;
    const qp = (ts as any)._queuePriority as Map<string, number>;
    const pOf = (ts as any)._parentOf as Map<string, string>;
    for (let i = 0; i < 500; i++) {
      const u = `http://localhost/c_${i}.s3mb`;
      q.push(u);
      qs.add(u);
      qp.set(u, i);
      pOf.set(u, parentNode.url);
    }
    (ts as any)._pruneStaleRequests();
  }, 15, 3);

  // P1.11c: S3MTileset._pumpRoots (200 未载根候选 + 500 驻留子瓦 × 100 帧)
  const tsRoots = new S3MTileset({ configUrl: 'http://localhost/scp', maxTiles: 2000 });
  const cands: Array<{ url: string; center: { x: number; y: number; z: number }; radius: number; rangeValue: number }> = [];
  for (let i = 0; i < 200; i++) {
    cands.push({ url: `http://localhost/r_${i}.s3mb`, center: { x: 50_000 + i * 100, y: 50_000, z: 0 }, radius: 10, rangeValue: 10 });
  }
  (tsRoots as any)._rootCandidates = cands;
  for (let i = 0; i < 500; i++) {
    const u = `http://localhost/sub_${i}.s3mb`;
    tsRoots.nodes.set(u, {
      url: u,
      group: new THREE.Group(),
      sphere: { center: { x: i, y: 0, z: 0 }, radius: 10 },
      rangeMode: 1,
      rangeValue: 16,
      childUrl: null,
      childUrls: [],
      needRefine: false,
    });
    (tsRoots as any)._rootOf.set(u, `http://localhost/r_${i % 20}.s3mb`);
  }
  benchSync('P1.11c S3MTileset._pumpRoots (200候选+500节点 × 100帧)', () => {
    for (let f = 0; f < 100; f++) {
      (tsRoots as any)._pumpRoots(() => false);
    }
  }, 11, 2);
  tsRoots.dispose();
  ts.dispose();
}
