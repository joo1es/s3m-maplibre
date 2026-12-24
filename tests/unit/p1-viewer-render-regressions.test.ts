/**
 * 回归测试：P1 分组 C — Viewer / 渲染 / 分析 / 拾取 / 动画 P1 缺陷
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';

import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer';
import { STYLE } from '../../packages/s3m-three/src/render/StyleMaterial';
import { CommitScheduler } from '../../packages/s3m-three/src/render/viewer/CommitScheduler';
import { createThickLineMaterial } from '../../packages/s3m-three/src/render/EdgeLines';
import { createOutlineMaterial } from '../../packages/s3m-three/src/render/material/outlineMaterial';
import { createSharedUniforms } from '../../packages/s3m-three/src/render/StyleMaterial';
import { PICK_VERT } from '../../packages/s3m-three/src/render/Picker';
import { skylineFromDepth } from '../../packages/s3m-three/src/analysis/skyline';
import { packRGBADepth } from '../../packages/s3m-three/src/analysis/depth';
import { Animator } from '../../packages/s3m-three/src/anim/Animator';
import { FeatureStyleManager } from '../../packages/s3m-three/src/render/FeatureStyleManager';
import { runWithAuxSceneMaterials } from '../../packages/s3m-three/src/render/analysis/auxScenePass';
import { createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial';

describe('P1-13: EdgeDecorator.loadCreases 按 float 元素数而非字节数分配缓冲', () => {
  test('24 字节 (2 个点 / 1 条线段) 的二进制棱线数据生成 6 个 float (2 个顶点)，而非 24 个 float', async () => {
    const origFetch = globalThis.fetch;
    const rawFloats = new Float32Array([0, 0, 0, 10, 20, 30]);
    globalThis.fetch = (async () =>
      new Response(rawFloats.buffer.slice(0), { status: 200 })) as unknown as typeof fetch;

    try {
      const viewer = new S3MViewer();
      const scene = new THREE.Scene();
      (viewer as unknown as { scene: THREE.Scene }).scene = scene;
      await viewer.loadCreases('https://example.com/creases.bin');

      let lineSeg: THREE.LineSegments | null = null;
      scene.traverse((o) => {
        if ((o as THREE.LineSegments).isLineSegments) lineSeg = o as THREE.LineSegments;
      });
      expect(lineSeg).not.toBeNull();
      const posAttr = lineSeg!.geometry.getAttribute('position') as THREE.BufferAttribute;
      expect(posAttr.array.length).toBe(6);
      expect(posAttr.count).toBe(2);
      viewer.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('P1-14: CommitScheduler.flushHeldCommits 在 interacting 期间不放行暂缓瓦片', () => {
  test('interacting=true 且 cameraMoving=false 时，超过 80ms 仍不放行暂缓瓦片', () => {
    let flushed = 0;
    const datasets = new Map([
      [
        'ds1',
        {
          tileset: {
            heldCommits: 2,
            flushHeldCommits: () => {
              flushed++;
              return 1;
            },
          },
        },
      ],
    ]);
    const scheduler = new CommitScheduler(
      {
        datasets: datasets as never,
        renderer: () => null,
        scene: () => null,
        camera: () => null,
        meshCount: () => 0,
        notifyInteraction: () => {},
        requestRepaint: () => {},
      },
      { calmWhileInteracting: true }
    );
    scheduler.interacting = true;
    scheduler.cameraMoving = false;
    scheduler.lastMovingAt = performance.now() - 500;

    scheduler.flushHeldCommits();
    expect(flushed).toBe(0);
  });
});

describe('P1-14b: S3MViewer.setMode / setColorPipeline 同步分支与跨方法取消不挂起/不卡暗', () => {
  test('setMode 过渡途中调用 setColorPipeline(same) 不导致 setMode Promise 永久挂起或 uFade 卡暗', async () => {
    const viewer = new S3MViewer({ style: { mode: STYLE.TEXTURE } });
    const p = viewer.setMode(STYLE.WHITE, { duration: 300, dim: 0.3 });
    // 推进 100ms 让 uFade 压暗
    viewer.animator.tick(performance.now() + 100);
    // 途中调用 setColorPipeline 取消共用 style.fade 通道
    await viewer.setColorPipeline(viewer.colorPipeline);

    // p 必须立刻结清，且 uFade 复原为 1
    const settled = await Promise.race([
      p.then(() => 'settled'),
      new Promise((r) => setTimeout(() => r('hung'), 30)),
    ]);
    expect(settled).toBe('settled');
    expect(viewer.uniforms.uFade.value).toBe(1);
    viewer.dispose();
  });

  test('setMode(A, { duration: 300 }) 途中调 setMode(B, { duration: 0 }) 作废旧过渡不被 A 覆盖回', async () => {
    const viewer = new S3MViewer({ style: { mode: STYLE.TEXTURE } });
    const t0 = performance.now();
    const pA = viewer.setMode(STYLE.WHITE, { duration: 300 });
    await viewer.setMode(STYLE.SOLID, { duration: 0 });
    expect(viewer.style.mode).toBe(STYLE.SOLID);

    // 推进动画超过 300ms，旧的 WHITE 过渡绝不能覆盖掉 SOLID
    viewer.animator.tick(t0 + 500);
    await pA;
    expect(viewer.style.mode).toBe(STYLE.SOLID);
    expect(viewer.uniforms.uFade.value).toBe(1);
    viewer.dispose();
  });
});

describe('P1-15: 隐藏数据集不触发 _pendingTileWork / _hasLoadingTiles 永久续帧', () => {
  test('隐藏数据集存在 pendingWork / loading 时，_pendingTileWork 返回 0 且 _hasLoadingTiles 为 false', () => {
    const viewer = new S3MViewer();
    (viewer.datasets as Map<string, unknown>).set('hidden-ds', {
      id: 'hidden-ds',
      visible: false,
      root: new THREE.Group(),
      tileset: {
        pendingWork: 5,
        stats: { loading: 2 },
        dispose: () => {},
      },
    });
    expect((viewer as unknown as { _pendingTileWork: () => number })._pendingTileWork()).toBe(0);
    expect((viewer as unknown as { _hasLoadingTiles: () => boolean })._hasLoadingTiles()).toBe(false);
    viewer.dispose();
  });
});

describe('P1-17: EdgeLines 与 outlineMaterial 开启 clipping 并含裁剪 shader chunk', () => {
  test('createThickLineMaterial 与 createOutlineMaterial 均启用 clipping 并包含 clipping_planes chunk', () => {
    const shared = createSharedUniforms();
    const lineMat = createThickLineMaterial({
      uResolution: { value: new THREE.Vector2(800, 600) },
      uDpr: { value: 1 },
    });
    expect(lineMat.clipping).toBe(true);
    expect(lineMat.vertexShader).toContain('#include <clipping_planes_pars_vertex>');
    expect(lineMat.vertexShader).toContain('#include <clipping_planes_vertex>');
    expect(lineMat.fragmentShader).toContain('#include <clipping_planes_pars_fragment>');
    expect(lineMat.fragmentShader).toContain('#include <clipping_planes_fragment>');

    const outMat = createOutlineMaterial(shared);
    expect(outMat.clipping).toBe(true);
    expect(outMat.vertexShader).toContain('#include <clipping_planes_pars_vertex>');
    expect(outMat.vertexShader).toContain('#include <clipping_planes_vertex>');
    expect(outMat.fragmentShader).toContain('#include <clipping_planes_pars_fragment>');
    expect(outMat.fragmentShader).toContain('#include <clipping_planes_fragment>');
  });
});

describe('P1-18: skylineFromDepth 在正交投影下使用平行视线而非中心针孔视线', () => {
  test('正交相机朝正北 (+y) 水平观察，右侧 x=+100 处同高物体仰角应为 0°、方位角为 0°（正北）', () => {
    // 构造正交相机在 (0, -200, 10) 朝 +y（正北）水平看，left=-200, right=200, top=100, bottom=-100, near=1, far=500
    const cam = new THREE.OrthographicCamera(-200, 200, 100, -100, 1, 500);
    cam.position.set(0, -200, 10);
    cam.up.set(0, 0, 1);
    cam.lookAt(0, 0, 10);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    const vp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    const invVP = vp.clone().invert();

    // 4x4 深度图，右半列 (x=3, y=2) 放一个深度 0.5 的物体，其余全白(天空)
    const w = 4;
    const h = 4;
    const rgba = new Uint8Array(w * h * 4);
    rgba.fill(255);
    const packed = packRGBADepth(0.5);
    const off = (2 * w + 3) * 4;
    rgba[off] = packed[0];
    rgba[off + 1] = packed[1];
    rgba[off + 2] = packed[2];
    rgba[off + 3] = packed[3];

    const res = skylineFromDepth({
      rgba,
      width: w,
      height: h,
      inverseViewProj: invVP.elements,
      cameraPos: [0, -200, 10],
      step: 1,
    });
    expect(res.hasGeometry[3]).toBe(1);
    // 正交朝正北 (+y) 水平看，所有像素视线都平行指向正北（azimuth ≈ 0°），绝不会偏向 30°+ 东北
    expect(res.azimuths[3]).toBeCloseTo(0, 2);
  });
});

describe('P1-19: Picker 隐藏点云推出裁剪体、auxScenePass 共享几何防泄漏、SpringTrack 支持 delay、FeatureStyleManager 淡入保护', () => {
  test('PICK_VERT 隐藏单体时直接推出裁剪体，不留在原点被点云误拾取', () => {
    expect(PICK_VERT).toContain('gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );');
  });

  test('auxScenePass 多网格共享同一 BufferGeometry 时，geo.dispose 释放全部网格的辅助材质', () => {
    const sharedGeo = new THREE.BufferGeometry();
    const u = createSharedUniforms();
    const mat1 = createStyledMaterial({ uniforms: u });
    const mat2 = createStyledMaterial({ uniforms: u });
    mat1.userData.uBatchTexActive.value = 1;
    mat2.userData.uBatchTexActive.value = 1;
    const m1 = new THREE.Mesh(sharedGeo, mat1);
    const m2 = new THREE.Mesh(sharedGeo, mat2);
    const scene = new THREE.Scene();
    scene.add(m1, m2);

    const auxMats: THREE.Material[] = [];
    runWithAuxSceneMaterials(scene, new THREE.MeshDepthMaterial(), { mode: 'depth' }, () => {
      auxMats.push(m1.material as THREE.Material, m2.material as THREE.Material);
    });
    expect(auxMats).toHaveLength(2);
    let disposed = 0;
    for (const mat of auxMats) {
      const orig = mat.dispose.bind(mat);
      mat.dispose = () => {
        disposed++;
        orig();
      };
    }

    sharedGeo.dispose();
    expect(disposed).toBe(2);
  });

  test('Animator SpringTrack 正确遵守 opts.delay 延迟启动', () => {
    let val = 0;
    const anim = new Animator();
    anim.register('x', {
      dim: 1,
      read: (out) => { out[0] = val; },
      write: (v) => { val = v[0]!; },
    });
    const now = performance.now();
    anim.tick(now);
    anim.to('x', 100, { spring: { stiffness: 120, damping: 14 }, delay: 200 });

    // 100ms 仍在 delay 内，val 必须保持 0
    anim.tick(now + 100);
    expect(val).toBeCloseTo(0, 6);

    // 300ms 已过 delay，弹簧开始推进
    anim.tick(now + 300);
    expect(val).toBeGreaterThan(1);
  });

  test('FeatureStyleManager 空样式早退不破坏 uTileFade < 1 的淡入中瓦片 transparent 状态', () => {
    const mgr = new FeatureStyleManager(() => {}, () => {});
    const mat = createStyledMaterial({ transparent: false });
    mat.transparent = true;
    mat.userData.uTileFade.value = 0.3;
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);

    mgr.applyOverridesToMesh(mesh);
    expect(mat.transparent).toBe(true);
  });
});
