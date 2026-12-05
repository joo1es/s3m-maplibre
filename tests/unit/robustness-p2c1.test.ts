/**
 * 回归测试：P2 第 3 节 · 后处理与深度管线（审计报告「3. 渲染管线、拾取、样式与动画」
 * 里的后处理 / 深度 / GL 状态部分）。
 *
 * 覆盖的缺陷与不变式：
 *
 * 1. `FullscreenQuad.render()` —— `resetState()` 必须在 `setRenderTarget()` **之前**。
 *    反过来会把刚绑好的 RT 重置回 `null`，整趟后处理直接画到主屏（画错目标）。
 * 2. 后处理三件套（MotionBlur / GpuEdge / Presenter）的**尺寸归一化**：
 *    `NaN` / 小数尺寸不能每帧重建 RT，也不能把 NaN 传给 viewport。
 * 3. 三件套的 **GL 状态必须 try/finally 还原**：清屏色 / overrideMaterial 是宿主的，
 *    中途抛错也不能带走。
 * 4. `velocity` 着色器：`prevClip.w <= 0`（上一帧该像素在相机背后）不能做透视除法。
 * 5. `DepthPass` —— 立方体边长归一化（采集与采样必须同一个整数）、
 *    `maxDist <= near` 的奇异相机、退出时恢复 viewport 与 GL 状态。
 * 6. `AnalysisService.viewshed()` —— `groundZ` 取观察点脚下的 ENU z（不是写死 0），
 *    采集与采样共用同一个归一化边长，半径 / 眼高非有限值要被钳住。
 *
 * 全部用桩渲染器，不依赖真实 WebGL。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  FullscreenQuad,
  normalizePassSize,
} from '../../packages/s3m-three/src/render/postPass';
import { MotionBlurPass } from '../../packages/s3m-three/src/render/MotionBlurPass';
import { GpuEdgePass } from '../../packages/s3m-three/src/render/GpuEdgePass';
import { PresenterTarget } from '../../packages/s3m-three/src/render/PresenterTarget';
import {
  captureRadialCube,
  captureSkylineDepth,
  normalizeCubeSize,
} from '../../packages/s3m-three/src/render/analysis/DepthPass';
import { AnalysisService } from '../../packages/s3m-three/src/render/viewer/AnalysisService';
import type { AnalysisHost } from '../../packages/s3m-three/src/render/viewer/AnalysisService';
import type { Vec3 } from '../../packages/s3m-three/src/analysis/measure';

/* ------------------------------------------------------------------ 桩渲染器 */

interface StubOptions {
  /** render() 第 n 次调用时抛错（模拟着色器 / 使用者代码出错） */
  throwOnRender?: number;
  /** getViewport 返回的初始 viewport */
  viewport?: [number, number, number, number];
}

function makeStubRenderer(opts: StubOptions = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  let clearColor = new THREE.Color(0x123456);
  let clearAlpha = 0.5;
  let renderCount = 0;
  const viewport = new THREE.Vector4(...(opts.viewport ?? [0, 0, 640, 360]));
  const cameras: THREE.Camera[] = [];

  const renderer = {
    getContext: () => ({ isContextLost: () => false }),
    capabilities: { isWebGL2: true },
    extensions: { has: () => true },
    toneMapping: THREE.NoToneMapping,
    outputColorSpace: THREE.SRGBColorSpace,
    autoClear: true,
    getRenderTarget: () => null,
    setRenderTarget: (t: unknown) => calls.push({ method: 'setRenderTarget', args: [t] }),
    getViewport: (target: THREE.Vector4) => target.copy(viewport),
    setViewport: (x: number, y: number, w: number, h: number) => {
      viewport.set(x, y, w, h);
      calls.push({ method: 'setViewport', args: [x, y, w, h] });
    },
    resetState: () => calls.push({ method: 'resetState', args: [] }),
    getClearColor: (t: THREE.Color) => t.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: (c: THREE.ColorRepresentation, a?: number) => {
      clearColor = new THREE.Color(c);
      if (typeof a === 'number') clearAlpha = a;
      calls.push({ method: 'setClearColor', args: [c, a] });
    },
    clear: () => calls.push({ method: 'clear', args: [] }),
    render: (_s: unknown, c: THREE.Camera) => {
      renderCount++;
      calls.push({ method: 'render', args: [c] });
      cameras.push(c);
      if (opts.throwOnRender !== undefined && renderCount === opts.throwOnRender) {
        throw new Error('boom');
      }
    },
    readRenderTargetPixels: (_rt: unknown, _x: number, _y: number, w: number, h: number, out: Uint8Array) => {
      out.fill(255); // 全白 = 远平面 / 背景
      calls.push({ method: 'readRenderTargetPixels', args: [w, h] });
    },
  };

  return {
    renderer: renderer as unknown as THREE.WebGLRenderer,
    calls,
    cameras,
    methodNames: () => calls.map((c) => c.method),
    get clear() {
      return { hex: clearColor.getHex(), alpha: clearAlpha };
    },
    get viewport() {
      return [viewport.x, viewport.y, viewport.z, viewport.w];
    },
    get renderCount() {
      return renderCount;
    },
  };
}

