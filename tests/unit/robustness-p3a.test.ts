/**
 * P3-A 回归：Shader/材质细节与分析边界（审计 333–334）
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { easing, steps } from '../../packages/s3m-three/src/anim/easing.js';
import { skylineFromDepth } from '../../packages/s3m-three/src/analysis/skyline.js';
import { computeViewshed, makeCubeDistanceSampler } from '../../packages/s3m-three/src/analysis/viewshed.js';
import { packRGBADepth, unprojectNdc, azimuthElevation } from '../../packages/s3m-three/src/analysis/depth.js';
import { planeFromPointNormal, buildClipPlanes } from '../../packages/s3m-three/src/analysis/clipping.js';
import { polygonArea, polygonAreaHorizontal } from '../../packages/s3m-three/src/analysis/measure.js';
import { createThickLineMaterial, createLineSharedUniforms, buildThickLineGeometry } from '../../packages/s3m-three/src/render/EdgeLines.js';
import { sortSplatMesh } from '../../packages/s3m-three/src/render/SplatSorter.js';
import { createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial.js';
import type { Vec3 } from '../../packages/s3m-three/src/analysis/measure.js';

/* ---------------------------------------------------------------- easing */

describe('easing 边界', () => {
  test('easeInCirc 越界返回有限值', () => {
    for (const name of ['easeInCirc', 'easeOutCirc', 'easeInOutCirc'] as const) {
      const fn = easing(name);
      for (const t of [-1, 0, 0.5, 1, 2]) {
        expect(Number.isFinite(fn(t))).toBe(true);
      }
    }
  });

  test('easing("toString") 不命中原型链', () => {
    expect(() => easing('toString' as never)).toThrow();
    expect(() => easing('constructor' as never)).toThrow();
  });

  test('steps(NaN) 不返回 NaN', () => {
    const fn = steps(NaN);
    expect(Number.isFinite(fn(0.5))).toBe(true);
  });
});

/* ---------------------------------------------------------------- shader */

describe('StyleMaterial shader', () => {
  test('平面法线用 three 真正的 define 名', () => {
    const mat = createStyledMaterial({});
    const shader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    (mat as unknown as { onBeforeCompile: (s: unknown, r: unknown) => void }).onBeforeCompile(shader, null);
    expect(shader.fragmentShader).not.toContain('USE_DOUBLE_SIDED');
    expect(shader.fragmentShader).not.toContain('USE_FLIP_SIDED');
    expect(shader.fragmentShader).toContain('#ifdef DOUBLE_SIDED');
    expect(shader.fragmentShader).toContain('#ifdef FLIP_SIDED');
    mat.dispose();
  });

  test('s3mMipLevel 对非方形图集用 vec2 乘 texSize', () => {
    const mat = createStyledMaterial({ atlas: true });
    const shader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    (mat as unknown as { onBeforeCompile: (s: unknown, r: unknown) => void }).onBeforeCompile(shader, null);
    expect(shader.fragmentShader).toContain('dFdx( uv * texSize )');
    expect(shader.fragmentShader).not.toContain('dFdx( uv * texSize.x )');
    mat.dispose();
  });
});

/* ---------------------------------------------------------------- skyline */

describe('skyline 边界', () => {
  const identity = new THREE.Matrix4().identity().elements as ArrayLike<number>;

  test('非有限 width/height 返回空结果不崩', () => {
    // width=0 时 cols=0，原实现恰好也返回空；用 NaN 才能真正区分：
    // Math.ceil(NaN/step)=NaN → Float32Array(NaN) 会抛 RangeError。
    const res = skylineFromDepth({
      rgba: new Uint8Array(16), width: NaN, height: 10,
      inverseViewProj: identity, cameraPos: [0, 0, 0],
    });
    expect(res.azimuths.length).toBe(0);
    expect(res.openRatio).toBe(0);
  });

  test('截断 rgba 不崩（不会读到 undefined 解出 NaN）', () => {
    // 只有 1 行像素且那行是天空（全白=远平面）：原实现会继续往下读越界像素，
    // undefined/255 → NaN 深度 → NaN 仰角污染 elevations。
    const rgba = new Uint8Array(10 * 4).fill(255);
    const res = skylineFromDepth({
      rgba, width: 10, height: 10,
      inverseViewProj: identity, cameraPos: [0, 0, 0],
    });
    expect(res.elevations.length).toBe(10);
    for (const e of res.elevations) expect(Number.isFinite(e)).toBe(true);
  });

  test('天空列的 0° 不污染 min/maxElevation', () => {
    // 造一张 2×1 深度图：第 0 列有几何（深度半远），第 1 列天空（深度全白）
    const rgba = new Uint8Array(2 * 1 * 4);
    const near = packRGBADepth(0.5);
    for (let k = 0; k < 4; k++) rgba[k] = near[k];
    for (let k = 0; k < 4; k++) rgba[4 + k] = 255;
    // 矩阵把反投影点整体抬高 5 米 → 第 0 列仰角明显 > 0
    const lifted = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 5, 1];
    const res = skylineFromDepth({
      rgba, width: 2, height: 1, inverseViewProj: lifted, cameraPos: [0, 0, 0],
    });
    expect(res.hasGeometry[0]).toBe(1);
    expect(res.elevations[0]).toBeGreaterThan(1);
    expect(res.hasGeometry[1]).toBe(0);
    expect(res.elevations[1]).toBe(0); // 天空列兜底 0°
    // min/max 只来自有几何的列：若天空列的 0° 也参与，min 会被拉成 0
    expect(res.minElevation).toBeCloseTo(res.elevations[0], 5);
    expect(res.maxElevation).toBeCloseTo(res.elevations[0], 5);
  });
});

