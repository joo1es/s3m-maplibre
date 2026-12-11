/**
 * DXT1 / DXT3 / DXT5 纹理解码（squish 算法的 JS 移植）
 *
 * 来源：SuperMap iClient3D S3M SDK（Apache-2.0）。
 * 迁移到 TS 时做了三件事，算法本身未改：
 *   1. 补齐类型；
 *   2. 修掉 `DecompressAlphaDxt3` 里把 `block` 误写成未定义全局 `bytes` 的笔误
 *      （DXT3 纹理此前会直接 ReferenceError）；
 *   3. 修掉 `DecompressImage565` 的两处 flipY 笔误（见下方函数内注释：
 *      块行下标少减 1 让 format ≤ 11 的 DXT1 顶部块行整行变黑；块内 4 行
 *      没倒着写，导致行序和 `DecompressImage` 主路径对不上）。
 */

const kDxt1 = 1 << 0;
const kDxt3 = 1 << 1;
const kDxt5 = 1 << 2;
const krgb565 = 1 << 5;

function Unpack565(packed0: number, packed1: number, colour: Uint8Array, offset: number): number {
  const value = packed0 | (packed1 << 8);

  const red = (value >> 11) & 0x1f;
  const green = (value >> 5) & 0x3f;
  const blue = value & 0x1f;

  colour[offset + 0] = (red << 3) | (red >> 2);
  colour[offset + 1] = (green << 2) | (green >> 4);
  colour[offset + 2] = (blue << 3) | (blue >> 2);
  colour[offset + 3] = 255;

  return value;
}

/** 模块级复用缓冲：避免每 4×4 块重复堆分配（2048×2048 纹理原产生 >100 万次 TypedArray 分配） */
const _colourCodes = new Uint8Array(16);
const _alphaCodes = new Uint8Array(8);
const _targetRgba = new Uint8Array(64);

function DecompressColour(rgba: Uint8Array, block: Uint8Array, nOffset: number, isDxt1: boolean): void {
  const codes = _colourCodes;

  const a = Unpack565(block[nOffset + 0], block[nOffset + 1], codes, 0);
  const b = Unpack565(block[nOffset + 2], block[nOffset + 3], codes, 4);

  if (isDxt1 && a <= b) {
    codes[8] = (codes[0] + codes[4]) >> 1;
    codes[9] = (codes[1] + codes[5]) >> 1;
    codes[10] = (codes[2] + codes[6]) >> 1;
    codes[11] = 255;
    codes[12] = 0;
    codes[13] = 0;
    codes[14] = 0;
    codes[15] = 0;
  } else {
    codes[8] = ((2 * codes[0] + codes[4]) / 3) | 0;
    codes[9] = ((2 * codes[1] + codes[5]) / 3) | 0;
    codes[10] = ((2 * codes[2] + codes[6]) / 3) | 0;
    codes[11] = 255;
    codes[12] = ((codes[0] + 2 * codes[4]) / 3) | 0;
    codes[13] = ((codes[1] + 2 * codes[5]) / 3) | 0;
    codes[14] = ((codes[2] + 2 * codes[6]) / 3) | 0;
    codes[15] = 255;
  }

  // 直接按行解包 2-bit 索引并展开写入 4 像素，消除 indices[16] 分配与内层 j 循环
  for (let i = 0; i < 4; ++i) {
    const packed = block[nOffset + 4 + i];
    const rowOut = i << 4;
    let c = (packed & 0x3) << 2;
    rgba[rowOut] = codes[c];
    rgba[rowOut + 1] = codes[c + 1];
    rgba[rowOut + 2] = codes[c + 2];
    rgba[rowOut + 3] = codes[c + 3];

    c = ((packed >> 2) & 0x3) << 2;
    rgba[rowOut + 4] = codes[c];
    rgba[rowOut + 5] = codes[c + 1];
    rgba[rowOut + 6] = codes[c + 2];
    rgba[rowOut + 7] = codes[c + 3];

    c = ((packed >> 4) & 0x3) << 2;
    rgba[rowOut + 8] = codes[c];
    rgba[rowOut + 9] = codes[c + 1];
    rgba[rowOut + 10] = codes[c + 2];
    rgba[rowOut + 11] = codes[c + 3];

    c = ((packed >> 6) & 0x3) << 2;
    rgba[rowOut + 12] = codes[c];
    rgba[rowOut + 13] = codes[c + 1];
    rgba[rowOut + 14] = codes[c + 2];
    rgba[rowOut + 15] = codes[c + 3];
  }
}

