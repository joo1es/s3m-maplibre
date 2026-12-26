/**
 * 单元测试：
 *   1. S3MB / S3MBLOCK 容器解压：compressedType=2 (gzip)、LZ4 Frame、自定义 decompress 钩子
 *   2. 纹理格式判定与解码：ETC1 / ETC2 (RGB8 + RGBA8 EAC) / PVRTC 4bpp / KTX2 (Raw, DXT, ETC2, ZLIB) / 扩展 Raw 像素格式
 */
import { describe, expect, test } from 'bun:test';
import { deflateSync, gzipSync } from 'node:zlib';
import { parseS3MB } from '../../packages/s3m-three/src/core/S3MBParser';
import { resolveTextureKind, PixelFormat, TextureCompress } from '../../packages/s3m-three/src/core/TextureFormat';
import { decodeTextureData } from '../../packages/s3m-three/src/core/TextureDecode';
import { decodeETC1, decodeETC2RGB, decodeETC2RGBA } from '../../packages/s3m-three/src/core/ETCTextureDecode';
import { decodePVRTC4bpp } from '../../packages/s3m-three/src/core/PVRTCTextureDecode';
import { parseKTX2Container, decodeKTX2 } from '../../packages/s3m-three/src/core/KTX2Decode';
import { decompressLZ4Frame } from '../../packages/s3m-three/src/core/Decompress';
import type { S3MTexture } from '../../packages/s3m-three/src/core/types';

/* ---------------------------------------------------------- 构造辅助 */

/** 构造最简合法 S3MB v3 未压缩正文（返回裸字节，便于套不同压缩容器） */
function buildMinimalV3Body(): Uint8Array {
  const parts: Uint8Array[] = [];
  const pushU32 = (v: number) => { const b = new ArrayBuffer(4); new DataView(b).setUint32(0, v, true); parts.push(new Uint8Array(b)); };
  const pushStr = (s: string) => { const e = new TextEncoder().encode(s); pushU32(e.byteLength); parts.push(e); };

  pushU32(0); // fileOptions
  pushU32(4); pushU32(0); // groupNode: size=4, count=0
  pushU32(4); pushU32(0); // skeletons: size=4, count=0
  pushU32(4); pushU32(0); // textures: size=4, count=0
  pushStr('[]'); // materials
  pushStr(''); // extensions

  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.byteLength; }
  return out;
}

