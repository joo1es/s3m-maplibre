/**
 * P2-B：核心解析 / 几何 / 纹理 / 查询的鲁棒性加固
 *
 * 这一批全是「输入不规范时不报错、但结果悄悄错了」的类型，所以断言钉的是
 * **边界输入下必须得到确定值**（而不是 NaN / Infinity / 抛错 / 假通过）。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { bakeMercatorOffsets } from '../../packages/s3m-three/src/core/BakeMercator';
import { decodeRotation, decodeScale, decodeRotationSmallestThree } from '../../packages/s3m-three/src/core/GaussianSplat';
import { splatScreenAxes } from '../../packages/s3m-three/src/core/SplatProjection';
import { hasMipColumn, repairMipColumn } from '../../packages/s3m-three/src/core/AtlasMipRepair';
import { measureSegments, buildAttributes } from '../../packages/s3m-three/src/core/FeatureInfo';
import { AttributeQuery } from '../../packages/s3m-three/src/core/AttributeQuery';
import { mergeTransfer } from '../../packages/s3m-three/src/worker/transferables';

/* ---------------------------------------------- 1. 墨卡托烘焙：极点与长度 */

/**
 * `enuToLngLat` 对大跨度北向偏移会算出超过 90° 的纬度，`mercatorFromLngLat`
 * 在 ±90° 处 `log((1+sin)/(1-sin))` 是 ±Infinity —— 偏移量跟着变 Infinity，
 * 整块瓦片的顶点被送到无穷远。
 */
describe('1. bakeMercatorOffsets 的极点与长度校验', () => {
  const center = { x: 0, y: 0, z: 0 };

  test('锚点正好在极点：偏移必须是有限值（不是 ±Infinity）', () => {
    // `mercatorFromLngLat` 在 ±90° 处 `log((1+sin)/(1-sin))` 是 ±Infinity，
    // 不钳制的话整块瓦片的顶点被送到无穷远。
    for (const lat of [90, -90]) {
      const out = bakeMercatorOffsets([0, 0, 0], 1, { lon: 116.4, lat, height: 0 }, center);
      expect(out.length).toBe(3);
      for (const v of out) expect(Number.isFinite(v)).toBe(true);
    }
  });

  test('顶点越过极点：钳到墨卡托极限，不许「折回赤道」', () => {
    const anchor = { lon: 116.4, lat: 89.99, height: 0 };
    // north=0 → 89.99°；north=20000 → 90.17°（越过极点）
    const near = bakeMercatorOffsets([0, 0, 0], 1, anchor, center);
    const beyond = bakeMercatorOffsets([0, 20000, 0], 1, anchor, center);
    // 两者都被钳到 85.051129°，偏移必须相同。
    // 不钳制时 90.17° 的 sin 仍 < 1，log 有限但**方向反了** —— 越往北反而越靠近赤道。
    expect(beyond[1]).toBeCloseTo(near[1], 9);
  });

  test('positions 长度不够：明确报错，而不是产出 NaN', () => {
    // 只有 2 个数，stride=3 时第 0 个顶点都读不全
    expect(() =>
      bakeMercatorOffsets([1, 2], 1, { lon: 116.4, lat: 39.9, height: 0 }, center)
    ).toThrow(/长度不足/);
  });

  test('vertexCount <= 0 返回空数组', () => {
    const anchor = { lon: 116.4, lat: 39.9, height: 0 };
    expect(bakeMercatorOffsets([], 0, anchor, center).length).toBe(0);
    expect(bakeMercatorOffsets([1, 2, 3], -1, anchor, center).length).toBe(0);
  });

  test('正常中纬度数据结果不变（回归护栏）', () => {
    const anchor = { lon: 116.4, lat: 39.9, height: 0 };
    const out = bakeMercatorOffsets([100, 200, 30], 1, anchor, center);
    expect(out.length).toBe(3);
    for (const v of out) expect(Number.isFinite(v)).toBe(true);
    // 往北 200 米 → 墨卡托 y 增大（北向为正，y 轴朝下所以偏移为负）
    expect(out[1]).toBeLessThan(0);
  });
});

/* ---------------------------------------------- 2. 泼溅属性解码的越界 */

/**
 * 越界读出来是 `undefined`，`undefined / 16` 是 NaN，`Math.exp(NaN)` 还是 NaN ——
 * 一片 NaN 半径 / NaN 四元数的泼溅会让整片点云被着色器剔除（看起来像整块消失）。
 */