/* ---------------------------------------------------------------- viewshed */

describe('viewshed 边界', () => {
  test('NaN 参数不产出 NaN 栅格', () => {
    const res = computeViewshed([0, 0, 10], () => 100, {
      radius: NaN, grid: NaN, bias: NaN, groundZ: NaN,
    });
    expect(res.raster.length).toBeGreaterThan(0);
    for (const v of res.raster) expect(Number.isFinite(v)).toBe(true);
  });

  test('零方向 / NaN 方向的采样器返回 Infinity', () => {
    const sampler = makeCubeDistanceSampler([new Uint8Array(4 * 4 * 4)], 4, 100);
    expect(sampler([0, 0, 0])).toBe(Infinity);
    expect(sampler([NaN, 1, 0])).toBe(Infinity);
  });

  test('采样器返回 NaN 时格子判遮挡而非可见', () => {
    const res = computeViewshed([0, 0, 0], () => NaN, { radius: 10, grid: 4 });
    for (const v of res.raster) {
      if (v === -1) continue;
      expect(v).toBe(0);
    }
  });
});

/* ---------------------------------------------------------------- depth / clipping / measure */

describe('分析数学边界', () => {
  test('packRGBADepth(NaN) 不返回 NaN 字节', () => {
    for (const b of packRGBADepth(NaN)) expect(Number.isFinite(b)).toBe(true);
  });

  test('unprojectNdc 非有限输入返回 NaN 而不是抛错', () => {
    const r = unprojectNdc(NaN, 0, 0.5, new Array(16).fill(0));
    expect(r.length).toBe(3);
  });

  test('azimuthElevation 非有限坐标不返回 NaN', () => {
    const r = azimuthElevation([0, 0, 0], [NaN, 1, 1]);
    expect(Number.isFinite(r.azimuth)).toBe(true);
    expect(Number.isFinite(r.elevation)).toBe(true);
  });

  test('NaN 法线 / 点不会产出 NaN 裁剪平面', () => {
    const pl = planeFromPointNormal([NaN, 0, 1], [1, 2, 3]);
    expect(pl.normal.every(Number.isFinite)).toBe(true);
    expect(Number.isFinite(pl.constant)).toBe(true);
    const pl2 = planeFromPointNormal([1, 0, 0], [NaN, 0, 0]);
    expect(Number.isFinite(pl2.constant)).toBe(true);
  });

  test('大坐标下多边形面积仍准确，NaN 坐标返回 0', () => {
    const base = 1e7;
    const pts: Vec3[] = [
      [base, base, 0], [base + 4, base, 0], [base + 4, base + 3, 0], [base, base + 3, 0],
    ];
    expect(polygonAreaHorizontal(pts)).toBeCloseTo(12, 3);
    expect(polygonArea(pts)).toBeCloseTo(12, 3);
    expect(polygonAreaHorizontal([[NaN, 0, 0], [1, 0, 0], [0, 1, 0]])).toBe(0);
  });

  test('buildClipPlanes 依然返回六面盒', () => {
    const planes = buildClipPlanes({ type: 'box', a: [0, 0, 0], b: [1, 2, 3] });
    expect(planes.length).toBe(6);
  });
});

/* ---------------------------------------------------------------- EdgeLines / SplatSorter */

describe('棱线与泼溅排序', () => {
  test('自定义 varying 同时注入顶点和片元', () => {
    const mat = createThickLineMaterial(createLineSharedUniforms(), {}, undefined, undefined, {
      varyingDeclarations: 'varying float vCustom;',
      vertexTail: 'vCustom = 1.0;',
    });
    const src = mat as unknown as { vertexShader: string; fragmentShader: string };
    expect(src.vertexShader).toContain('varying float vCustom;');
    expect(src.fragmentShader).toContain('varying float vCustom;');
    mat.dispose();
  });

  test('NaN 坐标的三角形不产生 NaN 法线', () => {
    const geo = buildThickLineGeometry(
      [NaN, 0, 0, 1, 0, 0, 0, 1, 0],
      undefined,
      undefined,
      undefined,
      undefined
    );
    expect(geo).not.toBeNull();
    for (const v of (geo!.getAttribute('aNormal')?.array ?? [])) expect(Number.isFinite(v)).toBe(true);
  });

  test('属性长度不足时不重排，避免读到越界 undefined', () => {
    const geo = new THREE.InstancedBufferGeometry();
    const n = 4;
    const center = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    // 故意让 iColor 只有 2 个实例
    const color = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    color.count = 2;
    geo.setAttribute('iCenter', center);
    geo.setAttribute('iScale', new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3));
    geo.setAttribute('iQuat', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4));
    geo.setAttribute('iColor', color);
    geo.instanceCount = n;
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    const before = Array.from(color.array);
    sortSplatMesh(mesh, new THREE.Matrix4());
    expect(Array.from(color.array)).toEqual(before);
  });
});
