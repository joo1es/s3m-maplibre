/**
 * 渲染正确性与 GPU 辅助通道优化单测（先写失败测试 → 再写实现）：
 * 1. 3DGS SplatLayer：从宿主 MVP·ENU（camera.projectionMatrix）提取真实视线方向排序，
 *    旋转方位角（bearing）时重排实例为真实 back-to-front，纯平移不无谓重排，隐藏瓦片直接跳过
 * 2. SelectionDecorator：LOD 细化新瓦片注册（replayOnto）与父瓦淘汰移交时，选中轮廓（edges/hull）同步重放并清理旧父瓦装饰
 * 3. GpuEdgePass & DepthPass（skyline / viewshed）：感知单体状态（uBatchTex 隐藏/位移、InstancedMesh）、
 *    跳过棱线装饰与泼溅空四边形，且 captureRadialCube 按距离粗筛远端网格并复用离屏 RT
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { S3MViewer, type PickResult } from '../../packages/s3m-three/src/render/S3MViewer';
import { SplatLayer } from '../../packages/s3m-three/src/render/viewer/SplatLayer';
import { buildSplatMesh } from '../../packages/s3m-three/src/render/SplatBuilder';
import { GpuEdgePass } from '../../packages/s3m-three/src/render/GpuEdgePass';
import { captureRadialCube, captureSkylineDepth } from '../../packages/s3m-three/src/render/analysis/DepthPass';
import { createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial';

function makeSplatInstancedMesh(xs: number[]): THREE.Mesh {
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0]), 3));
  const n = xs.length;
  geo.instanceCount = n;
  const centers = new Float32Array(n * 3);
  const scales = new Float32Array(n * 3).fill(1);
  const quats = new Float32Array(n * 4);
  const colors = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    centers[i * 3] = xs[i]!;
    quats[i * 4 + 3] = 1;
    colors[i * 4] = i / Math.max(1, n - 1);
    colors[i * 4 + 3] = 1;
  }
  geo.setAttribute('iCenter', new THREE.InstancedBufferAttribute(centers, 3));
  geo.setAttribute('iScale', new THREE.InstancedBufferAttribute(scales, 3));
  geo.setAttribute('iQuat', new THREE.InstancedBufferAttribute(quats, 4));
  geo.setAttribute('iColor', new THREE.InstancedBufferAttribute(colors, 4));
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
  mesh.userData.isGaussianSplat = true;
  return mesh;
}

/** 构造真实透视 MVP 喂给宿主裸 THREE.Camera（模拟 S3MViewer.renderFrame 的 projectionMatrix = P * V） */
function makeHostMvpCamera(eye: [number, number, number], target: [number, number, number]): THREE.Camera {
  const persp = new THREE.PerspectiveCamera(45, 1, 1, 5000);
  persp.up.set(0, 0, 1);
  persp.position.set(eye[0], eye[1], eye[2]);
  persp.lookAt(target[0], target[1], target[2]);
  persp.updateMatrixWorld(true);
  persp.updateProjectionMatrix();

  const hostCam = new THREE.Camera();
  hostCam.projectionMatrix.multiplyMatrices(persp.projectionMatrix, persp.matrixWorldInverse);
  hostCam.position.set(eye[0], eye[1], eye[2]);
  hostCam.matrixWorld.identity();
  hostCam.matrixWorldInverse.identity();
  return hostCam;
}