describe('2. 泼溅属性解码：越界不得产出 NaN', () => {
  test('decodeScale 越界：留 0，不留 NaN', () => {
    // 只够 1 个顶点（stride=4），却要 3 个
    const bytes = new Uint8Array([128, 128, 128, 0]);
    const out = decodeScale(bytes, 4, 0, 3);
    expect(out.length).toBe(9);
    for (const v of out) expect(Number.isFinite(v)).toBe(true);
    expect(out[0]).toBeGreaterThan(0); // 第 0 个顶点是有效值
    expect(out[3]).toBe(0); // 第 1 个越界 → 0
  });

  test('decodeScale：count 为 NaN 不抛', () => {
    const out = decodeScale(new Uint8Array(8), 4, 0, NaN);
    expect(out.length).toBe(0);
  });

  test('decodeRotation 越界：给单位四元数，不是 NaN', () => {
    const bytes = new Uint8Array([128, 128, 128, 0]);
    const out = decodeRotation(bytes, 4, 0, 2);
    expect(out.length).toBe(8);
    for (const v of out) expect(Number.isFinite(v)).toBe(true);
    // 第 1 个越界 → (0,0,0,1)
    expect(out[4]).toBe(0);
    expect(out[7]).toBe(1);
  });

  test('decodeRotation：|xyz|² > 1 时整体归一化（不能交出非单位四元数）', () => {
    // 255/127.5 - 1 = 1 → x=y=z=1，sumSq = 3 > 1
    const out = decodeRotation(new Uint8Array([255, 255, 255, 0]), 4, 0, 1);
    const len = Math.hypot(out[0]!, out[1]!, out[2]!, out[3]!);
    expect(len).toBeCloseTo(1, 6);
    // 旧实现只把 w 夹到 0：|q| = √3
    expect(len).toBeLessThan(1.0001);
  });

  test('decodeRotationSmallestThree 越界：单位四元数', () => {
    const out = decodeRotationSmallestThree(new Uint8Array([1, 2, 3, 4]), 4, 0, 3);
    for (const v of out) expect(Number.isFinite(v)).toBe(true);
    expect(out[7]).toBe(1);
  });
});

/* ---------------------------------------------- 3. 泼溅投影：退化视口 */

describe('3. splatScreenAxes：视口为 0 时必须剔除', () => {
  const P = new THREE.PerspectiveCamera(45, 1, 0.1, 1000);
  P.updateProjectionMatrix();

  function call(vw: number, vh: number) {
    return splatScreenAxes({
      center: [0, 0, -10],
      quat: [0, 0, 0, 1],
      scale: [1, 1, 1],
      modelView: new THREE.Matrix4(),
      projection: P.projectionMatrix,
      viewportWidth: vw,
      viewportHeight: vh,
      cullPixels: 0,
      maxPixels: 0,
    });
  }

  test('0×0 视口返回 null（而不是一堆 NaN 轴）', () => {
    expect(call(0, 0)).toBeNull();
    expect(call(0, 1000)).toBeNull();
    expect(call(1000, 0)).toBeNull();
  });

  test('NaN / Infinity 视口也返回 null', () => {
    expect(call(NaN, 1000)).toBeNull();
    expect(call(1000, Infinity)).toBeNull();
  });

  test('正常视口照旧产出有限轴', () => {
    const a = call(1000, 1000)!;
    expect(a).not.toBeNull();
    expect(Number.isFinite(a.ax)).toBe(true);
    expect(Number.isFinite(a.ay)).toBe(true);
  });
});

/* ---------------------------------------------- 4. mip 列：rect 越界 */

describe('4. AtlasMipRepair：rect 越界不得覆写相邻精灵', () => {
  const atlasW = 32;
  const atlasH = 32;
  const rgba = new Uint8Array(atlasW * atlasH * 4).fill(200);

  test('越界 rect：repair 返回 0，一个像素都不写', () => {
    const before = rgba.slice();
    // x + w 超出图集宽度
    expect(repairMipColumn(rgba, atlasW, { x: 24, y: 0, w: 16, h: 16 })).toBe(0);
    // y + h 超出图集高度
    expect(repairMipColumn(rgba, atlasW, { x: 0, y: 24, w: 16, h: 16 })).toBe(0);
    // 负坐标
    expect(repairMipColumn(rgba, atlasW, { x: -4, y: 0, w: 16, h: 16 })).toBe(0);
    expect([...rgba]).toEqual([...before]);
  });

  test('越界 rect：hasMipColumn 判「有」（不去修一个不存在的区域）', () => {
    expect(hasMipColumn(rgba, atlasW, { x: 24, y: 0, w: 16, h: 16 })).toBe(true);
  });

  test('非整数 rect 同样拒绝', () => {
    const before = rgba.slice();
    expect(repairMipColumn(rgba, atlasW, { x: 0.5, y: 0, w: 16, h: 16 })).toBe(0);
    expect([...rgba]).toEqual([...before]);
  });

  test('合法 rect 照旧修复', () => {
    const local = new Uint8Array(atlasW * atlasH * 4).fill(120);
    expect(repairMipColumn(local, atlasW, { x: 0, y: 0, w: 16, h: 16 })).toBeGreaterThan(0);
  });
});

