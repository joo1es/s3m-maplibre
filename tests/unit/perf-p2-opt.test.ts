/**
 * P2 性能优化与 bug 修复单测（TDD：先写失败测试 → 确认失败 → 实现 → 全绿）：
 * 1. PickService.getFeatureBounds 正确消费 toCanonicalScene 返回值（修 perTilePlacement 偏移 bug）
 * 2. MeshBVH.raycastAll + PickService.drillPick 走 BVH 穿透求交，与原生 Raycaster 等价
 * 3. MeshBVH 构造后释放过量底层 ArrayBuffer（不再永久钉住 2× 扩容缓冲）
 * 4. DepthPass.captureRadialCube 支持单次 3×2 图集回读（6 次同步 readPixels → 1 次）+ readFlipped 原地翻转
 * 5. skylineFromDepth 行主序扫描结果逐项等价；OrthoProjection 复用中间矩阵不污染多次调用返回值
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { MeshBVH, getOrBuildMeshBVH } from '../../packages/s3m-three/src/render/MeshBVH.js';
import { PickService } from '../../packages/s3m-three/src/render/viewer/PickService.js';
import { captureRadialCube, captureSkylineDepth } from '../../packages/s3m-three/src/render/analysis/DepthPass.js';
import { skylineFromDepth } from '../../packages/s3m-three/src/analysis/skyline.js';
import { buildBlendedMVP, buildNearScaledMVP, buildOrthoMVP } from '../../packages/s3m-three/src/render/OrthoProjection.js';
import { packRGBADepth } from '../../packages/s3m-three/src/analysis/depth.js';

describe('P2.1: PickService.getFeatureBounds 修复 toCanonicalScene 返回值丢弃 + drillPick 走 MeshBVH', () => {
  test('getFeatureBounds 在 toCanonicalScene 返回独立 scratch 向量时不丢弃变换结果', () => {
    const geo = new THREE.BoxGeometry(10, 10, 10);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    mesh.userData = {
      pickId: 1,
      geoRef: {
        pickInfo: {
          101: { batchId: 0, segments: [{ vertexOffset: 0, vertexCount: geo.getAttribute('position').count }] },
        },
      },
    };

    const scratch = new THREE.Vector3();
    const picks = new PickService({
      scene: new THREE.Scene(),
      camera: new THREE.PerspectiveCamera(),
      canvas: { clientWidth: 800, clientHeight: 600, width: 800, height: 600 } as HTMLCanvasElement,
      picker: null,
      style: { floorHeight: 3 },
      sceneAnchor: { x: 0, y: 0, altitude: 0, meterInMercator: 1e-5 } as any,
      datasets: new Map(),
      smidMeshes: new Map([[101, new Set([mesh])]]),
      featureStyleManager: { getFeatureEffectiveOffset: () => ({}) } as any,
      isFeatureHidden: () => false,
      gpuPathPoseAt: () => null,
      lngLatFromWorld: (mx: number, my: number): [number, number] => [116.4 + mx, 39.9 - my],
      // 模拟 TilePlacement.toCanonicalScene：写入内部 scratch 返回，不原地修改入参 p
      toCanonicalScene: (p: THREE.Vector3) => scratch.set(p.x + 1000, p.y + 2000, p.z),
    });
    picks.pickables.set(1, { mesh, datasetId: 'd', skeletonName: 'sk' });

    const bounds = picks.getFeatureBounds(101)!;
    expect(bounds).not.toBeNull();
    const centerLng = (bounds[0][0] + bounds[1][0]) / 2;
    const centerLat = (bounds[0][1] + bounds[1][1]) / 2;
    // 东偏 1000m、北偏 2000m 后中心经纬度必须显著大于锚点 (116.4, 39.9)
    expect(centerLng).toBeGreaterThan(116.405);
    expect(centerLat).toBeGreaterThan(39.91);
    geo.dispose();
  });

  test('MeshBVH.raycastAll 与 PickService.drillPick 返回由近及远的全部穿透命中', () => {
    // 构造两块重叠的高面数网格（> BVH_MIN_TRIANGLES），沿 -Z 射线穿透两个平面
    const makeHighPolyPlane = (z: number, batchId: number, pickId: number, smid: number) => {
      const geo = new THREE.PlaneGeometry(20, 20, 12, 12); // 288 tris > 128
      const count = geo.getAttribute('position').count;
      geo.setAttribute('aBatchId', new THREE.BufferAttribute(new Float32Array(count).fill(batchId), 1));
      const mat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
      const m = new THREE.Mesh(geo, mat);
      m.position.set(0, 0, z);
      m.updateMatrixWorld(true);
      m.userData = {
        pickId,
        geoRef: { pickInfo: { [smid]: { batchId, segments: [{ vertexOffset: 0, vertexCount: count }] } } },
      };
      return m;
    };

    const nearMesh = makeHighPolyPlane(0, 0, 1, 1001);
    const farMesh = makeHighPolyPlane(-30, 1, 2, 1002);

    const bvh = getOrBuildMeshBVH(nearMesh.geometry)!;
    expect(bvh).not.toBeNull();
    expect(typeof (bvh as any).raycastAll).toBe('function');

    const hits: Array<{ distance: number; faceIndex: number }> = [];
    (bvh as any).raycastAll(0, 0, 10, 0, 0, -1, Infinity, THREE.DoubleSide, hits);
    expect(hits.length).toBeGreaterThanOrEqual(1);

    const cam = new THREE.PerspectiveCamera(45, 1, 1, 500);
    cam.position.set(0, 0, 50);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    const scene = new THREE.Scene();
    scene.add(nearMesh, farMesh);

    const picks = new PickService({
      scene,
      camera: cam,
      canvas: { clientWidth: 400, clientHeight: 400, width: 400, height: 400 } as HTMLCanvasElement,
      picker: null,
      style: { floorHeight: 3 },
      sceneAnchor: { x: 0, y: 0, altitude: 0, meterInMercator: 1e-5 } as any,
      datasets: new Map(),
      smidMeshes: new Map(),
      featureStyleManager: { getFeatureEffectiveOffset: () => ({}) } as any,
      isFeatureHidden: () => false,
      gpuPathPoseAt: () => null,
      lngLatFromWorld: (mx: number, my: number): [number, number] => [116.4 + mx, 39.9 - my],
      toCanonicalScene: (p) => p,
    });
    picks.pickables.set(1, { mesh: nearMesh, datasetId: 'd', skeletonName: 'sk1' });
    picks.pickables.set(2, { mesh: farMesh, datasetId: 'd', skeletonName: 'sk2' });

    const drill = picks.drillPick(200, 200, 10);
    expect(drill.map((d) => d.smid)).toEqual([1001, 1002]);
    nearMesh.geometry.dispose();
    farMesh.geometry.dispose();
  });
});

describe('P2.2: MeshBVH 释放过量底层 ArrayBuffer', () => {
  test('构造完成后 bounds 与 meta 不再钉住 2× 预分配的冗余底层缓冲', () => {
    const geo = new THREE.PlaneGeometry(100, 100, 32, 32); // 2048 tris
    const pos = geo.getAttribute('position') as THREE.BufferAttribute;
    const idx = geo.getIndex()!;
    const bvh = new MeshBVH(pos.array as ArrayLike<number>, 3, idx.array as ArrayLike<number>, idx.count / 3);
    expect(bvh.bounds.buffer.byteLength).toBe(bvh.bounds.byteLength);
    expect(bvh.meta.buffer.byteLength).toBe(bvh.meta.byteLength);
    geo.dispose();
  });
});

describe('P2.3: DepthPass.captureRadialCube 3×2 单次回读 + readFlipped 原地翻转 + skylineFromDepth 行主序', () => {
  test('支持 scissor 的渲染器只调用 1 次 readRenderTargetPixels 并正确裁出 6 个正序面', () => {
    const s = 16;
    let readCalls = 0;
    let curVp = new THREE.Vector4(0, 0, 640, 480);
    let curScissor = new THREE.Vector4(0, 0, 640, 480);
    let curScissorTest = false;
    // 模拟 3×2 图集帧缓冲：每个面用唯一字节值 (faceIdx + 1) * 30，并在其 WebGL y=0（底部）写 10、y=s-1（顶部）写 200
    const atlasW = s * 3;
    const atlasH = s * 2;
    const fakeFb = new Uint8Array(atlasW * atlasH * 4);
    let faceDrawIdx = 0;

    const renderer = {
      capabilities: { isWebGL2: true, maxTextureSize: 4096 },
      toneMapping: THREE.NoToneMapping,
      outputColorSpace: THREE.SRGBColorSpace,
      autoClear: true,
      getRenderTarget: () => null,
      setRenderTarget: () => {},
      getViewport: (out: THREE.Vector4) => out.copy(curVp),
      setViewport: (x: number, y: number, w: number, h: number) => {
        curVp.set(x, y, w, h);
      },
      getScissor: (out: THREE.Vector4) => out.copy(curScissor),
      setScissor: (x: number, y: number, w: number, h: number) => {
        curScissor.set(x, y, w, h);
      },
      getScissorTest: () => curScissorTest,
      setScissorTest: (v: boolean) => {
        curScissorTest = v;
      },
      getClearColor: (out: THREE.Color) => out.setHex(0x000000),
      getClearAlpha: () => 1,
      setClearColor: () => {},
      clear: () => {
        fakeFb.fill(255);
      },
      resetState: () => {},
      render: () => {
        const idx = faceDrawIdx++;
        const vx = curVp.x;
        const vy = curVp.y;
        const vw = curVp.z;
        const vh = curVp.w;
        // 写入该面区域：R = faceIdx + 1，G = 局部 WebGL y（0=底，vh-1=顶）
        for (let ly = 0; ly < vh; ly++) {
          for (let lx = 0; lx < vw; lx++) {
            const off = ((vy + ly) * atlasW + (vx + lx)) * 4;
            fakeFb[off] = (idx + 1) * 30;
            fakeFb[off + 1] = ly;
            fakeFb[off + 2] = lx;
            fakeFb[off + 3] = 255;
          }
        }
      },
      readRenderTargetPixels: (_rt: unknown, _x: number, _y: number, w: number, h: number, out: Uint8Array) => {
        readCalls++;
        expect(w).toBe(atlasW);
        expect(h).toBe(atlasH);
        out.set(fakeFb);
      },
    } as unknown as THREE.WebGLRenderer;

    const scene = new THREE.Scene();
    const faces = captureRadialCube(
      { renderer: () => renderer, scene: () => scene, camera: () => new THREE.PerspectiveCamera() },
      [0, 0, 0],
      s,
      500
    )!;
    expect(faces).toHaveLength(6);
    expect(readCalls).toBe(1);
    // 退出后必须还原宿主 viewport 与 scissorTest
    expect(curVp.toArray()).toEqual([0, 0, 640, 480]);
    expect(curScissorTest).toBe(false);

    // 验证每个面都被正确裁切并从左下原点翻成左上原点（row 0 应拿到 WebGL y = s - 1）
    for (let f = 0; f < 6; f++) {
      const buf = faces[f]!;
      expect(buf.length).toBe(s * s * 4);
      // 顶行第 3 列像素：R=(f+1)*30, G=s-1, B=3
      const topOff = 3 * 4;
      expect(buf[topOff]).toBe((f + 1) * 30);
      expect(buf[topOff + 1]).toBe(s - 1);
      expect(buf[topOff + 2]).toBe(3);
      // 底行第 5 列像素：R=(f+1)*30, G=0, B=5
      const botOff = ((s - 1) * s + 5) * 4;
      expect(buf[botOff]).toBe((f + 1) * 30);
      expect(buf[botOff + 1]).toBe(0);
      expect(buf[botOff + 2]).toBe(5);
    }
  });

  test('skylineFromDepth 行主序扫描对全天空/局部建筑/步长采样输出准确', () => {
    const w = 16;
    const h = 10;
    const rgba = new Uint8Array(w * h * 4).fill(255);
    // 在第 4 列 y=3 与第 10 列 y=6 放置非天空深度像素
    const setPx = (x: number, y: number, d: number) => {
      const p = packRGBADepth(d);
      const off = (y * w + x) * 4;
      rgba[off] = p[0];
      rgba[off + 1] = p[1];
      rgba[off + 2] = p[2];
      rgba[off + 3] = p[3];
    };
    setPx(4, 3, 0.4);
    setPx(4, 7, 0.2); // 更下方，不能覆盖最上面的 y=3
    setPx(10, 6, 0.5);

    const cam = new THREE.PerspectiveCamera(60, w / h, 1, 1000);
    cam.position.set(0, 0, 100);
    cam.lookAt(0, 100, 100);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    const vp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    const inv = new Float32Array(vp.clone().invert().elements);

    const res = skylineFromDepth({ rgba, width: w, height: h, inverseViewProj: inv, cameraPos: [0, 0, 100], step: 2 });
    expect(res.hasGeometry.length).toBe(8);
    expect(res.hasGeometry[2]).toBe(1); // x=4
    expect(res.screen[2 * 2 + 1]).toBeCloseTo((3 + 0.5) / h, 6);
    expect(res.hasGeometry[5]).toBe(1); // x=10
    expect(res.screen[5 * 2 + 1]).toBeCloseTo((6 + 0.5) / h, 6);
    expect(res.hasGeometry[0]).toBe(0);
    expect(res.openRatio).toBeCloseTo(6 / 8, 6);
  });
});

describe('P2.4: OrthoProjection 复用中间矩阵且连续调用返回值互不污染', () => {
  test('buildNearScaledMVP 与 buildBlendedMVP 连续调用保持独立返回值', () => {
    const cam = new THREE.PerspectiveCamera(45, 16 / 9, 10, 5000);
    cam.updateProjectionMatrix();
    const P = cam.projectionMatrix.elements;
    const m1 = buildNearScaledMVP({ projectionMatrix: P, mvp: P, nearZ: 10, farZ: 5000 }, 0.2)!;
    const snap1 = Array.from(m1.elements);
    const m2 = buildNearScaledMVP({ projectionMatrix: P, mvp: P, nearZ: 10, farZ: 5000 }, 0.05)!;
    expect(Array.from(m1.elements)).toEqual(snap1);
    expect(m2.elements[14]).not.toBeCloseTo(m1.elements[14]!, 3);

    const view = new THREE.Matrix4().makeTranslation(0, 0, -500);
    const mvp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, view).elements;
    const o1 = buildOrthoMVP({ projectionMatrix: P, mvp, nearZ: 10, farZ: 5000 }, { distance: 500, fov: (45 * Math.PI) / 180, aspect: 16 / 9 })!;
    const oSnap1 = Array.from(o1.matrix.elements);
    const o2 = buildBlendedMVP({ projectionMatrix: P, mvp, nearZ: 10, farZ: 5000 }, { distance: 250, fov: (45 * Math.PI) / 180, aspect: 16 / 9 }, 0.5)!;
    expect(Array.from(o1.matrix.elements)).toEqual(oSnap1);
    expect(o2.matrix.elements[0]).not.toBeCloseTo(o1.matrix.elements[0]!, 3);
  });
});
