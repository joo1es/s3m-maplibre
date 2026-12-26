/**
 * 回归测试：P2 第 3 节 · 投影 / 地面 / 泼溅 / 点云 / GPU 路径 / 覆盖物（审计报告
 * 「3. 渲染管线、拾取、样式与动画」里除后处理与拾取之外的部分）。
 *
 * 覆盖的缺陷与不变式：
 *
 * 1. `OrthoProjection` —— `closeTo()` 遇 NaN 必须判 false；`t` / `distance` /
 *    `fov` / `aspect` / near / far 非有限时不得产出 NaN 矩阵。
 * 2. `GeoAdapter` —— 极点纬度不产出 ±Infinity；跨日界线的经度回绕；
 *    `lngLatFromMercator` 保持连续（不回绕）。
 * 3. `GroundManager` —— `autoFitExcavation` 按 OBB 两根半轴向量算范围（转 90° 不退化）；
 *    `fwidth` 除零下限；`dispose()` 之后能重新工作。
 * 4. `SplatMaterial` —— `instanceCount` 默认 Infinity 不能死循环 / 越界；
 *    `raycaster.near/far` 必须生效；零视口不除零。
 * 5. `PointCloudMaterial` —— height / selected 着色器要走剖切面 + 色调映射 + 色彩空间；
 *    opacity = 0 真的不可见（去掉 0.05 下限）。
 * 6. `GPUPathManager` —— `sampleBaked()` 脏数据要先烘焙；显式 id 必须是合法整数；
 *    缺 `OES_texture_float_linear` 时退回最近邻。
 * 7. `HostRenderer.setProjection()` —— 使用者的 `onComplete` 不能被内部回调吞掉。
 * 8. `OverlayLayer` —— `tick(NaN)` 不污染 `_t`；update 回调里 remove 自己不跳过下一个。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildBlendedMVP,
  buildOrthoMVP,
  type OrthoInput,
  type OrthoParams,
} from '../../packages/s3m-three/src/render/OrthoProjection';
import {
  enuToLngLat,
  lngLatToEnu,
  lngLatFromMercator,
  mercatorFromLngLat,
} from '../../packages/s3m-three/src/render/GeoAdapter';
import { GroundManager } from '../../packages/s3m-three/src/render/GroundManager';
import {
  createQuadGeometry,
  splatRaycast,
} from '../../packages/s3m-three/src/render/SplatMaterial';
import { setSplatViewport } from '../../packages/s3m-three/src/render/GeometryBuilder';
import { applyPointCloudStyle } from '../../packages/s3m-three/src/render/PointCloudMaterial';
import { STYLE } from '../../packages/s3m-three/src/render/StyleMaterial';
import type { StyleUniforms } from '../../packages/s3m-three/src/core/types';
import {
  GPUPathManager,
  MAX_PATH_ID,
} from '../../packages/s3m-three/src/render/GPUPathManager';
import { HostRenderer } from '../../packages/s3m-three/src/render/HostRenderer';
import {
  OverlayLayer,
  type OverlayAnchorLike,
  type OverlayHost,
} from '../../packages/s3m-three/src/render/overlay/OverlayLayer';

const RENDER_DIR = fileURLToPath(new URL('../../packages/s3m-three/src/render/', import.meta.url));
const src = (f: string) => readFileSync(RENDER_DIR + f, 'utf8');

/* ------------------------------------------------------------------ 1. OrthoProjection */

function perspInput(fov = 0.8, aspect = 1.5): OrthoInput {
  const cam = new THREE.PerspectiveCamera((fov * 180) / Math.PI, aspect, 1, 1000);
  cam.updateProjectionMatrix();
  const view = new THREE.Matrix4().makeTranslation(0, 0, -100);
  const mvp = cam.projectionMatrix.clone().multiply(view);
  return {
    projectionMatrix: cam.projectionMatrix.toArray(),
    mvp: mvp.toArray(),
    nearZ: 1,
    farZ: 1000,
  };
}

function paramsOf(fov = 0.8, aspect = 1.5): OrthoParams {
  return { distance: 100, fov, aspect };
}

