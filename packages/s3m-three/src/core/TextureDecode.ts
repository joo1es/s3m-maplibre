/**
 * S3M 纹理解码（three 无关，主线程 / Worker 共用同一份实现）
 *
 * 职责到「解出像素数据」为止：DXT 族解块成 RGBA8、CRN 先用 crunch wasm 转码回 DXT
 * 再解块、WEBP 交给 createImageBitmap、RGB 系逐像素重排。产出是纯数据
 * （DecodedTextureData），包成 three 对象由渲染层的 TextureFactory 负责——
 * 这样整份文件可以原样搬进 Worker 跑。
 *
 * 该走哪条解码路径由 compressType 判定（见 core/TextureFormat.ts）：
 * v3.00 的 CRN 纹理 pixelFormat 是 13（ABGR）、行标的 CRN 是 32856（GL_RGBA8），
 * 都不是 26 / 27，所以判定只能看 compressType，不能看 pixelFormat。
 */
import DXTTextureDecode from './DXTTextureDecode.js';
import { transcodeCRN } from './CRNDecode.js';
import { decodeETC1, decodeETC2RGB, decodeETC2RGBA } from './ETCTextureDecode.js';
import { decodePVRTC2bpp, decodePVRTC4bpp } from './PVRTCTextureDecode.js';
import { decodeKTX2 } from './KTX2Decode.js';
import { dxtPixelFormatOf, resolveTextureKind, PixelFormat } from './TextureFormat.js';
import { isSaneImageSize } from './imageLimits.js';
import type { S3MTexture } from './types.js';

export type ASTCDecoderFn = (
  data: Uint8Array,
  width: number,
  height: number,
  compressType: number
) => Promise<Uint8Array> | Uint8Array;

let customAstcDecoder: ASTCDecoderFn | null = null;

/** 注入 ASTC 软件解码器（当宿主无 WEBGL_compressed_texture_astc 扩展时回退使用） */
export function setASTCDecoder(fn: ASTCDecoderFn | null): void {
  customAstcDecoder = fn;
}

/** 解码产物：rgba 与 bitmap 二选一，都为 null = 解码失败 / 格式不支持 */
export interface DecodedTextureData {
  /** 实际走的解码路径（'crn->dxt5' / 'dxt1' / 'raw' / 'webp' / 'crn(failed)' / 'unsupported(...)'） */
  kind: string;
  width: number;
  height: number;
  /** RGBA8 像素（已按需翻行） */
  rgba: Uint8Array | null;
  /** WEBP 路径的解码结果（ImageBitmap 可 transfer，主线程直接 new THREE.Texture 包） */
  bitmap: ImageBitmap | null;
  hasAlpha: boolean;
  /**
   * 压缩直传模式（decodeTextureData 的 compressed 选项）：不解码，原样返回 DXT 块，
   * 主线程用 CompressedTexture 硬件解压上传。与 rgba 互斥。
   */
  blocks?: Uint8Array;
  blockFormat?: 'dxt1' | 'dxt5';
  /**
   * 数据自带的 DXT 内联 mip 链（S3M 纹理的 data 常是 level0 + 完整链，`tex.level`
   * 记录层数）。官方 iClient3D 把整条链逐层上传，远处采样高层级平均成纯色。
   * 与 blocks 同时存在；渲染层用它构造多层 CompressedTexture。
   */
  mipmaps?: { data: Uint8Array; width: number; height: number }[];
  /** CRN 转码失败时的原始错误（渲染层负责打 warn） */
  error?: string;
}

