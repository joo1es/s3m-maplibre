/**
 * P2-C4a 回归：拾取链路（PickService / Picker）的边界加固。
 *
 * 1. `PickService.releasePickId` —— 重复释放 / 释放仍在用的 id 不得让两个网格共用一个 pickId。
 * 2. `buildPickResult` —— `translation` 与 `elevation` 同时存在时都要算；旋转必须在**局部空间**
 *    绕 pivot 发生；多网格单体的中心要逐网格用自己的 matrixWorld 变换。
 * 3. `drillPick` —— 泼溅命中不能被整块丢掉。
 * 4. `Picker.pick` —— `clientWidth === 0` / NaN 坐标不得把 NaN 写进 viewport；
 *    独立 three 相机（Perspective / Orthographic）必须补乘 `matrixWorldInverse`；
 *    隐藏不可拾取的父 Mesh 不得连带藏掉可拾取的子 Mesh。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import {
  PickService,
  type PickHost,
} from '../../packages/s3m-three/src/render/viewer/PickService';
import { Picker } from '../../packages/s3m-three/src/render/Picker';

/* ------------------------------------------------------------------ 脚手架 */

function makeHost(overrides: Partial<PickHost> = {}): PickHost {
  return {
    picker: null,
    camera: null,
    scene: null,
    canvas: null,
    style: { floorHeight: 3.2 },
    sceneAnchor: {
      x: 0,
      y: 0,
      z: 0,
      meterInMercator: 1,
      meterInMercatorEast: 1,
      meterInMercatorNorth: 1,
      altitude: 0,
    } as never,
    datasets: new Map(),
    featureStyleManager: { getFeatureEffectiveOffset: () => ({}) } as never,
    smidMeshes: new Map(),
    lngLatFromWorld: (x: number, y: number) => [x, y],
    gpuPathPoseAt: () => null,
    isFeatureHidden: () => false,
    toCanonicalScene: (p: THREE.Vector3) => p.clone(),
    ...overrides,
  } as PickHost;
}

/** 一块带单体信息的盒子网格（局部坐标 [-5,5]³） */
function makeMesh(smid: number, matrix?: THREE.Matrix4): THREE.Mesh {
  const geo = new THREE.BoxGeometry(10, 10, 10);
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
  mesh.userData = {
    geoRef: {
      pickInfo: {
        [smid]: {
          batchId: 0,
          segments: [{ vertexOffset: 0, vertexCount: geo.attributes.position.count }],
        },
      },
    },
  };
  if (matrix) mesh.applyMatrix4(matrix);
  mesh.updateMatrixWorld(true);
  return mesh;
}

function makeRef(mesh: THREE.Mesh, batchId = 0) {
  return { mesh, datasetId: 'd', batchId } as never;
}

/* ------------------------------------------------------------------ 1. pickId 复用 */

describe('PickService：pickId 回收', () => {
  test('重复 release 不会让两个网格拿到同一个 id', () => {
    const s = new PickService(makeHost());
    const a = s.allocPickId();
    const b = s.allocPickId();
    s.releasePickId(a);
    s.releasePickId(a); // 重复释放
    s.releasePickId(a);

    const r1 = s.allocPickId();
    const r2 = s.allocPickId();
    expect(r1).toBe(a);
    // 第二次绝不能再拿到同一个 a（那会让两个网格共用 pickId）
    expect(r2).not.toBe(a);
    expect(r2).not.toBe(b); // b 仍在用
  });

  test('release 仍在用的 id 会被忽略', () => {
    const s = new PickService(makeHost());
    const a = s.allocPickId();
    s.pickables.set(a, makeRef(makeMesh(1)));
    s.releasePickId(a); // 还在用，不能进空闲池

    const next = s.allocPickId();
    expect(next).not.toBe(a);
  });

  test('非法 id（负数 / 非整数 / NaN）被忽略', () => {
    const s = new PickService(makeHost());
    const a = s.allocPickId();
    s.releasePickId(-1);
    s.releasePickId(1.5);
    s.releasePickId(Number.NaN);
    expect(s.allocPickId()).toBe(a + 1);
  });
});

/* ------------------------------------------------------------------ 2. buildPickResult */

