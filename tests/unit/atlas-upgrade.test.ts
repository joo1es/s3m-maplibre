/**
 * 高清图集替换门禁（`core/AtlasUpgrade.ts`）的单测。
 *
 * 这一层的存在理由：官方 `requestSubTextures` 里「整张替换」那一支
 * （`isLeaf = false`）是「换图、rect 照旧」，前提是外部文件与块里那份**同一套排布**。
 * 实测这个前提只对一部分图集成立，无条件换会整张错位。所以判据必须可测、可回归。
 */
import { describe, expect, test } from 'bun:test';
import {
  boxDownsample,
  DEFAULT_MAX_ASPECT_DELTA,
  DEFAULT_MAX_MEAN_ERROR,
  evaluateAtlasUpgrade,
  type AtlasPixels,
} from '../../packages/s3m-three/src/core/AtlasUpgrade';
import {
  predecodeAtlases,
  releasePredecodedAtlases,
  resetAtlasDecodeCache,
  setAtlasOffThreadDecode,
} from '../../packages/s3m-three/src/core/atlasDecodeCache';

/** 造一张 RGBA 图：用 (x,y) 的函数填充，保证图案可复现 */
function make(w: number, h: number, fn: (x: number, y: number) => [number, number, number, number]): AtlasPixels {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fn(x, y);
      const o = (y * w + x) * 4;
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = a;
    }
  }
  return { width: w, height: h, data, compressType: 0, pixelFormat: 28 };
}

/** 棋盘格：每个 2px 块黑白交替，用来检验「面积平均」而不是「最近邻」 */
const checker = (x: number, y: number) => (((x >> 1) + (y >> 1)) & 1 ? [235, 235, 235, 255] : [20, 20, 20, 255]) as [number, number, number, number];

/** 最近邻放大 —— 模拟「同一张图的高清版」 */
function upscale(src: AtlasPixels, k: number): AtlasPixels {
  return make(src.width * k, src.height * k, (x, y) => {
    const o = ((y / k | 0) * src.width + (x / k | 0)) * 4;
    return [src.data[o]!, src.data[o + 1]!, src.data[o + 2]!, src.data[o + 3]!];
  });
}

describe('boxDownsample', () => {
  test('面积平均：2×2 黑白棋盘缩成 1 像素必须得到中灰，不能取某一边', () => {
    const src = make(2, 2, (x, y) => (x + y) % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]);
    const down = boxDownsample(src.data, 2, 2, 1, 1);
    expect(down[0]).toBe(127); // (255+0+0+255)/4 = 127.5 → 取整 127
    expect(down[1]).toBe(127);
    expect(down[2]).toBe(127);
  });

  test('尺寸不变时逐像素一致', () => {
    const src = make(4, 3, checker);
    const down = boxDownsample(src.data, 4, 3, 4, 3);
    expect(Array.from(down)).toEqual(Array.from(src.data));
  });
});

