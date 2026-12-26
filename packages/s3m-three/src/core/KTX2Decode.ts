/**
 * KTX 2.0 纹理容器解析与解码（S3M 3.01 `compressType = 38002` / `pixelFormat = 31`）
 *
 * 支持：
 *   - KTX2 文件头（80 字节）与 Mip Level 索引表解析；
 *   - Supercompression（Khronos KTX 2.0 规范 §3.8）：0（None）、1（BasisLZ）、2（ZSTD，走 Decompress.ts）、3（ZLIB）；
 *   - 常见 Vulkan 格式直接解码：
 *       · Raw RGB8 / RGBA8 / BGRA8（含 sRGB 变体）
 *       · BC1 / BC2 / BC3（DXT1 / DXT3 / DXT5）→ 复用 DXTTextureDecode
 *       · ETC2 RGB8 / RGB8A1 / RGBA8 → 复用 ETCTextureDecode
 *   - Basis Universal（`vkFormat === 0`，ETC1S / UASTC）与 ASTC：
 *       支持外部通过 `setKTX2TranscoderLoader()` 注入转码器（如 basis_transcoder）。
 */
import { defaultInflate } from './BinaryReader.js';
import { decompressZstd } from './Decompress.js';
import DXTTextureDecode from './DXTTextureDecode.js';
import { decodeETC2RGB, decodeETC2RGBA } from './ETCTextureDecode.js';
import { PixelFormat } from './TextureFormat.js';

const KTX2_MAGIC = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export interface KTX2LevelEntry {
  byteOffset: number;
  byteLength: number;
  uncompressedByteLength: number;
}

export interface KTX2Container {
  vkFormat: number;
  typeSize: number;
  width: number;
  height: number;
  pixelDepth: number;
  layerCount: number;
  faceCount: number;
  levelCount: number;
  supercompressionScheme: number;
  levels: KTX2LevelEntry[];
  raw: Uint8Array;
}

export interface KTX2DecodedResult {
  width: number;
  height: number;
  rgba: Uint8Array | null;
  hasAlpha: boolean;
  kind: string;
  error?: string;
}

export type KTX2TranscoderFn = (
  container: KTX2Container,
  level0Bytes: Uint8Array
) => Promise<{ width: number; height: number; rgba: Uint8Array; hasAlpha?: boolean }> | {
  width: number;
  height: number;
  rgba: Uint8Array;
  hasAlpha?: boolean;
};

let customKtx2Transcoder: KTX2TranscoderFn | null = null;

/** 注入 BasisU / ASTC 等 KTX2 自定义转码器；传 null 恢复默认 */
export function setKTX2TranscoderLoader(fn: KTX2TranscoderFn | null): void {
  customKtx2Transcoder = fn;
}

export function isKTX2Bytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  for (let i = 0; i < 12; i++) {
    if (bytes[i] !== KTX2_MAGIC[i]) return false;
  }
  return true;
}

