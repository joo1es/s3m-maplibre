/**
 * 纯 TypeScript PVRTC（4bpp / 2bpp）块纹理解码器
 *
 * iOS / 移动端导出的 S3M 瓦片可能使用 PVRTC（compressType = 35843）。
 * 桌面 WebGL 没有 WEBGL_compressed_texture_pvrtc，本模块提供零依赖软件解码回退。
 *
 * 算法依据：PowerVR Texture Compression (Simon Fenney, 2003) ——
 * Morton/Z-order 块索引、4 邻域双线性低频颜色插值 + 2-bit 调制权重。
 */

/** 计算 Morton（Twiddle）块线性序号 */
function twiddleIndex(x: number, y: number, w: number, h: number): number {
  const minDim = Math.min(w, h);
  let idx = 0;
  let bit = 1;
  let shift = 0;
  while (bit < minDim) {
    if (y & bit) idx |= 1 << shift;
    shift++;
    if (x & bit) idx |= 1 << shift;
    shift++;
    bit <<= 1;
  }
  if (w > minDim) idx |= (x & ~(minDim - 1)) << Math.log2(minDim);
  else if (h > minDim) idx |= (y & ~(minDim - 1)) << Math.log2(minDim);
  return idx;
}

function unpackColorA(word: number): [number, number, number, number] {
  const aBit = (word >>> 15) & 1;
  if (aBit) {
    // Opaque 554
    const r = (word >>> 10) & 0x1f;
    const g = (word >>> 5) & 0x1f;
    const b = (word >>> 1) & 0x0f;
    return [(r << 3) | (r >>> 2), (g << 3) | (g >>> 2), (b << 4) | b, 255];
  }
  // Translucent 3443
  const a = (word >>> 12) & 0x07;
  const r = (word >>> 8) & 0x0f;
  const g = (word >>> 4) & 0x0f;
  const b = (word >>> 1) & 0x07;
  return [(r << 4) | r, (g << 4) | g, (b << 5) | (b << 2) | (b >>> 1), (a << 5) | (a << 2) | (a >>> 1)];
}

function unpackColorB(word: number): [number, number, number, number] {
  const bBit = (word >>> 31) & 1;
  if (bBit) {
    // Opaque 555
    const r = (word >>> 26) & 0x1f;
    const g = (word >>> 21) & 0x1f;
    const b = (word >>> 16) & 0x1f;
    return [(r << 3) | (r >>> 2), (g << 3) | (g >>> 2), (b << 3) | (b >>> 2), 255];
  }
  // Translucent 3444
  const a = (word >>> 28) & 0x07;
  const r = (word >>> 24) & 0x0f;
  const g = (word >>> 20) & 0x0f;
  const b = (word >>> 16) & 0x0f;
  return [(r << 4) | r, (g << 4) | g, (b << 4) | b, (a << 5) | (a << 2) | (a >>> 1)];
}