describe('evaluateAtlasUpgrade：什么时候允许换图', () => {
  test('等比放大的同一张图 → 通过，且误差很小', () => {
    const lo = make(8, 8, checker);
    const hi = upscale(lo, 2); // 16×16，长宽比完全一致
    const v = evaluateAtlasUpgrade(lo, hi);
    expect(v.ok).toBe(true);
    expect(v.reason).toBe('ok');
    expect(v.aspectDelta).toBe(0);
    expect(v.meanAbsError).toBeLessThan(2);
  });

  test('长宽比不一致 → 拒绝（外部文件是另一套排布，rect 一贴就错位）', () => {
    const lo = make(8, 8, checker);
    // 16×24：等比放大不可能长这样
    const hi = make(16, 24, (x, y) => {
      const o = ((y * 8 / 24) | 0) * 8 * 4 + ((x * 8 / 16) | 0) * 4;
      return [lo.data[o]!, lo.data[o + 1]!, lo.data[o + 2]!, 255];
    });
    const v = evaluateAtlasUpgrade(lo, hi);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('aspect');
    expect(v.aspectDelta).toBeGreaterThan(DEFAULT_MAX_ASPECT_DELTA);
  });

  test('长宽比一致但内容是错的（整体错位）→ 拒绝', () => {
    // 注意不能用棋盘格做基准：它是周期的，平移偶数像素会「看起来一样」。
    // 这里用渐变，任何平移都会明显改变像素值。
    const grad = (x: number, y: number): [number, number, number, number] => [
      (x * 15) % 256,
      (y * 15) % 256,
      128,
      255,
    ];
    const lo = make(16, 16, grad);
    const hi = make(32, 32, (x, y) => {
      // 平移 6px 后再放大：长宽比一样，内容对不上
      const sx = ((x / 2 | 0) + 6) % 16;
      const sy = ((y / 2 | 0) + 6) % 16;
      const o = (sy * 16 + sx) * 4;
      return [lo.data[o]!, lo.data[o + 1]!, lo.data[o + 2]!, 255];
    });
    const v = evaluateAtlasUpgrade(lo, hi);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('content');
    expect(v.meanAbsError).toBeGreaterThan(DEFAULT_MAX_MEAN_ERROR);
  });

  test('高清版并不更大 → 拒绝（换了也没意义）', () => {
    const lo = make(8, 8, checker);
    const same = make(8, 8, checker);
    expect(evaluateAtlasUpgrade(lo, same).ok).toBe(false);
  });

  test('缩略图全透明 → 无法判定，拒绝（宁可不换，不能换错）', () => {
    const lo = make(8, 8, () => [0, 0, 0, 0]);
    const hi = upscale(make(8, 8, checker), 2);
    const v = evaluateAtlasUpgrade(lo, hi);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('empty');
  });

  test('缩略图的透明区域不参与比较（避免透明填充的色值拉高误差）', () => {
    // 左半不透明棋盘、右半全透明；高清版右半填了乱七八糟的颜色
    const half = (x: number, y: number): [number, number, number, number] =>
      x < 4 ? checker(x, y) : [255, 0, 255, 0];
    const lo = make(8, 8, half);
    const hi = make(16, 16, (x, y) => {
      if (x >= 8) return [1, 2, 3, 255]; // 透明区随便填
      const o = ((y / 2 | 0) * 8 + (x / 2 | 0)) * 4;
      return [lo.data[o]!, lo.data[o + 1]!, lo.data[o + 2]!, 255];
    });
    const v = evaluateAtlasUpgrade(lo, hi);
    expect(v.ok).toBe(true);
    expect(v.meanAbsError).toBeLessThan(2);
  });

  test('噪声冒充高清版 → 拒绝', () => {
    const lo = make(16, 16, checker);
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % 256;
    };
    const hi = make(32, 32, () => [rnd(), rnd(), rnd(), 255]);
    const v = evaluateAtlasUpgrade(lo, hi);
    expect(v.ok).toBe(false);
    expect(v.meanAbsError).toBeGreaterThan(DEFAULT_MAX_MEAN_ERROR);
  });

  test('解不出来的格式 → undecodable，不崩', () => {
    const lo = make(8, 8, checker);
    const hi: AtlasPixels = { width: 16, height: 16, data: new Uint8Array(4), compressType: 999, pixelFormat: 999 };
    const v = evaluateAtlasUpgrade(lo, hi);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('undecodable');
  });

  test('大图集（256×256 → 1024×1024）粗网格采样：等比放大通过、平移错位拒绝', () => {
    const grad = (x: number, y: number): [number, number, number, number] => [
      x & 0xff,
      y & 0xff,
      ((x + y) >> 1) & 0xff,
      255,
    ];
    const lo = make(256, 256, grad);
    const hiOk = upscale(lo, 4);
    const vOk = evaluateAtlasUpgrade(lo, hiOk);
    expect(vOk.ok).toBe(true);
    expect(vOk.meanAbsError).toBeLessThan(1);

    // 平移 64px 后放大：长宽比一致但内容错位 → 必须拒绝
    const hiBad = make(1024, 1024, (x, y) => {
      const sx = ((x >> 2) + 64) & 0xff;
      const sy = ((y >> 2) + 64) & 0xff;
      return grad(sx, sy);
    });
    const vBad = evaluateAtlasUpgrade(lo, hiBad);
    expect(vBad.ok).toBe(false);
    expect(vBad.reason).toBe('content');
    expect(vBad.meanAbsError).toBeGreaterThan(DEFAULT_MAX_MEAN_ERROR);
  });

  test('稀疏不透明区域（仅局部 3×3 不透明）不得因粗网格漏采误判为 empty', () => {
    // 128×128 中只在 (3, 3)..(5, 5) 有不透明像素（避开步长 4 的网格点 0,4,8... 中的部分区域，这里放 (1,1)..(3,3) 完全避开 4 的倍数）
    const sparse = (x: number, y: number): [number, number, number, number] =>
      x >= 1 && x <= 3 && y >= 1 && y <= 3 ? [200, 80, 40, 255] : [0, 0, 0, 0];
    const lo = make(128, 128, sparse);
    const hi = upscale(lo, 2);
    const v = evaluateAtlasUpgrade(lo, hi);
    expect(v.ok).toBe(true);
    expect(v.reason).toBe('ok');
    expect(v.meanAbsError).toBeLessThan(1);
  });

  test('复用 atlasDecodeCache 预解码缓冲（含 topDown=false）且不原地翻转源缓冲', async () => {
    // 构造上下不同色的图像（行 0 红、其余蓝），放入 topDown=false 的预解码缓冲（即底行红、顶行蓝）
    const flipCopy = (src: Uint8Array, w: number, h: number): Uint8Array => {
      const out = new Uint8Array(src.length);
      const row = w * 4;
      for (let y = 0; y < h; y++) out.set(src.subarray(y * row, (y + 1) * row), (h - 1 - y) * row);
      return out;
    };
    const loTopDown = make(16, 16, (_x, y) => (y < 8 ? [240, 20, 20, 255] : [20, 20, 240, 255]));
    const hiTopDown = upscale(loTopDown, 2);
    const loBottomUp = flipCopy(loTopDown.data, 16, 16);
    const hiBottomUp = flipCopy(hiTopDown.data, 32, 32);

    // 原始 data 放不可直接解码的占位字节，强制验证必须命中 atlasDecodeCache 才能通过
    const lo: AtlasPixels = { width: 16, height: 16, compressType: 99, pixelFormat: 17, data: new Uint8Array([1, 2, 3]) };
    const hi: AtlasPixels = { width: 32, height: 32, compressType: 99, pixelFormat: 17, data: new Uint8Array([4, 5, 6]) };

    const items = [lo, hi];
    setAtlasOffThreadDecode(async () => [
      { rgba: loBottomUp, topDown: false },
      { rgba: hiBottomUp, topDown: false },
    ]);
    try {
      const hit = await predecodeAtlases(items);
      expect(hit).toBe(2);
      const beforeFirstPixel = Array.from(hiBottomUp.subarray(0, 4));
      const v = evaluateAtlasUpgrade(lo, hi);
      expect(v.ok).toBe(true);
      expect(v.meanAbsError).toBeLessThan(1);
      // 源预解码缓冲不得被原地翻行修改
      expect(Array.from(hiBottomUp.subarray(0, 4))).toEqual(beforeFirstPixel);
    } finally {
      releasePredecodedAtlases(items);
      setAtlasOffThreadDecode(null);
      resetAtlasDecodeCache();
    }
  });
});