const IDENT = new THREE.Matrix4();

function motionParams(mode: 'afterimage' | 'velocity' = 'afterimage') {
  return {
    mode,
    damp: 0.5,
    maxOffset: 0.05,
    mvp: IDENT,
    mvpInverse: IDENT,
  };
}

/* ------------------------------------------------------------------ 1. FullscreenQuad 顺序 */

describe('FullscreenQuad：resetState 必须在 setRenderTarget 之前', () => {
  test('上屏（target = null）时先 resetState 再绑 target', () => {
    const stub = makeStubRenderer();
    const quad = new FullscreenQuad(new THREE.MeshBasicMaterial());
    quad.render(stub.renderer, new THREE.MeshBasicMaterial(), null, 100, 50);

    const names = stub.methodNames();
    const resetIdx = names.indexOf('resetState');
    const rtIdx = names.indexOf('setRenderTarget');
    expect(resetIdx).toBeGreaterThanOrEqual(0);
    expect(rtIdx).toBeGreaterThan(resetIdx);
    // render 发生在两者之后
    expect(names.indexOf('render')).toBeGreaterThan(rtIdx);
  });

  test('画进 RT（reset = false）时不 resetState', () => {
    const stub = makeStubRenderer();
    const quad = new FullscreenQuad(new THREE.MeshBasicMaterial());
    quad.render(
      stub.renderer,
      new THREE.MeshBasicMaterial(),
      new THREE.WebGLRenderTarget(8, 8),
      8,
      8,
      false
    );
    expect(stub.methodNames()).not.toContain('resetState');
  });
});

/* ------------------------------------------------------------------ 2. 尺寸归一化 */

describe('normalizePassSize', () => {
  test('NaN / Infinity / 非正 → null（调用方必须跳过这一帧）', () => {
    expect(normalizePassSize(Number.NaN, 100)).toBeNull();
    expect(normalizePassSize(100, Number.NaN)).toBeNull();
    expect(normalizePassSize(Number.POSITIVE_INFINITY, 100)).toBeNull();
    expect(normalizePassSize(0, 100)).toBeNull();
    expect(normalizePassSize(100, -3)).toBeNull();
  });

  test('小数向下取整且不小于 1', () => {
    expect(normalizePassSize(100.7, 50.2)).toEqual({ width: 100, height: 50 });
    expect(normalizePassSize(0.4, 0.9)).toEqual({ width: 1, height: 1 });
  });
});

