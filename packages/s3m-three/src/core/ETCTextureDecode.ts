/**
 * 纯 TypeScript ETC1 / ETC2（RGB8 / RGB8A1 / RGBA8 EAC）块纹理解码器
 *
 * 桌面 WebGL 驱动普遍不提供 WEBGL_compressed_texture_etc / etc1 硬件扩展，
 * 而 Android / 移动端导出的 S3M 瓦片（compressType = 22 / 36196 / 37496）或 KTX2 载荷
 * 会携带 ETC 压缩块。本模块提供零依赖软件解码回退，确保桌面端和 Node 测试环境都能准确还原像素。
 *
 * 参考规范：Khronos OpenGL ES 3.0 Appendix C (ETC2 / EAC Compressed Texture Image Formats)。
 */

const ETC1_MODIFIER_TABLE: readonly (readonly number[])[] = [
  [2, 8, -2, -8],
  [5, 17, -5, -17],
  [9, 29, -9, -29],
  [13, 42, -13, -42],
  [18, 60, -18, -60],
  [24, 80, -24, -80],
  [33, 106, -33, -106],
  [47, 183, -47, -183],
];

const ETC2_DISTANCE_TABLE = [3, 6, 11, 16, 23, 32, 41, 64] as const;

const EAC_MODIFIER_TABLE: readonly (readonly number[])[] = [
  [-3, -6, -9, -15, 2, 5, 8, 14],
  [-3, -7, -10, -13, 2, 6, 9, 12],
  [-2, -5, -8, -13, 1, 4, 7, 12],
  [-2, -4, -6, -13, 1, 3, 5, 12],
  [-3, -6, -8, -12, 2, 5, 7, 11],
  [-3, -7, -9, -11, 2, 6, 8, 10],
  [-4, -7, -8, -11, 3, 6, 7, 10],
  [-3, -5, -8, -11, 2, 4, 7, 10],
  [-2, -6, -8, -10, 1, 5, 7, 9],
  [-2, -5, -8, -10, 1, 4, 7, 9],
  [-2, -4, -8, -10, 1, 3, 7, 9],
  [-2, -5, -7, -10, 1, 4, 6, 9],
  [-3, -4, -7, -10, 2, 3, 6, 9],
  [-1, -2, -3, -10, 0, 1, 2, 9],
  [-4, -6, -8, -9, 3, 5, 7, 8],
  [-3, -5, -7, -9, 2, 4, 6, 8],
];