/** 解码 PVRTC 4bpp（4×4 块 = 8 字节）→ RGBA8 */
export function decodePVRTC4bpp(data: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const bw = Math.max(2, width >> 2);
  const bh = Math.max(2, height >> 2);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);

  const readBlock = (bx: number, by: number): [number, number] => {
    const wx = ((bx % bw) + bw) % bw;
    const wy = ((by % bh) + bh) % bh;
    const off = twiddleIndex(wx, wy, bw, bh) * 8;
    if (off + 8 > data.byteLength) return [0, 0];
    return [dv.getUint32(off, true), dv.getUint32(off + 4, true)];
  };

  // 预解每个块的 A / B 颜色，避免每像素重复位运算
  const colA = new Uint8Array(bw * bh * 4);
  const colB = new Uint8Array(bw * bh * 4);
  const modWords = new Uint32Array(bw * bh);
  const punchFlags = new Uint8Array(bw * bh);

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const [mod, col] = readBlock(bx, by);
      const bi = by * bw + bx;
      modWords[bi] = mod;
      punchFlags[bi] = col & 1;
      const a = unpackColorA(col);
      const b = unpackColorB(col);
      colA.set(a, bi * 4);
      colB.set(b, bi * 4);
    }
  }

  for (let y = 0; y < height; y++) {
    const by = y >> 2;
    const py = y & 3;
    const by0 = py < 2 ? (by - 1 + bh) % bh : by;
    const by1 = (by0 + 1) % bh;
    const wy = ((py + 2) & 3); // 0..3

    for (let x = 0; x < width; x++) {
      const bx = x >> 2;
      const px = x & 3;
      const bx0 = px < 2 ? (bx - 1 + bw) % bw : bx;
      const bx1 = (bx0 + 1) % bw;
      const wx = ((px + 2) & 3); // 0..3

      const i00 = (by0 * bw + bx0) * 4;
      const i10 = (by0 * bw + bx1) * 4;
      const i01 = (by1 * bw + bx0) * 4;
      const i11 = (by1 * bw + bx1) * 4;

      const w00 = (4 - wx) * (4 - wy);
      const w10 = wx * (4 - wy);
      const w01 = (4 - wx) * wy;
      const w11 = wx * wy;

      const bi = (by % bh) * bw + (bx % bw);
      const shift = (py * 4 + px) * 2;
      const mVal = (modWords[bi]! >>> shift) & 3;
      const punch = punchFlags[bi] === 1;

      // 调制权重（分母 = 8）
      let weight: number;
      let forceZeroAlpha = false;
      if (punch) {
        if (mVal === 0) weight = 0;
        else if (mVal === 1) weight = 4;
        else if (mVal === 2) { weight = 4; forceZeroAlpha = true; }
        else weight = 8;
      } else {
        weight = mVal === 0 ? 0 : mVal === 1 ? 3 : mVal === 2 ? 5 : 8;
      }

      const dst = (y * width + x) * 4;
      for (let c = 0; c < 4; c++) {
        const aVal = (colA[i00 + c]! * w00 + colA[i10 + c]! * w10 + colA[i01 + c]! * w01 + colA[i11 + c]! * w11) >> 4;
        const bVal = (colB[i00 + c]! * w00 + colB[i10 + c]! * w10 + colB[i01 + c]! * w01 + colB[i11 + c]! * w11) >> 4;
        out[dst + c] = c === 3 && forceZeroAlpha ? 0 : ((aVal * (8 - weight) + bVal * weight) >> 3);
      }
    }
  }
  return out;
}

/** 解码 PVRTC 2bpp（8×4 块 = 8 字节）→ RGBA8 */
export function decodePVRTC2bpp(data: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const bw = Math.max(2, width >> 3);
  const bh = Math.max(2, height >> 2);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);

  const colA = new Uint8Array(bw * bh * 4);
  const colB = new Uint8Array(bw * bh * 4);
  const modWords = new Uint32Array(bw * bh);

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const off = twiddleIndex(bx, by, bw, bh) * 8;
      const bi = by * bw + bx;
      if (off + 8 > data.byteLength) continue;
      modWords[bi] = dv.getUint32(off, true);
      const col = dv.getUint32(off + 4, true);
      colA.set(unpackColorA(col), bi * 4);
      colB.set(unpackColorB(col), bi * 4);
    }
  }

  for (let y = 0; y < height; y++) {
    const by = (y >> 2) % bh;
    const py = y & 3;
    for (let x = 0; x < width; x++) {
      const bx = (x >> 3) % bw;
      const px = x & 7;
      const bi = by * bw + bx;
      const bit = (modWords[bi]! >>> (py * 8 + px)) & 1;
      const src = bit ? colB : colA;
      const dst = (y * width + x) * 4;
      out[dst] = src[bi * 4]!;
      out[dst + 1] = src[bi * 4 + 1]!;
      out[dst + 2] = src[bi * 4 + 2]!;
      out[dst + 3] = src[bi * 4 + 3]!;
    }
  }
  return out;
}