describe('MotionBlurPass：尺寸非法不建 RT，小数尺寸不每帧重建', () => {
  test('NaN 尺寸直接跳过：不建 RT、不渲染', () => {
    const stub = makeStubRenderer();
    const pass = new MotionBlurPass();
    pass.render(stub.renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), Number.NaN, 100, motionParams());
    expect(pass.rtScene).toBeNull();
    expect(stub.renderCount).toBe(0);

    pass.render(stub.renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), 100, Number.NaN, motionParams());
    expect(pass.rtScene).toBeNull();
    expect(stub.renderCount).toBe(0);
    pass.dispose();
  });

  test('小数尺寸只建一次 RT（NaN === NaN 恒假会每帧 dispose + 重建）', () => {
    const stub = makeStubRenderer();
    const pass = new MotionBlurPass();
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera();
    pass.render(stub.renderer, scene, cam, 100.7, 50.2, motionParams());
    const first = pass.rtScene;
    expect(first).not.toBeNull();
    expect(first!.width).toBe(100);
    expect(first!.height).toBe(50);

    pass.render(stub.renderer, scene, cam, 100.7, 50.2, motionParams());
    expect(pass.rtScene).toBe(first); // 同一张 RT，没有重建
    // viewport 也用整数
    const viewports = stub.calls.filter((c) => c.method === 'setViewport').map((c) => c.args);
    expect(viewports.every((v) => v.every((n) => Number.isInteger(n as number)))).toBe(true);
    pass.dispose();
  });

  test('GpuEdgePass：NaN 尺寸不建 RT，小数尺寸不每帧重建', () => {
    const stub = makeStubRenderer();
    const pass = new GpuEdgePass();
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera();
    const params = {
      color: new THREE.Color('#ffffff'),
      opacity: 1,
      radius: 1.5,
      normalThreshold: 0.5,
      depthThreshold: 0.1,
    };
    pass.render(stub.renderer, scene, cam, Number.NaN, 100, params);
    expect((pass as unknown as { rt: unknown }).rt).toBeNull();
    expect(stub.renderCount).toBe(0);

    pass.render(stub.renderer, scene, cam, 64.9, 32.4, params);
    const rt = (pass as unknown as { rt: THREE.WebGLRenderTarget | null }).rt;
    expect(rt).not.toBeNull();
    expect(rt!.width).toBe(64);
    pass.render(stub.renderer, scene, cam, 64.9, 32.4, params);
    expect((pass as unknown as { rt: unknown }).rt).toBe(rt);
    pass.dispose();
  });
});

/* ------------------------------------------------------------------ 3. GL 状态还原 */

describe('后处理中途抛错也必须还原宿主的 GL 状态', () => {
  test('MotionBlurPass：清屏色还原', () => {
    const stub = makeStubRenderer({ throwOnRender: 1 });
    const pass = new MotionBlurPass();
    expect(() =>
      pass.render(stub.renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), 100, 50, motionParams())
    ).toThrow('boom');
    expect(stub.clear.hex).toBe(0x123456);
    expect(stub.clear.alpha).toBe(0.5);
    pass.dispose();
  });

  test('GpuEdgePass：overrideMaterial 与清屏色都还原', () => {
    const stub = makeStubRenderer({ throwOnRender: 1 });
    const pass = new GpuEdgePass();
    const scene = new THREE.Scene();
    const sentinel = new THREE.MeshBasicMaterial();
    scene.overrideMaterial = sentinel;
    expect(() =>
      pass.render(stub.renderer, scene, new THREE.PerspectiveCamera(), 100, 50, {
        color: new THREE.Color('#ffffff'),
        opacity: 1,
        radius: 1.5,
        normalThreshold: 0.5,
        depthThreshold: 0.1,
      })
    ).toThrow('boom');
    expect(scene.overrideMaterial).toBe(sentinel);
    expect(stub.clear.hex).toBe(0x123456);
    expect(stub.clear.alpha).toBe(0.5);
    pass.dispose();
  });

  test('PresenterTarget：场景渲染抛错时清屏色仍还原（宿主还有别的图层要画）', () => {
    const stub = makeStubRenderer({ throwOnRender: 1 });
    const target = new PresenterTarget();
    expect(() =>
      target.render(stub.renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), 200, 100, {
        render: () => {},
      })
    ).toThrow('boom');
    expect(stub.clear.hex).toBe(0x123456);
    expect(stub.clear.alpha).toBe(0.5);
    // 出口仍要把 three 的状态缓存拉回默认（后面还有 GPU 描边要画）
    expect(stub.methodNames()).toContain('resetState');
    target.dispose();
  });

  test('PresenterTarget：presenter 抛错时清屏色还原、resetState 照常执行、异常不被吞', () => {
    const stub = makeStubRenderer();
    const target = new PresenterTarget();
    expect(() =>
      target.render(stub.renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), 200, 100, {
        render: () => {
          throw new Error('presenter boom');
        },
      })
    ).toThrow('presenter boom');
    expect(stub.clear.hex).toBe(0x123456);
    expect(stub.clear.alpha).toBe(0.5);
    expect(stub.methodNames()).toContain('resetState');
    target.dispose();
  });
});