function clamp8(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function extend4to8(v: number): number {
  return (v << 4) | v;
}

function extend5to8(v: number): number {
  return (v << 3) | (v >>> 2);
}

function extend6to8(v: number): number {
  return (v << 2) | (v >>> 4);
}

function extend7to8(v: number): number {
  return (v << 1) | (v >>> 6);
}

function signExtend3(v: number): number {
  return v >= 4 ? v - 8 : v;
}

/** 写入单像素 RGBA（带边界裁剪） */
function putPixel(
  out: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a: number
): void {
  if (x >= width || y >= height) return;
  const o = (y * width + x) * 4;
  out[o] = clamp8(r);
  out[o + 1] = clamp8(g);
  out[o + 2] = clamp8(b);
  out[o + 3] = clamp8(a);
}

/** ETC1/ETC2 共享像素选择器解包（小端 4×4 列优先索引） */
function pixelSelector(b4: number, b5: number, b6: number, b7: number, px: number, py: number): number {
  const idx = px * 4 + py; // column-major: x*4 + y
  const msbWord = (b4 << 8) | b5;
  const lsbWord = (b6 << 8) | b7;
  const msb = (msbWord >>> idx) & 1;
  const lsb = (lsbWord >>> idx) & 1;
  // ETC 规格: (msb=0,lsb=0)->+small(0), (0,1)->+large(1), (1,0)->-small(2), (1,1)->-large(3)
  return (msb << 1) | lsb;
}

/** 解码单个 ETC1 / ETC2 RGB8 8 字节块（allowETC2=false 强制按 ETC1） */
function decodeETCBlockRGB(
  src: Uint8Array,
  off: number,
  out: Uint8Array,
  width: number,
  height: number,
  bx: number,
  by: number,
  allowETC2: boolean,
  punchthroughAlpha = false
): void {
  const b0 = src[off]!;
  const b1 = src[off + 1]!;
  const b2 = src[off + 2]!;
  const b3 = src[off + 3]!;
  const b4 = src[off + 4]!;
  const b5 = src[off + 5]!;
  const b6 = src[off + 6]!;
  const b7 = src[off + 7]!;

  const diff = (b3 & 0x02) !== 0;
  const flip = (b3 & 0x01) !== 0;

  if (allowETC2 && (diff || punchthroughAlpha)) {
    const r5 = b0 >>> 3;
    const dr = signExtend3(b0 & 0x07);
    const g5 = b1 >>> 3;
    const dg = signExtend3(b1 & 0x07);
    const b5v = b2 >>> 3;
    const db = signExtend3(b2 & 0x07);

    const rSum = r5 + dr;
    const gSum = g5 + dg;
    const bSum = b5v + db;

    // 1) T-mode: R 溢出
    if (rSum < 0 || rSum > 31) {
      const r1 = extend4to8(((b0 & 0x18) >>> 1) | (b0 & 0x03));
      const g1 = extend4to8(b1 >>> 4);
      const b1c = extend4to8(b1 & 0x0f);
      const r2 = extend4to8(b2 >>> 4);
      const g2 = extend4to8(b2 & 0x0f);
      const b2c = extend4to8(b3 >>> 4);
      const distIdx = ((b3 & 0x0c) >>> 1) | (b3 & 0x01);
      const d = ETC2_DISTANCE_TABLE[distIdx]!;
      const pal = [
        [r1, g1, b1c, 255],
        [clamp8(r2 + d), clamp8(g2 + d), clamp8(b2c + d), 255],
        [r2, g2, b2c, punchthroughAlpha && !diff ? 0 : 255],
        [clamp8(r2 - d), clamp8(g2 - d), clamp8(b2c - d), 255],
      ];
      for (let py = 0; py < 4; py++) {
        for (let px = 0; px < 4; px++) {
          const sel = pixelSelector(b4, b5, b6, b7, px, py);
          const c = pal[sel]!;
          putPixel(out, width, height, bx + px, by + py, c[0]!, c[1]!, c[2]!, c[3]!);
        }
      }
      return;
    }

    // 2) H-mode: G 溢出
    if (gSum < 0 || gSum > 31) {
      const r1 = extend4to8((b0 & 0x78) >>> 3);
      const g1 = extend4to8(((b0 & 0x07) << 1) | ((b1 & 0x10) >>> 4));
      const b1c = extend4to8(((b1 & 0x08) >>> 1) | ((b1 & 0x03) << 1) | ((b2 & 0x80) >>> 7));
      const r2 = extend4to8((b2 & 0x78) >>> 3);
      const g2 = extend4to8(((b2 & 0x07) << 1) | ((b3 & 0x80) >>> 7));
      const b2c = extend4to8((b3 & 0x78) >>> 3);
      const c1Val = (r1 << 16) | (g1 << 8) | b1c;
      const c2Val = (r2 << 16) | (g2 << 8) | b2c;
      const distIdx = (b3 & 0x04) | ((b3 & 0x01) << 1) | (c1Val >= c2Val ? 1 : 0);
      const d = ETC2_DISTANCE_TABLE[distIdx]!;
      const pal = [
        [clamp8(r1 + d), clamp8(g1 + d), clamp8(b1c + d), 255],
        [clamp8(r1 - d), clamp8(g1 - d), clamp8(b1c - d), 255],
        [clamp8(r2 + d), clamp8(g2 + d), clamp8(b2c + d), punchthroughAlpha && !diff ? 0 : 255],
        [clamp8(r2 - d), clamp8(g2 - d), clamp8(b2c - d), 255],
      ];
      for (let py = 0; py < 4; py++) {
        for (let px = 0; px < 4; px++) {
          const sel = pixelSelector(b4, b5, b6, b7, px, py);
          const c = pal[sel]!;
          putPixel(out, width, height, bx + px, by + py, c[0]!, c[1]!, c[2]!, c[3]!);
        }
      }
      return;
    }

    // 3) Planar-mode: B 溢出
    if (bSum < 0 || bSum > 31) {
      const ro = extend6to8((b0 & 0x7e) >>> 1);
      const go = extend7to8(((b0 & 0x01) << 6) | ((b1 & 0x7e) >>> 1));
      const bo = extend6to8(((b1 & 0x01) << 5) | ((b2 & 0x18) >>> 1) | ((b2 & 0x03) << 1) | ((b3 & 0x80) >>> 7));
      const rh = extend6to8(((b3 & 0x7c) >>> 1) | (b3 & 0x01));
      const gh = extend7to8((b4 & 0xfe) >>> 1);
      const bh = extend6to8(((b4 & 0x01) << 5) | ((b5 & 0xf8) >>> 3));
      const rv = extend6to8(((b5 & 0x07) << 3) | ((b6 & 0xe0) >>> 5));
      const gv = extend7to8(((b6 & 0x1f) << 2) | ((b7 & 0xc0) >>> 6));
      const bv = extend6to8(b7 & 0x3f);

      for (let py = 0; py < 4; py++) {
        for (let px = 0; px < 4; px++) {
          const r = (px * (rh - ro) + py * (rv - ro) + 4 * ro + 2) >> 2;
          const g = (px * (gh - go) + py * (gv - go) + 4 * go + 2) >> 2;
          const b = (px * (bh - bo) + py * (bv - bo) + 4 * bo + 2) >> 2;
          putPixel(out, width, height, bx + px, by + py, r, g, b, 255);
        }
      }
      return;
    }
  }

  // 4) ETC1 / ETC2 Individual 或 Differential 模式
  let r0: number, g0: number, b0c: number;
  let r1: number, g1: number, b1c: number;
  if (diff || punchthroughAlpha) {
    const r5 = b0 >>> 3;
    const g5 = b1 >>> 3;
    const b5v = b2 >>> 3;
    r0 = extend5to8(r5);
    g0 = extend5to8(g5);
    b0c = extend5to8(b5v);
    r1 = extend5to8((r5 + signExtend3(b0 & 0x07)) & 0x1f);
    g1 = extend5to8((g5 + signExtend3(b1 & 0x07)) & 0x1f);
    b1c = extend5to8((b5v + signExtend3(b2 & 0x07)) & 0x1f);
  } else {
    r0 = extend4to8(b0 >>> 4);
    r1 = extend4to8(b0 & 0x0f);
    g0 = extend4to8(b1 >>> 4);
    g1 = extend4to8(b1 & 0x0f);
    b0c = extend4to8(b2 >>> 4);
    b1c = extend4to8(b2 & 0x0f);
  }

  const table0 = ETC1_MODIFIER_TABLE[(b3 >>> 5) & 0x07]!;
  const table1 = ETC1_MODIFIER_TABLE[(b3 >>> 2) & 0x07]!;

  for (let py = 0; py < 4; py++) {
    for (let px = 0; px < 4; px++) {
      const sub = flip ? (py < 2 ? 0 : 1) : (px < 2 ? 0 : 1);
      const sel = pixelSelector(b4, b5, b6, b7, px, py);
      if (punchthroughAlpha && !diff && sel === 2) {
        putPixel(out, width, height, bx + px, by + py, 0, 0, 0, 0);
        continue;
      }
      const mod = sub === 0 ? table0[sel]! : table1[sel]!;
      const br = sub === 0 ? r0 : r1;
      const bg = sub === 0 ? g0 : g1;
      const bb = sub === 0 ? b0c : b1c;
      putPixel(out, width, height, bx + px, by + py, br + mod, bg + mod, bb + mod, 255);
    }
  }
}

/** 解码 8 字节 EAC Alpha 块并写入 RGBA 缓冲的 alpha 通道 */
function decodeEACAlphaBlock(
  src: Uint8Array,
  off: number,
  out: Uint8Array,
  width: number,
  height: number,
  bx: number,
  by: number
): void {
  const base = src[off]!;
  const b1 = src[off + 1]!;
  const mul = b1 >>> 4;
  const table = EAC_MODIFIER_TABLE[b1 & 0x0f]!;

  // 48-bit 像素索引流（16 个 3-bit 索引，大端排列在 src[off+2 .. off+7]）
  const hi24 = (src[off + 2]! << 16) | (src[off + 3]! << 8) | src[off + 4]!;
  const lo24 = (src[off + 5]! << 16) | (src[off + 6]! << 8) | src[off + 7]!;

  for (let px = 0; px < 4; px++) {
    for (let py = 0; py < 4; py++) {
      const x = bx + px;
      const y = by + py;
      if (x >= width || y >= height) continue;
      const idx = px * 4 + py; // 0..15, bit 47..0
      const shift = 45 - idx * 3;
      const modIdx = shift >= 24 ? (hi24 >>> (shift - 24)) & 0x7 : (lo24 >>> shift) & 0x7;
      const alpha = clamp8(base + table[modIdx]! * mul);
      out[(y * width + x) * 4 + 3] = alpha;
    }
  }
}

/** 解码 ETC1 RGB8（8 字节/块）→ RGBA8 */
export function decodeETC1(data: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const bw = (width + 3) >> 2;
  const bh = (height + 3) >> 2;
  let off = 0;
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      if (off + 8 > data.byteLength) return out;
      decodeETCBlockRGB(data, off, out, width, height, bx * 4, by * 4, false, false);
      off += 8;
    }
  }
  return out;
}

/** 解码 ETC2 RGB8（8 字节/块）→ RGBA8 */
export function decodeETC2RGB(data: Uint8Array, width: number, height: number, punchthrough = false): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const bw = (width + 3) >> 2;
  const bh = (height + 3) >> 2;
  let off = 0;
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      if (off + 8 > data.byteLength) return out;
      decodeETCBlockRGB(data, off, out, width, height, bx * 4, by * 4, true, punchthrough);
      off += 8;
    }
  }
  return out;
}

/** 解码 ETC2 RGBA8（16 字节/块：8B EAC Alpha + 8B ETC2 RGB8）→ RGBA8 */
export function decodeETC2RGBA(data: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const bw = (width + 3) >> 2;
  const bh = (height + 3) >> 2;
  let off = 0;
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      if (off + 16 > data.byteLength) return out;
      decodeETCBlockRGB(data, off + 8, out, width, height, bx * 4, by * 4, true, false);
      decodeEACAlphaBlock(data, off, out, width, height, bx * 4, by * 4);
      off += 16;
    }
  }
  return out;
}