describe('1. 3DGS SplatLayer 真实视线深度排序与隐藏瓦片跳过', () => {
  test('水平环绕旋转相机（bearing 翻转 180°）时，泼溅沿真实视线方向反向重排为 back-to-front', () => {
    // 三个点全部在同一水平高度 z=0、沿 X 轴排开：x = [-10, 0, 10]
    // 旧版只按平移 T(-cam) 的 Z 轴排，三个点深度键完全相等，旋转相机 180° 永远不重排！
    const splatLayer = new SplatLayer();
    const mesh = makeSplatInstancedMesh([-10, 0, 10]);
    mesh.updateMatrixWorld(true);

    // 机位 1：相机在 +X (100, 0, 0) 看向原点 → 最远的是 x=-10，最近的是 x=+10 → 顺序应为 [-10, 0, 10]
    const camFromEast = makeHostMvpCamera([100, 0, 0], [0, 0, 0]);
    splatLayer.sort(camFromEast, [[mesh]]);
    const cAttr = (mesh.geometry as THREE.InstancedBufferGeometry).getAttribute('iCenter');
    expect([cAttr.getX(0), cAttr.getX(1), cAttr.getX(2)]).toEqual([-10, 0, 10]);

    // 机位 2：相机绕到 -X (-100, 0, 0) 看向原点 → 最远的是 x=+10，最近的是 x=-10 → 必须翻转为 [10, 0, -10]
    const camFromWest = makeHostMvpCamera([-100, 0, 0], [0, 0, 0]);
    splatLayer.sort(camFromWest, [[mesh]]);
    expect([cAttr.getX(0), cAttr.getX(1), cAttr.getX(2)]).toEqual([10, 0, -10]);
  });

  test('隐藏的瓦片（group.visible = false）跳过排序，重新显示后自动补排', () => {
    const splatLayer = new SplatLayer();
    const group = new THREE.Group();
    group.visible = false;
    const mesh = makeSplatInstancedMesh([-10, 0, 10]);
    group.add(mesh);
    group.updateMatrixWorld(true);

    const camFromWest = makeHostMvpCamera([-100, 0, 0], [0, 0, 0]);
    const cAttr = (mesh.geometry as THREE.InstancedBufferGeometry).getAttribute('iCenter');
    const v0 = cAttr.version;

    // 不可见时不浪费 CPU 与 GPU 上传
    splatLayer.sort(camFromWest, [[mesh]]);
    expect(cAttr.version).toBe(v0);
    expect([cAttr.getX(0), cAttr.getX(1), cAttr.getX(2)]).toEqual([-10, 0, 10]);

    // 瓦片变为可见后，即使相机没再动，下一帧也必须立即补排到当前视角
    group.visible = true;
    splatLayer.sort(camFromWest, [[mesh]]);
    expect([cAttr.getX(0), cAttr.getX(1), cAttr.getX(2)]).toEqual([10, 0, -10]);
  });

  test('多块泼溅瓦片即便都挂在原点 (0,0,0)，也按包围球中心世界视深从远到近更新 renderOrder（防止远景草地盖住前景屋顶）', () => {
    const splatLayer = new SplatLayer();
    // 模拟寿宁阁真实形态：3 块瓦片的 mesh.position 都在 (0,0,0)，几何分布在 x=-30 / x=0 / x=+30
    const tileWest = makeSplatInstancedMesh([-31, -30, -29]);
    tileWest.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(-30, 0, 0), 2);
    tileWest.renderOrder = 1001;
    tileWest.updateMatrixWorld(true);

    const tileCenter = makeSplatInstancedMesh([-1, 0, 1]);
    tileCenter.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 2);
    tileCenter.renderOrder = 1001;
    tileCenter.updateMatrixWorld(true);

    const tileEast = makeSplatInstancedMesh([29, 30, 31]);
    tileEast.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(30, 0, 0), 2);
    tileEast.renderOrder = 1001;
    tileEast.updateMatrixWorld(true);

    const meshes = [tileEast, tileCenter, tileWest];

    // 相机在 +X (100, 0, 0) 看向原点：最远 tileWest < tileCenter < 最近 tileEast
    const camFromEast = makeHostMvpCamera([100, 0, 0], [0, 0, 0]);
    splatLayer.sort(camFromEast, [meshes]);
    expect(tileWest.renderOrder).toBeLessThan(tileCenter.renderOrder);
    expect(tileCenter.renderOrder).toBeLessThan(tileEast.renderOrder);

    // 相机绕到 -X (-100, 0, 0) 看向原点：最远 tileEast < tileCenter < 最近 tileWest
    const camFromWest = makeHostMvpCamera([-100, 0, 0], [0, 0, 0]);
    splatLayer.sort(camFromWest, [meshes]);
    expect(tileEast.renderOrder).toBeLessThan(tileCenter.renderOrder);
    expect(tileCenter.renderOrder).toBeLessThan(tileWest.renderOrder);
  });

  test('不同 LOD 深度的 3DGS 瓦片（depth=2 前景柱子 vs depth=3 远景地面）不被 group.renderOrder 劫持绘制顺序，且跨数据集档位保留', () => {
    const splatLayer = new SplatLayer();
    // 复现寿宁阁真实缺陷：Three.js reversePainterSortStable 先比较 groupOrder（即 node.group.renderOrder），
    // 再比较 mesh.renderOrder。TileVisibility 给 depth=3 远景地面写了 group.renderOrder=103，
    // 给 depth=2 前景柱子写了 group.renderOrder=102，导致远景地面永远晚于前景柱子绘制并盖住红柱！
    const pillarsGroup = new THREE.Group();
    pillarsGroup.renderOrder = 102; // depth = 2
    const pillars = makeSplatInstancedMesh([-1, 0, 1]);
    pillars.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 4);
    pillars.renderOrder = 1001;
    pillarsGroup.add(pillars);
    pillarsGroup.updateMatrixWorld(true);

    const farGroundGroup = new THREE.Group();
    farGroundGroup.renderOrder = 103; // depth = 3（更深，但位于柱子后方 30m！）
    const farGround = makeSplatInstancedMesh([-31, -30, -29]);
    farGround.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(-30, 0, 0), 4);
    farGround.renderOrder = 1001;
    farGroundGroup.add(farGround);
    farGroundGroup.updateMatrixWorld(true);

    // 另一高优先级数据集（dataset renderOrder = 1 → baseOrder = 1000）必须保持在 1000 档位不串味
    const otherDsGroup = new THREE.Group();
    otherDsGroup.renderOrder = 1102;
    const otherDs = makeSplatInstancedMesh([-50, -49, -48]);
    otherDs.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(-49, 0, 0), 4);
    otherDs.renderOrder = 1001;
    otherDsGroup.add(otherDs);
    otherDsGroup.updateMatrixWorld(true);

    const camFromEast = makeHostMvpCamera([40, 0, 0], [0, 0, 0]);
    splatLayer.sort(camFromEast, [[pillars, farGround, otherDs]]);

    // 同数据集内 groupOrder 归齐，Three.js 严格按 mesh.renderOrder 从远到近绘制（远景地面 < 前景红柱）
    expect(pillarsGroup.renderOrder).toBe(0);
    expect(farGroundGroup.renderOrder).toBe(0);
    expect(farGround.renderOrder).toBeLessThan(pillars.renderOrder);
    // 跨数据集档位（1000）完整保留
    expect(otherDsGroup.renderOrder).toBe(1000);
  });

  test('buildSplatMesh 保持单通道零冗余 Draw Call，着色器内置视锥提前剔除与低 alpha 无损缩框', () => {
    const pos = new Float32Array([0, 0, 0, 1, 0, 0]);
    const scale = new Float32Array([0.1, 0.1, 0.1, 0.1, 0.1, 0.1]);
    const rot = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1]);
    const col = new Uint8Array([255, 0, 0, 255, 255, 0, 0, 200]);
    const prim: any = {
      vertexCount: 2,
      attributes: {
        position: { array: pos, components: 3 },
        aColor: { array: col, components: 4, normalized: true },
      },
    };
    const vp: any = {
      verticesCount: 2,
      vertexAttributes: [
        { semantic: 'gsScale', dtype: 'f32', components: 3, stride: 12, offsetInBytes: 0, data: new Uint8Array(scale.buffer) },
        { semantic: 'gsRotation', dtype: 'f32', components: 4, stride: 16, offsetInBytes: 0, data: new Uint8Array(rot.buffer) },
        { semantic: 'color', dtype: 'u8', components: 4, stride: 4, offsetInBytes: 0, data: col },
      ],
    };
    const built = buildSplatMesh(prim, vp, { value: 1 }, 1001)!;
    expect(built).not.toBeNull();
    // 不再挂载双通道 depthMesh，避免双倍 Draw Call / 双倍顶点计算 / 半透明打孔
    expect(built.mesh.children.length).toBe(0);
    const mat = built.mesh.material as THREE.ShaderMaterial;
    expect(mat.transparent).toBe(true);
    expect(mat.depthWrite).toBe(false);
    expect(mat.vertexShader).toContain('abs(clip.x)');
    expect(mat.vertexShader).toContain('alphaScale');
  });
});