/* ------------------------------------------------------------------ 4. velocity 着色器 */

describe('velocity 着色器：prevClip.w <= 0 不能做透视除法', () => {
  const src = readFileSync(
    fileURLToPath(new URL('../../packages/s3m-three/src/render/MotionBlurPass.ts', import.meta.url)),
    'utf8'
  );

  test('透视除法被 prevClip.w 的守卫包住', () => {
    // 除零（w≈0 → Inf/NaN 黑斑）与反号（w<0 → 拖影方向相反）都要挡住
    expect(src).toMatch(/if\s*\(\s*prevClip\.w\s*>\s*1e-6\s*\)/);
    const guard = src.indexOf('prevClip.w > 1e-6');
    const divide = src.indexOf('prevClip.xy / prevClip.w');
    expect(guard).toBeGreaterThan(0);
    expect(divide).toBeGreaterThan(guard);
  });
});

/* ------------------------------------------------------------------ 5. DepthPass */

function depthCtx(stub: ReturnType<typeof makeStubRenderer>) {
  return {
    renderer: () => stub.renderer,
    scene: () => new THREE.Scene(),
    camera: () => new THREE.PerspectiveCamera(),
  };
}

describe('normalizeCubeSize', () => {
  test('小数取整、过小抬到 8、非有限回默认 128', () => {
    expect(normalizeCubeSize(100.5)).toBe(100);
    expect(normalizeCubeSize(4)).toBe(8);
    expect(normalizeCubeSize(0)).toBe(128);
    expect(normalizeCubeSize(Number.NaN)).toBe(128);
    expect(normalizeCubeSize(Number.POSITIVE_INFINITY)).toBe(128);
    expect(normalizeCubeSize(128)).toBe(128);
  });
});

describe('captureRadialCube', () => {
  test('小数边长归一化：回读缓冲按整数边长分配（采样器行步长才对得上）', () => {
    const stub = makeStubRenderer();
    const faces = captureRadialCube(depthCtx(stub), [0, 0, 0], 100.5, 500);
    expect(faces).not.toBeNull();
    expect(faces).toHaveLength(6);
    for (const f of faces!) expect(f.length).toBe(100 * 100 * 4);
  });

  test('maxDist <= near 时不造奇异相机（far 必须大于 near 且都为正）', () => {
    for (const maxDist of [0.05, 0.1, 0, -5, Number.NaN]) {
      const stub = makeStubRenderer();
      const faces = captureRadialCube(depthCtx(stub), [0, 0, 0], 16, maxDist);
      expect(faces).not.toBeNull();
      expect(stub.cameras).toHaveLength(6);
      for (const cam of stub.cameras as THREE.PerspectiveCamera[]) {
        expect(cam.near).toBeGreaterThan(0);
        expect(cam.far).toBeGreaterThan(cam.near);
      }
    }
  });

  test('退出时恢复宿主 viewport 与 GL 状态', () => {
    const stub = makeStubRenderer({ viewport: [0, 0, 1920, 1080] });
    captureRadialCube(depthCtx(stub), [0, 0, 0], 16, 500);
    expect(stub.viewport).toEqual([0, 0, 1920, 1080]);
    // 入口 resetState 一次、出口再 resetState 一次（fn 里可能绕过 three 直接调 GL）
    expect(stub.methodNames().filter((m) => m === 'resetState').length).toBeGreaterThanOrEqual(2);
  });

  test('captureSkylineDepth：NaN 尺寸返回 null，不建 RT', () => {
    const stub = makeStubRenderer();
    expect(captureSkylineDepth(depthCtx(stub), Number.NaN, 360)).toBeNull();
    expect(stub.renderCount).toBe(0);
  });

  test('captureSkylineDepth：退出时恢复 viewport', () => {
    const stub = makeStubRenderer({ viewport: [0, 0, 800, 600] });
    const cap = captureSkylineDepth(depthCtx(stub), 64.9, 32.4);
    expect(cap).not.toBeNull();
    expect(cap!.width).toBe(64);
    expect(cap!.height).toBe(32);
    expect(stub.viewport).toEqual([0, 0, 800, 600]);
  });
});

