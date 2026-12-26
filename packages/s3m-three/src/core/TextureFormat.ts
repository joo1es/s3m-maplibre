/**
 * S3M 纹理格式判定
 *
 * 纹理头里有两个字段特别容易搞混：
 *   compressType —— 压缩方式。S3M 3.0（v3.00）这个字段直接借用了 PixelFormat 的数值，
 *                   26 / 27 表示 CRN；行标（v3.01）改成了 GL 压缩枚举（33776 DXT1、
 *                   33779 DXT5、38000 WEBP、38001 CRN、38002 KTX2），再加自定义的
 *                   50000（CRN_DXT5）。
 *   pixelFormat  —— 像素 / 块格式。v3.00 下 CRN 纹理这里写的是 13（ABGR，实际无意义）；
 *                   v3.01 下写的是 32856（GL_RGBA8）这类 GL 内部格式，也不是 DXT。
 *
 * 实测（SuperMap Online 公有服务，2026-10）三组组合：
 *   v3.00  ct=26     pf=13     → CRN，数据以 'Hx' 开头
 *   v3.00  ct=14     pf=21     → DXT5 裸块
 *   v3.01  ct=50000  pf=32856  → CRN，数据以 'Hx' 开头
 *
 * 结论：**「是不是 CRN」只能看 compressType**。之前按 pixelFormat 26 / 27 判断，
 * 真实服务里的 CRN 纹理会被当成未知格式整包丢掉（模型变成无贴图的灰模）。
 */

/**
 * S3M 像素 / 块格式枚举（iClient3D S3MPixelFormat）。
 *
 * 原本住在 render/TextureFactory，纹理解码下沉到 core（Worker 复用）后搬到这里；
 * TextureFactory 保留同名 re-export，对外 API 不变。
 */
export const PixelFormat = {
  LUMINANCE_8: 1,
  LUMINANCE_16: 2,
  ALPHA: 3,
  ALPHA_4_LUMINANCE_4: 4,
  LUMINANCE_ALPHA: 5,
  RGB_565: 6,
  BGR565: 7,
  RGB: 10,
  BGR: 11,
  ARGB: 12,
  ABGR: 13,
  BGRA: 14,
  WEBP: 25,
  RGBA: 28,
  DXT1: 17,
  DXT2: 18,
  DXT3: 19,
  DXT4: 20,
  DXT5: 21,
  CRN_DXT5: 26,
  STANDARD_CRN: 27,
  KTX2: 31,
  /** S3M 3.01 行标 GL 像素格式 */
  PF_RGB8: 32849,
  PF_RGBA8: 32856,
  PF_RGB32F: 34837,
  PF_RGBA32F: 34836,
} as const;

/** S3M 3.01（行标）compressType 取值 */
export const TextureCompress = {
  NONE: 0,
  /** 旧版 S3M ETC1 压缩类型标记 */
  ETC1_LEGACY: 22,
  DXT1_RGB: 33776,
  DXT1_RGBA: 33777,
  DXT3: 33778,
  DXT5: 33779,
  PVR: 35843,
  ETC1: 36196,
  ETC2: 37496,
  ASTC_4x4: 37808,
  ASTC_5x4: 37809,
  ASTC_5x5: 37810,
  ASTC_6x5: 37811,
  ASTC_6x6: 37812,
  ASTC_8x5: 37813,
  ASTC_8x6: 37814,
  ASTC_8x8: 37815,
  ASTC_10x5: 37816,
  ASTC_10x6: 37817,
  ASTC_10x8: 37818,
  ASTC_10x10: 37819,
  ASTC_12x10: 37820,
  ASTC_12x12: 37821,
  WEBP: 38000,
  CRN: 38001,
  KTX2: 38002,
  /** 超图自定义扩展 */
  CRN_DXT5: 50000,
} as const;

/** 判定结果：`dxt*` 走块解码，`crn` 先转码成 DXT，`etc1/etc2/pvrtc/astc/ktx2` 走各自解码或直传，`raw` 走逐像素拷贝 */
export type TextureKind =
  | 'dxt1'
  | 'dxt3'
  | 'dxt4'
  | 'dxt5'
  | 'crn'
  | 'webp'
  | 'ktx2'
  | 'etc1'
  | 'etc2'
  | 'pvrtc'
  | 'astc'
  | 'raw'
  | 'unknown';