export interface DecodeOptions {
  /**
   * 压缩直传：dxt1/dxt5（含 CRN 转码产物）不解码，原样返回 DXT 块。
   * 仅在宿主支持 WEBGL_compressed_texture_s3tc(+srgb) 时开启；
   * flipY 纹理走不了压缩上传（WebGL 对压缩纹理忽略 UNPACK_FLIP_Y），自动回退解码。
   */
  compressed?: boolean;
  /**
   * 允许 `flipY = true` 的纹理也走压缩直传（图集用）。
   *
   * 关键事实：`DXTTextureDecode.DecompressImage` 写像素时**已经做了一次 flipY**
   * （`height - 1 - sy`），`decodeDXT` 随后无条件再翻一次 —— 两次抵消，
   * 所以「解成 RGBA」的结果与 DXT 块本身的顺序**逐字节一致**（与 tex.flipY 无关）。
   * 也就是说压缩上传与 RGBA 上传是同一个方向，着色器不需要任何镜像。
   * 实测佐证：GPU 直传块的采样结果与旧 RGBA 路径同向差异为 0、镜像差异 200+。
   */
  allowCompressedFlipY?: boolean;
  /**
   * 只取 level0（图集专用）：S3M 纹理数据常带内部 mip 链，但图集的层级由
   * `StyleMaterial.s3mAtlasLod` 的**内联金字塔**自己算，GPU mip 会把相邻精灵混进来。
   */
  onlyLevel0?: boolean;
  /**
   * 解码产物长边的像素上限（默认不限制）。
   *
   * 手机上 1024 与 2048 肉眼几乎无差，但显存与上传带宽差 4 倍，所以允许接入方封顶。
   * 只处理 RGBA / WebP 位图产物；**压缩直传（blocks）不缩放**——DXT 块不能重采样，
   * 而且要直传的场合本就是想省显存。图集（flipY / packed / composed）的 UV 已经
   * 重映射到子区域，缩放会整体错位，必须由调用方排除，这里不做判断。
   */
  maxSize?: number;
}

/** 2×2 盒式滤波减半（RGBA8）。奇数边丢弃最后一行/列，保证输出尺寸为 ⌊w/2⌋ × ⌊h/2⌋ */
function halveRgba(
  src: Uint8Array,
  w: number,
  h: number
): { rgba: Uint8Array; width: number; height: number } {
  const nw = Math.max(1, w >> 1);
  const nh = Math.max(1, h >> 1);
  const out = new Uint8Array(nw * nh * 4);
  const row = w * 4;
  for (let y = 0; y < nh; y++) {
    const r0 = y * 2 * row;
    const r1 = y * 2 + 1 < h ? r0 + row : r0;
    let o = y * nw * 4;
    for (let x = 0; x < nw; x++) {
      const x1Off = x * 2 + 1 < w ? 4 : 0;
      const i0 = r0 + x * 8;
      const i1 = r1 + x * 8;
      out[o++] = (src[i0] + src[i0 + x1Off] + src[i1] + src[i1 + x1Off]) >> 2;
      out[o++] = (src[i0 + 1] + src[i0 + x1Off + 1] + src[i1 + 1] + src[i1 + x1Off + 1]) >> 2;
      out[o++] = (src[i0 + 2] + src[i0 + x1Off + 2] + src[i1 + 2] + src[i1 + x1Off + 2]) >> 2;
      out[o++] = (src[i0 + 3] + src[i0 + x1Off + 3] + src[i1 + 3] + src[i1 + x1Off + 3]) >> 2;
    }
  }
  return { rgba: out, width: nw, height: nh };
}

/**
 * 按 `maxSize` 把产物缩到长边不超过上限（逐次 2× 减半，不引入任意比例插值）。
 * 未配置或没超限时原样返回**同一个对象**，调用方不会多一次拷贝。
 */