describe('2. SelectionDecorator 在 LOD 细化与瓦片淘汰时重放选中轮廓', () => {
  function makeBuildingMesh(viewer: S3MViewer, smid: number, batchId: number): THREE.Mesh {
    const geo = new THREE.BoxGeometry(10, 10, 20);
    const bid = new Float32Array(geo.attributes.position.count).fill(batchId);
    geo.setAttribute('aBatchId', new THREE.BufferAttribute(bid, 1));
    const mat = createStyledMaterial({ uniforms: viewer.uniforms });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.userData = {
      geoRef: {
        pickInfo: {
          [smid]: {
            batchId,
            segments: [{ vertexOffset: 0, vertexCount: geo.attributes.position.count }],
          },
        },
      },
    };
    return mesh;
  }

  test('开启 outline 时，LOD 细化注册新子瓦会自动补建选中轮廓，父瓦淘汰时清理旧轮廓不留孤儿引用', () => {
    const viewer = new S3MViewer({ style: { outline: true, outlineStyle: 'edges' } });
    const entry = { id: 'bldg', name: 'bldg', root: new THREE.Group() };
    viewer.scene!.add(entry.root);

    const parentGroup = new THREE.Group();
    const parentMesh = makeBuildingMesh(viewer, 101, 0);
    parentGroup.add(parentMesh);
    (viewer as any)._registerTile({ group: parentGroup, tile: {} }, entry);

    const hit: PickResult = {
      datasetId: 'bldg',
      datasetName: 'bldg',
      objectId: parentMesh.userData.pickId,
      batchId: 0,
      smid: 101,
      skeletonName: '',
      centerLngLat: null,
      point: [0, 0, 10],
      lngLat: null,
      altitude: null,
      mesh: parentMesh,
    };
    viewer.select(hit);
    // 父网格已挂上选中棱线子节点
    expect(parentMesh.children.some((c) => (c.userData as any).isSelectionEdge)).toBe(true);

    // LOD 细化：新子瓦片落地注册（承载同一 SMID=101，且在子瓦内 batchId=3）
    const childGroup = new THREE.Group();
    const childMesh = makeBuildingMesh(viewer, 101, 3);
    childGroup.add(childMesh);
    (viewer as any)._registerTile({ group: childGroup, tile: {} }, entry);

    // 子瓦不仅继承 uSelBatch=3，还必须挂上选中棱线轮廓！
    expect((childMesh.material as any).userData.uSelBatch.value).toBe(3);
    expect(childMesh.children.some((c) => (c.userData as any).isSelectionEdge)).toBe(true);

    // 父瓦被预算淘汰：旧选中棱线从内部列表彻底摘除，子瓦轮廓完整保留
    (viewer as any)._unregisterTile({ group: parentGroup, tile: {} }, entry);
    const selDeco = (viewer as any)._sel;
    expect(selDeco.selectionEdgeMeshes.length).toBe(1);
    expect(selDeco.selectionEdgeMeshes[0].parent).toBe(childMesh);

    viewer.dispose();
  });
});