/** GL 压缩枚举与 TC_* 之外的 CRN 标记（v3.00 借用 PixelFormat 的 26 / 27） */
const CRN_COMPRESS = new Set([26, 27]);

function kindOfPixelFormat(pf: number): TextureKind | null {
  switch (pf) {
    case 17:
      return 'dxt1';
    case 18:
    case 19:
      return 'dxt3';
    case 20:
      return 'dxt4';
    case 21:
      return 'dxt5';
    case 25:
      return 'webp';
    case 31:
      return 'ktx2';
    case 1: // LUMINANCE_8
    case 2: // LUMINANCE_16
    case 3: // ALPHA
    case 4: // ALPHA_4_LUMINANCE_4
    case 5: // LUMINANCE_ALPHA
    case 6: // RGB_565
    case 7: // BGR565
    case 12: // ARGB
    case 13: // ABGR
    case 10: // RGB
    case 11: // BGR
    case 14: // BGRA
    case 28: // RGBA
    case 32849: // PF_RGB8
    case 32856: // PF_RGBA8
    case 34837: // PF_RGB32F
    case 34836: // PF_RGBA32F
      return 'raw';
    default:
      return null;
  }
}

function kindOfCompress(ct: number): TextureKind | null {
  if (ct >= TextureCompress.ASTC_4x4 && ct <= TextureCompress.ASTC_12x12) {
    return 'astc';
  }
  switch (ct) {
    // 实测 iClient3D 数据里 compressType = 14 恒为 DXT5：
    //   · 块内嵌图集   ct=14 pf=21（DXT5），512×512 恰好 0.5 B/px 对应 DXT1、1 B/px 对应 DXT5
    //   · 独立 .texblock 里的图集 ct=14 pf=13，192×128 = 24576 B，正是 1 B/px 的 DXT5
    // 后者 pf=13 会被 kindOfPixelFormat 判成 raw（ABGR 4 B/px）→ 按 1/4 长度读，整图碎掉。
    case 14:
      return 'dxt5';
    case TextureCompress.ETC1_LEGACY:
    case TextureCompress.ETC1:
      return 'etc1';
    case TextureCompress.ETC2:
      return 'etc2';
    case TextureCompress.PVR:
      return 'pvrtc';
    case TextureCompress.DXT1_RGB:
    case TextureCompress.DXT1_RGBA:
      return 'dxt1';
    case TextureCompress.DXT3:
      return 'dxt3';
    case TextureCompress.DXT5:
      return 'dxt5';
    case TextureCompress.WEBP:
      return 'webp';
    case TextureCompress.CRN:
    case TextureCompress.CRN_DXT5:
      return 'crn';
    case TextureCompress.KTX2:
      return 'ktx2';
    default:
      return null;
  }
}

/**
 * 判定一张纹理该走哪条解码路径。
 *
 * 顺序有讲究：先看 compressType（CRN / 行标枚举），再退回 pixelFormat——
 * v3.00 的 CRN 纹理 pixelFormat 是 13，先看 pixelFormat 会误判成 raw。
 */
export function resolveTextureKind(compressType: number, pixelFormat: number): TextureKind {
  if (CRN_COMPRESS.has(compressType)) return 'crn';
  const byCompress = kindOfCompress(compressType);
  if (byCompress) return byCompress;
  return kindOfPixelFormat(pixelFormat) ?? 'unknown';
}

/**
 * DXT 族对应的 pixelFormat，喂给 DXTTextureDecode 选块大小 / alpha 编码。
 *
 * 必须逐格式给回真实值：以前除 dxt1 之外一律给 21，DXT3 就被按 DXT5 的插值 alpha 解了
 * （块大小同为 16 B，所以不会越界，但 alpha 是错的）。
 */
const DXT_PIXEL_FORMAT: Partial<Record<TextureKind, number>> = {
  dxt1: 17,
  dxt3: 19,
  dxt4: 20,
  dxt5: 21,
};

export function dxtPixelFormatOf(kind: TextureKind): number {
  return DXT_PIXEL_FORMAT[kind] ?? 21;
}
