/**
 * P0 + P1 性能优化回归与不变量测试（TDD：先写失败测试 → 确认失败 → 实现 → 全绿）。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { rebuildBlockTextureState, type S3MBlockTile } from '../../packages/s3m-three/src/core/S3MBlockParser.js';
import { assembleTileGeometry } from '../../packages/s3m-three/src/core/TileGeometry.js';
import { textureDecodeIsTrivial } from '../../packages/s3m-three/src/core/TextureDecode.js';
import { createTexture, setCompressedTexturesSupported, setTextureOffThreadDecode } from '../../packages/s3m-three/src/render/TextureFactory.js';
import { buildSplatMesh } from '../../packages/s3m-three/src/render/SplatBuilder.js';
import { createQuadGeometry } from '../../packages/s3m-three/src/render/SplatMaterial.js';
import { SplatLayer } from '../../packages/s3m-three/src/render/viewer/SplatLayer.js';
import { splatDepthOrderAxis } from '../../packages/s3m-three/src/core/SplatSort.js';
import { TileVisibility } from '../../packages/s3m-three/src/tileset/TileVisibility.js';
import { GpuEdgePass } from '../../packages/s3m-three/src/render/GpuEdgePass.js';
import { runWithAuxSceneMaterials } from '../../packages/s3m-three/src/render/analysis/auxScenePass.js';
import { FeatureStyleManager } from '../../packages/s3m-three/src/render/FeatureStyleManager.js';
import { createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial.js';
import { mergeVerticesByPosition } from '../../packages/s3m-three/src/render/MergeVertices.js';
import { buildFeatureEdgeSegments } from '../../packages/s3m-three/src/render/EdgeLines.js';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset.js';
import { S3MWorkerClient } from '../../packages/s3m-three/src/worker/S3MWorkerClient.js';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types.js';
import type { ParsedTile } from '../../packages/s3m-three/src/core/types.js';

describe('P0.1: S3MTileset 驻留瓦片释放原始 tileRef 与 geoRef.vertexPackage', () => {
  test('加载完成后驻留网格仅保留 pickInfo，不再钉住原始 textures 与 vertexPackage', async () => {
    const rawPos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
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
            verticesCount: 3,
            vertexAttributes: [
              { semantic: 'position', components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32', data: new Uint8Array(rawPos.buffer) },
            ],
            attrLocation: { position: 0 },
            instanceCount: 0,
            instanceMode: 0,
            instanceIndex: -1,
          },
          indexPackages: [
            { indexCount: 3, indexType: 0, useIndex: 1, primitiveType: 4, indices: new Uint8Array(new Uint16Array([0, 1, 2]).buffer), passNames: ['m0'] },
          ],
          pickInfo: { 101: { batchId: 0, segments: [{ vertexOffset: 0, vertexCount: 3 }] } },
        },
      },
      textures: {
        t0: { code: 't0', level: 1, width: 4, height: 4, compressType: 0, pixelFormat: 28, data: new Uint8Array(64) },
      },
      materials: { materials: [{ material: { id: 'm0', textureStates: [] } }] },
      pickInfo: {},
      bytesRead: 128,
      bytesTotal: 128,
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
    expect(builtNode).not.toBeNull();

    let meshCount = 0;
    builtNode!.group.traverse((o: any) => {
      if (!o.isMesh) return;
      meshCount++;
      expect(o.userData.tileRef).toBeUndefined();
      expect(o.userData.geoRef?.pickInfo?.[101]?.batchId).toBe(0);
      expect(o.userData.geoRef?.vertexPackage).toBeUndefined();
      expect(o.userData.geoRef?.indexPackages).toBeUndefined();
    });
    expect(meshCount).toBe(1);
    ts.dispose();
  });
});

describe('P0.2: DXT1/DXT5 压缩直传走主线程快路径，跳过 Worker 结构化克隆', () => {
  test('S3TC 支持时 DXT5 直传被判为 trivial 且不触发 offThreadDecode', async () => {
    setCompressedTexturesSupported(true);
    let workerCalls = 0;
    setTextureOffThreadDecode(async () => {
      workerCalls++;
      return null;
    });
    try {
      const dxt5 = {
        code: 'a0',
        level: 1,
        width: 256,
        height: 256,
        compressType: 14,
        pixelFormat: 21,
        flipY: true,
        data: new Uint8Array((256 >> 2) * (256 >> 2) * 16),
      };
      expect(textureDecodeIsTrivial(dxt5, { compressed: true, allowCompressedFlipY: true })).toBe(true);
      expect(textureDecodeIsTrivial(dxt5, { compressed: false })).toBe(false);

      const res = await createTexture(dxt5);
      expect(workerCalls).toBe(0);
      expect(res.texture).toBeInstanceOf(THREE.CompressedTexture);
      expect(res.decoded).toBe('dxt5(c)');
      res.texture?.dispose();
    } finally {
      setTextureOffThreadDecode(null);
      setCompressedTexturesSupported(false);
    }
  });
});

describe('P0.3: S3MWorkerClient 支持 .texblock 离线解析接口', () => {
  test('S3MWorkerClient 原型暴露 parseTexblock 方法', () => {
    expect(typeof S3MWorkerClient.prototype.parseTexblock).toBe('function');
  });
});

describe('P0.4: 消除 S3MBLOCK 死分配 group/groupDim 与无烘焙图时的 aAtlasRect1/aSecUv', () => {
  test('无 uv2 时不分配 group/groupDim/aAtlasRect1/aSecUv，有 uv2 时完整保留', () => {
    const makeTile = (withUv2: boolean): S3MBlockTile => ({
      version: 2.1,
      blockVersion: 2.1,
      blockName: 'b',
      compressedType: 0,
      options: 0,
      groupNode: {
        pageLods: [
          {
            rangeMode: 1,
            rangeValue: 16,
            boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
            childTile: '',
            geodes: [{ matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['g0'] }],
          },
        ],
      },
      geoPackage: {
        g0: {
          vertexPackage: {
            verticesCount: 3,
            vertexAttributes: [
              { semantic: 'position', components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32', data: new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer) },
              { semantic: 'uv', components: 2, stride: 8, offsetInBytes: 0, dtype: 'f32', data: new Uint8Array(new Float32Array([0, 0, 1, 0, 0, 1]).buffer) },
              ...(withUv2
                ? [{ semantic: 'uv2', components: 2, stride: 8, offsetInBytes: 0, dtype: 'f32' as const, data: new Uint8Array(new Float32Array([0, 0, 1, 0, 0, 1]).buffer) }]
                : []),
            ],
            attrLocation: {},
            instanceCount: 0,
            instanceMode: 0,
            instanceIndex: -1,
          },
          indexPackages: [
            { indexCount: 3, indexType: 0, useIndex: 1, primitiveType: 4, indices: new Uint8Array(new Uint16Array([0, 1, 2]).buffer), passNames: ['m0'] },
          ],
        },
      },
      texturePackage: {
        t0: {
          id: 't0',
          level: 0,
          width: 64,
          height: 64,
          compressType: 0,
          pixelFormat: 28,
          data: new Uint8Array(64 * 64 * 4),
          childTexNames: [],
          requestNames: [],
          subTexInfos: [
            {
              subName: 's0',
              offsetX: 0,
              offsetY: 0,
              width: 64,
              height: 64,
              bindings: [
                { geoName: 'g0', vertexOffset: 0, vertexCount: 3, texUnitIndex: 0 },
                ...(withUv2 ? [{ geoName: 'g0', vertexOffset: 0, vertexCount: 3, texUnitIndex: 1 }] : []),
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

    const tNoBake = makeTile(false);
    rebuildBlockTextureState(tNoBake);
    expect(tNoBake.atlasRects?.g0?.group).toBeUndefined();
    expect(tNoBake.atlasRects?.g0?.groupDim).toBeUndefined();
    const asmNoBake = assembleTileGeometry(tNoBake, { batching: true, dedupeCoincident: false });
    expect(asmNoBake.primitives[0]!.attributes.aAtlasRect).toBeDefined();
    expect(asmNoBake.primitives[0]!.attributes.aAtlasRect1).toBeUndefined();
    expect(asmNoBake.primitives[0]!.attributes.aSecUv).toBeUndefined();

    const tWithBake = makeTile(true);
    rebuildBlockTextureState(tWithBake);
    const asmWithBake = assembleTileGeometry(tWithBake, { batching: true, dedupeCoincident: false });
    expect(asmWithBake.primitives[0]!.attributes.aAtlasRect1).toBeDefined();
    expect(asmWithBake.primitives[0]!.attributes.aSecUv).toBeDefined();
  });
});

describe('P0.5: 3DGS 索引四边形、消除 InstancedMesh 死缓冲与 SplatLayer 静止快路径', () => {
  test('createQuadGeometry 使用 4 顶点 + 6 索引覆盖 [-1,1]^2', () => {
    const geo = createQuadGeometry();
    expect(geo.getAttribute('position').count).toBe(4);
    expect(geo.index).not.toBeNull();
    expect(geo.index!.count).toBe(6);
    geo.dispose();
  });

  test('buildSplatMesh 使用 THREE.Mesh 避免 64B/点 instanceMatrix 浪费', () => {
    const N = 16;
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
          position: { array: new Float32Array(N * 3), components: 3, normalized: false },
          aColor: { array: new Float32Array(0), components: 4, normalized: false },
          aBatchId: { array: new Float32Array(0), components: 1, normalized: false },
        },
        index: null,
        bounds: { boxMin: [0, 0, 0], boxMax: [1, 1, 1], sphereCenter: [0, 0, 0], sphereRadius: 1 },
      },
      {
        verticesCount: N,
        vertexAttributes: [
          { semantic: 'gsScale', components: 4, stride: 4, offsetInBytes: 0, dtype: 'u8', data: new Uint8Array(N * 4).fill(128) },
          { semantic: 'gsRotation', components: 4, stride: 4, offsetInBytes: 0, dtype: 'u8', data: new Uint8Array(N * 4).fill(128) },
          { semantic: 'color', components: 4, stride: 4, offsetInBytes: 0, dtype: 'u8', data: new Uint8Array(N * 4).fill(255) },
        ],
        attrLocation: {},
        instanceCount: 0,
        instanceMode: 0,
        instanceIndex: -1,
      },
      undefined,
      1001
    )!;
    expect((built.mesh as any).isInstancedMesh).toBeFalsy();
    expect((built.mesh as any).instanceMatrix).toBeUndefined();
    expect((built.mesh.geometry as THREE.InstancedBufferGeometry).instanceCount).toBe(N);
    built.mesh.geometry.dispose();
    (built.mesh.material as THREE.Material).dispose();
    (built.mesh.userData.splatTexture as THREE.Texture)?.dispose();
  });

  test('SplatLayer.sort 在相机未变且未 markDirty 时直接短路跳过集合遍历', () => {
    const layer = new SplatLayer(() => {});
    const cam = new THREE.PerspectiveCamera(45, 1, 1, 1000);
    cam.position.set(10, 10, 10);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);

    let iterates = 0;
    const iterable: Iterable<THREE.Object3D> = {
      [Symbol.iterator]() {
        iterates++;
        return [][Symbol.iterator]();
      },
    };

    layer.sort(cam, [iterable]);
    expect(iterates).toBe(1);
    layer.sort(cam, [iterable]);
    expect(iterates).toBe(1); // 静止帧零遍历

    layer.markDirty();
    layer.sort(cam, [iterable]);
    expect(iterates).toBe(2);
  });

  test('SplatSort 融合双直方图与原排序结果逐项一致', () => {
    const n = 5000;
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      pos[i * 3] = Math.sin(i * 1.37) * 100;
      pos[i * 3 + 1] = Math.cos(i * 2.13) * 100;
      pos[i * 3 + 2] = ((i * 7919) % 1000) - 500;
    }
    const order = splatDepthOrderAxis(pos, n, 0.3, -0.7, 0.648, 0);
    expect(order.length).toBe(n);
    for (let i = 1; i < n; i++) {
      const a = order[i - 1]! * 3;
      const b = order[i]! * 3;
      const da = 0.3 * pos[a]! - 0.7 * pos[a + 1]! + 0.648 * pos[a + 2]!;
      const db = 0.3 * pos[b]! - 0.7 * pos[b + 1]! + 0.648 * pos[b + 2]!;
      expect(da).toBeLessThanOrEqual(db + 1e-4);
    }
  });
});

describe('P1.7: TileVisibility._childFadeProgress 在 _fadingMeshes === 0 时 O(1) 跳过', () => {
  test('含棱线子对象且 _fadingMeshes === 0 时不触发 child.group.traverse', () => {
    const parentGroup = new THREE.Group();
    const childGroup = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    mesh.material.userData = { uTileFade: { value: 1 } };
    mesh.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()));
    childGroup.add(mesh);
    childGroup.userData._fadingMeshes = 0;

    let traverseCalls = 0;
    const origTraverse = childGroup.traverse.bind(childGroup);
    childGroup.traverse = (cb) => {
      traverseCalls++;
      return origTraverse(cb);
    };

    const nodes = new Map<string, TileNode>();
    nodes.set('root', {
      url: 'root',
      group: parentGroup,
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 100 },
      rangeMode: 1,
      rangeValue: 16,
      childUrl: 'child',
      childUrls: ['child'],
      needRefine: true,
    });
    nodes.set('child', {
      url: 'child',
      group: childGroup,
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 50 },
      rangeMode: 1,
      rangeValue: 16,
      childUrl: null,
      childUrls: [],
      parentUrl: 'root',
      needRefine: false,
    });

    let frame = 0;
    const vis = new TileVisibility({
      nodes,
      failed: new Set(),
      pending: new Set(),
      rootUrls: ['root'],
      parentOf: new Map([['child', 'root']]),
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
    vis.update([0, 0, 10], Math.PI / 4, 900);
    expect(traverseCalls).toBe(0);
  });
});

describe('P1.8: GpuEdgePass 片元复用中心采样 + auxScenePass 静态 InstancedMesh 保留 overrideMaterial', () => {
  test('GpuEdgePass 片元着色器提升中心法线采样并复用深度 d，消除 7 次冗余纹理采样', () => {
    const pass = new GpuEdgePass();
    const fs = pass.material.fragmentShader;
    // normalDelta / depthDelta 不再对 vUv 重复采样
    expect(fs).not.toContain('normalDelta( vUv,');
    expect(fs).not.toContain('depthDelta( vUv,');
    pass.dispose();
  });

  test('auxScenePass 仅含无单体状态静态 InstancedMesh 时保留 scene.overrideMaterial 快路径', () => {
    const scene = new THREE.Scene();
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = createStyledMaterial({});
    scene.add(new THREE.Mesh(geo, mat));
    scene.add(new THREE.InstancedMesh(geo, mat, 4));
    const normalMat = new THREE.MeshNormalMaterial();
    let usedOverride = false;
    runWithAuxSceneMaterials(scene, normalMat, { mode: 'normal' }, () => {
      usedOverride = scene.overrideMaterial === normalMat;
    });
    expect(usedOverride).toBe(true);
  });
});

describe('P1.9: FeatureStyleManager 增量单 SMID 覆写与全量重烤逐 float 一致', () => {
  test('单 SMID 增量更新（translation / rotation / color / opacity / elevation / clear）与全量重烤等价', () => {
    const pickInfo: Record<number, { batchId: number; segments: Array<{ vertexOffset: number; vertexCount: number }> }> = {};
    for (let i = 0; i < 64; i++) {
      pickInfo[i + 1] = { batchId: i, segments: [{ vertexOffset: i * 4, vertexCount: 4 }] };
    }
    const makePair = () => {
      const m = new THREE.Mesh(new THREE.BufferGeometry(), createStyledMaterial({}));
      m.userData.geoRef = { pickInfo };
      const fsm = new FeatureStyleManager(() => 3.2, () => {}, () => {}, () => [m], (x) => fsm.applyOverridesToMesh(x));
      return { m, fsm };
    };

    const inc = makePair();
    const full = makePair();
    // 初始写入若干静态样式
    for (const ctx of [inc, full]) {
      ctx.fsm.setFeatureStyle(5, { color: '#ff0000', elevation: 8 }, [ctx.m]);
      ctx.fsm.setFeatureStyle(10, { opacity: 0.5 }, [ctx.m]);
      ctx.fsm.applyOverridesToMesh(ctx.m);
    }

    // 仅更新 SMID 20 的位移 + 旋转
    inc.fsm.setFeatureStyle(20, { translation: [1.5, -2.25, 3], rotation: 0.7, pivot: [4, 5, 6] }, [inc.m]);
    inc.fsm.flushOverrides();

    full.fsm.setFeatureStyle(20, { translation: [1.5, -2.25, 3], rotation: 0.7, pivot: [4, 5, 6] }, [full.m]);
    full.fsm.applyOverridesToMesh(full.m);

    const incData = (inc.m.material as any).userData.uBatchTex.value.image.data as Float32Array;
    const fullData = (full.m.material as any).userData.uBatchTex.value.image.data as Float32Array;
    expect(Array.from(incData)).toEqual(Array.from(fullData));

    // 移除 SMID 20 后同样逐 float 一致
    inc.fsm.removeFeatureStyle(20, [inc.m]);
    inc.fsm.flushOverrides();
    full.fsm.removeFeatureStyle(20, [full.m]);
    full.fsm.applyOverridesToMesh(full.m);
    expect(Array.from(incData)).toEqual(Array.from(fullData));
  });
});

describe('P1.10: mergeVerticesByPosition 透传 aBatchId，buildFeatureEdgeSegments 一步产出 batchIds', () => {
  test('焊合几何携带 aBatchId 且提取棱线同步产出准确 batchIds', () => {
    const box = new THREE.BoxGeometry(10, 10, 10);
    const vCount = box.getAttribute('position').count;
    box.setAttribute('aBatchId', new THREE.BufferAttribute(new Float32Array(vCount).fill(7), 1));
    const welded = mergeVerticesByPosition(box, 0.005);
    const wb = welded.getAttribute('aBatchId');
    expect(wb).toBeTruthy();
    expect(wb!.getX(0)).toBe(7);

    const outBatchIds: number[] = [];
    const segs = buildFeatureEdgeSegments(welded, null, 55, undefined, outBatchIds);
    expect(segs.length).toBeGreaterThan(0);
    expect(outBatchIds.length).toBe(segs.length / 6);
    expect(outBatchIds.every((id) => id === 7)).toBe(true);
    welded.dispose();
    box.dispose();
  });
});
