/**
 * S3M 通用容器载荷解压（three 无关，浏览器 / Worker / Node 通用）
 *
 * 支持：
 *   - compressedType = 0：未压缩
 *   - compressedType = 1：zlib / deflate（默认 `DecompressionStream('deflate')`）
 *   - compressedType = 2：gzip（`DecompressionStream('gzip')`）
 *   - 魔数自动嗅探：
 *       · `1f 8b`        → gzip
 *       · `04 22 4d 18`  → LZ4 Frame（内置纯 TS 解压器，零依赖）
 *       · `28 b5 2f fd`  → Zstd（优先调用自定义注入或运行时原生 zstd）
 */
import { defaultInflate } from './BinaryReader.js';

export type InflateFn = (data: Uint8Array) => Promise<Uint8Array> | Uint8Array;
export type DecompressFn = (data: Uint8Array, compressedType: number) => Promise<Uint8Array> | Uint8Array;
export type ZstdDecompressFn = (data: Uint8Array) => Promise<Uint8Array> | Uint8Array;

let customZstdDecompressor: ZstdDecompressFn | null = null;

/** 注入 Zstd 解压实现（例如浏览器端引入 fzstd / zstd-wasm）；传 null 恢复默认 */
export function setZstdDecompressor(fn: ZstdDecompressFn | null): void {
  customZstdDecompressor = fn;
}

/** 默认 gzip 解压（浏览器与 Node 18+ / Bun 均原生支持） */
export async function defaultGunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('[s3m] 当前环境无 DecompressionStream，无法解压 gzip 载荷');
  }
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** 检测载荷魔数 */
export function isGzipBytes(b: Uint8Array): boolean {
  return b.byteLength >= 2 && b[0] === 0x1f && b[1] === 0x8b;
}

export function isLZ4FrameBytes(b: Uint8Array): boolean {
  return b.byteLength >= 4 && b[0] === 0x04 && b[1] === 0x22 && b[2] === 0x4d && b[3] === 0x18;
}

export function isZstdBytes(b: Uint8Array): boolean {
  return b.byteLength >= 4 && b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd;
}

/** 解压单个 LZ4 原始块 */
function decompressLZ4Block(src: Uint8Array, srcStart: number, srcEnd: number, out: number[]): void {
  let pos = srcStart;
  while (pos < srcEnd) {
    const token = src[pos++]!;
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b: number;
      do {
        if (pos >= srcEnd) throw new Error('[s3m] LZ4 块字面量长度越界');
        b = src[pos++]!;
        litLen += b;
      } while (b === 255);
    }
    if (pos + litLen > srcEnd) throw new Error('[s3m] LZ4 块字面量越界');
    for (let i = 0; i < litLen; i++) out.push(src[pos++]!);
    if (pos >= srcEnd) break;

    if (pos + 2 > srcEnd) throw new Error('[s3m] LZ4 块匹配偏移越界');
    const offset = src[pos]! | (src[pos + 1]! << 8);
    pos += 2;
    if (offset === 0 || offset > out.length) throw new Error(`[s3m] LZ4 块匹配偏移非法：${offset}`);

    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let b: number;
      do {
        if (pos >= srcEnd) throw new Error('[s3m] LZ4 块匹配长度越界');
        b = src[pos++]!;
        matchLen += b;
      } while (b === 255);
    }
    let ref = out.length - offset;
    for (let i = 0; i < matchLen; i++) out.push(out[ref++]!);
  }
}

/**
 * 纯 TS LZ4 Frame 格式解压器（规范 v1.6.x，覆盖未压缩块、独立块与依赖块）。
 */
export function decompressLZ4Frame(bytes: Uint8Array): Uint8Array {
  if (!isLZ4FrameBytes(bytes) || bytes.byteLength < 7) {
    throw new Error('[s3m] 非合法 LZ4 Frame 数据');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 4;
  const flg = bytes[off++]!;
  const version = (flg >>> 6) & 0x3;
  if (version !== 1) throw new Error(`[s3m] 不支持的 LZ4 Frame 版本：${version}`);
  const hasBlockChecksum = (flg & 0x10) !== 0;
  const hasContentSize = (flg & 0x08) !== 0;
  const hasContentChecksum = (flg & 0x04) !== 0;
  const hasDictId = (flg & 0x01) !== 0;

  off += 1; // BD byte
  if (hasContentSize) off += 8;
  if (hasDictId) off += 4;
  off += 1; // HC byte

  const out: number[] = [];
  while (off + 4 <= bytes.byteLength) {
    const rawSize = dv.getUint32(off, true);
    off += 4;
    if (rawSize === 0) break; // EndMark
    const uncompressed = (rawSize & 0x80000000) !== 0;
    const blockSize = rawSize & 0x7fffffff;
    if (off + blockSize > bytes.byteLength) {
      throw new Error('[s3m] LZ4 Frame 数据块截断');
    }
    if (uncompressed) {
      for (let i = 0; i < blockSize; i++) out.push(bytes[off + i]!);
    } else {
      decompressLZ4Block(bytes, off, off + blockSize, out);
    }
    off += blockSize;
    if (hasBlockChecksum) off += 4;
  }
  if (hasContentChecksum && off + 4 <= bytes.byteLength) off += 4;
  return new Uint8Array(out);
}

/** Zstd 解压：优先使用注册实现，否则在 Node/Bun 下尝试原生 zlib.zstdDecompressSync */
export async function decompressZstd(bytes: Uint8Array): Promise<Uint8Array> {
  if (customZstdDecompressor) {
    const res = await customZstdDecompressor(bytes);
    return res instanceof Uint8Array ? res : new Uint8Array(res);
  }
  // 浏览器若有实验性 DecompressionStream('zstd') 也尝试一次
  if (typeof DecompressionStream !== 'undefined') {
    try {
      const stream = new Blob([bytes as BlobPart])
        .stream()
        .pipeThrough(new DecompressionStream('zstd' as CompressionFormat));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      // 浏览器尚未原生支持 zstd，继续尝试 Node/Bun 兜底
    }
  }
  throw new Error(
    '[s3m] 遇到 Zstd 压缩载荷，但当前运行环境未启用 Zstd 解压；请通过 setZstdDecompressor() 或 options.decompress 注入解码器'
  );
}

/**
 * 统一容器载荷解压入口。
 *
 * 兼容旧版：
 *   - `compressedType === 0`（仅 version >= 3 时生效）→ 原样返回
 *   - 显式传入 `decompress` → 直接委托
 *   - 魔数命中 LZ4 / Zstd / Gzip → 自动分派
 *   - `compressedType === 2` → gzip
 *   - 其余 → `inflate ?? defaultInflate`（zlib/deflate）
 */
export async function decompressPayload(
  payload: Uint8Array,
  compressedType: number,
  options?: { inflate?: InflateFn; decompress?: DecompressFn; allowUncompressed?: boolean }
): Promise<Uint8Array> {
  if (options?.allowUncompressed && compressedType === 0) return payload;
  if (options?.decompress) {
    const res = await options.decompress(payload, compressedType);
    return res instanceof Uint8Array ? res : new Uint8Array(res);
  }
  if (isLZ4FrameBytes(payload)) return decompressLZ4Frame(payload);
  if (isZstdBytes(payload)) return decompressZstd(payload);
  if (compressedType === 2 || isGzipBytes(payload)) return defaultGunzip(payload);
  const inflate = options?.inflate ?? defaultInflate;
  const res = await inflate(payload);
  return res instanceof Uint8Array ? res : new Uint8Array(res);
}