async function applyMaxSize(
  data: DecodedTextureData,
  maxSize: number | undefined
): Promise<DecodedTextureData> {
  if (!maxSize || !Number.isFinite(maxSize) || maxSize < 1) return data;
  const longest = Math.max(data.width, data.height);
  if (longest <= maxSize) return data;

  // 压缩块不能重采样；真要省显存就在调用侧关掉压缩直传
  if (data.blocks) return data;

  if (data.bitmap) {
    const scale = maxSize / longest;
    const w = Math.max(1, Math.round(data.width * scale));
    const h = Math.max(1, Math.round(data.height * scale));
    try {
      const resized = await createImageBitmap(data.bitmap, {
        resizeWidth: w,
        resizeHeight: h,
        resizeQuality: 'high',
      });
      (data.bitmap as ImageBitmap & { close?: () => void }).close?.();
      return { ...data, width: w, height: h, bitmap: resized };
    } catch {
      // 缩放失败也必须关掉旧 bitmap：ImageBitmap 不受 GC 管（解码后的像素在
      // 浏览器进程里），漏一个就是几十 MB 一直占着。缩放失败就原样返回，
      // 调用方照旧能用（只是没缩到目标尺寸）。
      (data.bitmap as ImageBitmap & { close?: () => void }).close?.();
      return { ...data, bitmap: null };
    }
  }

  let rgba = data.rgba;
  if (!rgba) return data;
  let w = data.width;
  let h = data.height;
  // 细长图（4096×1 这类）一侧只有 1 像素：要求两边都 ≥ 2 会让循环立刻退出，
  // 长边远超 maxSize 也原样返回 —— 显存照样爆。只要有一边 ≥ 2 就继续减半
  // （halveRgba 对 1 像素的那一侧保持 1，不会出 0）。
  while (Math.max(w, h) > maxSize && (w >= 2 || h >= 2)) {
    const next = halveRgba(rgba, w, h);
    rgba = next.rgba;
    w = next.width;
    h = next.height;
  }
  return { ...data, width: w, height: h, rgba };
}

/** 行序翻转（原地）。S3MBLOCK 图集按 GL 方向存储（v=0 在最后一行），解码后要翻一次行 */
function flipRows(rgba: Uint8Array, width: number, height: number): void {
  const row = width * 4;
  const tmp = new Uint8Array(row);
  for (let y = 0; y < height >> 1; y++) {
    const a = y * row;
    const b = (height - 1 - y) * row;
    tmp.set(rgba.subarray(a, a + row));
    rgba.copyWithin(a, b, b + row);
    rgba.set(tmp, b);
  }
}

/** 该像素格式自带 alpha 通道（DXT1 的 1bit alpha 不算，历史上没开过 alphaTest） */
function hasAlphaChannel(pixelFormat: number): boolean {
  return (
    pixelFormat === PixelFormat.DXT3 ||
    pixelFormat === PixelFormat.DXT4 ||
    pixelFormat === PixelFormat.DXT5 ||
    pixelFormat === PixelFormat.ALPHA ||
    pixelFormat === PixelFormat.ALPHA_4_LUMINANCE_4 ||
    pixelFormat === PixelFormat.LUMINANCE_ALPHA ||
    pixelFormat === PixelFormat.ARGB ||
    pixelFormat === PixelFormat.ABGR ||
    pixelFormat === PixelFormat.BGRA ||
    pixelFormat === PixelFormat.RGBA ||
    pixelFormat === PixelFormat.PF_RGBA8 ||
    pixelFormat === PixelFormat.PF_RGBA32F
  );
}

/** 解 DXT 到 RGBA8。DXT5 是 1 字节/像素，DXT1 是 0.5 字节/像素。 */
/** DXT 解码只需要尺寸 / 格式 / 字节，CRN 转码出来的结果也走这条路 */
function decodeDXT(tex: Pick<S3MTexture, 'width' | 'height' | 'pixelFormat' | 'data' | 'flipY'>): {
  rgba: Uint8Array;
  hasAlpha: boolean;
} {
  const { width, height, pixelFormat, data } = tex;
  const out = new Uint8Array(width * height * 4);
  DXTTextureDecode.decode(out, width, height, data, pixelFormat);
  // DXTTextureDecode 写像素时内置了一次行翻转（输出相对 DXT 块序上下颠倒），
  // 而压缩直传上传的是原始块序；RGBA 回退必须再翻回来，两条路才会同向。
  // 经典 .s3mb（flipY=false）漏这一步时，TextureCoordMatrix 子图集会取错图集行：
  // 草地采到 alpha=0 被镂空成棋盘、立面贴图上下颠倒。flipY=true 图集原来就走这里。
  flipRows(out, width, height);
  return { rgba: out, hasAlpha: hasAlphaChannel(pixelFormat) };
}