function DecompressAlphaDxt3(rgba: Uint8Array, block: Uint8Array, nOffset: number): void {
  // unpack the alpha values pairwise
  for (let i = 0; i < 8; ++i) {
    // quantise down to 4 bits
    const quant = block[nOffset + i];

    // unpack the values
    const lo = quant & 0x0f;
    const hi = quant & 0xf0;

    // convert back up to bytes
    rgba[8 * i + 3] = lo | (lo << 4);
    rgba[8 * i + 7] = hi | (hi >> 4);
  }
}

function DecompressAlphaDxt5(rgba: Uint8Array, block: Uint8Array, start: number): void {
  const alpha0 = block[start + 0];
  const alpha1 = block[start + 1];

  const codes = _alphaCodes;

  codes[0] = alpha0;
  codes[1] = alpha1;
  if (alpha0 <= alpha1) {
    // use 5-alpha codebook
    codes[2] = ((4 * alpha0 + alpha1) / 5) | 0;
    codes[3] = ((3 * alpha0 + 2 * alpha1) / 5) | 0;
    codes[4] = ((2 * alpha0 + 3 * alpha1) / 5) | 0;
    codes[5] = ((alpha0 + 4 * alpha1) / 5) | 0;
    codes[6] = 0;
    codes[7] = 255;
  } else {
    // use 7-alpha codebook
    codes[2] = ((6 * alpha0 + alpha1) / 7) | 0;
    codes[3] = ((5 * alpha0 + 2 * alpha1) / 7) | 0;
    codes[4] = ((4 * alpha0 + 3 * alpha1) / 7) | 0;
    codes[5] = ((3 * alpha0 + 4 * alpha1) / 7) | 0;
    codes[6] = ((2 * alpha0 + 5 * alpha1) / 7) | 0;
    codes[7] = ((alpha0 + 6 * alpha1) / 7) | 0;
  }

  const v0 = block[start + 2] | (block[start + 3] << 8) | (block[start + 4] << 16);
  rgba[3] = codes[v0 & 0x7];
  rgba[7] = codes[(v0 >> 3) & 0x7];
  rgba[11] = codes[(v0 >> 6) & 0x7];
  rgba[15] = codes[(v0 >> 9) & 0x7];
  rgba[19] = codes[(v0 >> 12) & 0x7];
  rgba[23] = codes[(v0 >> 15) & 0x7];
  rgba[27] = codes[(v0 >> 18) & 0x7];
  rgba[31] = codes[(v0 >> 21) & 0x7];

  const v1 = block[start + 5] | (block[start + 6] << 8) | (block[start + 7] << 16);
  rgba[35] = codes[v1 & 0x7];
  rgba[39] = codes[(v1 >> 3) & 0x7];
  rgba[43] = codes[(v1 >> 6) & 0x7];
  rgba[47] = codes[(v1 >> 9) & 0x7];
  rgba[51] = codes[(v1 >> 12) & 0x7];
  rgba[55] = codes[(v1 >> 15) & 0x7];
  rgba[59] = codes[(v1 >> 18) & 0x7];
  rgba[63] = codes[(v1 >> 21) & 0x7];
}