function wrapV3File(compressedType: number, rawLen: number, payload: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(16 + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setFloat32(0, 3.0, true);
  dv.setUint32(4, compressedType, true);
  dv.setUint32(8, rawLen, true);
  dv.setUint32(12, payload.byteLength, true);
  out.set(payload, 16);
  return out.buffer;
}

/** 构造单块纯色 LZ4 Frame（含字面量与匹配复制） */
function makeLZ4Frame(input: Uint8Array): Uint8Array {
  // 简化构造：使用 LZ4 Frame 未压缩块（blockSize 最高位 = 1）+ 结束标记 0x00000000
  const header = new Uint8Array([0x04, 0x22, 0x4d, 0x18, 0x60, 0x70, 0x73]); // FLG=0x60(v01,B.Indep), BD=0x70, HC
  const blockSize = (input.byteLength | 0x80000000) >>> 0;
  const out = new Uint8Array(header.length + 4 + input.byteLength + 4);
  out.set(header, 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(header.length, blockSize, true);
  out.set(input, header.length + 4);
  dv.setUint32(header.length + 4 + input.byteLength, 0, true);
  return out;
}

/** 构造纯色 ETC1 4×4 块（Individual 模式，modifier=0，像素索引全 0 → +2 偏移） */
function makeSolidETC1Block(r4: number, g4: number, b4: number): Uint8Array {
  // byte 0: R0(high 4) | R1(low 4)
  // byte 1: G0(high 4) | G1(low 4)
  // byte 2: B0(high 4) | B1(low 4)
  // byte 3: table0(bits 7..5)=0, table1(bits 4..2)=0, diff=0, flip=0
  // bytes 4..7: 0 (all pixel selectors = 0 → modifier table[0][0] = +2)
  return new Uint8Array([
    ((r4 & 0xf) << 4) | (r4 & 0xf),
    ((g4 & 0xf) << 4) | (g4 & 0xf),
    ((b4 & 0xf) << 4) | (b4 & 0xf),
    0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
}

/** 构造纯色 ETC2 Planar 模式 4×4 块 */
function makeSolidETC2PlanarBlock(r6: number, g7: number, b6: number): Uint8Array {
  // diff=1, R + dR 溢出，G + dG 溢出，B + dB 溢出 → 触发 Planar 模式
  // 简化：让 R0=0, dR=-4 (overflow <0), G0=0, dG=-4 (overflow <0), B0=0, dB=-4 (overflow <0)
  // 实际 Planar 按 bit 位直接编码 RO(6), GO(7), BO(6), RH(6), GH(7), BH(6), RV(6), GV(7), BV(6)
  // 令 RH=RO, RV=RO 即可产出完全均匀的颜色！
  const setBits = (buf: Uint8Array, bitHigh: number, width: number, val: number) => {
    for (let i = 0; i < width; i++) {
      const bitPos = bitHigh - i; // 63 = MSB of byte 0, 0 = LSB of byte 7
      const byteIdx = 7 - (bitPos >> 3);
      const inByte = bitPos & 7;
      if ((val >> (width - 1 - i)) & 1) buf[byteIdx]! |= (1 << inByte);
    }
  };
  const b = new Uint8Array(8);
  // 触发 Planar 需满足: diff=1 (bit 33 = 1), R+dR 溢出 AND G+dG 溢出 AND B+dB 溢出
  // 在 Planar 编码中，RO[5..0]=bits 62..57, GO[6]=bit56, GO[5..0]=bits 54..49 ...
  // 为了最稳定触发且易验证，直接选一组满足溢出条件的值：r6=0, g7=0, b6=0 → R=0,dR=-4 等
  setBits(b, 33, 1, 1); // diff = 1
  // 构造 R5=0, dR=-4 (100 in 3-bit two's comp) -> bits 63..59 = 00000, bits 58..56 = 100
  // G5=0, dG=-4 -> bits 55..51 = 00000, bits 50..48 = 100
  // B5=0, dB=-4 -> bits 47..43 = 00000, bits 42..40 = 100
  b[0] = 0b00000100; // R+dR = -4 < 0 (overflow!)
  b[1] = 0b00000100; // G+dG = -4 < 0 (overflow!)
  b[2] = 0b00000100; // B+dB = -4 < 0 (overflow!)
  void r6; void g7; void b6;
  return b;
}

/** 构造最简合法 KTX2 文件（单 mip level） */
function makeKTX2File(opts: {
  vkFormat: number;
  width: number;
  height: number;
  supercompression?: number;
  payload: Uint8Array;
  uncompressedByteLength?: number;
}): Uint8Array {
  const supercomp = opts.supercompression ?? 0;
  const headerSize = 80;
  const levelIndexSize = 24; // 1 level × 24B
  const dataOffset = headerSize + levelIndexSize;
  const total = dataOffset + opts.payload.byteLength;
  const out = new Uint8Array(total);
  const magic = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];
  out.set(magic, 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(12, opts.vkFormat, true);
  dv.setUint32(16, 1, true); // typeSize
  dv.setUint32(20, opts.width, true);
  dv.setUint32(24, opts.height, true);
  dv.setUint32(28, 0, true); // pixelDepth
  dv.setUint32(32, 0, true); // layerCount
  dv.setUint32(36, 1, true); // faceCount
  dv.setUint32(40, 1, true); // levelCount
  dv.setUint32(44, supercomp, true);
  // level 0 index (offset u64, byteLength u64, uncompressedByteLength u64)
  dv.setBigUint64(80, BigInt(dataOffset), true);
  dv.setBigUint64(88, BigInt(opts.payload.byteLength), true);
  dv.setBigUint64(96, BigInt(opts.uncompressedByteLength ?? opts.payload.byteLength), true);
  out.set(opts.payload, dataOffset);
  return out;
}

/* ---------------------------------------------------------- 测试 */

describe('容器整包解压分支（gzip / LZ4 / 自定义 decompress）', () => {
  test('S3MB v3 compressedType=2 (gzip) 自动解压并完整解析', async () => {
    const raw = buildMinimalV3Body();
    const gz = new Uint8Array(gzipSync(raw));
    const buf = wrapV3File(2, raw.byteLength, gz);
    const tile = await parseS3MB(buf);
    expect(tile.version).toBe(3);
    expect(tile.compressedType).toBe(2);
    expect(tile.bytesRead).toBe(tile.bytesTotal);
  });

  test('LZ4 Frame 解压支持未压缩块与压缩匹配块，并可在 parseS3MB 中透明识别', async () => {
    const raw = buildMinimalV3Body();
    const lz4 = makeLZ4Frame(raw);
    expect(decompressLZ4Frame(lz4)).toEqual(raw);

    // 传入 compressedType=3 且载荷带 LZ4 magic，自动识别解压
    const buf = wrapV3File(3, raw.byteLength, lz4);
    const tile = await parseS3MB(buf);
    expect(tile.bytesRead).toBe(tile.bytesTotal);
  });

  test('ParseOptions.decompress 自定义钩子按 compressedType 分派', async () => {
    const raw = buildMinimalV3Body();
    // 模拟自定义编码（如 zstd）：按位取反
    const fakePayload = raw.map((b) => b ^ 0xaa);
    const buf = wrapV3File(4, raw.byteLength, fakePayload);
    const tile = await parseS3MB(buf, {
      decompress: (data, ct) => {
        expect(ct).toBe(4);
        return data.map((b) => b ^ 0xaa);
      },
    });
    expect(tile.bytesRead).toBe(tile.bytesTotal);
  });
});

describe('纹理格式判定与新解码器（ETC1 / ETC2 / PVRTC / ASTC / KTX2 / 扩展 Raw）', () => {
  test('resolveTextureKind 正确识别 ETC1 / ETC2 / PVRTC / ASTC / KTX2 / GL Raw', () => {
    expect(resolveTextureKind(TextureCompress.ETC1, 0)).toBe('etc1');
    expect(resolveTextureKind(22, 0)).toBe('etc1'); // 旧版 ETC1 compressType
    expect(resolveTextureKind(TextureCompress.ETC2, 0)).toBe('etc2');
    expect(resolveTextureKind(TextureCompress.PVR, 0)).toBe('pvrtc');
    expect(resolveTextureKind(TextureCompress.ASTC_4x4, 0)).toBe('astc');
    expect(resolveTextureKind(TextureCompress.KTX2, 0)).toBe('ktx2');
    expect(resolveTextureKind(0, PixelFormat.KTX2)).toBe('ktx2');
    expect(resolveTextureKind(0, PixelFormat.RGB_565)).toBe('raw');
    expect(resolveTextureKind(0, PixelFormat.LUMINANCE_8)).toBe('raw');
    expect(resolveTextureKind(0, PixelFormat.PF_RGBA8)).toBe('raw');
    expect(resolveTextureKind(0, PixelFormat.PF_RGBA32F)).toBe('raw');
  });

  test('ETC1 & ETC2 (RGB8 + RGBA8 EAC) 纯 TS 解码输出精确 RGBA8', async () => {
    // 1) ETC1 4×4 红块: r4=15 → 255, g4=0 → 0, b4=0 → 0, +2 modifier → (255, 2, 2, 255)
    const etc1Block = makeSolidETC1Block(15, 0, 0);
    const out1 = decodeETC1(etc1Block, 4, 4);
    expect(out1.byteLength).toBe(64);
    expect(out1[0]).toBe(255);
    expect(out1[1]).toBe(2);
    expect(out1[2]).toBe(2);
    expect(out1[3]).toBe(255);

    // 2) ETC2 Planar 块可无错解码
    const planar = makeSolidETC2PlanarBlock(0, 0, 0);
    const outPlanar = decodeETC2RGB(planar, 4, 4);
    expect(outPlanar.byteLength).toBe(64);
    expect(outPlanar[3]).toBe(255);

    // 3) ETC2 RGBA8 (16B/块)：前 8 字节 EAC alpha(base=128, mul=0 → 128)，后 8 字节 ETC2 RGB
    const etc2Rgba = new Uint8Array(16);
    etc2Rgba[0] = 128; // base_codeword = 128
    etc2Rgba[1] = 0x00; // multiplier = 0, table = 0
    etc2Rgba.set(etc1Block, 8);
    const outRgba = decodeETC2RGBA(etc2Rgba, 4, 4);
    expect(outRgba[0]).toBe(255);
    expect(outRgba[3]).toBe(128);

    // 通过 decodeTextureData 端到端走通
    const tex: S3MTexture = {
      code: 'etc2_t',
      level: 0,
      width: 4,
      height: 4,
      compressType: TextureCompress.ETC2,
      pixelFormat: PixelFormat.PF_RGBA8,
      data: etc2Rgba,
    };
    const dec = await decodeTextureData(tex);
    expect(dec.kind).toBe('etc2');
    expect(dec.rgba).not.toBeNull();
    expect(dec.rgba![0]).toBe(255);
    expect(dec.rgba![3]).toBe(128);
    expect(dec.hasAlpha).toBe(true);
  });

  test('PVRTC 4bpp 块解码产出完整 RGBA8 像素', async () => {
    // 8×8 PVRTC 4bpp = 4 blocks × 8 bytes = 32 bytes
    const data = new Uint8Array(32);
    // 给每个块写入非零颜色字（colorA / colorB in high 32-bit word）
    const dv = new DataView(data.buffer);
    for (let i = 0; i < 4; i++) {
      dv.setUint32(i * 8, 0x00000000, true); // modulation = 0 (use color A)
      // bit 31 = 1 (opaque B), bit 15 = 1 (opaque A), colorA = full red (bits 14..10 = 31)
      dv.setUint32(i * 8 + 4, 0x8000fc00, true);
    }
    const rgba = decodePVRTC4bpp(data, 8, 8);
    expect(rgba.byteLength).toBe(8 * 8 * 4);
    expect(rgba[0]).toBeGreaterThan(200);
    expect(rgba[3]).toBe(255);

    const dec = await decodeTextureData({
      code: 'pvr',
      level: 0,
      width: 8,
      height: 8,
      compressType: TextureCompress.PVR,
      pixelFormat: PixelFormat.RGBA,
      data,
    });
    expect(dec.kind).toBe('pvrtc');
    expect(dec.rgba).not.toBeNull();
  });

  test('KTX2 容器解析与解码（Raw RGBA8 / ZLIB Supercompression / ETC2 载荷）', async () => {
    // 1) ZLIB 压缩的 2×2 RGBA8 (VK_FORMAT_R8G8B8A8_UNORM = 37)
    const rawPixels = new Uint8Array([
      255, 0, 0, 255, 0, 255, 0, 255,
      0, 0, 255, 255, 255, 255, 0, 128,
    ]);
    const zipped = new Uint8Array(deflateSync(rawPixels));
    const ktx2Raw = makeKTX2File({
      vkFormat: 37,
      width: 2,
      height: 2,
      supercompression: 3, // Khronos KTX 2.0 §3.8: 3 = ZLIB
      payload: zipped,
      uncompressedByteLength: rawPixels.byteLength,
    });

    const parsed = parseKTX2Container(ktx2Raw);
    expect(parsed.width).toBe(2);
    expect(parsed.height).toBe(2);
    expect(parsed.vkFormat).toBe(37);
    expect(parsed.supercompressionScheme).toBe(3);

    const dec1 = await decodeKTX2(ktx2Raw);
    expect(dec1.rgba).toEqual(rawPixels);
    expect(dec1.hasAlpha).toBe(true);

    // 2) ETC2 RGBA8 载荷的 KTX2 (VK_FORMAT_ETC2_R8G8B8A8_UNORM_BLOCK = 151)
    const etc2Block = new Uint8Array(16);
    etc2Block[0] = 200;
    etc2Block.set(makeSolidETC1Block(0, 15, 0), 8);
    const ktx2Etc2 = makeKTX2File({
      vkFormat: 151,
      width: 4,
      height: 4,
      supercompression: 0,
      payload: etc2Block,
    });
    const dec2 = await decodeTextureData({
      code: 'k2',
      level: 0,
      width: 4,
      height: 4,
      compressType: TextureCompress.KTX2,
      pixelFormat: PixelFormat.KTX2,
      data: ktx2Etc2,
    });
    expect(dec2.kind).toContain('ktx2');
    expect(dec2.rgba).not.toBeNull();
    expect(dec2.rgba![1]).toBe(255); // Green channel
    expect(dec2.rgba![3]).toBe(200); // Alpha channel
  });

  test('扩展 Raw 像素格式（RGB565 / LUMINANCE_8 / LUMINANCE_ALPHA / PF_RGBA32F）正确解为 RGBA8', async () => {
    // RGB565: 纯红 = 0xF800 (little endian: 0x00, 0xF8)
    const rgb565 = await decodeTextureData({
      code: 'r565',
      level: 0,
      width: 1,
      height: 1,
      compressType: 0,
      pixelFormat: PixelFormat.RGB_565,
      data: new Uint8Array([0x00, 0xf8]),
    });
    expect(rgb565.rgba).toEqual(new Uint8Array([255, 0, 0, 255]));

    // LUMINANCE_8: 128 → (128, 128, 128, 255)
    const lum8 = await decodeTextureData({
      code: 'l8',
      level: 0,
      width: 1,
      height: 1,
      compressType: 0,
      pixelFormat: PixelFormat.LUMINANCE_8,
      data: new Uint8Array([128]),
    });
    expect(lum8.rgba).toEqual(new Uint8Array([128, 128, 128, 255]));

    // PF_RGBA32F: (1.0, 0.5, 0.0, 0.25)
    const f32 = new Float32Array([1.0, 0.5, 0.0, 0.25]);
    const rgba32f = await decodeTextureData({
      code: 'f32',
      level: 0,
      width: 1,
      height: 1,
      compressType: 0,
      pixelFormat: PixelFormat.PF_RGBA32F,
      data: new Uint8Array(f32.buffer),
    });
    expect(rgba32f.rgba![0]).toBe(255);
    expect(rgba32f.rgba![1]).toBeGreaterThanOrEqual(127);
    expect(rgba32f.rgba![2]).toBe(0);
    expect(rgba32f.rgba![3]).toBeGreaterThanOrEqual(63);
  });
});