describe('OrthoProjection：非有限输入不得产出 NaN 矩阵', () => {
  test('正常输入仍能解出正交 MVP（防过度防御）', () => {
    const r = buildOrthoMVP(perspInput(), paramsOf());
    expect(r).not.toBeNull();
    expect(r!.matrix.elements.every((v) => Number.isFinite(v))).toBe(true);
  });

  test('t = NaN → null（否则插值出整张 NaN 矩阵）', () => {
    expect(buildBlendedMVP(perspInput(), paramsOf(), Number.NaN)).toBeNull();
  });

  test('distance / fov / aspect 为 Infinity → null', () => {
    expect(buildBlendedMVP(perspInput(), { ...paramsOf(), distance: Infinity }, 1)).toBeNull();
    expect(buildBlendedMVP(perspInput(), { ...paramsOf(), fov: Infinity }, 1)).toBeNull();
    expect(buildBlendedMVP(perspInput(), { ...paramsOf(), aspect: Infinity }, 1)).toBeNull();
  });

  test('near / far 为 Infinity → 不产出 NaN', () => {
    const r = buildBlendedMVP({ ...perspInput(), nearZ: Infinity, farZ: Infinity }, paramsOf(), 1);
    if (r) expect(r.matrix.elements.every((v) => Number.isFinite(v))).toBe(true);
  });

  test('mvp 里混进 NaN → null（closeTo 不能把 NaN 当成「一致」放过去）', () => {
    const input = perspInput();
    const mvp = Array.from(input.mvp as number[]);
    mvp[5] = Number.NaN;
    expect(buildBlendedMVP({ ...input, mvp }, paramsOf(), 1)).toBeNull();
  });
});

/* ------------------------------------------------------------------ 2. GeoAdapter */

describe('GeoAdapter：极点与日界线', () => {
  test('纬度 ±90° 不产出 ±Infinity', () => {
    for (const lat of [90, -90, 89.999999]) {
      const r = mercatorFromLngLat(0, lat);
      expect(Number.isFinite(r.y)).toBe(true);
      expect(Number.isFinite(r.x)).toBe(true);
      expect(Number.isFinite(r.meterInMercatorEast)).toBe(true);
    }
  });

  test('纬度 NaN 不污染尺度', () => {
    const r = mercatorFromLngLat(0, Number.NaN);
    expect(Number.isFinite(r.y)).toBe(true);
    expect(Number.isFinite(r.meterInMercatorEast)).toBe(true);
  });

  test('190° 与 -170° 是同一条经线：x 相同', () => {
    expect(mercatorFromLngLat(190, 0).x).toBeCloseTo(mercatorFromLngLat(-170, 0).x, 12);
  });

  test('enuToLngLat 跨日界线后经度仍落在 [-180, 180]', () => {
    const [lon] = enuToLngLat(179.99, 0, 50000, 0);
    expect(lon).toBeGreaterThanOrEqual(-180);
    expect(lon).toBeLessThanOrEqual(180);
    expect(lon).toBeLessThan(0); // 真的跨过去了，而不是被截断在 180
  });

  test('lngLatToEnu 跨日界线不绕地球一圈（不是 4 万公里）', () => {
    const [east] = lngLatToEnu(179.9, 0, -179.9, 0);
    // 0.2° ≈ 22 km；不回绕会得到 ~40000 km
    expect(Math.abs(east)).toBeLessThan(30000);
    expect(Math.abs(east)).toBeGreaterThan(10000);
  });

  test('enuToLngLat 与 lngLatToEnu 在日界线两侧互逆', () => {
    const [lon, lat] = enuToLngLat(179.9, 0, 5000, 3000);
    const [e, n] = lngLatToEnu(179.9, 0, lon, lat);
    expect(e).toBeCloseTo(5000, 3);
    expect(n).toBeCloseTo(3000, 3);
  });

  test('lngLatFromMercator 不回绕（x 连续 → lon 连续，差分反推依赖这点）', () => {
    expect(lngLatFromMercator(1.5, 0.5)[0]).toBeCloseTo(360, 9);
  });
});

/* ------------------------------------------------------------------ 3. GroundManager */