function rawRGBA(tex: S3MTexture): { rgba: Uint8Array; hasAlpha: boolean } {
  const { width, height, pixelFormat, data } = tex;
  const hasAlpha = hasAlphaChannel(pixelFormat);
  const pxCount = width * height;
  // 快路径：RGBA 直排 + 不翻行 + 长度精确 —— 整块 memcpy 副本（不钉住源瓦片大 buffer）。
  if (
    (pixelFormat === PixelFormat.RGBA || pixelFormat === PixelFormat.PF_RGBA8) &&
    !tex.flipY &&
    data.length === pxCount * 4
  ) {
    return { rgba: new Uint8Array(data), hasAlpha };
  }
  const out = new Uint8Array(pxCount * 4);

  if (pixelFormat === PixelFormat.LUMINANCE_8) {
    for (let i = 0; i < pxCount; i++) {
      const v = data[i] ?? 0;
      const d = i * 4;
      out[d] = v; out[d + 1] = v; out[d + 2] = v; out[d + 3] = 255;
    }
    if (tex.flipY) flipRows(out, width, height);
    return { rgba: out, hasAlpha: false };
  }
  if (pixelFormat === PixelFormat.LUMINANCE_16) {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let i = 0; i < pxCount; i++) {
      const v = i * 2 + 2 <= data.byteLength ? dv.getUint16(i * 2, true) >>> 8 : 0;
      const d = i * 4;
      out[d] = v; out[d + 1] = v; out[d + 2] = v; out[d + 3] = 255;
    }
    if (tex.flipY) flipRows(out, width, height);
    return { rgba: out, hasAlpha: false };
  }
  if (pixelFormat === PixelFormat.ALPHA) {
    for (let i = 0; i < pxCount; i++) {
      const d = i * 4;
      out[d] = 255; out[d + 1] = 255; out[d + 2] = 255; out[d + 3] = data[i] ?? 255;
    }
    if (tex.flipY) flipRows(out, width, height);
    return { rgba: out, hasAlpha: true };
  }
  if (pixelFormat === PixelFormat.ALPHA_4_LUMINANCE_4) {
    for (let i = 0; i < pxCount; i++) {
      const b = data[i] ?? 0;
      const l = (b & 0x0f) * 17;
      const a = (b >>> 4) * 17;
      const d = i * 4;
      out[d] = l; out[d + 1] = l; out[d + 2] = l; out[d + 3] = a;
    }
    if (tex.flipY) flipRows(out, width, height);
    return { rgba: out, hasAlpha: true };
  }
  if (pixelFormat === PixelFormat.LUMINANCE_ALPHA) {
    for (let i = 0; i < pxCount; i++) {
      const l = data[i * 2] ?? 0;
      const a = data[i * 2 + 1] ?? 255;
      const d = i * 4;
      out[d] = l; out[d + 1] = l; out[d + 2] = l; out[d + 3] = a;
    }
    if (tex.flipY) flipRows(out, width, height);
    return { rgba: out, hasAlpha: true };
  }
  if (pixelFormat === PixelFormat.RGB_565 || pixelFormat === PixelFormat.BGR565) {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const bgr = pixelFormat === PixelFormat.BGR565;
    for (let i = 0; i < pxCount; i++) {
      const v = i * 2 + 2 <= data.byteLength ? dv.getUint16(i * 2, true) : 0;
      const c0 = ((v >>> 11) & 0x1f);
      const g6 = ((v >>> 5) & 0x3f);
      const c2 = (v & 0x1f);
      const r8 = (c0 << 3) | (c0 >>> 2);
      const g8 = (g6 << 2) | (g6 >>> 4);
      const b8 = (c2 << 3) | (c2 >>> 2);
      const d = i * 4;
      out[d] = bgr ? b8 : r8;
      out[d + 1] = g8;
      out[d + 2] = bgr ? r8 : b8;
      out[d + 3] = 255;
    }
    if (tex.flipY) flipRows(out, width, height);
    return { rgba: out, hasAlpha: false };
  }
  if (pixelFormat === PixelFormat.PF_RGB32F || pixelFormat === PixelFormat.PF_RGBA32F) {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const comps = pixelFormat === PixelFormat.PF_RGBA32F ? 4 : 3;
    const toU8 = (f: number) => (f <= 0 ? 0 : f >= 1 ? 255 : Math.round(f * 255));
    for (let i = 0; i < pxCount; i++) {
      const base = i * comps * 4;
      const d = i * 4;
      out[d] = base + 4 <= data.byteLength ? toU8(dv.getFloat32(base, true)) : 0;
      out[d + 1] = base + 8 <= data.byteLength ? toU8(dv.getFloat32(base + 4, true)) : 0;
      out[d + 2] = base + 12 <= data.byteLength ? toU8(dv.getFloat32(base + 8, true)) : 0;
      out[d + 3] = comps === 4 && base + 16 <= data.byteLength ? toU8(dv.getFloat32(base + 12, true)) : 255;
    }
    if (tex.flipY) flipRows(out, width, height);
    return { rgba: out, hasAlpha: comps === 4 };
  }

  // RGBA / BGRA / ARGB / ABGR 都是 4 字节，前两个是「尾字节是 alpha」，后两个是「首字节是 alpha」
  // ABGR 同时满足「alpha 在首字节」与「R/B 反序」：只按 alphaFirst 处理会把
  // B 当成 R 写出去（整张图红蓝互换）。
  const swapRB =
    pixelFormat === PixelFormat.BGR || pixelFormat === PixelFormat.BGRA || pixelFormat === PixelFormat.ABGR;
  const alphaFirst = pixelFormat === PixelFormat.ARGB || pixelFormat === PixelFormat.ABGR;
  const src = hasAlpha ? 4 : 3;
  for (let i = 0, s = 0, d = 0; i < pxCount; i++, s += src, d += 4) {
    const p = alphaFirst ? s + 1 : s;
    out[d] = swapRB ? data[p + 2] : data[p];
    out[d + 1] = data[p + 1];
    out[d + 2] = swapRB ? data[p] : data[p + 2];
    out[d + 3] = hasAlpha ? data[alphaFirst ? s : s + 3] : 255;
  }
  if (tex.flipY) flipRows(out, width, height);
  return { rgba: out, hasAlpha };
}