describe('PickService.buildPickResult：偏移与旋转', () => {
  test('translation 与 elevation 同时存在时都要算', () => {
    const host = makeHost({
      featureStyleManager: {
        getFeatureEffectiveOffset: () => ({ translation: [100, 0, 0], elevation: 50 }),
      } as never,
    });
    const s = new PickService(host);
    const res = s.buildPickResult(
      { objectId: 0, batchId: 0 },
      makeRef(makeMesh(601)),
      new THREE.Vector3(0, 0, 0)
    );
    expect(res).not.toBeNull();
    expect(res!.point![0]).toBeCloseTo(100, 5);
    // 原先 `else if` 会把 elevation 整个丢掉（z 停在 0）
    expect(res!.point![2]).toBeCloseTo(50, 5);
  });

  test('只有 elevation 时照旧生效', () => {
    const host = makeHost({
      featureStyleManager: { getFeatureEffectiveOffset: () => ({ elevation: 30 }) } as never,
    });
    const s = new PickService(host);
    const res = s.buildPickResult(
      { objectId: 0, batchId: 0 },
      makeRef(makeMesh(601)),
      new THREE.Vector3(0, 0, 0)
    );
    expect(res!.point![2]).toBeCloseTo(30, 5);
  });

  test('旋转在局部空间绕 pivot 发生（世界 / 局部中心不混用）', () => {
    // 网格整体被平移到 x = 1000，命中点的世界坐标是 (1005, 0, 0)，局部是 (5, 0, 0)
    const mesh = makeMesh(601, new THREE.Matrix4().makeTranslation(1000, 0, 0));
    const host = makeHost({
      featureStyleManager: {
        // 绕 z 转 90°，pivot 取局部 (5, 0, 0) —— 命中点正好在 pivot 上，旋转后不该动
        getFeatureEffectiveOffset: () => ({ rotation: Math.PI / 2, pivot: [5, 0, 0] }),
      } as never,
    });
    const s = new PickService(host);
    const res = s.buildPickResult(
      { objectId: 0, batchId: 0 },
      makeRef(mesh),
      new THREE.Vector3(1005, 0, 0)
    );
    // 在局部空间绕 pivot 转：点不动 → 世界仍是 (1005, 0, 0)
    // 若把 pivot 当世界坐标用，点会被甩到 (5, 1000, 0) 附近
    expect(res!.point![0]).toBeCloseTo(1005, 4);
    expect(res!.point![1]).toBeCloseTo(0, 4);
  });

  test('多网格单体：中心按各自 matrixWorld 变换后再合并', () => {
    const meshA = makeMesh(601);
    const meshB = makeMesh(601, new THREE.Matrix4().makeTranslation(1000, 0, 0));
    const host = makeHost({ smidMeshes: new Map([[601, new Set([meshA, meshB])]]) });
    const s = new PickService(host);
    const res = s.buildPickResult({ objectId: 0, batchId: 0 }, makeRef(meshA));
    expect(res).not.toBeNull();
    // A 的盒 [-5,5]、B 的盒 [995,1005] → 规范 ENU 里的并集中心 x = 500
    // （原先先合并局部盒再套 ref.mesh 的矩阵 → 中心落在 0）
    expect(res!.centerLngLat![0]).toBeCloseTo(500, 3);
  });
});

/* ------------------------------------------------------------------ 3. drillPick 泼溅 */

describe('PickService.drillPick：泼溅命中', () => {
  test('穿透拾取保留泼溅命中（不再被 instanceFeature 返回 null 整块丢掉）', () => {
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);

    const splat = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    splat.userData = { pickId: 0, isGaussianSplat: true };
    // 桩：直接报一个命中（真实实现是 splatRaycast）
    (splat as unknown as { raycast: (rc: unknown, out: unknown[]) => void }).raycast = (_rc, out) => {
      out.push({ distance: 5, point: new THREE.Vector3(1, 2, 3), object: splat, instanceId: 0 });
    };

    const host = makeHost({
      camera,
      canvas: { clientWidth: 800, clientHeight: 600 } as HTMLCanvasElement,
    });
    const s = new PickService(host);
    s.pickables.set(0, makeRef(splat));

    const results = s.drillPick(400, 300);
    expect(results.length).toBe(1);
    expect(results[0]!.objectId).toBe(0);
    expect(results[0]!.point![0]).toBeCloseTo(1, 5);
  });

  test('同一个泼溅网格的多次命中只报一次', () => {
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.set(0, 0, 10);
    camera.updateMatrixWorld(true);
    const splat = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    splat.userData = { pickId: 0, isGaussianSplat: true };
    (splat as unknown as { raycast: (rc: unknown, out: unknown[]) => void }).raycast = (_rc, out) => {
      for (let i = 0; i < 3; i++) {
        out.push({ distance: 5 + i, point: new THREE.Vector3(1, 2, 3), object: splat, instanceId: i });
      }
    };
    const s = new PickService(
      makeHost({ camera, canvas: { clientWidth: 800, clientHeight: 600 } as HTMLCanvasElement })
    );
    s.pickables.set(0, makeRef(splat));
    expect(s.drillPick(400, 300).length).toBe(1);
  });
});

/* ------------------------------------------------------------------ 4. Picker */