export function parseKTX2Container(bytes: Uint8Array): KTX2Container {
  if (!isKTX2Bytes(bytes) || bytes.byteLength < 80) {
    throw new Error('[s3m] 非合法 KTX2 文件（缺少 KTX 20 魔数或头部截断）');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vkFormat = dv.getUint32(12, true);
  const typeSize = dv.getUint32(16, true);
  const width = dv.getUint32(20, true);
  const height = Math.max(1, dv.getUint32(24, true));
  const pixelDepth = dv.getUint32(28, true);
  const layerCount = dv.getUint32(32, true);
  const faceCount = dv.getUint32(36, true);
  const levelCount = Math.max(1, dv.getUint32(40, true));
  const supercompressionScheme = dv.getUint32(44, true);

  const levels: KTX2LevelEntry[] = [];
  const tableStart = 80;
  for (let i = 0; i < levelCount; i++) {
    const o = tableStart + i * 24;
    if (o + 24 > bytes.byteLength) break;
    // 读取低 53 位安全整数（KTX2 单文件远小于 8PB）
    const offLo = dv.getUint32(o, true);
    const offHi = dv.getUint32(o + 4, true);
    const lenLo = dv.getUint32(o + 8, true);
    const lenHi = dv.getUint32(o + 12, true);
    const uLo = dv.getUint32(o + 16, true);
    const uHi = dv.getUint32(o + 20, true);
    levels.push({
      byteOffset: offLo + offHi * 4294967296,
      byteLength: lenLo + lenHi * 4294967296,
      uncompressedByteLength: uLo + uHi * 4294967296,
    });
  }

  return {
    vkFormat,
    typeSize,
    width,
    height,
    pixelDepth,
    layerCount,
    faceCount,
    levelCount,
    supercompressionScheme,
    levels,
    raw: bytes,
  };
}

/** 解码 KTX2 纹理 Level 0 为 RGBA8 */
export async function decodeKTX2(bytes: Uint8Array): Promise<KTX2DecodedResult> {
  const c = parseKTX2Container(bytes);
  const lv0 = c.levels[0];
  if (!lv0 || lv0.byteOffset + lv0.byteLength > bytes.byteLength) {
    return { width: c.width, height: c.height, rgba: null, hasAlpha: false, kind: 'ktx2(truncated)' };
  }

  let levelBytes = bytes.subarray(lv0.byteOffset, lv0.byteOffset + lv0.byteLength);
  if (c.supercompressionScheme === 2) {
    // Khronos KTX 2.0 规范 §3.8: 2 = Zstandard
    levelBytes = await decompressZstd(levelBytes);
  } else if (c.supercompressionScheme === 3) {
    // Khronos KTX 2.0 规范 §3.8: 3 = ZLIB
    levelBytes = await defaultInflate(levelBytes);
  }

  // BasisU (vkFormat === 0) 或外部注入的转码器
  if (c.vkFormat === 0) {
    if (customKtx2Transcoder) {
      const res = await customKtx2Transcoder(c, levelBytes);
      return {
        width: res.width,
        height: res.height,
        rgba: res.rgba,
        hasAlpha: res.hasAlpha ?? true,
        kind: 'ktx2->basis',
      };
    }
    return {
      width: c.width,
      height: c.height,
      rgba: null,
      hasAlpha: false,
      kind: 'ktx2(basis-no-transcoder)',
      error: 'KTX2 内部为 BasisU 编码，请通过 setKTX2TranscoderLoader() 注入 basis_transcoder',
    };
  }

  const pxCount = c.width * c.height;

  // Uncompressed RGBA8: VK_FORMAT_R8G8B8A8_UNORM (37) / SRGB (43)
  if (c.vkFormat === 37 || c.vkFormat === 43) {
    const rgba = new Uint8Array(pxCount * 4);
    rgba.set(levelBytes.subarray(0, rgba.byteLength));
    return { width: c.width, height: c.height, rgba, hasAlpha: true, kind: 'ktx2->rgba8' };
  }

  // Uncompressed BGRA8: VK_FORMAT_B8G8R8A8_UNORM (44) / SRGB (50)
  if (c.vkFormat === 44 || c.vkFormat === 50) {
    const rgba = new Uint8Array(pxCount * 4);
    for (let i = 0; i < pxCount; i++) {
      const o = i * 4;
      rgba[o] = levelBytes[o + 2] ?? 0;
      rgba[o + 1] = levelBytes[o + 1] ?? 0;
      rgba[o + 2] = levelBytes[o] ?? 0;
      rgba[o + 3] = levelBytes[o + 3] ?? 255;
    }
    return { width: c.width, height: c.height, rgba, hasAlpha: true, kind: 'ktx2->bgra8' };
  }

  // Uncompressed RGB8: VK_FORMAT_R8G8B8_UNORM (23) / SRGB (29)
  if (c.vkFormat === 23 || c.vkFormat === 29) {
    const rgba = new Uint8Array(pxCount * 4);
    for (let i = 0; i < pxCount; i++) {
      rgba[i * 4] = levelBytes[i * 3] ?? 0;
      rgba[i * 4 + 1] = levelBytes[i * 3 + 1] ?? 0;
      rgba[i * 4 + 2] = levelBytes[i * 3 + 2] ?? 0;
      rgba[i * 4 + 3] = 255;
    }
    return { width: c.width, height: c.height, rgba, hasAlpha: false, kind: 'ktx2->rgb8' };
  }

  // BC1 (DXT1): 131..134
  if (c.vkFormat >= 131 && c.vkFormat <= 134) {
    const rgba = new Uint8Array(pxCount * 4);
    DXTTextureDecode.decode(rgba, c.width, c.height, levelBytes, PixelFormat.DXT1);
    return { width: c.width, height: c.height, rgba, hasAlpha: c.vkFormat >= 133, kind: 'ktx2->dxt1' };
  }

  // BC2 (DXT3): 135..136
  if (c.vkFormat === 135 || c.vkFormat === 136) {
    const rgba = new Uint8Array(pxCount * 4);
    DXTTextureDecode.decode(rgba, c.width, c.height, levelBytes, PixelFormat.DXT3);
    return { width: c.width, height: c.height, rgba, hasAlpha: true, kind: 'ktx2->dxt3' };
  }

  // BC3 (DXT5): 137..138
  if (c.vkFormat === 137 || c.vkFormat === 138) {
    const rgba = new Uint8Array(pxCount * 4);
    DXTTextureDecode.decode(rgba, c.width, c.height, levelBytes, PixelFormat.DXT5);
    return { width: c.width, height: c.height, rgba, hasAlpha: true, kind: 'ktx2->dxt5' };
  }

  // ETC2 RGB8: 147 (UNORM), 148 (SRGB)
  if (c.vkFormat === 147 || c.vkFormat === 148) {
    return {
      width: c.width,
      height: c.height,
      rgba: decodeETC2RGB(levelBytes, c.width, c.height, false),
      hasAlpha: false,
      kind: 'ktx2->etc2-rgb',
    };
  }

  // ETC2 RGB8A1: 149 (UNORM), 150 (SRGB)
  if (c.vkFormat === 149 || c.vkFormat === 150) {
    return {
      width: c.width,
      height: c.height,
      rgba: decodeETC2RGB(levelBytes, c.width, c.height, true),
      hasAlpha: true,
      kind: 'ktx2->etc2-rgb8a1',
    };
  }

  // ETC2 RGBA8: 151 (UNORM), 152 (SRGB)
  if (c.vkFormat === 151 || c.vkFormat === 152) {
    return {
      width: c.width,
      height: c.height,
      rgba: decodeETC2RGBA(levelBytes, c.width, c.height),
      hasAlpha: true,
      kind: 'ktx2->etc2-rgba',
    };
  }

  // 其余格式（如 ASTC）尝试自定义转码器
  if (customKtx2Transcoder) {
    const res = await customKtx2Transcoder(c, levelBytes);
    return {
      width: res.width,
      height: res.height,
      rgba: res.rgba,
      hasAlpha: res.hasAlpha ?? true,
      kind: `ktx2->custom(${c.vkFormat})`,
    };
  }

  return {
    width: c.width,
    height: c.height,
    rgba: null,
    hasAlpha: false,
    kind: `ktx2(unsupported-vkFormat:${c.vkFormat})`,
  };
}