function Decompress(rgba: Uint8Array, block: Uint8Array, nOffset: number, flags: number): void {
  let nOffset2 = 0;
  if ((flags & (kDxt3 | kDxt5)) !== 0) nOffset2 = 8;

  DecompressColour(rgba, block, nOffset + nOffset2, (flags & kDxt1) !== 0);

  if ((flags & kDxt3) !== 0) {
    DecompressAlphaDxt3(rgba, block, nOffset);
  } else if ((flags & kDxt5) !== 0) {
    DecompressAlphaDxt5(rgba, block, nOffset);
  }
}

/** 把 block 视为 uint16 数组：DXT1 的 565 快路径需要按 16 位读 */
function asU16(view: Uint8Array): Uint16Array {
  // 奇数偏移时必须先拷贝到对齐缓冲：`byteOffset & ~1` 会把起点往前挪 1 字节，
  // 于是每个 16 位读值都错开半个字（首块颜色寄存器整个读错，第一块纹理变色）。
  if ((view.byteOffset & 1) === 0) {
    return new Uint16Array(view.buffer, view.byteOffset, view.byteLength >> 1);
  }
  const copy = view.slice();
  return new Uint16Array(copy.buffer, 0, copy.byteLength >> 1);
}

function DecompressImage565(rgb565: Uint16Array, width: number, height: number, blocks: Uint16Array): Uint16Array {
  const c = new Uint16Array(4);
  const blockWidth = width / 4;
  const blockHeight = height / 4;
  for (let blockY = 0; blockY < blockHeight; blockY++) {
    for (let blockX = 0; blockX < blockWidth; blockX++) {
      // flipY 分两级：块行倒序（blockHeight - 1 - blockY）+ 块内 4 行倒着写（dstI 逐行 -= width），与 DecompressImage 同口径
      const i = 4 * ((blockHeight - 1 - blockY) * blockWidth + blockX);
      c[0] = blocks[i];
      c[1] = blocks[i + 1];
      const r0 = c[0] & 0x1f, g0 = c[0] & 0x7e0, b0 = c[0] & 0xf800;
      const r1 = c[1] & 0x1f, g1 = c[1] & 0x7e0, b1 = c[1] & 0xf800;
      // 1/3 用 3/8 近似、2/3 用 5/8 近似（同多数 GPU 硬件解码器）
      c[2] = ((5 * r0 + 3 * r1) >> 3) | (((5 * g0 + 3 * g1) >> 3) & 0x7e0) | (((5 * b0 + 3 * b1) >> 3) & 0xf800);
      c[3] = ((5 * r1 + 3 * r0) >> 3) | (((5 * g1 + 3 * g0) >> 3) & 0x7e0) | (((5 * b1 + 3 * b0) >> 3) & 0xf800);
      let dstI = (blockY * 4 + 3) * width + blockX * 4;
      for (let w = 0; w < 2; w++) {
        let m = blocks[i + 2 + w];
        for (let row = 0; row < 2; row++, dstI -= width, m >>= 8) {
          rgb565[dstI] = c[m & 0x3];
          rgb565[dstI + 1] = c[(m >> 2) & 0x3];
          rgb565[dstI + 2] = c[(m >> 4) & 0x3];
          rgb565[dstI + 3] = c[(m >> 6) & 0x3];
        }
      }
    }
  }
  return rgb565;
}

/**
 * 解压整张 DXT 图。
 *
 * 解出的像素按 `{ r1,g1,b1,a1, ... , rn,gn,bn,an }`（n = width*height）连续写入 `rgba`。
 */