/* ------------------------------------------------------------------ 6. AnalysisService.viewshed */

function makeHost(groundZ: number): AnalysisHost {
  return {
    sceneFromLngLat: (p) => [0, 0, groundZ + (p.altitude ?? 0)] as Vec3,
    raycastDistance: () => null,
    requestRepaint: () => {},
    renderer: () => null,
    scene: () => null,
    camera: () => null,
  };
}

describe('AnalysisService.viewshed', () => {
  test('groundZ 取观察点脚下的 ENU z —— 高海拔锚点下不能整张栅格都是 -1', () => {
    const captured: { size?: number; maxDist?: number } = {};
    const svc = new AnalysisService(makeHost(500), {
      captureRadialCube: (_ctx, _origin, size, maxDist) => {
        captured.size = size;
        captured.maxDist = maxDist;
        // 全白 = 该方向没有几何（Infinity 距离）→ 半径内应全部可见
        return Array.from({ length: 6 }, () => new Uint8Array(size * size * 4).fill(255));
      },
    });

    const r = svc.viewshed({
      origin: { lng: 0, lat: 0, altitude: 0 },
      radius: 100,
      grid: 16,
      size: 32,
    });
    expect(r).not.toBeNull();
    // 旧实现写死 groundZ: 0 → 每个格子 dist ≈ 500 > radius → 全部 -1、visibleRatio = 0
    expect(r!.visibleRatio).toBeGreaterThan(0.9);
    expect(r!.raster.some((v) => v === 1)).toBe(true);
  });

  test('采集与采样共用同一个归一化边长', () => {
    const captured: { size?: number; maxDist?: number } = {};
    const svc = new AnalysisService(makeHost(0), {
      captureRadialCube: (_ctx, _origin, size, maxDist) => {
        captured.size = size;
        captured.maxDist = maxDist;
        return Array.from({ length: 6 }, () => new Uint8Array(size * size * 4).fill(255));
      },
    });
    const r = svc.viewshed({
      origin: { lng: 0, lat: 0, altitude: 0 },
      radius: 50,
      grid: 8,
      size: 100.5,
    });
    expect(captured.size).toBe(100); // 传给 capture 的已经是整数
    expect(r).not.toBeNull();
    // 采样器用同一个边长才能读到 faces 里真实的像素；错位时这里会读到 undefined / 越界
    expect(r!.visibleRatio).toBeGreaterThan(0.9);
  });

  test('半径 / 眼高非有限值被钳住，不把 NaN 传进采集与判定', () => {
    const captured: { size?: number; maxDist?: number } = {};
    const svc = new AnalysisService(makeHost(0), {
      captureRadialCube: (_ctx, _origin, size, maxDist) => {
        captured.size = size;
        captured.maxDist = maxDist;
        return Array.from({ length: 6 }, () => new Uint8Array(size * size * 4).fill(255));
      },
    });
    const r = svc.viewshed({
      origin: { lng: 0, lat: 0, altitude: Number.NaN },
      radius: Number.NaN,
      grid: 8,
      size: Number.NaN,
      eyeHeight: Number.NaN,
    });
    expect(captured.maxDist).toBe(1);
    expect(captured.size).toBe(128);
    expect(r).not.toBeNull();
    expect(Number.isFinite(r!.visibleRatio)).toBe(true);
    expect(r!.cellSize).toBeGreaterThan(0);
  });
});