/**
 * DXT 块数据的期望字节数：4×4 对齐块 × 每块字节（DXT1=8，DXT5=16）。
 * S3M 纹理宽高不总是 4 的倍数，驱动按声明尺寸算期望大小——对不上就是
 * GL_INVALID_VALUE: glCompressedTexSubImage2D: The <imageSize> does not match。
 * 压缩直传前必须用这个函数把关，不匹配就回退 RGBA 解码。
 */
export function expectedDxtByteLength(width: number, height: number, format: 'dxt1' | 'dxt5'): number {
  const bw = (width + 3) >> 2;
  const bh = (height + 3) >> 2;
  return bw * bh * (format === 'dxt1' ? 8 : 16);
}

/**
 * 切 DXT 内联 mip 链：`data` = level0 + 逐层减半直到 1×1，每层 ceil(w/4)*ceil(h/4)*blockBytes。
 * 切不出与总字节数严丝合缝的链（不是链 / 格式对不上）返回 null，调用方回退。
 */
export function sliceDxtMipChain(
  data: Uint8Array,
  width: number,
  height: number,
  blockBytes: number
): { data: Uint8Array; width: number; height: number }[] | null {
  // 负数 / 0 / NaN 的宽高会让字节数算出 0 或负值，链路要么死循环要么产出
  // 非法级别 —— 直接判「不是合法 mip 链」
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const levels: { data: Uint8Array; width: number; height: number }[] = [];
  let w = width;
  let h = height;
  let off = 0;
  for (;;) {
    const bytes = Math.ceil(w / 4) * Math.ceil(h / 4) * blockBytes;
    if (off + bytes > data.byteLength) return null;
    levels.push({ data: data.subarray(off, off + bytes), width: w, height: h });
    off += bytes;
    if (w === 1 && h === 1) break;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
  if (off !== data.byteLength) return null;
  return levels;
}

/**
 * 这张纹理在主线程上是否「零解码/一次 memcpy 就能出结果」。
 *
 * 两条快速路径（均避免无意义的 Worker structured clone 整块内存拷贝与队列往返）：
 *   1. RGBA8 直排 + 不翻行 + 长度精确 + 无需缩图（CBD 占纹理字节 99.9%）；
 *   2. S3TC 压缩直传（DXT1 / DXT5）：仅需 O(1) 字节长度校验或 `sliceDxtMipChain` 视图切片，
 *      不做像素解压，主线程耗时 < 0.01ms，却能省去 4~5 MB/张的跨线程拷贝。
 */
export function textureDecodeIsTrivial(
  tex: S3MTexture,
  options: { maxSize?: number; compressed?: boolean; allowCompressedFlipY?: boolean; onlyLevel0?: boolean } = {}
): boolean {
  if (!tex || !tex.width || !tex.height) return false;
  const data = tex.data;
  if (!data || data.byteLength === 0) return false;
  if (!isSaneImageSize(tex.width, tex.height)) return false;

  const kind = resolveTextureKind(tex.compressType ?? 0, tex.pixelFormat);

  // 路径 1：压缩直传 DXT1 / DXT5（零 CPU 解压，仅视图切片）
  if (
    options.compressed === true &&
    (kind === 'dxt1' || kind === 'dxt5') &&
    (!tex.flipY || options.allowCompressedFlipY === true)
  ) {
    if (data.byteLength === expectedDxtByteLength(tex.width, tex.height, kind)) return true;
    const chain = sliceDxtMipChain(data, tex.width, tex.height, kind === 'dxt1' ? 8 : 16);
    if (chain && chain.length > 1) return true;
    return false;
  }

  // 路径 2：RGBA8 直排（一次 memcpy 即可）
  if (tex.pixelFormat !== PixelFormat.RGBA) return false;
  if (tex.flipY) return false;
  if (kind !== 'raw') return false;
  if (data.length !== tex.width * tex.height * 4) return false;
  const maxSize = options.maxSize;
  if (typeof maxSize === 'number' && Number.isFinite(maxSize) && maxSize > 0) {
    if (Math.max(tex.width, tex.height) > maxSize) return false;
  }
  return true;
}

/** 主线程 / Worker 共用的解码入口。不抛错：失败与不支持都体现在返回值里 */
export async function decodeTextureData(
  tex: S3MTexture,
  options: DecodeOptions = {}
): Promise<DecodedTextureData> {
  // 尺寸收口放在这一层：raw 里各分支（DXT / CRN / raw / WebP）有多个 return，
  // 统一在外层套一次就不会漏掉任何一条路径。
  const data = await decodeTextureDataRaw(tex, options);
  return applyMaxSize(data, options.maxSize);
}

/** 各解码分支的原样产物（尺寸未收口），由上面的导出函数包一层 */
async function decodeTextureDataRaw(
  tex: S3MTexture,
  options: DecodeOptions = {}
): Promise<DecodedTextureData> {
  const empty: DecodedTextureData = {
    kind: 'unsupported(0/0)',
    width: 0,
    height: 0,
    rgba: null,
    bitmap: null,
    hasAlpha: false,
  };
  if (!tex || !tex.width || !tex.height) return empty;
  // 宽高来自 s3mb 的 u32 直读。异常时 new Uint8Array(w*h*4) 会抛
  // RangeError，错误信息和真 OOM 一样，排查方向会被带偏。
  if (!isSaneImageSize(tex.width, tex.height)) {
    return { ...empty, kind: 'unsupported(oversize)' };
  }
  // data 也要判空：下面的 `compressible(tex.data, …)` 直接读 `.byteLength`，
  // `new Blob([tex.data])` / `decodeDXT({...tex})` 也都假定它存在。
  // 解析层允许「这条记录只有头没有数据」（丢弃尺寸异常那条时会走到），
  // 少了这道守卫就是一句 TypeError 把整块瓦片带崩。
  if (!tex.data || tex.data.byteLength === 0) {
    return { ...empty, kind: 'empty-data', width: tex.width, height: tex.height };
  }

  const kind = resolveTextureKind(tex.compressType ?? 0, tex.pixelFormat);

  // 压缩直传的公共前提：不是 GL 翻行图集（压缩上传无法 flipY）。
  // 例外：`allowCompressedFlipY` —— 图集解码时的 flip 与解码器内置的 flip 互相抵消，
  // 块序就是最终方向（见 DecodeOptions 注释），可以直接上传。
  const canCompress = options.compressed === true && (!tex.flipY || options.allowCompressedFlipY === true);

  /** 块数据字节数与 4×4 对齐公式一致才允许直传，否则回退解码 */
  const compressible = (data: Uint8Array, w: number, h: number, format: 'dxt1' | 'dxt5'): boolean =>
    data.byteLength === expectedDxtByteLength(w, h, format);


  const compressedResult = (
    resKind: string,
    width: number,
    height: number,
    blockFormat: 'dxt1' | 'dxt5',
    blocks: Uint8Array,
    mipmaps?: { data: Uint8Array; width: number; height: number }[]
  ): DecodedTextureData => ({
    kind: resKind,
    width,
    height,
    rgba: null,
    bitmap: null,
    hasAlpha: blockFormat === 'dxt5',
    blocks,
    blockFormat,
    ...(mipmaps ? { mipmaps } : {}),
  });

  if (kind === 'crn') {
    try {
      const crn = await transcodeCRN(tex.data, { width: tex.width, height: tex.height });
      const pf =
        crn.dxtFormat === 1
          ? PixelFormat.DXT1
          : crn.dxtFormat === 3
            ? PixelFormat.DXT3
            : PixelFormat.DXT5;
      if (crn.dxtFormat !== 3) {
        const fmt = crn.dxtFormat === 1 ? 'dxt1' : 'dxt5';
        if (canCompress && compressible(crn.data, crn.width, crn.height, fmt)) {
          // CRN→DXT 的转码免不了（wasm），但后续的 DXT→RGBA 解块省掉，块数据直传 GPU
          return compressedResult(`crn->dxt${crn.dxtFormat}(c)`, crn.width, crn.height, fmt, crn.data);
        }
      }
      const decoded = decodeDXT({
        width: crn.width,
        height: crn.height,
        pixelFormat: pf,
        data: crn.data,
        // ★ 必须与 DXT 分支同口径翻行：CRN 转码回来的仍是底朝上行序，漏翻会导致图集精灵上下镜像
        flipY: tex.flipY,
      });
      return {
        kind: `crn->dxt${crn.dxtFormat}`,
        width: crn.width,
        height: crn.height,
        rgba: decoded.rgba,
        bitmap: null,
        hasAlpha: decoded.hasAlpha,
      };
    } catch (e) {
      // 一张纹理坏了不该带崩整个瓦片，如实上报并降级成无贴图
      return { ...empty, kind: 'crn(failed)', width: tex.width, height: tex.height, error: String((e as Error | null)?.message ?? e) };
    }
  }

  if (kind === 'dxt1' || kind === 'dxt3' || kind === 'dxt4' || kind === 'dxt5') {
    const pf = dxtPixelFormatOf(kind);
    // dxt3/dxt4 少见，不进直传白名单；块长与 4×4 对齐公式不符的也回退解码
    if (canCompress && (kind === 'dxt1' || kind === 'dxt5')) {
      if (compressible(tex.data, tex.width, tex.height, kind)) {
        return compressedResult(`${kind}(c)`, tex.width, tex.height, kind, tex.data);
      }
      // 带内联 mip 链：整条切出来逐层上传（官方同款）。切不齐（字节不吻合）再回退解码
      const chain = sliceDxtMipChain(tex.data, tex.width, tex.height, kind === 'dxt1' ? 8 : 16);
      if (chain && chain.length > 1) {
        // 图集只要 level0：层级由内联金字塔自己算，GPU mip 会串相邻精灵
        return options.onlyLevel0
          ? compressedResult(`${kind}(chain->0)`, tex.width, tex.height, kind, chain[0].data)
          : compressedResult(`${kind}(chain)`, tex.width, tex.height, kind, tex.data, chain);
      }
    }
    const decoded = decodeDXT({ ...tex, pixelFormat: pf });
    return { kind, width: tex.width, height: tex.height, rgba: decoded.rgba, bitmap: null, hasAlpha: decoded.hasAlpha };
  }

  if (kind === 'webp') {
    try {
      const blob = new Blob([tex.data as BlobPart], { type: 'image/webp' });
      // flipY 必须在这里翻：DXT / raw 两条分支都按 `tex.flipY` 翻行，
      // 只有 WebP 一直原样交上去 —— 同一份数据换个压缩方式就上下镜像。
      const bitmap = await createImageBitmap(blob, {
        imageOrientation: tex.flipY ? 'flipY' : 'none',
      });
      return { kind, width: bitmap.width, height: bitmap.height, rgba: null, bitmap, hasAlpha: true };
    } catch (e) {
      // 一张坏掉的 webp 不该带崩整块瓦片（跟 crn 分支同样处理）
      return {
        ...empty,
        kind: 'webp(failed)',
        width: tex.width,
        height: tex.height,
        error: String((e as Error | null)?.message ?? e),
      };
    }
  }

  if (kind === 'etc1') {
    const rgba = decodeETC1(tex.data, tex.width, tex.height);
    if (tex.flipY) flipRows(rgba, tex.width, tex.height);
    return { kind: 'etc1', width: tex.width, height: tex.height, rgba, bitmap: null, hasAlpha: false };
  }

  if (kind === 'etc2') {
    const bw = (tex.width + 3) >> 2;
    const bh = (tex.height + 3) >> 2;
    const isRgba =
      tex.data.byteLength >= bw * bh * 16 && (hasAlphaChannel(tex.pixelFormat) || tex.pixelFormat === 0);
    const rgba = isRgba
      ? decodeETC2RGBA(tex.data, tex.width, tex.height)
      : decodeETC2RGB(tex.data, tex.width, tex.height, false);
    if (tex.flipY) flipRows(rgba, tex.width, tex.height);
    return { kind: 'etc2', width: tex.width, height: tex.height, rgba, bitmap: null, hasAlpha: isRgba };
  }

  if (kind === 'pvrtc') {
    const expected4bpp = Math.max(2, tex.width >> 2) * Math.max(2, tex.height >> 2) * 8;
    const rgba =
      tex.data.byteLength >= expected4bpp
        ? decodePVRTC4bpp(tex.data, tex.width, tex.height)
        : decodePVRTC2bpp(tex.data, tex.width, tex.height);
    if (tex.flipY) flipRows(rgba, tex.width, tex.height);
    return { kind: 'pvrtc', width: tex.width, height: tex.height, rgba, bitmap: null, hasAlpha: hasAlphaChannel(tex.pixelFormat) };
  }

  if (kind === 'astc') {
    if (customAstcDecoder) {
      try {
        const rgba = await customAstcDecoder(tex.data, tex.width, tex.height, tex.compressType);
        if (tex.flipY) flipRows(rgba, tex.width, tex.height);
        return { kind: 'astc', width: tex.width, height: tex.height, rgba, bitmap: null, hasAlpha: true };
      } catch (e) {
        return { ...empty, kind: 'astc(failed)', width: tex.width, height: tex.height, error: String((e as Error | null)?.message ?? e) };
      }
    }
    return { ...empty, kind: `unsupported(astc:${tex.compressType}/${tex.pixelFormat})` };
  }

  if (kind === 'ktx2') {
    try {
      const res = await decodeKTX2(tex.data);
      if (res.rgba && tex.flipY) flipRows(res.rgba, res.width, res.height);
      return {
        kind: res.kind,
        width: res.width,
        height: res.height,
        rgba: res.rgba,
        bitmap: null,
        hasAlpha: res.hasAlpha,
        ...(res.error ? { error: res.error } : {}),
      };
    } catch (e) {
      return { ...empty, kind: 'ktx2(failed)', width: tex.width, height: tex.height, error: String((e as Error | null)?.message ?? e) };
    }
  }

  if (kind === 'raw') {
    const decoded = rawRGBA(tex);
    return { kind, width: tex.width, height: tex.height, rgba: decoded.rgba, bitmap: null, hasAlpha: decoded.hasAlpha };
  }

  return { ...empty, kind: `unsupported(${tex.compressType}/${tex.pixelFormat})` };
}