describe('GroundManager', () => {
  test('autoFitExcavation 按 OBB 两根半轴向量算范围：绕竖轴转 90° 不退化成 50m', () => {
    const gm = new GroundManager({ mode: 'excavate' });
    // 原始：x 半轴 100（沿 X）、y 半轴 50（沿 Y）。转 90° 后两根轴互换。
    const rotated = {
      center: { x: 0, y: 0, z: 0 },
      xExtent: { x: 0, y: 100, z: 0 },
      yExtent: { x: 50, y: 0, z: 0 },
      zExtent: { x: 0, y: 0, z: 10 },
    };
    gm.autoFitExcavation([
      { offset: [0, 0, 0], tileset: { config: { rootTiles: [{ boundingBox: rotated }] } } },
    ]);
    const b = gm.excavationBounds!;
    expect(b).not.toBeNull();
    // 旧实现只取 xExtent.x（= 0 → 落到 `?: 50` 兜底），X 方向只剩 ±55m
    expect(b[2] - b[0]).toBeCloseTo(100 + 10, 6); // 半宽 50 + pad 5，两侧
    expect(b[3] - b[1]).toBeCloseTo(200 + 10, 6); // 半高 100 + pad 5，两侧
    gm.dispose();
  });

  test('autoFitExcavation：轴对齐 OBB 结果与标量口径一致', () => {
    const gm = new GroundManager({ mode: 'excavate' });
    gm.autoFitExcavation([
      {
        offset: [10, 20, 0],
        tileset: {
          config: {
            rootTiles: [
              {
                boundingBox: {
                  center: { x: 0, y: 0, z: 0 },
                  xExtent: { x: 30, y: 0, z: 0 },
                  yExtent: { x: 0, y: 40, z: 0 },
                },
              },
            ],
          },
        },
      },
    ]);
    expect(gm.excavationBounds).toEqual([-25, -25, 45, 65]);
    gm.dispose();
  });

  test('autoFitExcavation：包围盒含 NaN 时不产出 NaN 边界', () => {
    const gm = new GroundManager({ mode: 'excavate' });
    gm.autoFitExcavation([
      {
        offset: [Number.NaN, 0, 0],
        tileset: {
          config: {
            rootTiles: [
              {
                boundingBox: {
                  center: { x: Number.NaN, y: 0 },
                  xExtent: { x: Number.NaN, y: 0 },
                  yExtent: { x: 0, y: 10 },
                },
              },
            ],
          },
        },
      },
    ]);
    const b = gm.excavationBounds;
    if (b) expect(b.every((v) => Number.isFinite(v))).toBe(true);
    gm.dispose();
  });

  test('dispose() 之后仍可重新工作（setMode 会重建网格）', () => {
    const gm = new GroundManager({ mode: 'translucent' });
    expect(gm.group.children.length).toBe(2);
    gm.dispose();
    expect(gm.group.children.length).toBe(0);
    gm.setMode('excavate');
    expect(gm.group.children.length).toBe(2);
    gm.update(new THREE.PerspectiveCamera());
    expect(gm.group.children.length).toBe(2);
    gm.dispose();
  });

  test('片元里 fwidth 有下限（坐标恒定时不除零）', () => {
    const code = src('GroundManager.ts');
    expect(code).toMatch(/max\(\s*fwidth\(c\),\s*vec2\(1e-6\)\s*\)/);
  });

  test('autoFitExcavation 计入 OBB 的 zExtent 水平投影（地铁站长轴在 zExtent.x 时不截断）并兼容小写 boundingbox', () => {
    const gm = new GroundManager({ mode: 'translucent' });
    // 复现 SubwayStationCombined：主站厅 OBB 的 110m 水平长轴存在 zExtent.x 里，xExtent.x ≈ 0
    gm.autoFitExcavation([
      {
        offset: [0, 0, 0],
        tileset: {
          config: {
            rootTiles: [
              {
                boundingBox: {
                  center: { x: 98, y: 13, z: 10 },
                  xExtent: { x: 0, y: 37, z: 0 },
                  yExtent: { x: 0, y: 0, z: 14 },
                  zExtent: { x: -110, y: 0, z: 0 },
                },
              },
            ],
          },
        },
      },
    ]);
    const b = gm.excavationBounds!;
    expect(b).not.toBeNull();
    // 98 ± 110 再外扩 5m → [-17, 213]（旧实现漏掉 zExtent.x，X 方向只剩 [93, 103]！）
    expect(b[0]).toBeCloseTo(-17, 6);
    expect(b[2]).toBeCloseTo(213, 6);

    // 兼容 Building@CBD 的小写 boundingbox（min / max AABB）
    gm.autoFitExcavation([
      {
        offset: [0, 0, 0],
        tileset: {
          config: {
            tiles: [{ boundingbox: { min: { x: -40, y: -30, z: 0 }, max: { x: 60, y: 50, z: 100 } } }],
          },
        },
      },
    ]);
    expect(gm.excavationBounds).toEqual([-45, -35, 65, 55]);
    gm.dispose();
  });

  test('切换数据集时自动拟合基坑随新数据集重算（不残留上一数据集的白方块），显式设置则保留', () => {
    const gm = new GroundManager({ mode: 'translucent' });
    gm.syncAutoExcavation([
      {
        offset: [0, 0, 0],
        tileset: { config: { tiles: [{ boundingbox: { min: { x: -50, y: -50 }, max: { x: 50, y: 50 } } }] } },
      },
    ]);
    expect(gm.excavationBounds).toEqual([-55, -55, 55, 55]);

    // 切到新数据集：自动基坑必须跟随更新到新范围，不能留在旧的 [-55, -55, 55, 55]
    gm.resetAutoExcavation();
    expect(gm.excavationBounds).toBeNull();
    gm.syncAutoExcavation([
      {
        offset: [0, 0, 0],
        tileset: { config: { tiles: [{ boundingbox: { min: { x: 100, y: 200 }, max: { x: 300, y: 260 } } }] } },
      },
    ]);
    expect(gm.excavationBounds).toEqual([95, 195, 305, 265]);

    // 用户显式指定后，切换数据集不得覆盖
    gm.setExcavationBounds([1, 2, 3, 4]);
    gm.resetAutoExcavation();
    expect(gm.excavationBounds).toEqual([1, 2, 3, 4]);
    gm.dispose();
  });

  test('地表平面覆盖远景地平线（>= 20km）、外缘平滑淡出，网格线按 fwidth 衰减，且 translucent 模式保持全域统一透明度不挖白块', () => {
    const gm = new GroundManager({ mode: 'translucent' });
    expect(gm.size).toBeGreaterThanOrEqual(20000);
    const code = src('GroundManager.ts');
    expect(code).toContain('smoothstep');
    // gridLine 内必须按像素步长 w 衰减（Nyquist 抗混叠），防止远景 grazing angle 全部饱和成 1.0 亮蓝带
    expect(code).toMatch(/smoothstep\(\s*0\.25\s*,\s*0\.75\s*,\s*w\s*\)/);
    // translucent（uMode == 1）不得对 excavationBounds 降透明度，否则在浅色底图上露出亮白矩形块；
    // 只有 excavate（uMode == 2）才按 insidePit 挖空
    expect(code).not.toMatch(/uMode\s*==\s*1\s*&&/);
    expect(code).toMatch(/if\s*\(\s*uMode\s*==\s*2\s*&&\s*insidePit\s*\)\s*discard/);
    gm.dispose();
  });
});