interface StubOptions {
  clientWidth?: number;
  clientHeight?: number;
  width?: number;
  height?: number;
  onRender?: () => void;
}

/** 一个只够 `Picker.pick()` 跑完的假 renderer（不碰 WebGL） */
function makeStubRenderer(opts: StubOptions = {}): THREE.WebGLRenderer {
  const domElement = {
    width: opts.width ?? 100,
    height: opts.height ?? 100,
    clientWidth: opts.clientWidth ?? 100,
    clientHeight: opts.clientHeight ?? 100,
  };
  const base: Record<string, unknown> = { domElement };
  return new Proxy(base, {
    get(t, k) {
      if (k in t) return t[k as string];
      if (k === 'getRenderTarget') return () => null;
      if (k === 'getViewport') return (v: THREE.Vector4) => v;
      if (k === 'getScissor') return (v: THREE.Vector4) => v;
      if (k === 'getClearColor') return (c: THREE.Color) => c;
      if (k === 'getClearAlpha') return () => 1;
      if (k === 'render') return () => opts.onRender?.();
      return () => {};
    },
    set(t, k, v) {
      t[k as string] = v;
      return true;
    },
  }) as unknown as THREE.WebGLRenderer;
}

describe('Picker：越界与相机口径', () => {
  test('clientWidth = 0 + clientX = 0 不会把 NaN 写进 viewport', () => {
    const picker = new Picker(makeStubRenderer({ clientWidth: 0, clientHeight: 0 }));
    const scene = new THREE.Scene();
    expect(picker.pick(scene, new THREE.Camera(), 0, 0)).toBeNull();
    const vp = (picker as unknown as { target: THREE.WebGLRenderTarget }).target.viewport;
    expect(Number.isFinite(vp.x)).toBe(true);
    expect(Number.isFinite(vp.y)).toBe(true);
  });

  test('NaN / Infinity 坐标直接返回 null', () => {
    const picker = new Picker(makeStubRenderer());
    const scene = new THREE.Scene();
    expect(picker.pick(scene, new THREE.Camera(), Number.NaN, 10)).toBeNull();
    expect(picker.pick(scene, new THREE.Camera(), 10, Number.NaN)).toBeNull();
    expect(picker.pick(scene, new THREE.Camera(), Number.POSITIVE_INFINITY, 10)).toBeNull();
  });

  test('独立 three 相机：worldToClip 补乘 matrixWorldInverse（否则粗筛误剔）', () => {
    // 相机在 (0,0,10) 朝 -z 看。网格放在 (50, 0, 5)：
    //   - 正确的 world→clip = P × V：视图空间是 (50, 0, -5) → ndc x ≈ 17，远在视锥外 → 应被粗筛剔掉；
    //   - 只拿 projectionMatrix 当 world→clip：把 (50,0,5) 直接当视图坐标 → w = -z < 0
    //     → 保守返回「可能覆盖」→ 网格被保留（多画一趟，且说明矩阵口径是错的）。
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.set(0, 0, 10);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    const geo = new THREE.BoxGeometry(1, 1, 1);
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    mesh.position.set(50, 0, 5);
    mesh.userData = { pickId: 0, sphereTrusted: true };
    mesh.updateMatrixWorld(true);
    const scene = new THREE.Scene();
    scene.add(mesh);

    let visibleAtRender: boolean | null = null;
    const picker = new Picker(
      makeStubRenderer({ onRender: () => (visibleAtRender = mesh.visible) })
    );
    picker.pick(scene, camera, 50, 50);
    expect(visibleAtRender).toBe(false);
  });

  test('不可拾取的父 Mesh 不会连带藏掉可拾取的子 Mesh', () => {
    const parent = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    const child = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    child.userData = { pickId: 0 };
    parent.add(child);
    const scene = new THREE.Scene();
    scene.add(parent);

    let parentVisible: boolean | null = null;
    const picker = new Picker(
      makeStubRenderer({ onRender: () => (parentVisible = parent.visible) })
    );
    picker.pick(scene, new THREE.Camera(), 50, 50);
    // 父节点必须保持可见（换成丢弃材质），否则子 Mesh 会被 three 的层级可见性一起藏掉
    expect(parentVisible).toBe(true);
  });

  test('子树里没有可拾取对象时仍然直接隐藏（省 draw call）', () => {
    const lonely = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    const scene = new THREE.Scene();
    scene.add(lonely);

    let visibleAtRender: boolean | null = null;
    const picker = new Picker(
      makeStubRenderer({ onRender: () => (visibleAtRender = lonely.visible) })
    );
    picker.pick(scene, new THREE.Camera(), 50, 50);
    expect(visibleAtRender).toBe(false);
  });
});