/* ---------------------------------------------- 5. 非索引几何的三角面数 */

/**
 * 旧实现对非索引几何恒返回 `triangles: 0`，而 `buildAttributes` 的
 * `box.triangles ?? triangles` 对 0 不会回退 —— 调用方的兜底值被盖掉。
 */
describe('5. 非索引几何的三角面数', () => {
  function nonIndexed(count: number): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(count * 3), 3));
    return g;
  }

  test('measureSegments 按顶点三元组计数', () => {
    const box = measureSegments(nonIndexed(12), [{ vertexOffset: 0, vertexCount: 12 } as never])!;
    expect(box).not.toBeNull();
    expect(box.triangles).toBe(4);
  });

  test('buildAttributes 不用 0 盖掉调用方的兜底值', () => {
    const box = measureSegments(nonIndexed(6), [{ vertexOffset: 0, vertexCount: 6 } as never])!;
    const attrs = buildAttributes({ smid: 1, box, triangles: 999 });
    expect(attrs.triangles).toBe(2);
  });

  test('box 真的没有面时退回调用方的值', () => {
    const box = measureSegments(nonIndexed(2), [{ vertexOffset: 0, vertexCount: 2 } as never])!;
    const attrs = buildAttributes({ smid: 1, box, triangles: 7 });
    expect(attrs.triangles).toBe(7);
  });
});

/* ---------------------------------------------- 6. AttributeQuery 的五处 */

describe('6. AttributeQuery 输入净化', () => {
  const base = { dataServiceUrl: 'http://x/iserver/services/data', datasetName: 'ds:dt' };

  test('":foo" 这种缺数据源的写法直接报错（而不是拼出错 URL）', () => {
    expect(() => new AttributeQuery({ ...base, datasetName: ':foo' })).toThrow(/数据源/);
  });

  test('chunkSize 为 NaN / 0 / 负数时退回默认值（不能发空 IN ()）', () => {
    for (const cs of [NaN, 0, -5, Infinity]) {
      const q = new AttributeQuery({ ...base, chunkSize: cs }) as unknown as { _chunkSize: number };
      expect(Number.isFinite(q._chunkSize)).toBe(true);
      expect(q._chunkSize).toBeGreaterThanOrEqual(1);
    }
  });

  test('并发同批 id 只发一次请求', async () => {
    let posts = 0;
    const q = new AttributeQuery({
      ...base,
      fields: ['SmID'],
      format: 'json',
      fetchImpl: (async () => {
        posts++;
        await new Promise((r) => setTimeout(r, 5));
        return new Response(
          JSON.stringify({ features: [{ fieldNames: ['SmID'], fieldValues: [1], ID: 1 }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as unknown as typeof fetch,
    });
    const [a, b] = await Promise.all([q.queryBySmids([1]), q.queryBySmids([1])]);
    expect(posts).toBe(1);
    expect(a.get(1)).toBeDefined();
    expect(b.get(1)).toBeDefined();
  });

  test('空字符串 / null 的 ID 不能变成 SmID = 0', async () => {
    const q = new AttributeQuery({
      ...base,
      fields: ['SmID'],
      format: 'json',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            features: [
              { fieldNames: ['SmID'], fieldValues: [''], ID: null },
              { fieldNames: ['SmID'], fieldValues: ['2'], ID: 2 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )) as unknown as typeof fetch,
    });
    const rows = await q.queryBySmids([0, 2]);
    expect(rows.has(0)).toBe(false);
    expect(rows.get(2)).toBeDefined();
  });

  test('_resolveFormat 遇到非 2xx 不把它当成二维数据集', async () => {
    const q = new AttributeQuery({
      ...base,
      fetchImpl: (async () =>
        new Response('<html>404</html>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        })) as unknown as typeof fetch,
    });
    const fmt = await (q as unknown as { _resolveFormat(): Promise<string> })._resolveFormat();
    // 探测失败必须退回 fastjson（模型数据集），不能锁死在 json
    expect(fmt).toBe('fastjson');
  });
});

/* ---------------------------------------------- 7. Worker 传输清单去重 */

/**
 * `tile` 与 `geometry` 可能引用**同一个** `atlasRects` 缓冲，两份清单拼起来
 * 就出现重复条目 —— 结构化克隆会当场抛 `DataCloneError`。
 */
describe('7. mergeTransfer 去重', () => {
  test('同一 buffer 出现两次只保留一份', () => {
    const a = new ArrayBuffer(8);
    const b = new ArrayBuffer(8);
    const out = mergeTransfer([a, b], [b, a]);
    expect(out.length).toBe(2);
    expect(new Set(out).size).toBe(2);
  });

  test('undefined 清单被跳过', () => {
    const a = new ArrayBuffer(4);
    expect(mergeTransfer(undefined, [a], undefined)).toEqual([a]);
  });
});