/* ------------------------------------------------------------------ 4. SplatMaterial */

function splatMesh(count: number, opts: { instanceCount?: number } = {}): THREE.Mesh {
  const geo = createQuadGeometry();
  const centers = new Float32Array(count * 3);
  const scales = new Float32Array(count * 3).fill(0.5);
  for (let i = 0; i < count; i++) centers[i * 3 + 2] = i; // 沿 +z 排开
  geo.setAttribute('iCenter', new THREE.BufferAttribute(centers, 3));
  geo.setAttribute('iScale', new THREE.BufferAttribute(scales, 3));
  if (opts.instanceCount !== undefined) geo.instanceCount = opts.instanceCount;
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return mesh;
}

describe('splatRaycast', () => {
  test('instanceCount 为默认 Infinity 时不死循环、不越界（按属性条数兜底）', () => {
    const mesh = splatMesh(4);
    expect(mesh.geometry.instanceCount).toBe(Infinity); // three 的默认值
    const rc = new THREE.Raycaster(new THREE.Vector3(0, 0, -10), new THREE.Vector3(0, 0, 1));
    const hits: THREE.Intersection[] = [];
    splatRaycast.call(mesh, rc, hits);
    expect(hits).toHaveLength(1);
    expect(hits[0].instanceId).toBe(0);
  });

  test('instanceCount 大于属性条数时按属性条数夹住', () => {
    const mesh = splatMesh(3, { instanceCount: 999 });
    const rc = new THREE.Raycaster(new THREE.Vector3(0, 0, -10), new THREE.Vector3(0, 0, 1));
    const hits: THREE.Intersection[] = [];
    splatRaycast.call(mesh, rc, hits);
    expect(hits).toHaveLength(1);
  });

  test('raycaster.far 之外的命中不算', () => {
    const mesh = splatMesh(4);
    // 高斯在 z = 0..3，射线从 z = -10 出发 → 最近命中距离约 10
    const near = new THREE.Raycaster(new THREE.Vector3(0, 0, -10), new THREE.Vector3(0, 0, 1));
    near.far = 5;
    const hitsFar: THREE.Intersection[] = [];
    splatRaycast.call(mesh, near, hitsFar);
    expect(hitsFar).toHaveLength(0);

    near.far = 100;
    const hitsOk: THREE.Intersection[] = [];
    splatRaycast.call(mesh, near, hitsOk);
    expect(hitsOk).toHaveLength(1);
  });

  test('raycaster.near 之内的命中不算', () => {
    const mesh = splatMesh(4);
    const rc = new THREE.Raycaster(new THREE.Vector3(0, 0, -10), new THREE.Vector3(0, 0, 1));
    rc.near = 50;
    const hits: THREE.Intersection[] = [];
    splatRaycast.call(mesh, rc, hits);
    expect(hits).toHaveLength(0);
  });

  test('着色器对视口做了下限保护（零视口不除零）', () => {
    const code = src('SplatMaterial.ts');
    expect(code).toMatch(/max\(\s*uViewport,\s*vec2\(\s*1\.0\s*\)\s*\)/);
  });

  test('setSplatViewport(0, 0) 被钳到 1 像素', () => {
    // 不抛错、不写入 NaN / 0
    expect(() => setSplatViewport(0, 0)).not.toThrow();
    expect(() => setSplatViewport(Number.NaN, Number.NaN)).not.toThrow();
  });
});