function DecompressImage(rgba: Uint8Array, width: number, height: number, blocks: Uint8Array, flags: number): void {
  const bytesPerBlock = (flags & kDxt1) !== 0 ? 8 : 16;
  const targetRgba = _targetRgba;
  const rowBytes = width * 4;

  let nOffset = 0;
  for (let y = 0; y < height; y += 4) {
    const fullY = y + 4 <= height;
    for (let x = 0; x < width; x += 4) {
      Decompress(targetRgba, blocks, nOffset, flags);

      if (fullY && x + 4 <= width) {
        // 完整 4×4 块快速路径（flipY：py=0..3 落到 height-1-y 递减行）
        let dst = (height - 1 - y) * rowBytes + (x << 2);
        for (let py = 0; py < 4; ++py) {
          const src = py << 4;
          rgba[dst] = targetRgba[src];
          rgba[dst + 1] = targetRgba[src + 1];
          rgba[dst + 2] = targetRgba[src + 2];
          rgba[dst + 3] = targetRgba[src + 3];
          rgba[dst + 4] = targetRgba[src + 4];
          rgba[dst + 5] = targetRgba[src + 5];
          rgba[dst + 6] = targetRgba[src + 6];
          rgba[dst + 7] = targetRgba[src + 7];
          rgba[dst + 8] = targetRgba[src + 8];
          rgba[dst + 9] = targetRgba[src + 9];
          rgba[dst + 10] = targetRgba[src + 10];
          rgba[dst + 11] = targetRgba[src + 11];
          rgba[dst + 12] = targetRgba[src + 12];
          rgba[dst + 13] = targetRgba[src + 13];
          rgba[dst + 14] = targetRgba[src + 14];
          rgba[dst + 15] = targetRgba[src + 15];
          dst -= rowBytes;
        }
      } else {
        let nOffsetTarget = 0;
        for (let py = 0; py < 4; ++py) {
          const sy = y + py;
          if (sy < height) {
            const rowBase = (height - 1 - sy) * rowBytes;
            for (let px = 0; px < 4; ++px) {
              const sx = x + px;
              if (sx < width) {
                const nBegin = rowBase + (sx << 2);
                rgba[nBegin] = targetRgba[nOffsetTarget];
                rgba[nBegin + 1] = targetRgba[nOffsetTarget + 1];
                rgba[nBegin + 2] = targetRgba[nOffsetTarget + 2];
                rgba[nBegin + 3] = targetRgba[nOffsetTarget + 3];
              }
              nOffsetTarget += 4;
            }
          } else {
            nOffsetTarget += 16;
          }
        }
      }

      nOffset += bytesPerBlock;
    }
  }
}

const DXTTextureDecode = {
  /**
   * @param out    输出缓冲，长度须为 width*height*4
   * @param width  像素宽
   * @param height 像素高
   * @param block  压缩块
   * @param format S3M pixelFormat（>11 或 5 走 DXT5，其余走 DXT1）
   */
  decode(out: Uint8Array, width: number, height: number, block: Uint8Array, format: number): void {
    if (out == null || block == null || height === 0 || width === 0) return;

    // 块大小与 alpha 编码只由压缩格式决定：DXT1 = 8 B/块，DXT3/4/5 = 16 B/块。
    //
    // 不能再靠「format > 11」判有没有 alpha：S3MPixelFormat 里 DXT1 = 17 也 > 11，
    // 那样会把 DXT1 当 16 字节块读——512×512 的 DXT1 实际只有 131072 B（0.5 B/px），
    // 按 16 字节块要 262144 B，正好差一倍，越界部分解成全 0。
    // 官方 JS 那个判断是在「无 alpha 时纹理标成 RGB(10)/BGR(11)」的前提下才成立。
    let flags: number;
    switch (format) {
      case 17: // DXT1
        flags = kDxt1;
        break;
      case 18:
      case 19: // DXT3
        flags = kDxt3;
        break;
      case 20: // DXT4
      case 21: // DXT5
        flags = kDxt5;
        break;
      default:
        // 老数据只在 RGB / BGR / LUMINANCE_ALPHA 里出现：无 alpha 时走 DXT1 + rgb565 快路径
        flags = format > 11 || format === 5 ? kDxt5 : kDxt1 | krgb565;
    }

    if ((flags & kDxt1) !== 0 && (flags & krgb565) !== 0) {
      DecompressImage565(asU16(out), width, height, asU16(block));
    } else {
      DecompressImage(out, width, height, block, flags);
    }
  },
};

export default DXTTextureDecode;