describe('3. GpuEdgePass 与 DepthPass 状态同步、远端粗筛与 RT 复用', () => {
  function makeInspectableRenderer() {
    const renderedMaterials: Array<Array<{ mesh: THREE.Object3D; material: unknown }>> = [];
    const targets: unknown[] = [];
    const renderer = {
      capabilities: { isWebGL2: true },
      getRenderTarget: () => null,
      setRenderTarget: (rt: unknown) => {
        if (rt) targets.push(rt);
      },
      getViewport: (out: THREE.Vector4) => out.set(0, 0, 256, 256),
      setViewport: () => {},
      toneMapping: THREE.NoToneMapping,
      outputColorSpace: THREE.SRGBColorSpace,
      autoClear: false,
      getClearColor: (out: THREE.Color) => out.setHex(0x000000),
      getClearAlpha: () => 1,
      setClearColor: () => {},
      clear: () => {},
      resetState: () => {},
      readRenderTargetPixels: (_rt: unknown, _x: number, _y: number, _w: number, _h: number, buf: Uint8Array) => {
        buf.fill(255);
      },
      render: (scene: THREE.Scene) => {
        const snap: Array<{ mesh: THREE.Object3D; material: unknown }> = [];
        scene.traverseVisible((o) => {
          if ((o as THREE.Mesh).isMesh) {
            snap.push({ mesh: o, material: scene.overrideMaterial ?? (o as THREE.Mesh).material });
          }
        });
        renderedMaterials.push(snap);
      },
    } as unknown as THREE.WebGLRenderer;
    return { renderer, renderedMaterials, targets };
  }

  test('GpuEdgePass 对含 uBatchTexActive 的网格使用感知单体隐藏/位移的法线材质，并跳过 3DGS 空四边形', () => {
    const { renderer, renderedMaterials } = makeInspectableRenderer();
    const viewer = new S3MViewer();
    const scene = viewer.scene!;
    const cam = new THREE.PerspectiveCamera();

    const geo = new THREE.BoxGeometry(10, 10, 10);
    geo.setAttribute('aBatchId', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count), 1));
    const mat = createStyledMaterial({ uniforms: viewer.uniforms });
    // 激活单体状态纹理（例如隐藏或拔高了某栋建筑）
    mat.userData.uBatchTexActive.value = 1;
    const statefulMesh = new THREE.Mesh(geo, mat);
    scene.add(statefulMesh);

    const splatMesh = makeSplatInstancedMesh([0, 1]);
    scene.add(splatMesh);

    const pass = new GpuEdgePass();
    pass.render(renderer, scene, cam, 128, 128, {
      color: new THREE.Color('#ffffff'),
      opacity: 1,
      radius: 1.5,
      normalThreshold: 0.5,
      depthThreshold: 0.1,
    });

    expect(renderedMaterials.length).toBeGreaterThanOrEqual(1);
    const normalPassObjs = renderedMaterials[0]!;
    // 3DGS 的 [-1,1]^2 假四边形绝不能混进法线/深度通道
    expect(normalPassObjs.some((e) => e.mesh === splatMesh)).toBe(false);
    // 带单体状态的网格必须换上包含 s3mSampleBatchRow0 状态采样的自定义 ShaderMaterial（而非盲目的 MeshNormalMaterial）
    const statefulEntry = normalPassObjs.find((e) => e.mesh === statefulMesh);
    expect(statefulEntry).toBeTruthy();
    const usedMat = statefulEntry!.material as THREE.ShaderMaterial;
    expect(usedMat.isShaderMaterial).toBe(true);
    expect(usedMat.vertexShader).toContain('s3mSampleBatchRow0');
    // 渲染结束后原材质完整还原
    expect(statefulMesh.material).toBe(mat);
    expect(splatMesh.visible).toBe(true);

    pass.dispose();
    viewer.dispose();
  });

  test('captureRadialCube 粗筛掉分析半径之外的远端静态网格，并跨次调用复用离屏 RenderTarget', () => {
    const { renderer, renderedMaterials, targets } = makeInspectableRenderer();
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera();

    const nearGeo = new THREE.BoxGeometry(10, 10, 10);
    nearGeo.computeBoundingSphere();
    const nearMesh = new THREE.Mesh(nearGeo, new THREE.MeshBasicMaterial());
    nearMesh.userData.sphereTrusted = true;
    nearMesh.position.set(20, 0, 0);
    nearMesh.updateMatrixWorld(true);

    const farGeo = new THREE.BoxGeometry(10, 10, 10);
    farGeo.computeBoundingSphere();
    const farMesh = new THREE.Mesh(farGeo, new THREE.MeshBasicMaterial());
    farMesh.userData.sphereTrusted = true;
    farMesh.position.set(2000, 0, 0); // 距离原点 2km，远超分析半径 100m
    farMesh.updateMatrixWorld(true);

    scene.add(nearMesh, farMesh);

    const ctx = { renderer: () => renderer, scene: () => scene, camera: () => cam };
    captureRadialCube(ctx, [0, 0, 0], 64, 100);
    // 6 个立方体面渲染中只应提交 nearMesh，2km 外的 farMesh 被球体粗筛跳过
    expect(renderedMaterials).toHaveLength(6);
    for (const faceObjs of renderedMaterials) {
      expect(faceObjs.some((e) => e.mesh === nearMesh)).toBe(true);
      expect(faceObjs.some((e) => e.mesh === farMesh)).toBe(false);
    }
    // 退出后远端网格可见性已恢复
    expect(farMesh.visible).toBe(true);

    // 第二次同分辨率调用应复用同一个 WebGLRenderTarget，不再重复分配销毁
    const firstRt = targets[0];
    targets.length = 0;
    captureRadialCube(ctx, [0, 0, 0], 64, 100);
    expect(targets[0]).toBe(firstRt);

    // captureSkylineDepth 同样复用同尺寸 RT
    targets.length = 0;
    captureSkylineDepth(ctx, 128, 64);
    const skyRt1 = targets[0];
    targets.length = 0;
    captureSkylineDepth(ctx, 128, 64);
    expect(targets[0]).toBe(skyRt1);
  });
});