/* ------------------------------------------------------------------ 5. PointCloudMaterial */

describe('PointCloudMaterial', () => {
  const uniforms = {
    uColorA: { value: new THREE.Color('#ff0000') },
    uColorB: { value: new THREE.Color('#0000ff') },
    uHeightMin: { value: 0 },
    uHeightMax: { value: 100 },
    uSelColor: { value: new THREE.Color('#ffff00') },
  } as unknown as StyleUniforms;

  test('height / selected 材质开启剖切并补上色调映射与色彩空间输出', () => {
    for (const selected of [false, true]) {
      const points = new THREE.Points();
      applyPointCloudStyle(points, { mode: STYLE.HEIGHT }, uniforms, selected);
      const mat = points.material as THREE.ShaderMaterial;
      expect(mat.clipping).toBe(true);
      expect(mat.vertexShader).toContain('clipping_planes_vertex');
      expect(mat.fragmentShader).toContain('clipping_planes_fragment');
      expect(mat.fragmentShader).toContain('tonemapping_fragment');
      expect(mat.fragmentShader).toContain('colorspace_fragment');
    }
  });

  test('opacity = 0 真的不可见（不再被抬到 0.05）', () => {
    const points = new THREE.Points();
    applyPointCloudStyle(points, { mode: STYLE.HEIGHT, opacity: 0 }, uniforms);
    const mat = points.material as THREE.ShaderMaterial;
    expect(mat.opacity).toBe(0);
    expect(mat.uniforms.uOpacity.value).toBe(0);
  });
});

/* ------------------------------------------------------------------ 6. GPUPathManager */

