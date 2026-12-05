/**
 * P3-C 回归测试：纹理与泼溅的低危边界加固（审计 336 行）。
 *
 * 覆盖：
 * 1. sliceDxtMipChain：负数 / 零 / NaN 宽高直接判「不是合法 mip 链」
 * 2. applyMaxSize：细长图（4096×1）长边也能缩到 maxSize 内
 * 3. decodeTexMatrix：NaN / Infinity 回落单位变换，不把 NaN 写进着色器
 * 4. texMaxMip：极小图块不产生负 mip
 * 5. atlasDecodeCache：ct=0 + pf 17..21（v3.00 借用 PixelFormat 的 DXT）仍送解码
 * 6. boxDownsample：源尺寸非法返回空缓冲
 * 7. splatDepthOrder：负数 / NaN / 超长 count 不抛 RangeError、不越界读
 */
import { describe, expect, test } from 'bun:test';
import { sliceDxtMipChain, decodeTextureData } from '../../packages/s3m-three/src/core/TextureDecode.js';
import { decodeTexMatrix, texMaxMip } from '../../packages/s3m-three/src/core/TexCoordZ.js';
import { splatDepthOrder } from '../../packages/s3m-three/src/core/SplatSort.js';
import { boxDownsample } from '../../packages/s3m-three/src/core/AtlasUpgrade.js';
import { predecodeAtlases, setAtlasOffThreadDecode } from '../../packages/s3m-three/src/core/atlasDecodeCache.js';
import * as THREE from 'three';

describe('P3-C TextureDecode', () => {
  test('sliceDxtMipChain：非法宽高返回 null', () => {
    const data = new Uint8Array(64);
    expect(sliceDxtMipChain(data, 0, 8, 8)).toBeNull();
    expect(sliceDxtMipChain(data, 8, -8, 8)).toBeNull();
    expect(sliceDxtMipChain(data, NaN, 8, 8)).toBeNull();
    expect(sliceDxtMipChain(data, Infinity, 8, 8)).toBeNull();
    // 合法输入行为不变：8×8 DXT1 链 = 8+2+2+2 +1×... 实测总 56 字节（含补齐）
    const ok = sliceDxtMipChain(new Uint8Array(56), 8, 8, 8);
    expect(ok).not.toBeNull();
    expect(ok!.length).toBeGreaterThan(0);
  });

  test('applyMaxSize：细长图 4096×1 也能缩到 maxSize 内', async () => {
    const data = {
      rgba: new Uint8Array(4096 * 1 * 4).fill(128),
      width: 4096,
      height: 1,
      topDown: true,
    };
    const out = await decodeTextureData({ width: 4096, height: 1, pixelFormat: 28, compressType: 0, flipY: false, data: data.rgba } as never, { maxSize: 1024 });
    expect(out.width).toBeLessThanOrEqual(1024);
    expect(out.height).toBe(1);
    // 普通方形图行为不变
    const sq = await decodeTextureData(
      { width: 2048, height: 2048, pixelFormat: 28, compressType: 0, flipY: false, data: new Uint8Array(2048 * 2048 * 4) } as never,
      { maxSize: 1024 }
    );
    expect(sq.width).toBe(1024);
    expect(sq.height).toBe(1024);
  });
});

describe('P3-C TexCoordZ', () => {
  test('decodeTexMatrix：NaN / Infinity 回落单位变换', () => {
    for (const z of [NaN, Infinity, -Infinity]) {
      const m = decodeTexMatrix(z);
      expect(m.disabled).toBe(false);
      expect(m.scale).toBe(1);
      expect(m.xTran).toBe(0);
      expect(m.yTran).toBe(0);
    }
  });

  test('texMaxMip：极小图块不产生负 mip', () => {
    expect(texMaxMip(0, 1)).toBe(0);
    expect(texMaxMip(1, 0.5)).toBe(0);
    expect(texMaxMip(NaN, 1)).toBe(0);
    // 正常值不变
    expect(texMaxMip(1024, 1)).toBe(10);
  });
});

describe('P3-C atlasDecodeCache', () => {
  test('ct=0 + pf=17..21（DXT 借用 PixelFormat）仍送解码', async () => {
    let sent = 0;
    setAtlasOffThreadDecode(async (items) => {
      sent += items.length;
      return items.map((it) => ({ rgba: new Uint8Array(it.width * it.height * 4), topDown: false }));
    });
    try {
      // DXT5：16×16 = 4×4 块 × 16 字节 = 256 字节
      const dxt = new Uint8Array(16 * 16);
      await predecodeAtlases([{ width: 16, height: 16, pixelFormat: 21, compressType: 0, data: dxt }]);
      expect(sent).toBe(1);
    } finally {
      setAtlasOffThreadDecode(null);
    }
    // 真 RGBA（pf=28）不送
    let sent2 = 0;
    setAtlasOffThreadDecode(async (items) => {
      sent2 += items.length;
      return items.map(() => ({ rgba: null, topDown: false }));
    });
    try {
      const rgba = new Uint8Array(16 * 16 * 4);
      await predecodeAtlases([{ width: 16, height: 16, pixelFormat: 28, compressType: 0, data: rgba }]);
      expect(sent2).toBe(0);
    } finally {
      setAtlasOffThreadDecode(null);
    }
  });
});

describe('P3-C AtlasUpgrade', () => {
  test('boxDownsample：源尺寸非法返回空缓冲', () => {
    expect(boxDownsample(new Uint8Array(64), -8, 8, 4, 4).length).toBe(0);
    expect(boxDownsample(new Uint8Array(64), 8, NaN, 4, 4).length).toBe(0);
    expect(boxDownsample(new Uint8Array(64), 8, 8, 0, 4).length).toBe(0);
    // 合法路径不变
    const out = boxDownsample(new Uint8Array(8 * 8 * 4).fill(200), 8, 8, 4, 4);
    expect(out.length).toBe(4 * 4 * 4);
    expect(out[0]).toBe(200);
  });
});

describe('P3-C SplatSort', () => {
  test('负数 / NaN / 超长 count 不抛错不越界', () => {
    const positions = new Float32Array(9); // 3 个实例
    const view = new THREE.Matrix4();
    expect(() => splatDepthOrder(positions, -5, view)).not.toThrow();
    expect(() => splatDepthOrder(positions, NaN, view)).not.toThrow();
    expect(() => splatDepthOrder(positions, Infinity, view)).not.toThrow();
    // 超长 count 钳到实例数
    const idx = splatDepthOrder(positions, 1000, view);
    expect(idx.length).toBe(3);
    // 正常路径不变：3 个实例返回 3 个序号
    const ok = splatDepthOrder(new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0]), 3, view);
    expect(ok.length).toBe(3);
    expect([...ok].sort()).toEqual([0, 1, 2]);
  });
});