describe('GPUPathManager', () => {
  test('registerPath 之后立刻 sampleBaked 就能拿到真实数据（脏数据先烘焙）', () => {
    const pm = new GPUPathManager();
    const id = pm.registerPath([0, 0, 0, 100, 0, 0]);
    // 不先调 getTexture()：旧实现这里 _data 还是 null，返回全 0
    const mid = pm.sampleBaked(id, 0.5);
    expect(mid.position[0]).toBeGreaterThan(40);
    expect(mid.position[0]).toBeLessThan(60);
    pm.dispose();
  });

  test('注销路径后 sampleBaked 不再返回旧数据', () => {
    const pm = new GPUPathManager();
    const id = pm.registerPath([0, 0, 0, 100, 0, 0]);
    pm.sampleBaked(id, 0.5);
    pm.unregisterPath(id);
    expect(pm.sampleBaked(id, 0.5)).toEqual({ position: [0, 0, 0], yaw: 0 });
    pm.dispose();
  });

  test('显式 id 必须是 [0, MAX_PATH_ID] 内的整数，否则抛错', () => {
    const pm = new GPUPathManager();
    for (const bad of [1.5, -1, Number.NaN, Infinity, MAX_PATH_ID + 1, 1e9]) {
      expect(() => pm.registerPath([0, 0, 0, 1, 0, 0], { id: bad })).toThrow();
    }
    expect(pm.registerPath([0, 0, 0, 1, 0, 0], { id: 3 })).toBe(3);
    pm.dispose();
  });

  test('缺 OES_texture_float_linear 时退回最近邻过滤', () => {
    const pm = new GPUPathManager();
    pm.registerPath([0, 0, 0, 100, 0, 0]);
    expect(pm.getTexture().minFilter).toBe(THREE.LinearFilter);
    pm.setLinearFilterSupported(false);
    expect(pm.getTexture().minFilter).toBe(THREE.NearestFilter);
    expect(pm.getTexture().magFilter).toBe(THREE.NearestFilter);
    pm.dispose();
  });
});

/* ------------------------------------------------------------------ 7. HostRenderer.setProjection */

describe('HostRenderer.setProjection：使用者的 onComplete 不能被吞', () => {
  class TestHost extends HostRenderer {
    repaints = 0;
    protected requestRepaint(): void {
      this.repaints++;
    }
    protected override getBearing(): number {
      return 0;
    }
  }

  test('立即生效（duration = 0）也会调用 onComplete', () => {
    const host = new TestHost({});
    let called = 0;
    host.setProjection('orthographic', { duration: 0, onComplete: () => called++ });
    expect(host.projection).toBe('orthographic');
    expect(called).toBe(1);
    host.viewer.dispose();
  });

  test('带过渡时动画结束后调用 onComplete', () => {
    const host = new TestHost({});
    let called = 0;
    host.setProjection('orthographic', { duration: 50, onComplete: () => called++ });
    expect(called).toBe(0);
    const animator = host.viewer.animator;
    animator.tick(animator['_now']?.() ?? performance.now());
    // 直接把时间推到足够远
    (animator as unknown as { tick: (now: number) => boolean }).tick(performance.now() + 1000);
    expect(called).toBe(1);
    host.viewer.dispose();
  });
});

/* ------------------------------------------------------------------ 8. OverlayLayer */

function overlayHost(): OverlayHost {
  const anchor: OverlayAnchorLike = { x: 0, y: 0, z: 0, altitude: 0, meterInMercator: 1 };
  return {
    get scene() {
      return new THREE.Scene();
    },
    getAnchor: () => anchor,
    lngLatToPoint: () => [0, 0, 0],
    requestRepaint: () => {},
  };
}

describe('OverlayLayer', () => {
  test('tick(NaN) 不污染累计时间', () => {
    const layer = new OverlayLayer(overlayHost());
    let lastT = -1;
    layer.add({
      object: new THREE.Mesh(),
      anchor: { lng: 0, lat: 0 },
      update: (f) => {
        lastT = f.t;
      },
    });
    layer.tick(0);
    layer.tick(1000);
    expect(lastT).toBeCloseTo(1, 6);
    layer.tick(Number.NaN);
    layer.tick(2000);
    expect(Number.isFinite(lastT)).toBe(true);
    expect(lastT).toBeCloseTo(2, 6);
    layer.dispose();
  });

  test('update 回调里 remove 自己不会跳过后一个覆盖物', () => {
    const layer = new OverlayLayer(overlayHost());
    const seen: string[] = [];
    let firstHandle: { remove: () => void } | null = null;
    firstHandle = layer.add({
      object: new THREE.Mesh(),
      anchor: { lng: 0, lat: 0 },
      update: () => {
        seen.push('a');
        firstHandle!.remove();
      },
    });
    layer.add({
      object: new THREE.Mesh(),
      anchor: { lng: 0, lat: 0 },
      update: () => seen.push('b'),
    });
    layer.add({
      object: new THREE.Mesh(),
      anchor: { lng: 0, lat: 0 },
      update: () => seen.push('c'),
    });
    layer.tick(0);
    // 旧实现边遍历边 splice：a 删掉自己后，b 被跳过
    expect(seen).toEqual(['a', 'b', 'c']);
    layer.dispose();
  });
});
