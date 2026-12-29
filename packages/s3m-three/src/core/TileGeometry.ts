/**
 * S3M 解析结果 → 纯数据几何组装（three 无关，主线程 / Worker 共用）
 *
 * 从 GeometryBuilder 拆出来的 CPU 密集段：顶点流解交错、法线计算、
 * 同材质合批合并（含 geode 矩阵变换）。产出是「PrimitiveData 列表」——
 * 每个 primitive 就是一份能直接包成 BufferGeometry 的 attribute 字典 + 索引，
 * three 对象（Mesh / 材质 / InstancedMesh）仍由渲染层的 GeometryBuilder 包装。
 *
 * 语义必须与原实现逐位一致（下游拾取 / 单体化 / 图集都依赖）：
 *   - attribute 省缺补默认：aColor 补白、aBatchId 补 -1、无 index 走 drawRange；
 *   - 点云骨架（无索引包）补一个 primitiveType=1 的伪包；
 *   - 合批只在 primitiveType=4 且 batching 开启时做，棱线包与实例化网格单独摆放；
 *   - 合并时矩阵变换用列主序 mat4（S3M 与 three elements 布局一致），
 *     法线用上 3x3 的逆转置并归一化。
 */
import type {
  AttrDType,
  GeoPackageEntry,
  IndexPackage,
  ParsedTile,
  VertexAttribute,
} from './types.js';
import { applyCustomAttributeSemantics, decodePointClassificationRgba8 } from './CustomAttributes.js';
import { bakeMercatorOffsets, type TileAnchorLike, type TileCenterLike } from './BakeMercator.js';
import { isIdentity4 } from './BinaryReader.js';

/**
 * S3M 规范里 `DrawPrimitiveType` 的两个特殊值（原住 GeometryBuilder，随组装层
 * 下沉到 core —— 渲染层从这里 re-export，对外 API 不变）：
 *   13 = 数据自带的「棱线包」—— 索引是线段对，不是三角形（把 13 当三角形画，
 *        每条棱线都会被连成一根几十上百米的尖刺）；
 *   1  = 点云包。索引是点序号，画成三角面就是满屏彩色尖刺。
 */
export const LINE_PRIMITIVE = 13;
export const POINT_PRIMITIVE = 1;

/* ------------------------------------------------------------------ 顶点流工具 */

function bytesPerElement(dtype: AttrDType): number {
  return dtype === 'u8' ? 1 : dtype === 'u16' ? 2 : dtype === 'f64' ? 8 : 4;
}

/** 解交错后的属性流：数组 + 分量数 + 是否归一化（对应 THREE.BufferAttribute 三参） */
export interface PlainAttribute {
  array: Float32Array | Int8Array | Uint8Array | Int16Array | Uint16Array | Uint32Array;
  components: number;
  normalized: boolean;
}

const TYPED_ARRAY = {
  u8: Uint8Array,
  u16: Uint16Array,
  u32: Uint32Array,
  f32: Float32Array,
  // 双精度源数据落到这里就是降精度：WebGL 没有 f64 顶点属性，留着 8 字节步长
  // 只为把源数据正确解出来，最终上传出去的一定是 f32。
  f64: Float32Array,
} as const;

/** u8 → [0, 1] 查找表：避免热路径每通道做浮点除法 */
const U8_TO_F32 = new Float32Array(256);
for (let i = 0; i < 256; i++) U8_TO_F32[i] = i / 255;

/** 复用累加缓冲：compressAttributes 计算 Int16 归一化法线时避免分配长命 Float32Array */
const NORM_SCRATCH_MAX_KEEP = 65536 * 3;
let _normAccumScratch = new Float32Array(0);

/** @internal 单测探针：观测模块级法线累加 scratch 当前驻留长度 */
export function _getNormAccumScratchLength(): number {
  return _normAccumScratch.length;
}

/** 根据源属性数据类型返回归一化缩放系数，确保非 Float32 归一化法线（如 u8/i8/i16）在合批/量化前不失真 */
function normalScaleOf(attr: PlainAttribute): number {
  const arr = attr.array;
  if (arr instanceof Float32Array) return 1;
  if (arr instanceof Int16Array) return 1 / 32767;
  if (arr instanceof Int8Array) return 1 / 127;
  if (arr instanceof Uint8Array) return attr.normalized ? 1 / 255 : 1;
  if (arr instanceof Uint16Array) return attr.normalized ? 1 / 65535 : 1;
  return 1;
}

function quantizeNormalI16(v: number): number {
  const clamped = v > 1 ? 1 : v < -1 ? -1 : v;
  const scaled = clamped * 32767;
  return scaled >= 0 ? (scaled + 0.5) | 0 : (scaled - 0.5) | 0;
}

function encodeNormalsToI16(src: PlainAttribute, vertexCount: number): Int16Array {
  const arr = src.array;
  const scale = normalScaleOf(src);
  const len = Math.min(arr.length, vertexCount * 3);
  const out = new Int16Array(vertexCount * 3);
  for (let i = 0; i < len; i++) {
    const v = arr[i]! * scale;
    const clamped = v > 1 ? 1 : v < -1 ? -1 : v;
    const scaled = clamped * 32767;
    out[i] = scaled >= 0 ? (scaled + 0.5) | 0 : (scaled - 0.5) | 0;
  }
  return out;
}

function plainF32(src: number | Float32Array, components: number): PlainAttribute {
  return { array: typeof src === 'number' ? new Float32Array(src) : src, components, normalized: false };
}

/** 非交错整段铺开 / 交错逐元素抽取（原 toBufferAttribute 的数据部分） */
export function deinterleave(attr: VertexAttribute): PlainAttribute {
  const { data, stride, offsetInBytes, dtype = 'f32' } = attr;
  const components = attr.components ?? (attr as unknown as { comp?: number }).comp ?? 3;
  const bpe = bytesPerElement(dtype);
  const itemBytes = components * bpe;
  const actualStride = stride ?? itemBytes;
  const actualOffset = offsetInBytes ?? 0;
  const normalized = dtype === 'u8';
  const Ctor = TYPED_ARRAY[dtype] ?? Float32Array;

  // 直通分支要求「源字节的内存布局恰好等于输出数组」：f64 不满足（输出是 f32），
  // 走直通等于把 8 字节的浮点当成两个 4 字节读，整段数据错位。
  if (actualStride === itemBytes && actualOffset === 0 && dtype !== 'f64') {
    return { array: new Ctor(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)), components, normalized };
  }

  const count =
    data.byteLength >= actualOffset + itemBytes
      ? Math.floor((data.byteLength - actualOffset - itemBytes) / actualStride) + 1
      : 0;
  const out = new Ctor(count * components);
  if (count === 0) return { array: out, components, normalized };

  // 快路径 1：u8 直接按字节下标读取（无需 DataView，天然 1 字节对齐）
  if (dtype === 'u8') {
    const dst = out as Uint8Array;
    if (components === 4) {
      for (let i = 0, s = actualOffset, d = 0; i < count; i++, s += actualStride, d += 4) {
        dst[d] = data[s]!;
        dst[d + 1] = data[s + 1]!;
        dst[d + 2] = data[s + 2]!;
        dst[d + 3] = data[s + 3]!;
      }
      return { array: dst, components, normalized };
    }
    if (components === 3) {
      for (let i = 0, s = actualOffset, d = 0; i < count; i++, s += actualStride, d += 3) {
        dst[d] = data[s]!;
        dst[d + 1] = data[s + 1]!;
        dst[d + 2] = data[s + 2]!;
      }
      return { array: dst, components, normalized };
    }
    if (components === 2) {
      for (let i = 0, s = actualOffset, d = 0; i < count; i++, s += actualStride, d += 2) {
        dst[d] = data[s]!;
        dst[d + 1] = data[s + 1]!;
      }
      return { array: dst, components, normalized };
    }
    if (components === 1) {
      for (let i = 0, s = actualOffset; i < count; i++, s += actualStride) dst[i] = data[s]!;
      return { array: dst, components, normalized };
    }
    for (let i = 0, s = actualOffset, d = 0; i < count; i++, s += actualStride, d += components) {
      for (let c = 0; c < components; c++) dst[d + c] = data[s + c]!;
    }
    return { array: dst, components, normalized };
  }

  const absOffset = data.byteOffset + actualOffset;

  // 快路径 2：4 字节对齐的 f32 直读 Float32Array 视图（跳过 DataView 与内层 dtype 分支）
  if (dtype === 'f32' && (absOffset & 3) === 0 && (actualStride & 3) === 0) {
    const step = actualStride >> 2;
    const src = new Float32Array(data.buffer, absOffset, (count - 1) * step + components);
    const dst = out as Float32Array;
    if (components === 3) {
      for (let i = 0, s = 0, d = 0; i < count; i++, s += step, d += 3) {
        dst[d] = src[s]!;
        dst[d + 1] = src[s + 1]!;
        dst[d + 2] = src[s + 2]!;
      }
      return { array: dst, components, normalized };
    }
    if (components === 2) {
      for (let i = 0, s = 0, d = 0; i < count; i++, s += step, d += 2) {
        dst[d] = src[s]!;
        dst[d + 1] = src[s + 1]!;
      }
      return { array: dst, components, normalized };
    }
    if (components === 4) {
      for (let i = 0, s = 0, d = 0; i < count; i++, s += step, d += 4) {
        dst[d] = src[s]!;
        dst[d + 1] = src[s + 1]!;
        dst[d + 2] = src[s + 2]!;
        dst[d + 3] = src[s + 3]!;
      }
      return { array: dst, components, normalized };
    }
    if (components === 1) {
      for (let i = 0, s = 0; i < count; i++, s += step) dst[i] = src[s]!;
      return { array: dst, components, normalized };
    }
    for (let i = 0, s = 0, d = 0; i < count; i++, s += step, d += components) {
      for (let c = 0; c < components; c++) dst[d + c] = src[s + c]!;
    }
    return { array: dst, components, normalized };
  }

  // 快路径 3：2 字节对齐的 u16
  if (dtype === 'u16' && (absOffset & 1) === 0 && (actualStride & 1) === 0) {
    const step = actualStride >> 1;
    const src = new Uint16Array(data.buffer, absOffset, (count - 1) * step + components);
    const dst = out as Uint16Array;
    for (let i = 0, s = 0, d = 0; i < count; i++, s += step, d += components) {
      for (let c = 0; c < components; c++) dst[d + c] = src[s + c]!;
    }
    return { array: dst, components, normalized };
  }

  // 快路径 4：4 字节对齐的 u32
  if (dtype === 'u32' && (absOffset & 3) === 0 && (actualStride & 3) === 0) {
    const step = actualStride >> 2;
    const src = new Uint32Array(data.buffer, absOffset, (count - 1) * step + components);
    const dst = out as Uint32Array;
    for (let i = 0, s = 0, d = 0; i < count; i++, s += step, d += components) {
      for (let c = 0; c < components; c++) dst[d + c] = src[s + c]!;
    }
    return { array: dst, components, normalized };
  }

  // 非对齐兜底：dtype 分派提到外层，避免每分量重复分支
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (dtype === 'u16') {
    for (let i = 0, base = actualOffset, d = 0; i < count; i++, base += actualStride, d += components) {
      for (let c = 0; c < components; c++) out[d + c] = dv.getUint16(base + c * 2, true);
    }
  } else if (dtype === 'u32') {
    for (let i = 0, base = actualOffset, d = 0; i < count; i++, base += actualStride, d += components) {
      for (let c = 0; c < components; c++) out[d + c] = dv.getUint32(base + c * 4, true);
    }
  } else if (dtype === 'f64') {
    for (let i = 0, base = actualOffset, d = 0; i < count; i++, base += actualStride, d += components) {
      for (let c = 0; c < components; c++) out[d + c] = dv.getFloat64(base + c * 8, true);
    }
  } else {
    for (let i = 0, base = actualOffset, d = 0; i < count; i++, base += actualStride, d += components) {
      for (let c = 0; c < components; c++) out[d + c] = dv.getFloat32(base + c * 4, true);
    }
  }
  return { array: out, components, normalized };
}

/** 把 u8 顶点色转成 float vec3，供着色器直接相乘（原 toColorAttribute） */
/**
 * 顶点色解成 RGBA。
 *
 * **必须带 alpha**：BIM 数据里"材质不透明、靠顶点色 alpha 表达半透明"是常见做法。
 * 实测 `3D-BIMbuilding-2` 的 SMID 4421（`WhiteMaterial_1`，无纹理、`diffuse.a=1`）
 * 顶点色是 u8 `(0,128,192,63)`，alpha = 0.247 —— 之前只取 RGB，这一片就变成实心青色。
 * 官方片元里 `baseColorWithAlpha = vColor` 是 vec4，走的就是这条路。
 */
function colorData(attr: VertexAttribute | null, vertexCount: number): Float32Array {
  const out = new Float32Array(vertexCount * 4);
  if (!attr) {
    out.fill(1);
    return out;
  }
  const comp = attr.components ?? 4;
  const isU8 = attr.dtype === 'u8';
  const needsDeinterleave =
    !isU8 ||
    (attr.stride != null && attr.stride !== 0 && attr.stride !== comp) ||
    (attr.offsetInBytes != null && attr.offsetInBytes !== 0);
  const src: ArrayLike<number> = needsDeinterleave ? deinterleave(attr).array : attr.data;
  if (isU8) {
    const srcLen = src.length;
    if (comp === 4 && srcLen >= vertexCount * 4) {
      for (let i = 0, n = vertexCount * 4; i < n; i++) out[i] = U8_TO_F32[src[i]!]!;
      return out;
    }
    const hasAlpha = comp >= 4;
    for (let i = 0; i < vertexCount; i++) {
      const o = i * comp;
      const d = i * 4;
      out[d] = o < srcLen ? U8_TO_F32[src[o]!]! : 1;
      out[d + 1] = o + 1 < srcLen ? U8_TO_F32[src[o + 1]!]! : 1;
      out[d + 2] = o + 2 < srcLen ? U8_TO_F32[src[o + 2]!]! : 1;
      out[d + 3] = hasAlpha && o + 3 < srcLen ? U8_TO_F32[src[o + 3]!]! : 1;
    }
    return out;
  }
  const hasAlpha = comp >= 4;
  for (let i = 0; i < vertexCount; i++) {
    const o = i * comp;
    const d = i * 4;
    out[d] = src[o] ?? 1;
    out[d + 1] = src[o + 1] ?? 1;
    out[d + 2] = src[o + 2] ?? 1;
    out[d + 3] = hasAlpha ? (src[o + 3] ?? 1) : 1;
  }
  return out;
}

/**
 * 硬件归一化顶点色（Uint8Array × 4, normalized = true）：4 B/顶点（比 Float32 省 75% 显存与带宽）。
 * WebGL2 采样时由硬件免费归一到 [0, 1]，着色器里的 `attribute vec4 aColor` 无需任何改动。
 */
function colorDataU8(attr: VertexAttribute | null, vertexCount: number): Uint8Array {
  const n4 = vertexCount * 4;
  if (!attr) {
    return new Uint8Array(n4).fill(255);
  }
  const comp = attr.components ?? 4;
  const isU8 = attr.dtype === 'u8';
  const stride = attr.stride && attr.stride !== 0 ? attr.stride : comp;
  const offset = attr.offsetInBytes ?? 0;

  if (isU8 && comp === 4 && offset === 0 && stride === 4 && attr.data.byteLength >= n4) {
    return attr.data.slice(0, n4);
  }
  const out = new Uint8Array(n4);
  if (isU8) {
    const bytes = attr.data;
    const len = bytes.length;
    const hasAlpha = comp >= 4;
    for (let i = 0, s = offset, d = 0; i < vertexCount; i++, s += stride, d += 4) {
      out[d] = s < len ? bytes[s]! : 255;
      out[d + 1] = s + 1 < len ? bytes[s + 1]! : 255;
      out[d + 2] = s + 2 < len ? bytes[s + 2]! : 255;
      out[d + 3] = hasAlpha && s + 3 < len ? bytes[s + 3]! : 255;
    }
    return out;
  }
  const src = deinterleave(attr).array;
  const hasAlpha = comp >= 4;
  for (let i = 0; i < vertexCount; i++) {
    const o = i * comp;
    const d = i * 4;
    const r = src[o] ?? 1;
    const g = src[o + 1] ?? 1;
    const b = src[o + 2] ?? 1;
    const a = hasAlpha ? (src[o + 3] ?? 1) : 1;
    out[d] = r <= 0 ? 0 : r >= 1 ? 255 : (r * 255 + 0.5) | 0;
    out[d + 1] = g <= 0 ? 0 : g >= 1 ? 255 : (g * 255 + 0.5) | 0;
    out[d + 2] = b <= 0 ? 0 : b >= 1 ? 255 : (b * 255 + 0.5) | 0;
    out[d + 3] = a <= 0 ? 0 : a >= 1 ? 255 : (a * 255 + 0.5) | 0;
  }
  return out;
}

/** 压缩 batchId：全部为 Int16 范围内整数（含 -1 哨兵）时用 Int16Array（省 50%），否则保留原数组 */
function compressBatchIdAttr(src: PlainAttribute | null, vertexCount: number): PlainAttribute {
  if (!src) {
    return { array: new Int16Array(vertexCount).fill(-1), components: 1, normalized: false };
  }
  const arr = src.array;
  const n = Math.min(arr.length, vertexCount);
  for (let i = 0; i < n; i++) {
    const v = arr[i]!;
    if (v < -32768 || v > 32767 || (v | 0) !== v) return src;
  }
  const out = new Int16Array(vertexCount);
  for (let i = 0; i < n; i++) out[i] = arr[i]! | 0;
  for (let i = n; i < vertexCount; i++) out[i] = -1;
  return { array: out, components: 1, normalized: false };
}

/** 解出索引（原 toIndex 的数据部分），返回 null = 无索引走 drawRange */
function indexData(pack: IndexPackage): Uint16Array | Uint32Array | null {
  const { indices, indexType, indexCount } = pack;
  if (!indices || indexCount === 0) return null;
  // 以字节宽度为准：S3M 的 indexType 在 MeshOpt 包里恒为 0，靠它会读错一半索引。
  const width = Math.floor(indices.byteLength / indexCount);
  const wide = width === 4 || (width !== 2 && (indexType === 1 || indexType === 3));
  const n = indexCount * (wide ? 4 : 2);
  if (n > indices.byteLength) return null;
  const buf = indices.buffer.slice(indices.byteOffset, indices.byteOffset + n);
  return wide ? new Uint32Array(buf) : new Uint16Array(buf);
}

/**
 * 将非标准独立三角形面片图元展开为标准 TRIANGLES（primitiveType = 4）索引：
 *   5 = TRIANGLE_STRIP（奇数三角形翻转绕向，剔除退化三角形）
 *   6 = TRIANGLE_FAN（首顶点为扇心）
 *   8 = QUAD_STRIP（相邻顶点对拼成两个三角形）
 *   9 = QUAD_LIST（每 4 顶点拆成两个三角形）
 *  10 = POLYGON（按凸多边形扇形三角化）
 * 有索引与无索引均支持；非上述类型原样返回。
 */
export function triangulatePrimitive(
  primitiveType: number,
  rawIndex: Uint16Array | Uint32Array | null,
  vertexCount: number
): { primitiveType: number; index: Uint16Array | Uint32Array | null; indexCount: number } {
  if (
    primitiveType !== 5 &&
    primitiveType !== 6 &&
    primitiveType !== 8 &&
    primitiveType !== 9 &&
    primitiveType !== 10
  ) {
    return { primitiveType, index: rawIndex, indexCount: rawIndex ? rawIndex.length : 0 };
  }
  const n = rawIndex ? rawIndex.length : vertexCount;
  const at = (i: number): number => (rawIndex ? rawIndex[i]! : i);
  const tris: number[] = [];

  if (primitiveType === 5) {
    // TRIANGLE_STRIP: 偶数 (a, b, c)，奇数 (b, a, c) → 即 (a, c, b) 保持一致绕向
    for (let i = 0; i + 2 < n; i++) {
      const a = at(i);
      const b = at(i + 1);
      const c = at(i + 2);
      if (a === b || b === c || a === c) continue;
      if ((i & 1) === 0) tris.push(a, b, c);
      else tris.push(b, a, c);
    }
  } else if (primitiveType === 6 || primitiveType === 10) {
    // TRIANGLE_FAN / POLYGON: 以首顶点为扇心
    if (n >= 3) {
      const v0 = at(0);
      for (let i = 1; i + 1 < n; i++) {
        const b = at(i);
        const c = at(i + 1);
        if (v0 === b || b === c || v0 === c) continue;
        tris.push(v0, b, c);
      }
    }
  } else if (primitiveType === 8) {
    // QUAD_STRIP: 每对 (2i, 2i+1) 与下对 (2i+2, 2i+3) 组成四边形
    for (let i = 0; i + 3 < n; i += 2) {
      const a = at(i);
      const b = at(i + 1);
      const c = at(i + 2);
      const d = at(i + 3);
      if (a !== b && b !== d && a !== d) tris.push(a, b, d);
      if (a !== d && d !== c && a !== c) tris.push(a, d, c);
    }
  } else if (primitiveType === 9) {
    // QUAD_LIST: 每 4 顶点 (a, b, c, d) 拆成 (a, b, c) + (a, c, d)
    for (let i = 0; i + 3 < n; i += 4) {
      const a = at(i);
      const b = at(i + 1);
      const c = at(i + 2);
      const d = at(i + 3);
      if (a !== b && b !== c && a !== c) tris.push(a, b, c);
      if (a !== c && c !== d && a !== d) tris.push(a, c, d);
    }
  }

  const out = vertexCount > 65535 ? new Uint32Array(tris) : new Uint16Array(tris);
  return { primitiveType: 4, index: out, indexCount: out.length };
}

/**
 * 顶点法线计算（等价 BufferGeometry.computeVertexNormals：索引几何按面累积、
 * 非索引逐面复制，最后归一化）。仅三角面在数据没带 normal 时调用。
 */
function accumulateFaceNormals(
  position: ArrayLike<number>,
  index: Uint16Array | Uint32Array | null,
  vertexCount: number,
  stride: number,
  normals: Float32Array
): void {
  const n3 = vertexCount * 3;
  normals.fill(0, 0, n3);
  if (index) {
    const idxLen = index.length;
    for (let i = 0; i + 2 < idxLen; i += 3) {
      const a = index[i]!;
      const b = index[i + 1]!;
      const c = index[i + 2]!;
      // 越界索引必须跳过：读出来是 undefined，随后 `undefined - x` 是 NaN，
      // 而 NaN 会被写进**有效顶点**的法线（累加到 a/b/c 三个下标里），
      // 于是一片原本正常的网格突然整块变黑（法线归一化时 len = NaN，跳过归一化）。
      if (a >= vertexCount || b >= vertexCount || c >= vertexCount) continue;
      if (a < 0 || b < 0 || c < 0) continue;
      const ao = a * stride, bo = b * stride, co = c * stride;
      const ax = position[ao]!, ay = position[ao + 1]!, az = position[ao + 2]!;
      const e1x = position[bo]! - ax, e1y = position[bo + 1]! - ay, e1z = position[bo + 2]! - az;
      const e2x = position[co]! - ax, e2y = position[co + 1]! - ay, e2z = position[co + 2]! - az;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const an = a * 3, bn = b * 3, cn = c * 3;
      normals[an] += nx; normals[an + 1] += ny; normals[an + 2] += nz;
      normals[bn] += nx; normals[bn + 1] += ny; normals[bn + 2] += nz;
      normals[cn] += nx; normals[cn + 1] += ny; normals[cn + 2] += nz;
    }
  } else {
    for (let i = 0; i + 2 < vertexCount; i += 3) {
      const ao = i * stride, bo = (i + 1) * stride, co = (i + 2) * stride;
      const ax = position[ao]!, ay = position[ao + 1]!, az = position[ao + 2]!;
      const e1x = position[bo]! - ax, e1y = position[bo + 1]! - ay, e1z = position[bo + 2]! - az;
      const e2x = position[co]! - ax, e2y = position[co + 1]! - ay, e2z = position[co + 2]! - az;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const an = i * 3;
      normals[an] += nx; normals[an + 1] += ny; normals[an + 2] += nz;
      normals[an + 3] += nx; normals[an + 4] += ny; normals[an + 5] += nz;
      normals[an + 6] += nx; normals[an + 7] += ny; normals[an + 8] += nz;
    }
  }
}

function computeVertexNormals(
  position: ArrayLike<number>,
  index: Uint16Array | Uint32Array | null,
  vertexCount: number,
  stride = 3
): Float32Array {
  const normals = new Float32Array(vertexCount * 3);
  accumulateFaceNormals(position, index, vertexCount, stride, normals);
  for (let o = 0, n3 = vertexCount * 3; o < n3; o += 3) {
    const nx = normals[o]!, ny = normals[o + 1]!, nz = normals[o + 2]!;
    const lenSq = nx * nx + ny * ny + nz * nz;
    if (lenSq > 0) {
      const inv = 1 / Math.sqrt(lenSq);
      normals[o] = nx * inv;
      normals[o + 1] = ny * inv;
      normals[o + 2] = nz * inv;
    }
  }
  return normals;
}

/** 硬件归一化 Int16 法线：复用累加 scratch 并在归一化阶段直接量化写入 Int16Array（6 B/顶点，省 50% 显存） */
function computeVertexNormalsI16(
  position: ArrayLike<number>,
  index: Uint16Array | Uint32Array | null,
  vertexCount: number,
  stride = 3
): Int16Array {
  const n3 = vertexCount * 3;
  if (_normAccumScratch.length < n3) _normAccumScratch = new Float32Array(n3);
  const acc = _normAccumScratch;
  accumulateFaceNormals(position, index, vertexCount, stride, acc);
  const out = new Int16Array(n3);
  for (let o = 0; o < n3; o += 3) {
    const nx = acc[o]!, ny = acc[o + 1]!, nz = acc[o + 2]!;
    const lenSq = nx * nx + ny * ny + nz * nz;
    if (lenSq > 0) {
      const scale = 32767 / Math.sqrt(lenSq);
      const sx = nx * scale;
      const sy = ny * scale;
      const sz = nz * scale;
      out[o] = sx >= 0 ? (sx + 0.5) | 0 : (sx - 0.5) | 0;
      out[o + 1] = sy >= 0 ? (sy + 0.5) | 0 : (sy - 0.5) | 0;
      out[o + 2] = sz >= 0 ? (sz + 0.5) | 0 : (sz - 0.5) | 0;
    }
  }
  // 超过高水位（> 65536 顶点）用完即释放，防止单块超重瓦片在主线程与各 Worker 中永久驻留数 MB
  if (_normAccumScratch.length > NORM_SCRATCH_MAX_KEEP) {
    _normAccumScratch = new Float32Array(0);
  }
  return out;
}

/* ------------------------------------------------------------------ 包围盒 / 包围球 */

export interface BoundsData {
  boxMin: [number, number, number];
  boxMax: [number, number, number];
  sphereCenter: [number, number, number];
  sphereRadius: number;
}

/** 等价 BufferGeometry.computeBoundingBox / computeBoundingSphere 的数学部分 */
export function computeBounds(position: ArrayLike<number>, vertexCount: number, stride = 3): BoundsData {
  // 0 顶点（空骨架 / 被裁空的图元）不能返回 [Infinity, Infinity, Infinity]：
  // 那个包围球会被写进节点 sphere，距离算出来是 NaN/Infinity，LOD 判据全废，
  // 而且包围盒参与 fitBounds 时整张地图会飞到不知道哪里。
  if (vertexCount <= 0) {
    return {
      boxMin: [0, 0, 0],
      boxMax: [0, 0, 0],
      sphereCenter: [0, 0, 0],
      sphereRadius: 0,
    };
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < vertexCount; i++) {
    const o = i * stride;
    const x = position[o];
    const y = position[o + 1];
    const z = position[o + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  let radius = 0;
  for (let i = 0; i < vertexCount; i++) {
    const o = i * stride;
    const dx = position[o] - cx;
    const dy = position[o + 1] - cy;
    const dz = position[o + 2] - cz;
    const d = dx * dx + dy * dy + dz * dz;
    if (d > radius) radius = d;
  }
  return { boxMin: [minX, minY, minZ], boxMax: [maxX, maxY, maxZ], sphereCenter: [cx, cy, cz], sphereRadius: Math.sqrt(radius) };
}

/* ------------------------------------------------------------------ 组装产物 */

/** 一个 primitive 的属性字典：键即 geometry attribute 名，数组/分量/归一化齐备 */
export interface PrimitiveAttributes {
  position: PlainAttribute;
  normal?: PlainAttribute;
  tangent?: PlainAttribute;
  uv?: PlainAttribute;
  uv1?: PlainAttribute;
  aColor: PlainAttribute;
  aSecondColor?: PlainAttribute;
  aBatchId: PlainAttribute;
  aAtlasRect?: PlainAttribute;
  aAtlasRect1?: PlainAttribute;
  aSecUv?: PlainAttribute;
  /**
   * uv 第三分量（文件里的 `custom0`，官方 `aTextureCoordMatrix`）。
   * 只有存在该流时才产生；解码语义见 core/TexCoordZ.ts。
   */
  aTexCoordZ?: PlainAttribute;
  /** 第二套纹理（烘焙阴影图 unit1）的压缩图集矩阵分量（来自 2 分量 TextureCoordMatrix 的 .y） */
  aSecTexCoordZ?: PlainAttribute;
  /** 逐顶点精确 Web 墨卡托偏移（Issue #15） */
  aMercatorOffset?: PlainAttribute;
  /** S3M 3.0 骨骼蒙皮关节索引（SkinnedJoint_0，4 分量 u16） */
  skinIndex?: PlainAttribute;
  /** S3M 3.0 骨骼蒙皮权重（SkinnedWeight_0，4 分量 f32） */
  skinWeight?: PlainAttribute;
}

export interface PrimitiveData {
  /** 首个候选骨架名（userData.skeletonName） */
  skeletonName: string;
  /** 参与合并的 geoPackage 键（主线程重建 geoRef / geoByBatchId） */
  geoNames: string[];
  primitiveType: number;
  passNames: string[];
  /** geode 矩阵（列主序 16 个数）或 null */
  matrix: number[] | null;
  /** 对应的 Geode / Patch 序号（供 S3MAnimationPlayer 按 patchIndex 绑定） */
  patchIndex?: number;
  vertexCount: number;
  indexCount: number;
  attributes: PrimitiveAttributes;
  index: Uint16Array | Uint32Array | null;
  bounds: BoundsData;
  /** 合批前候选数（>1 表示是合并产物） */
  batchedFrom?: number;
}

export interface TileGeometryStats {
  vertices: number;
  instanced: number;
  edgeLines: number;
  /** 合批前独立网格数（batching 生效时 > meshes） */
  originalMeshes?: number;
  /** 被剔除的「同单体共面重复」三角形数（数据自重叠，见 dropCoincidentTriangles） */
  deduped?: number;
  skipped: string[];
}

export interface TileGeometryData {
  primitives: PrimitiveData[];
  stats: TileGeometryStats;
}

export interface AssembleOptions {
  /** 是否对 primitiveType=4 的三角面做瓦片内同材质合批（默认 true） */
  batching?: boolean;
  /**
   * 是否剔除「同单体、同位置、同绕向」的共面重复三角形（默认 true）。
   *
   * 开：修掉数据自重叠造成的斜向摩尔纹（`3D-BIMbuilding-2` 实测单 geo 有 1/3 重复）。
   * 关：完全不碰索引，一个循环都不跑 —— 数据本来没问题、又不想付这份 CPU 时用。
   *
   * 注意这份开销按三角形数线性增长（10 万三角形约 90 ms），在 Worker 里跑不占主线程；
   * `useWorker: false` 或 Worker 崩溃降级时它落在主线程上。
   */
  dedupeCoincident?: boolean;
  /** 是否烘焙精确 Web 墨卡托偏移（Issue #15） */
  bakeMercator?: boolean;
  tileAnchor?: TileAnchorLike;
  tileCenter?: TileCenterLike;
  vertexAttributeDescript?: unknown;
  /**
   * 是否启用硬件归一化顶点属性压缩（默认 false = 保持 Float32，严守不变式①）：
   *   - `aColor`：`Uint8Array × 4` normalized（16 B → 4 B/顶点，省 75%）
   *   - `normal`：`Int16Array × 3` normalized（12 B → 6 B/顶点，省 50%，精度 ~0.002°）
   *   - `aBatchId`：全部在 Int16 范围时用 `Int16Array`（4 B → 2 B/顶点，省 50%，超限自动回退 Float32）
   * WebGL2 顶点输入阶段由硬件免费解包，不增加着色器指令，可显著压低倾斜摄影/BIM 的显存与 Worker 传输体积。
   */
  compressAttributes?: boolean;
}

/* ------------------------------------------------------------------ 合批合并 */

interface Candidate {
  attrs: PrimitiveAttributes;
  index: Uint16Array | Uint32Array | null;
  pack: IndexPackage;
  vertexCount: number;
  indexCount: number;
  name: string;
  geo: GeoPackageEntry;
  matrix: number[] | null;
  passNames: string[];
  primitiveType: number;
}

const LINE_PRIMITIVES = [LINE_PRIMITIVE, 2, 3];
const POINT_PRIMITIVE_TYPE = POINT_PRIMITIVE;

function isLinePrimitive(primitiveType: number): boolean {
  return LINE_PRIMITIVES.includes(primitiveType);
}

/** 列主序 mat4 变换点（仿射，忽略投影行——与 applyMatrix4 对点一致） */
function xformPoint(m: number[], x: number, y: number, z: number, out: number[]): void {
  out[0] = m[0] * x + m[4] * y + m[8] * z + m[12];
  out[1] = m[1] * x + m[5] * y + m[9] * z + m[13];
  out[2] = m[2] * x + m[6] * y + m[10] * z + m[14];
}

/**
 * 上 3x3 的逆转置（normal matrix），列主序展开。
 * 等价 THREE.Matrix3.getNormalMatrix，纯标量实现，不依赖 three。
 */
function normalMatrixOf(m: number[]): Float32Array {
  // 上 3x3（列主序）：a=m0 b=m4 c=m8 / d=m1 e=m5 f=m9 / g=m2 h=m6 i=m10
  const a = m[0], b = m[4], c = m[8];
  const d = m[1], e = m[5], f = m[9];
  const g = m[2], h = m[6], i = m[10];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const D = -(b * i - c * h), E = a * i - c * g, F = -(a * h - b * g);
  const G = b * f - c * e, H = -(a * f - c * d), I = a * e - b * d;
  const det = a * A + b * B + c * C || 1e-12;
  // 逆转置 = inv 上 3x3 的转置；inv 的元素 = cofactor / det（行主序），转置后回列主序
  return new Float32Array([A / det, D / det, G / det, B / det, E / det, H / det, C / det, F / det, I / det]);
}

/** 逆转置 3x3 变换法线并归一化 */
function xformNormal(n: Float32Array, x: number, y: number, z: number, out: number[]): void {
  out[0] = n[0] * x + n[3] * y + n[6] * z;
  out[1] = n[1] * x + n[4] * y + n[7] * z;
  out[2] = n[2] * x + n[5] * y + n[8] * z;
  const len = Math.sqrt(out[0] * out[0] + out[1] * out[1] + out[2] * out[2]) || 1;
  out[0] /= len;
  out[1] /= len;
  out[2] /= len;
}

function copyAttrBlock(
  dstAttr: PlainAttribute | null,
  srcAttr: PlainAttribute | undefined,
  vOff: number,
  vCount: number,
  fallback?: number
): void {
  if (!dstAttr) return;
  const comps = dstAttr.components;
  const dst = dstAttr.array;
  const base = vOff * comps;
  const count = vCount * comps;
  const src = srcAttr?.array;
  if (!src) {
    if (fallback !== undefined) dst.fill(fallback, base, base + count);
    return;
  }
  if (src.length >= count) {
    dst.set(src.length === count ? src : src.subarray(0, count), base);
  } else {
    dst.set(src, base);
    if (fallback !== undefined) dst.fill(fallback, base + src.length, base + count);
  }
}

/**
 * 合并同材质候选（等价 GeometryBuilder.mergeBatchGeometries 的数据部分）。
 * 矩阵变换烘进顶点；合出的 primitive 自身 matrix 为 null。
 */
function mergeCandidates(candidates: Candidate[], compressAttributes = false): PrimitiveData {
  let totalVertices = 0;
  let totalIndices = 0;
  let hasNormal = false, hasUv = false, hasUv1 = false, hasAtlas = false, hasAtlasSec = false, hasTexZ = false, hasSecTexZ = false;
  let allBatchInt16 = compressAttributes;

  for (const c of candidates) {
    totalVertices += c.vertexCount;
    totalIndices += c.index ? c.indexCount : c.vertexCount;
    if (c.attrs.normal) hasNormal = true;
    if (c.attrs.uv) hasUv = true;
    if (c.attrs.uv1) hasUv1 = true;
    if (c.attrs.aAtlasRect) hasAtlas = true;
    if (c.attrs.aAtlasRect1) hasAtlasSec = true;
    if (c.attrs.aTexCoordZ) hasTexZ = true;
    if (c.attrs.aSecTexCoordZ) hasSecTexZ = true;
    if (allBatchInt16 && !(c.attrs.aBatchId.array instanceof Int16Array)) allBatchInt16 = false;
  }

  // 位置的分量数不一定 3：S3MB 的 `dim` 允许 4（x,y,z,w）。旧实现硬编码 3，
  // 合批后 w 被当成下一个顶点的 x —— 整批顶点错位，模型拧成麻花。
  // 只在所有候选一致时按那个分量数走，混合时退回 3（w 丢弃，至少不错位）。
  const firstComps = candidates[0].attrs.position.components ?? 3;
  const posComps = candidates.every((c) => (c.attrs.position.components ?? 3) === firstComps) ? firstComps : 3;
  const mergedPos = plainF32(totalVertices * posComps, posComps);
  const mergedNorm: PlainAttribute | null = hasNormal
    ? compressAttributes
      ? { array: new Int16Array(totalVertices * 3), components: 3, normalized: true }
      : plainF32(totalVertices * 3, 3)
    : null;
  const mergedUv = hasUv ? plainF32(totalVertices * 2, 2) : null;
  const mergedUv1 = hasUv1 ? plainF32(totalVertices * 2, 2) : null;
  const mergedColor: PlainAttribute = compressAttributes
    ? { array: new Uint8Array(totalVertices * 4), components: 4, normalized: true }
    : plainF32(totalVertices * 4, 4);
  const mergedBatchId: PlainAttribute = allBatchInt16
    ? { array: new Int16Array(totalVertices), components: 1, normalized: false }
    : plainF32(totalVertices, 1);
  const mergedRect0 = hasAtlas ? plainF32(totalVertices * 4, 4) : null;
  const mergedRect1 = hasAtlasSec ? plainF32(totalVertices * 4, 4) : null;
  const mergedSecUv = hasAtlasSec ? plainF32(totalVertices * 2, 2) : null;
  const mergedTexZ = hasTexZ ? plainF32(totalVertices, 1) : null;
  const mergedSecTexZ = hasSecTexZ ? plainF32(totalVertices, 1) : null;
  const mergedIndices = (totalVertices > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices)) as Uint16Array | Uint32Array;

  let vertexOffset = 0;
  let indexOffset = 0;

  for (const c of candidates) {
    const { attrs, vertexCount: vCount } = c;
    const m = isIdentity4(c.matrix) ? null : c.matrix;
    const nrm = m && mergedNorm ? normalMatrixOf(m) : null;

    if (m) {
      const posArr = attrs.position.array;
      const srcComps = attrs.position.components ?? 3;
      const posOut = mergedPos.array as Float32Array;
      const m0 = m[0]!, m1 = m[1]!, m2 = m[2]!;
      const m4 = m[4]!, m5 = m[5]!, m6 = m[6]!;
      const m8 = m[8]!, m9 = m[9]!, m10 = m[10]!;
      const m12 = m[12]!, m13 = m[13]!, m14 = m[14]!;
      if (srcComps === 3 && posComps === 3) {
        for (let i = 0, s = 0, o = vertexOffset * 3; i < vCount; i++, s += 3, o += 3) {
          const x = posArr[s]!, y = posArr[s + 1]!, z = posArr[s + 2]!;
          posOut[o] = m0 * x + m4 * y + m8 * z + m12;
          posOut[o + 1] = m1 * x + m5 * y + m9 * z + m13;
          posOut[o + 2] = m2 * x + m6 * y + m10 * z + m14;
        }
      } else {
        for (let i = 0; i < vCount; i++) {
          const s = i * srcComps;
          const x = posArr[s]!, y = posArr[s + 1]!, z = posArr[s + 2]!;
          const o = (vertexOffset + i) * posComps;
          posOut[o] = m0 * x + m4 * y + m8 * z + m12;
          posOut[o + 1] = m1 * x + m5 * y + m9 * z + m13;
          posOut[o + 2] = m2 * x + m6 * y + m10 * z + m14;
          // 第 4 分量（w）不是空间轴，原样带过去
          for (let k = 3; k < posComps; k++) posOut[o + k] = posArr[s + k] ?? 0;
        }
      }
    } else if ((attrs.position.components ?? 3) !== posComps) {
      // 混合 3/4 分量且单位矩阵时按 srcComps 步长拷贝前 posComps 分量，避免把 w0 拷进 x1
      const posArr = attrs.position.array;
      const srcComps = attrs.position.components ?? 3;
      const posOut = mergedPos.array as Float32Array;
      for (let i = 0; i < vCount; i++) {
        const s = i * srcComps;
        const o = (vertexOffset + i) * posComps;
        for (let k = 0; k < posComps; k++) posOut[o + k] = posArr[s + k] ?? 0;
      }
    } else {
      copyAttrBlock(mergedPos, attrs.position, vertexOffset, vCount);
    }

    if (mergedNorm) {
      if (mergedNorm.array instanceof Int16Array) {
        const normOut = mergedNorm.array;
        if (nrm && attrs.normal) {
          const normArr = attrs.normal.array;
          const srcScale = normalScaleOf(attrs.normal);
          const n0 = nrm[0]!, n1 = nrm[1]!, n2 = nrm[2]!;
          const n3 = nrm[3]!, n4 = nrm[4]!, n5 = nrm[5]!;
          const n6 = nrm[6]!, n7 = nrm[7]!, n8 = nrm[8]!;
          for (let i = 0, s = 0, o = vertexOffset * 3; i < vCount; i++, s += 3, o += 3) {
            const sx = normArr[s]! * srcScale, sy = normArr[s + 1]! * srcScale, sz = normArr[s + 2]! * srcScale;
            const tx = n0 * sx + n3 * sy + n6 * sz;
            const ty = n1 * sx + n4 * sy + n7 * sz;
            const tz = n2 * sx + n5 * sy + n8 * sz;
            const lenSq = tx * tx + ty * ty + tz * tz;
            const scale = lenSq > 0 ? 32767 / Math.sqrt(lenSq) : 32767;
            const ux = tx * scale, uy = ty * scale, uz = tz * scale;
            normOut[o] = ux >= 0 ? (ux + 0.5) | 0 : (ux - 0.5) | 0;
            normOut[o + 1] = uy >= 0 ? (uy + 0.5) | 0 : (uy - 0.5) | 0;
            normOut[o + 2] = uz >= 0 ? (uz + 0.5) | 0 : (uz - 0.5) | 0;
          }
        } else if (!attrs.normal) {
          const local = computeVertexNormals(
            attrs.position.array,
            c.index ? (c.index as Uint16Array | Uint32Array) : null,
            vCount,
            attrs.position.components ?? 3
          );
          if (nrm) {
            const n0 = nrm[0]!, n1 = nrm[1]!, n2 = nrm[2]!;
            const n3 = nrm[3]!, n4 = nrm[4]!, n5 = nrm[5]!;
            const n6 = nrm[6]!, n7 = nrm[7]!, n8 = nrm[8]!;
            for (let i = 0, s = 0, o = vertexOffset * 3; i < vCount; i++, s += 3, o += 3) {
              const sx = local[s]!, sy = local[s + 1]!, sz = local[s + 2]!;
              const tx = n0 * sx + n3 * sy + n6 * sz;
              const ty = n1 * sx + n4 * sy + n7 * sz;
              const tz = n2 * sx + n5 * sy + n8 * sz;
              const lenSq = tx * tx + ty * ty + tz * tz;
              const scale = lenSq > 0 ? 32767 / Math.sqrt(lenSq) : 32767;
              const ux = tx * scale, uy = ty * scale, uz = tz * scale;
              normOut[o] = ux >= 0 ? (ux + 0.5) | 0 : (ux - 0.5) | 0;
              normOut[o + 1] = uy >= 0 ? (uy + 0.5) | 0 : (uy - 0.5) | 0;
              normOut[o + 2] = uz >= 0 ? (uz + 0.5) | 0 : (uz - 0.5) | 0;
            }
          } else {
            for (let i = 0, s = 0, o = vertexOffset * 3; i < vCount; i++, s += 3, o += 3) {
              normOut[o] = quantizeNormalI16(local[s]!);
              normOut[o + 1] = quantizeNormalI16(local[s + 1]!);
              normOut[o + 2] = quantizeNormalI16(local[s + 2]!);
            }
          }
        } else if (attrs.normal.array instanceof Int16Array) {
          copyAttrBlock(mergedNorm, attrs.normal, vertexOffset, vCount);
        } else {
          const src = attrs.normal.array;
          const srcScale = normalScaleOf(attrs.normal);
          const base = vertexOffset * 3;
          for (let i = 0, n = Math.min(src.length, vCount * 3); i < n; i++) {
            const v = src[i]! * srcScale;
            const clamped = v > 1 ? 1 : v < -1 ? -1 : v;
            const scaled = clamped * 32767;
            normOut[base + i] = scaled >= 0 ? (scaled + 0.5) | 0 : (scaled - 0.5) | 0;
          }
        }
      } else {
        const normOut = mergedNorm.array as Float32Array;
        if (nrm && attrs.normal) {
          const normArr = attrs.normal.array;
          const srcScale = normalScaleOf(attrs.normal);
          const n0 = nrm[0]!, n1 = nrm[1]!, n2 = nrm[2]!;
          const n3 = nrm[3]!, n4 = nrm[4]!, n5 = nrm[5]!;
          const n6 = nrm[6]!, n7 = nrm[7]!, n8 = nrm[8]!;
          for (let i = 0, s = 0, o = vertexOffset * 3; i < vCount; i++, s += 3, o += 3) {
            const sx = normArr[s]! * srcScale, sy = normArr[s + 1]! * srcScale, sz = normArr[s + 2]! * srcScale;
            const tx = n0 * sx + n3 * sy + n6 * sz;
            const ty = n1 * sx + n4 * sy + n7 * sz;
            const tz = n2 * sx + n5 * sy + n8 * sz;
            const lenSq = tx * tx + ty * ty + tz * tz;
            const inv = lenSq > 0 ? 1 / Math.sqrt(lenSq) : 1;
            normOut[o] = tx * inv;
            normOut[o + 1] = ty * inv;
            normOut[o + 2] = tz * inv;
          }
        } else if (!attrs.normal) {
          const local = computeVertexNormals(
            attrs.position.array,
            c.index ? (c.index as Uint16Array | Uint32Array) : null,
            vCount,
            attrs.position.components ?? 3
          );
          if (nrm) {
            const n0 = nrm[0]!, n1 = nrm[1]!, n2 = nrm[2]!;
            const n3 = nrm[3]!, n4 = nrm[4]!, n5 = nrm[5]!;
            const n6 = nrm[6]!, n7 = nrm[7]!, n8 = nrm[8]!;
            for (let i = 0, s = 0, o = vertexOffset * 3; i < vCount; i++, s += 3, o += 3) {
              const sx = local[s]!, sy = local[s + 1]!, sz = local[s + 2]!;
              const tx = n0 * sx + n3 * sy + n6 * sz;
              const ty = n1 * sx + n4 * sy + n7 * sz;
              const tz = n2 * sx + n5 * sy + n8 * sz;
              const lenSq = tx * tx + ty * ty + tz * tz;
              const inv = lenSq > 0 ? 1 / Math.sqrt(lenSq) : 1;
              normOut[o] = tx * inv;
              normOut[o + 1] = ty * inv;
              normOut[o + 2] = tz * inv;
            }
          } else {
            normOut.set(local, vertexOffset * 3);
          }
        } else {
          const srcScale = normalScaleOf(attrs.normal);
          if (srcScale === 1) {
            copyAttrBlock(mergedNorm, attrs.normal, vertexOffset, vCount);
          } else {
            const src = attrs.normal.array;
            const base = vertexOffset * 3;
            for (let i = 0, n = Math.min(src.length, vCount * 3); i < n; i++) {
              normOut[base + i] = src[i]! * srcScale;
            }
          }
        }
      }
    }

    copyAttrBlock(mergedUv, attrs.uv, vertexOffset, vCount);
    copyAttrBlock(mergedUv1, attrs.uv1, vertexOffset, vCount);
    copyAttrBlock(mergedTexZ, attrs.aTexCoordZ, vertexOffset, vCount);
    copyAttrBlock(mergedSecTexZ, attrs.aSecTexCoordZ, vertexOffset, vCount);
    copyAttrBlock(mergedColor, attrs.aColor, vertexOffset, vCount, compressAttributes ? 255 : 1);
    copyAttrBlock(mergedBatchId, attrs.aBatchId, vertexOffset, vCount, -1);
    copyAttrBlock(mergedRect0, attrs.aAtlasRect, vertexOffset, vCount);
    copyAttrBlock(mergedRect1, attrs.aAtlasRect1, vertexOffset, vCount);
    copyAttrBlock(mergedSecUv, attrs.aSecUv, vertexOffset, vCount);

    // index（偏移累加；无索引按序号）
    const idxLen = c.index ? c.indexCount : vCount;
    if (c.index) {
      const ci = c.index;
      for (let k = 0; k < idxLen; k++) mergedIndices[indexOffset + k] = ci[k]! + vertexOffset;
    } else {
      for (let k = 0; k < idxLen; k++) mergedIndices[indexOffset + k] = k + vertexOffset;
    }
    indexOffset += idxLen;
    vertexOffset += vCount;
  }

  return {
    skeletonName: candidates[0].name,
    geoNames: candidates.map((c) => c.name),
    primitiveType: 4,
    passNames: candidates[0].passNames,
    matrix: null,
    vertexCount: totalVertices,
    indexCount: totalIndices,
    attributes: {
      position: mergedPos,
      normal: mergedNorm ?? undefined,
      uv: mergedUv ?? undefined,
      uv1: mergedUv1 ?? undefined,
      aColor: mergedColor,
      aBatchId: mergedBatchId,
      aAtlasRect: mergedRect0 ?? undefined,
      aAtlasRect1: mergedRect1 ?? undefined,
      aSecUv: mergedSecUv ?? undefined,
      aTexCoordZ: mergedTexZ ?? undefined,
      aSecTexCoordZ: mergedSecTexZ ?? undefined,
    },
    index: mergedIndices,
    bounds: computeBounds(mergedPos.array, totalVertices, posComps),
    batchedFrom: candidates.length,
  };
}

/* ------------------------------------------------------------------ 入口 */

/** 单个骨架解交错后的属性与索引包（按 pack 分） */
interface SkeletonAsm {
  attrs: PrimitiveAttributes;
  packs: IndexPackage[];
  instanced: boolean;
}

/** 每骨架只解一次交错流（同一骨架被多个 pack / geode 引用时共享同一份数据） */
function assembleSkeleton(
  name: string,
  geo: GeoPackageEntry,
  tile: ParsedTile,
  skipped: string[],
  options?: AssembleOptions
): SkeletonAsm | null {
  const vp = geo.vertexPackage;
  applyCustomAttributeSemantics(vp, undefined, (tile as any).vertexAttributeDescript ?? options?.vertexAttributeDescript);
  const positionAttr = vp.vertexAttributes.find((a) => a.semantic === 'position');
  if (!positionAttr) {
    skipped.push(`${name} 无 position`);
    return null;
  }

  const vertexCount = vp.verticesCount || 0;
  const attrs: PrimitiveAttributes = {
    position: deinterleave(positionAttr),
    aColor: plainF32(0, 4),
    aBatchId: plainF32(0, 1),
  };
  let colorAttr: VertexAttribute | null = null;
  let secondColorAttr: VertexAttribute | null = null;
  let classAttr: VertexAttribute | null = null;
  let hasSplat = false;
  let batchAttr: VertexAttribute | null = null;
  let normalData: PlainAttribute | null = null;
  let tangentData: PlainAttribute | null = null;
  let uvData: PlainAttribute | null = null;
  let uv1Data: PlainAttribute | null = null;
  let texCoordZData: PlainAttribute | null = null;
  let secTexCoordZData: PlainAttribute | null = null;
  let skinIndexData: PlainAttribute | null = null;
  let skinWeightData: PlainAttribute | null = null;

  for (const attr of vp.vertexAttributes) {
    if (attr.divisor !== undefined || attr.semantic === 'position') continue; // 实例属性不进顶点流
    if (attr.semantic === 'color') colorAttr = attr;
    else if (attr.semantic === 'secondColor' || attr.semantic === 'color2') secondColorAttr = attr;
    else if (attr.semantic === 'classification' || attr.semantic === 'PointCloudClassCode') classAttr = attr;
    else if (attr.semantic === 'gsScale' || attr.semantic === 'gsRotation') hasSplat = true;
    else if (attr.semantic === 'batchId') batchAttr = attr;
    else if (attr.semantic === 'normal') normalData = deinterleave(attr);
    else if (attr.semantic === 'tangent') tangentData = deinterleave(attr);
    else if (attr.semantic === 'uv') uvData = deinterleave(attr);
    else if (attr.semantic === 'uv2') uv1Data = deinterleave(attr);
    else if (attr.semantic === 'SkinnedJoint_0' || attr.semantic === 'JOINTS_0') {
      const p = deinterleave(attr);
      skinIndexData = { array: p.array, components: p.components, normalized: false };
    } else if (attr.semantic === 'SkinnedWeight_0' || attr.semantic === 'WEIGHTS_0') {
      const p = deinterleave(attr);
      skinWeightData = { array: p.array, components: p.components, normalized: false };
    }
    // uv 第三分量（官方 aTextureCoordMatrix）：按语义查槽，避免把 VertexWeight 当贴图矩阵；
    // 2 分量时（S3M 3.0 双纹理，如 unit0 + 烘焙阴影 unit1）拆成 1 分量 aTexCoordZ(.x) 与 aSecTexCoordZ(.y)，
    // 避免合批时按 1 分量搬运造成 z0/z1 交错污染；全为哨兵（-99999）则视为无第三分量。
    else if (
      (attr.semantic === 'TextureCoordMatrix' ||
        attr.semantic === 'aTextureCoordMatrix' ||
        (attr.semantic === 'custom0' && !vp.vertexAttributes.some((a) => a.semantic === 'TextureCoordMatrix' || a.semantic === 'VertexWeight'))) &&
      (attr.components ?? 1) >= 1
    ) {
      const plain = deinterleave(attr);
      const src = plain.array as Float32Array;
      const comps = plain.components || 1;
      if (comps >= 2) {
        const z0 = new Float32Array(vertexCount);
        const z1 = new Float32Array(vertexCount);
        let hasValidZ0 = false;
        let hasNonZeroZ1 = false;
        for (let i = 0; i < vertexCount; i++) {
          const v0 = src[i * comps] ?? 0;
          const v1 = src[i * comps + 1] ?? 0;
          z0[i] = v0;
          z1[i] = v1;
          if (v0 >= -99900) hasValidZ0 = true;
          if (v1 !== 0) hasNonZeroZ1 = true;
        }
        if (hasValidZ0) texCoordZData = plainF32(z0, 1);
        if (hasNonZeroZ1) secTexCoordZData = plainF32(z1, 1);
      } else if (src.some((v) => v >= -99900)) {
        texCoordZData = plain;
      }
    }
  }

  const compress = options?.compressAttributes === true;
  // 纯点云（非 3DGS）若无 RGB 顶点色或全部为全黑占位色 (0,0,0,255) 且携带 LAS 分类码，
  // 用 ASPRS 标准分类色带兜底着色（如 3D-DianYunFenLei/LAS_3_4 的 MeshOpt 点云）。
  const rawPacks = geo.indexPackages ?? [];
  const isPointCloud =
    !hasSplat && (rawPacks.length === 0 || rawPacks.every((p) => p.primitiveType === POINT_PRIMITIVE_TYPE));
  attrs.aColor = compress
    ? { array: colorDataU8(colorAttr, vertexCount), components: 4, normalized: true }
    : plainF32(colorData(colorAttr, vertexCount), 4);
  if (isPointCloud && classAttr && vertexCount > 0) {
    let allBlackRgb = !colorAttr;
    if (!allBlackRgb) {
      const ca = attrs.aColor.array;
      allBlackRgb = true;
      for (let i = 0; i < ca.length; i += 4) {
        if (ca[i]! > 0 || ca[i + 1]! > 0 || ca[i + 2]! > 0) {
          allBlackRgb = false;
          break;
        }
      }
    }
    if (allBlackRgb) {
      const clsRgba = decodePointClassificationRgba8(classAttr, vertexCount);
      if (clsRgba) {
        if (compress) {
          attrs.aColor = { array: clsRgba, components: 4, normalized: true };
        } else {
          const f32 = new Float32Array(clsRgba.length);
          for (let i = 0; i < clsRgba.length; i++) f32[i] = clsRgba[i]! / 255;
          attrs.aColor = plainF32(f32, 4);
        }
      }
    }
  }
  if (compress) {
    const rawBatch = batchAttr ? { array: deinterleave(batchAttr).array, components: 1, normalized: false } : null;
    attrs.aBatchId = compressBatchIdAttr(rawBatch, vertexCount);
  } else {
    attrs.aBatchId = batchAttr
      ? { array: deinterleave(batchAttr).array, components: 1, normalized: false }
      : plainF32(new Float32Array(vertexCount).fill(-1), 1);
  }
  // 法线在骨架阶段保留 Float32，推迟到最终输出（primitiveOf / mergeCandidates 变换后）才一次量化为 Int16，
  // 避免合批场景先量化再反量化变换再二次量化的双倍 CPU 开销与精度损失。
  if (normalData) attrs.normal = normalData;
  if (tangentData) attrs.tangent = tangentData;
  if (secondColorAttr) {
    attrs.aSecondColor = { array: colorDataU8(secondColorAttr, vertexCount), components: 4, normalized: true };
  }
  if (skinIndexData) attrs.skinIndex = skinIndexData;
  if (skinWeightData) attrs.skinWeight = skinWeightData;
  // v2 TEXCOORD_IS_W：3/4 分量 UV 的第 3 分量即纹理坐标矩阵索引（aTexCoord0.z）
  if (uvData && vp.textureCoordIsW && uvData.components >= 3) {
    const src = uvData.array;
    const comps = uvData.components;
    const uv2Out = new Float32Array(vertexCount * 2);
    const zOut = new Float32Array(vertexCount);
    let hasValidZ = false;
    for (let i = 0; i < vertexCount; i++) {
      const base = i * comps;
      uv2Out[i * 2] = src[base] ?? 0;
      uv2Out[i * 2 + 1] = src[base + 1] ?? 0;
      const zv = src[base + 2] ?? -99999;
      zOut[i] = zv;
      if (zv >= -99900) hasValidZ = true;
    }
    uvData = plainF32(uv2Out, 2);
    if (!texCoordZData && hasValidZ) texCoordZData = plainF32(zOut, 1);
  }
  if (uvData) attrs.uv = uvData;
  if (uv1Data) attrs.uv1 = uv1Data;
  if (texCoordZData) attrs.aTexCoordZ = texCoordZData;
  if (secTexCoordZData) attrs.aSecTexCoordZ = secTexCoordZData;

  // S3MBLOCK 图集：逐顶点带子区域矩形；仅当存在第二套烘焙图集（rects.uv2 && uv1Data）时才分配 aAtlasRect1 / aSecUv，
  // 避免无烘焙图的常规瓦片白白分配并上传 24 B/顶点的零缓冲。
  const rects = tile.atlasRects?.[name];
  if (rects) {
    attrs.aAtlasRect = plainF32(rects.uv ?? vertexCount * 4, 4);
    if (rects.uv2 && uv1Data) {
      attrs.aAtlasRect1 = plainF32(rects.uv2, 4);
      attrs.aSecUv = { ...uv1Data };
    }
  }

  // 一个索引包都没有的骨架 = 纯点集（高斯泼溅 / 无索引点云）：补「顶点即点」伪包
  let packs = geo.indexPackages ?? [];
  if (packs.length === 0 && vertexCount > 0) {
    packs = [
      {
        indexCount: 0,
        indexType: 0,
        useIndex: 0,
        primitiveType: POINT_PRIMITIVE_TYPE,
        indices: null,
        passNames: [],
      },
    ];
  }

  return {
    attrs,
    packs,
    instanced: vp.instanceIndex !== -1 && (vp.instanceMode === 16 || vp.instanceMode === 17),
  };
}

/**
 * 展开 S3M 管线双矩阵实例化（`instanceMode === 29`，官方 `InstancePipe`）。
 *
 * 每个管段 29 个 float（116B）：
 *   [0..11]  worldMatrix0（3×4 行主序，起点端面变换）
 *   [12..23] worldMatrix1（3×4 行主序，终点端面变换）
 *   [24..26] uv7 = [uStart, uEnd, radiusScale]
 *   [27]     RGBA8 实例色（secondary_colour）
 *   [28]     pickId（RGBA8）
 * 展开成单份合并网格后，天然兼容所有样式、拾取、描边、剖切与墨卡托烘焙，不增加着色器变体。
 */
function expandPipeInstance29(
  skeletonName: string,
  geoName: string,
  geo: GeoPackageEntry,
  asm: SkeletonAsm,
  pack: IndexPackage,
  matrix: number[] | null,
  compressAttributes: boolean
): PrimitiveData {
  const vp = geo.vertexPackage;
  const instCount = vp.instanceCount || 0;
  const tplVCount = vp.verticesCount || 0;
  const rawIdx = indexData(pack);
  const tri = triangulatePrimitive(pack.primitiveType, rawIdx, tplVCount);
  const tplIdx = tri.index;
  const tplIdxLen = tplIdx ? tplIdx.length : tplVCount;

  const totalV = tplVCount * instCount;
  const totalI = tplIdxLen * instCount;

  const posSrc = asm.attrs.position.array;
  const posStride = asm.attrs.position.components ?? 3;
  const nrmSrc = asm.attrs.normal?.array ?? null;
  const nrmScale = asm.attrs.normal ? normalScaleOf(asm.attrs.normal) : 1;
  const uvSrc = asm.attrs.uv?.array ?? null;
  const uvStride = asm.attrs.uv?.components ?? 2;
  const colSrc = asm.attrs.aColor.array;
  const colIsU8 = asm.attrs.aColor.array instanceof Uint8Array;

  const outPos = new Float32Array(totalV * 3);
  const outNrm = nrmSrc ? new Float32Array(totalV * 3) : null;
  const outUv = uvSrc ? new Float32Array(totalV * 2) : null;
  const outCol = compressAttributes ? new Uint8Array(totalV * 4) : new Float32Array(totalV * 4);
  const outBatch = new Float32Array(totalV).fill(-1);
  const outIdx = totalV > 65535 ? new Uint32Array(totalI) : new Uint16Array(totalI);

  const buf = vp.instanceBuffer!;
  const f32 = new Float32Array(buf.buffer, buf.byteOffset, instCount * 29);
  const u8 = new Uint8Array(buf.buffer, buf.byteOffset, instCount * 29 * 4);
  const instBatchIds = vp.instanceBatchIds;

  // 行主序 3×4 的上 3×3 转列主序 4×4 以复用 normalMatrixOf
  const row3x4ToCol4 = (base: number): number[] => [
    f32[base + 0]!, f32[base + 4]!, f32[base + 8]!, 0,
    f32[base + 1]!, f32[base + 5]!, f32[base + 9]!, 0,
    f32[base + 2]!, f32[base + 6]!, f32[base + 10]!, 0,
    f32[base + 3]!, f32[base + 7]!, f32[base + 11]!, 1,
  ];

  for (let inst = 0; inst < instCount; inst++) {
    const fOff = inst * 29;
    const bOff = fOff * 4;
    const uStart = f32[fOff + 24]!;
    const uEnd = f32[fOff + 25]!;
    const radiusScale = f32[fOff + 26]!;

    const cr = u8[bOff + 27 * 4]! / 255;
    const cg = u8[bOff + 27 * 4 + 1]! / 255;
    const cb = u8[bOff + 27 * 4 + 2]! / 255;
    const ca = u8[bOff + 27 * 4 + 3]! / 255;

    const batchVal = instBatchIds && inst < instBatchIds.length ? instBatchIds[inst]! : -1;
    const nMat0 = outNrm ? normalMatrixOf(row3x4ToCol4(fOff)) : null;
    const nMat1 = outNrm ? normalMatrixOf(row3x4ToCol4(fOff + 12)) : null;

    const vBase = inst * tplVCount;
    for (let v = 0; v < tplVCount; v++) {
      const dstV = vBase + v;
      const pOff = v * posStride;
      const rx = posSrc[pOff]! * radiusScale;
      const ry = posSrc[pOff + 1]!;
      const rz = posSrc[pOff + 2]!;

      const useEnd = uvSrc ? uvSrc[v * uvStride + 1]! > 0.5 : ry > 0.5;
      const mOff = useEnd ? fOff + 12 : fOff;

      // 官方 InstancePipe: realVertex * worldMatrix（行主序 3×4）
      outPos[dstV * 3] = f32[mOff + 0]! * rx + f32[mOff + 1]! * ry + f32[mOff + 2]! * rz + f32[mOff + 3]!;
      outPos[dstV * 3 + 1] = f32[mOff + 4]! * rx + f32[mOff + 5]! * ry + f32[mOff + 6]! * rz + f32[mOff + 7]!;
      outPos[dstV * 3 + 2] = f32[mOff + 8]! * rx + f32[mOff + 9]! * ry + f32[mOff + 10]! * rz + f32[mOff + 11]!;

      if (outNrm && nrmSrc) {
        const nx = nrmSrc[v * 3]! * nrmScale * radiusScale;
        const ny = nrmSrc[v * 3 + 1]! * nrmScale;
        const nz = nrmSrc[v * 3 + 2]! * nrmScale;
        const nm = useEnd ? nMat1! : nMat0!;
        const tx = nm[0]! * nx + nm[3]! * ny + nm[6]! * nz;
        const ty = nm[1]! * nx + nm[4]! * ny + nm[7]! * nz;
        const tz = nm[2]! * nx + nm[5]! * ny + nm[8]! * nz;
        // 逐顶点热路径：sqrt 比三参 Math.hypot 快 7 倍以上（法线经矩阵变换后模长在常态量级，无上溢风险）
        const inv = 1 / (Math.sqrt(tx * tx + ty * ty + tz * tz) || 1);
        outNrm[dstV * 3] = tx * inv;
        outNrm[dstV * 3 + 1] = ty * inv;
        outNrm[dstV * 3 + 2] = tz * inv;
      }

      if (outUv && uvSrc) {
        outUv[dstV * 2] = useEnd ? uEnd : uStart;
        outUv[dstV * 2 + 1] = uvSrc[v * uvStride]!;
      }

      const sr = (colSrc[v * 4] ?? (colIsU8 ? 255 : 1)) * (colIsU8 ? 1 / 255 : 1);
      const sg = (colSrc[v * 4 + 1] ?? (colIsU8 ? 255 : 1)) * (colIsU8 ? 1 / 255 : 1);
      const sb = (colSrc[v * 4 + 2] ?? (colIsU8 ? 255 : 1)) * (colIsU8 ? 1 / 255 : 1);
      const sa = (colSrc[v * 4 + 3] ?? (colIsU8 ? 255 : 1)) * (colIsU8 ? 1 / 255 : 1);
      if (outCol instanceof Uint8Array) {
        outCol[dstV * 4] = Math.round(sr * cr * 255);
        outCol[dstV * 4 + 1] = Math.round(sg * cg * 255);
        outCol[dstV * 4 + 2] = Math.round(sb * cb * 255);
        outCol[dstV * 4 + 3] = Math.round(sa * ca * 255);
      } else {
        outCol[dstV * 4] = sr * cr;
        outCol[dstV * 4 + 1] = sg * cg;
        outCol[dstV * 4 + 2] = sb * cb;
        outCol[dstV * 4 + 3] = sa * ca;
      }

      outBatch[dstV] = batchVal;
    }

    const iBase = inst * tplIdxLen;
    if (tplIdx) {
      for (let k = 0; k < tplIdxLen; k++) outIdx[iBase + k] = tplIdx[k]! + vBase;
    } else {
      for (let k = 0; k < tplIdxLen; k++) outIdx[iBase + k] = k + vBase;
    }
  }

  let normalAttr: PlainAttribute;
  if (outNrm) {
    normalAttr = compressAttributes
      ? { array: encodeNormalsToI16(plainF32(outNrm, 3), totalV), components: 3, normalized: true }
      : plainF32(outNrm, 3);
  } else {
    normalAttr = compressAttributes
      ? { array: computeVertexNormalsI16(outPos, outIdx, totalV, 3), components: 3, normalized: true }
      : plainF32(computeVertexNormals(outPos, outIdx, totalV, 3), 3);
  }

  const attrs: PrimitiveAttributes = {
    position: plainF32(outPos, 3),
    normal: normalAttr,
    ...(outUv ? { uv: plainF32(outUv, 2) } : {}),
    aColor: outCol instanceof Uint8Array
      ? { array: outCol, components: 4, normalized: true }
      : plainF32(outCol, 4),
    aBatchId: compressAttributes
      ? compressBatchIdAttr(plainF32(outBatch, 1), totalV)
      : plainF32(outBatch, 1),
  };

  return {
    skeletonName,
    geoNames: [geoName],
    primitiveType: 4,
    passNames: pack.passNames ?? [],
    matrix,
    vertexCount: totalV,
    indexCount: outIdx.length,
    attributes: attrs,
    index: outIdx,
    bounds: computeBounds(outPos, totalV, 3),
  };
}

function primitiveOf(
  skeletonName: string,
  geoName: string,
  geo: GeoPackageEntry,
  asm: SkeletonAsm,
  pack: IndexPackage,
  matrix: number[] | null,
  preIndex?: Uint16Array | Uint32Array | null,
  compressAttributes = false
): PrimitiveData {
  const vertexCount = geo.vertexPackage.verticesCount || 0;
  const rawIndex = preIndex !== undefined ? preIndex : indexData(pack);
  const tri = triangulatePrimitive(pack.primitiveType, rawIndex, vertexCount);
  const index = tri.index;
  const effectivePrimType = tri.primitiveType;
  const attrs: PrimitiveAttributes = { ...asm.attrs };
  const posStride = attrs.position.components ?? 3;
  // 数据没带法线的三角网格：必须按索引后的连续顶点算，否则法线朝向错乱甚至 NaN 死黑面
  if (!isLinePrimitive(effectivePrimType) && effectivePrimType !== POINT_PRIMITIVE_TYPE) {
    if (!attrs.normal) {
      attrs.normal = compressAttributes
        ? { array: computeVertexNormalsI16(attrs.position.array, index, vertexCount, posStride), components: 3, normalized: true }
        : plainF32(computeVertexNormals(attrs.position.array, index, vertexCount, posStride), 3);
    } else if (compressAttributes && !(attrs.normal.array instanceof Int16Array) && attrs.normal.components === 3) {
      attrs.normal = { array: encodeNormalsToI16(attrs.normal, vertexCount), components: 3, normalized: true };
    }
  }
  return {
    skeletonName,
    geoNames: [geoName],
    primitiveType: effectivePrimType,
    passNames: pack.passNames ?? [],
    matrix,
    vertexCount,
    indexCount: index ? index.length : (pack.indexCount || 0),
    attributes: attrs,
    index,
    bounds: computeBounds(attrs.position.array, vertexCount, posStride),
  };
}

/**
 * 丢弃「同单体、同位置、同绕向」的重复三角形。
 *
 * 为什么需要：OSGB 转出来的 S3M 里确实存在**模型自重叠**。实测
 * `3D-BIMbuilding-2` 的 `Tile_-85071_248749_0000` 中 geo E2F8F0 有 7156 个三角形，
 * 其中 2276 个与前面某个三角形的三个顶点坐标完全相同（4 位小数，0.1 mm 内），
 * `Tile_-85071_248750_0000` 的 geo 386340 是 58/156 —— 文件级统计，不是我们合批造出来的。
 *
 * 两个共面三角形各自光栅化时深度值只差最后几位，深度缓冲分不出谁在前，
 * 屏幕上就是一片斜向摩尔纹（用户说的「模型重叠的斜线」）；若两份材质不同，
 * 还会随绘制顺序闪成另一种颜色。
 *
 * 只丢**同 batchId** 的重复：跨单体的重叠是数据本身两个单体压在一起，
 * 丢掉任何一个都会让那个 SMID 变得不可见 / 不可拾取，只能留给业务层处理。
 *
 * @param quantum 顶点坐标量化步长（米）。1 mm 足以合并「同一条边」的重复，
 *                又不会误伤真正相邻的两个面。
 */
/** 整数三元组字典序比较：a < b 返回负，a > b 返回正，相等返回 0 */
function cmpI3(ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
  if (ax !== bx) return ax - bx;
  if (ay !== by) return ay - by;
  return az - bz;
}

/** 回退路径：超大坐标（量化值超 int32）或极罕见非有限坐标时沿用字符串哈希 */
function dropCoincidentTrianglesFallback(
  index: Uint16Array | Uint32Array,
  positions: ArrayLike<number>,
  batchIds: ArrayLike<number> | null,
  inv: number,
  triCount: number,
  stride = 3
): { index: Uint16Array | Uint32Array; dropped: number } {
  const keyOf = (v: number): string => {
    const o = v * stride;
    return `${Math.round(positions[o] * inv)},${Math.round(positions[o + 1] * inv)},${Math.round(positions[o + 2] * inv)}`;
  };
  const seen = new Set<string>();
  const out = new (index instanceof Uint32Array ? Uint32Array : Uint16Array)(index.length);
  let w = 0;
  let dropped = 0;
  for (let t = 0; t < triCount; t++) {
    const a = index[t * 3];
    const b = index[t * 3 + 1];
    const c = index[t * 3 + 2];
    const ka = keyOf(a);
    const kb = keyOf(b);
    const kc = keyOf(c);
    let k1 = ka, k2 = kb, k3 = kc;
    if (kb <= ka && kb <= kc) {
      k1 = kb; k2 = kc; k3 = ka;
    } else if (kc <= ka && kc <= kb) {
      k1 = kc; k2 = ka; k3 = kb;
    }
    const key = `${k1}|${k2}|${k3}${batchIds ? `#${batchIds[a]}` : ''}`;
    if (seen.has(key)) {
      dropped++;
      continue;
    }
    seen.add(key);
    out[w++] = a;
    out[w++] = b;
    out[w++] = c;
  }
  if (dropped === 0) return { index, dropped: 0 };
  return { index: out.slice(0, w) as Uint16Array | Uint32Array, dropped };
}

/** 复用缓冲：避免每瓦片重复向堆申请大数组 */
let _dedupQPos = new Int32Array(0);
let _dedupBuckets = new Int32Array(0);

export function dropCoincidentTriangles(
  index: Uint16Array | Uint32Array,
  positions: ArrayLike<number>,
  batchIds: ArrayLike<number> | null,
  quantum = 1e-3,
  stride = 3
): { index: Uint16Array | Uint32Array; dropped: number } {
  const triCount = Math.floor(index.length / 3);
  if (triCount === 0) return { index, dropped: 0 };
  // quantum <= 0 时 `inv` 是 Infinity：所有顶点量化成 "Infinity"，整块三角面被当成
  // 「同一个面」全删。宁可原样返回，也不要静默把几何删空。
  if (!(quantum > 0) || !Number.isFinite(quantum)) return { index, dropped: 0 };

  const step = stride >= 3 ? Math.floor(stride) : 3;
  const inv = 1 / quantum;
  const vertCount = Math.floor(positions.length / step);
  // 编码 `(keptIdx << 2) | rot` 需要 keptIdx < 2^29，且所有量化坐标需落在 int32 范围内
  if (triCount > 0x1fffffff || vertCount === 0) {
    return dropCoincidentTrianglesFallback(index, positions, batchIds, inv, triCount, step);
  }

  const qLen = vertCount * 3;
  if (_dedupQPos.length < qLen) {
    _dedupQPos = new Int32Array(qLen);
  }
  const qPos = _dedupQPos;
  const INT32_SAFE = 2147483640;
  if (step === 3) {
    for (let i = 0; i < qLen; i++) {
      const q = Math.round(positions[i] * inv);
      if (!(q >= -INT32_SAFE && q <= INT32_SAFE)) {
        return dropCoincidentTrianglesFallback(index, positions, batchIds, inv, triCount, step);
      }
      qPos[i] = q;
    }
  } else {
    for (let v = 0; v < vertCount; v++) {
      const src = v * step;
      const dst = v * 3;
      const qx = Math.round(positions[src] * inv);
      const qy = Math.round(positions[src + 1] * inv);
      const qz = Math.round(positions[src + 2] * inv);
      if (
        !(qx >= -INT32_SAFE && qx <= INT32_SAFE) ||
        !(qy >= -INT32_SAFE && qy <= INT32_SAFE) ||
        !(qz >= -INT32_SAFE && qz <= INT32_SAFE)
      ) {
        return dropCoincidentTrianglesFallback(index, positions, batchIds, inv, triCount, step);
      }
      qPos[dst] = qx;
      qPos[dst + 1] = qy;
      qPos[dst + 2] = qz;
    }
  }

  // 开放寻址哈希表：容量取 >= triCount * 2 的 2 的幂，负载因子 <= 0.5
  let cap = 64;
  const minCap = triCount * 2;
  while (cap < minCap) cap <<= 1;
  if (_dedupBuckets.length < cap) {
    _dedupBuckets = new Int32Array(cap);
  }
  const buckets = _dedupBuckets;
  buckets.fill(-1, 0, cap);
  const mask = cap - 1;

  const out = new (index instanceof Uint32Array ? Uint32Array : Uint16Array)(index.length);
  let w = 0;
  let kept = 0;
  let dropped = 0;
  const hasBatch = batchIds !== null;

  for (let t = 0; t < triCount; t++) {
    const base = t * 3;
    const a = index[base];
    const b = index[base + 1];
    const c = index[base + 2];
    if (a >= vertCount || b >= vertCount || c >= vertCount) {
      return dropCoincidentTrianglesFallback(index, positions, batchIds, inv, triCount, step);
    }
    const ao = a * 3, bo = b * 3, co = c * 3;
    const ax = qPos[ao], ay = qPos[ao + 1], az = qPos[ao + 2];
    const bx = qPos[bo], by = qPos[bo + 1], bz = qPos[bo + 2];
    const cx = qPos[co], cy = qPos[co + 1], cz = qPos[co + 2];

    // 把数值序最小的顶点转到首位，保持绕向（与原字符串字典序旋转同构）
    let x1 = ax, y1 = ay, z1 = az;
    let x2 = bx, y2 = by, z2 = bz;
    let x3 = cx, y3 = cy, z3 = cz;
    let rot = 0;
    if (cmpI3(bx, by, bz, ax, ay, az) <= 0 && cmpI3(bx, by, bz, cx, cy, cz) <= 0) {
      x1 = bx; y1 = by; z1 = bz;
      x2 = cx; y2 = cy; z2 = cz;
      x3 = ax; y3 = ay; z3 = az;
      rot = 1;
    } else if (cmpI3(cx, cy, cz, ax, ay, az) <= 0 && cmpI3(cx, cy, cz, bx, by, bz) <= 0) {
      x1 = cx; y1 = cy; z1 = cz;
      x2 = ax; y2 = ay; z2 = az;
      x3 = bx; y3 = by; z3 = bz;
      rot = 2;
    }

    const bid = hasBatch ? batchIds[a] : 0;
    // 32 位整型混合哈希（全整数位运算，无字符串分配）
    let h = Math.imul(x1, 73856093) ^ Math.imul(y1, 19349663) ^ Math.imul(z1, 83492791);
    h = Math.imul(h ^ x2, 0x9e3779b1) ^ Math.imul(y2, 0x85ebca6b) ^ Math.imul(z2, 0xc2b2ae35);
    h = Math.imul(h ^ x3, 0x27d4eb2f) ^ Math.imul(y3, 0x165667b1) ^ Math.imul(z3, 0x9e3779b9);
    if (hasBatch) h = Math.imul(h ^ (bid | 0), 0x85ebca6b);
    h ^= h >>> 16;

    let slot = h & mask;
    let dup = false;
    while (true) {
      const entry = buckets[slot];
      if (entry === -1) {
        buckets[slot] = (kept << 2) | rot;
        break;
      }
      const prevTri = entry >>> 2;
      const prevBase = prevTri * 3;
      const p0 = out[prevBase];
      if (!hasBatch || batchIds[p0] === bid) {
        const prevRot = entry & 3;
        const pa = prevRot === 0 ? p0 : prevRot === 1 ? out[prevBase + 1] : out[prevBase + 2];
        const pb = prevRot === 0 ? out[prevBase + 1] : prevRot === 1 ? out[prevBase + 2] : p0;
        const pc = prevRot === 0 ? out[prevBase + 2] : prevRot === 1 ? p0 : out[prevBase + 1];
        const pao = pa * 3, pbo = pb * 3, pco = pc * 3;
        if (
          qPos[pao] === x1 && qPos[pao + 1] === y1 && qPos[pao + 2] === z1 &&
          qPos[pbo] === x2 && qPos[pbo + 1] === y2 && qPos[pbo + 2] === z2 &&
          qPos[pco] === x3 && qPos[pco + 1] === y3 && qPos[pco + 2] === z3
        ) {
          dup = true;
          break;
        }
      }
      slot = (slot + 1) & mask;
    }

    if (dup) {
      dropped++;
      continue;
    }
    out[w++] = a;
    out[w++] = b;
    out[w++] = c;
    kept++;
  }
  if (dropped === 0) return { index, dropped: 0 };
  return { index: out.slice(0, w) as Uint16Array | Uint32Array, dropped };
}

/**
 * 为瓦片内无贴图、非 PBR、非水面、完全不透明的普通材质构造等效合批签名。
 *
 * 城市白模（如重庆白模 `CityBuiMat1..8` / `TOPMat` / `OSGBEmpty`）常在单块瓦片里声明 8~10 个
 * 仅名字不同、渲染参数 100% 相同的纯色材质，直接按名称分桶会把单块瓦片拆成 10 个 Mesh / Draw Call。
 * 这里只在「渲染层 `GeometryBuilder.makeMaterial` 产出的材质参数完全一致」时归并到同一桶，
 * 任何贴图、PBR、水面、透明、颜色/粗糙度/裁剪面差异全部保留原材质名独立成桶。
 */
function buildCanonicalMaterialKeyMap(materialsDoc: unknown): {
  keys: Map<string, string>;
  order: Map<string, number>;
} {
  const keys = new Map<string, string>();
  const order = new Map<string, number>();
  if (!materialsDoc) return { keys, order };
  const rawList = Array.isArray(materialsDoc)
    ? materialsDoc
    : ((materialsDoc as { materials?: unknown; material?: unknown }).materials ??
        (materialsDoc as { materials?: unknown; material?: unknown }).material);
  if (!Array.isArray(rawList) || rawList.length < 2) return { keys, order };

  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i] as Record<string, any> | null | undefined;
    if (!entry || typeof entry !== 'object') continue;
    const inner = (entry.material && typeof entry.material === 'object' ? entry.material : entry) as Record<string, any>;
    const m =
      inner.pass && typeof inner.pass === 'object'
        ? { ...inner.pass, name: inner.name ?? inner.pass.name, id: inner.id ?? inner.pass.id, type: inner.type ?? inner.pass.type }
        : inner;
    const name = m.name ?? m.id;
    if (typeof name !== 'string' || !name || order.has(name)) continue;
    order.set(name, i);

    // 必须显式声明了 diffuse 才参与等效归并（空壳占位材质保持各自独立与文件顺序 renderOrder）
    const d = m.diffuse;
    if (!d || typeof d !== 'object') continue;

    // PBR 或带自定义着色器的材质不参与等效合并
    if (
      String(m.type ?? '').toUpperCase() === 'PBR' ||
      m.pbrMetallicRoughness != null ||
      m.pbrSpecularGlossiness != null ||
      m.metallicFactor !== undefined ||
      m.roughnessFactor !== undefined ||
      m.baseColor !== undefined ||
      m.baseColorFactor !== undefined ||
      m.baseColorTextureIndex !== undefined ||
      m.metallicRoughnessTextureIndex !== undefined ||
      m.normalTextureIndex !== undefined ||
      m.normalTexture !== undefined ||
      m.emissiveTextureIndex !== undefined ||
      m.emissiveTexture !== undefined ||
      m.emissiveFactor !== undefined ||
      m.occlusionTextureIndex !== undefined ||
      m.occlusionTexture !== undefined ||
      m.vertexShaderName ||
      m.fragmentShaderName
    ) {
      continue;
    }

    // 任一纹理单元声明了有效贴图/水面名（非空 id / url / textureName）就不合并
    const rawUnits = m.textureStates ?? m.textureunitstates;
    let hasTextureRef = false;
    if (Array.isArray(rawUnits)) {
      for (let u = 0; u < rawUnits.length; u++) {
        const rawU = rawUnits[u];
        const unit = rawU?.textureunitstate ?? rawU?.textureUnitState ?? rawU;
        if (!unit) continue;
        const tid = unit.name ?? unit.id ?? unit.textureName ?? unit.url ?? '';
        if (typeof tid === 'string' && tid.trim().length > 0) {
          hasTextureRef = true;
          break;
        }
      }
    }
    if (hasTextureRef) continue;

    // 仅合并完全不透明材质
    const alphaMode = String(m.alphaMode ?? '').toLowerCase();
    if (alphaMode && alphaMode !== 'opaque') continue;
    if (m.transparentsorting === true) continue;

    const dr = typeof d.r === 'number' && Number.isFinite(d.r) ? d.r : 1;
    const dg = typeof d.g === 'number' && Number.isFinite(d.g) ? d.g : 1;
    const db = typeof d.b === 'number' && Number.isFinite(d.b) ? d.b : 1;
    const da = typeof d.a === 'number' && Number.isFinite(d.a) ? d.a : 1;
    if (da < 0.999) continue;

    const rough =
      typeof m.shininess === 'number' && Number.isFinite(m.shininess) && m.shininess > 0
        ? Math.max(0.15, 1 - m.shininess / 128)
        : 0.95;
    const cull = String(m.cullMode ?? '').toUpperCase();
    const side = cull === 'CULL_BACK' || cull === 'BACKWARD' ? 'F' : cull === 'CULL_FRONT' ? 'B' : 'D';

    keys.set(
      name,
      `__eq__:${Math.round(dr * 10000)},${Math.round(dg * 10000)},${Math.round(db * 10000)}|${Math.round(rough * 10000)}|${side}`
    );
  }
  return { keys, order };
}

/** 判定顶点色缓冲是否存在半透明顶点（防止不透明与半透明顶点误合批把整片白模拖进透明队列） */
function hasTransparentVertexAlpha(aColor: PlainAttribute | undefined): boolean {
  const arr = aColor?.array;
  if (!arr || arr.length < 4) return false;
  if (arr instanceof Uint8Array) {
    for (let i = 3; i < arr.length; i += 4) {
      if (arr[i]! < 254) return true;
    }
    return false;
  }
  for (let i = 3; i < arr.length; i += 4) {
    if (arr[i]! < 0.999) return true;
  }
  return false;
}

/**
 * 瓦片几何组装入口。与 GeometryBuilder 的摆放/分组逻辑逐位对齐，
 * 但只产出纯数据 —— three 包装在渲染层。
 */
export function assembleTileGeometry(tile: ParsedTile, options: AssembleOptions = {}): TileGeometryData {
  const batching = options.batching !== false;
  const compressAttributes = options.compressAttributes === true;
  const skipped: string[] = [];
  const stats: TileGeometryStats = { vertices: 0, instanced: 0, edgeLines: 0, skipped };

  const skeletons = new Map<string, SkeletonAsm>();
  for (const [name, geo] of Object.entries(tile.geoPackage ?? {})) {
    const asm = assembleSkeleton(name, geo, tile, skipped, options);
    if (asm) {
      skeletons.set(name, asm);
      stats.vertices += geo.vertexPackage.verticesCount || 0;
    }
  }

  const primitives: PrimitiveData[] = [];
  const batchGroups = new Map<string, Candidate[]>();
  const canonicalMats = batching ? buildCanonicalMaterialKeyMap(tile.materials) : null;
  let placed = 0;

  const emit = (p: PrimitiveData): void => {
    if (isLinePrimitive(p.primitiveType)) stats.edgeLines++;
    primitives.push(p);
  };
  const group = (candidate: Candidate): void => {
    const rawKey = candidate.passNames[0] ?? '__default__';
    const baseKey = canonicalMats?.keys.get(rawKey) ?? rawKey;
    const matKey = hasTransparentVertexAlpha(candidate.attrs.aColor) ? `${baseKey}#va` : baseKey;
    let list = batchGroups.get(matKey);
    if (!list) {
      list = [];
      batchGroups.set(matKey, list);
    }
    list.push(candidate);
  };

  const hasAnimations = (tile.groupNode?.pageLods ?? []).some((p) => !!p.animations);
  const placeOrGroup = (
    name: string,
    geo: GeoPackageEntry,
    asm: SkeletonAsm,
    pi: number,
    matrix: number[] | null,
    patchIndex?: number
  ): void => {
    const pack = asm.packs[pi];
    const vp = geo.vertexPackage;
    const isPipe29 =
      vp.instanceIndex !== -1 &&
      vp.instanceMode === 29 &&
      !!vp.instanceBuffer &&
      (vp.instanceCount ?? 0) > 0;
    if (isPipe29 && !isLinePrimitive(pack.primitiveType) && pack.primitiveType !== POINT_PRIMITIVE_TYPE) {
      stats.instanced++;
      const p = expandPipeInstance29(name, name, geo, asm, pack, matrix, compressAttributes);
      if (patchIndex !== undefined) p.patchIndex = patchIndex;
      emit(p);
      placed++;
      return;
    }
    const isInstanced = asm.instanced && !!vp.instanceBuffer && (vp.instanceCount ?? 0) > 0;
    const isSkinned = !!(asm.attrs.skinIndex && asm.attrs.skinWeight);
    if (isLinePrimitive(pack.primitiveType) || isInstanced || isSkinned || hasAnimations) {
      if (isInstanced) stats.instanced++;
      const p = primitiveOf(name, name, geo, asm, pack, matrix, undefined, compressAttributes);
      if (patchIndex !== undefined) p.patchIndex = patchIndex;
      emit(p);
      placed++;
      return;
    }
    const rawIdx = indexData(pack);
    const tri = triangulatePrimitive(pack.primitiveType, rawIdx, vp.verticesCount || 0);
    if (batching && tri.primitiveType === 4) {
      group({
        attrs: asm.attrs,
        index: tri.index,
        pack: tri.primitiveType === pack.primitiveType ? pack : { ...pack, primitiveType: 4, indexCount: tri.indexCount },
        vertexCount: vp.verticesCount || 0,
        indexCount: tri.index ? tri.index.length : (pack.indexCount || 0),
        name,
        geo,
        matrix,
        passNames: pack.passNames ?? [],
        primitiveType: 4,
      });
      placed++;
      return;
    }
    const p = primitiveOf(name, name, geo, asm, pack, matrix, rawIdx, compressAttributes);
    if (patchIndex !== undefined) p.patchIndex = patchIndex;
    emit(p);
    placed++;
  };

  // 按 Geode 摆放：一个骨架可能被多个 geode 以不同矩阵引用
  for (const pageLod of tile.groupNode?.pageLods ?? []) {
    const geodes = pageLod.geodes ?? [];
    for (let gi = 0; gi < geodes.length; gi++) {
      const geode = geodes[gi]!;
      const matrix = geode.matrix && geode.matrix.length === 16 ? geode.matrix : null;
      for (const name of geode.skeletonNames ?? []) {
        const asm = skeletons.get(name);
        if (!asm) continue;
        const geo = tile.geoPackage[name];
        if (!geo) continue;
        for (let pi = 0; pi < asm.packs.length; pi++) {
          placeOrGroup(name, geo, asm, pi, matrix, gi);
        }
      }
    }
  }

  // 兜底：没有被任何 geode 引用的骨架，按单位矩阵渲染，避免整块消失
  if (placed === 0) {
    for (const [name, asm] of skeletons) {
      const geo = tile.geoPackage[name];
      if (!geo) continue;
      for (let pi = 0; pi < asm.packs.length; pi++) {
        placeOrGroup(name, geo, asm, pi, null);
      }
    }
  }

  // 执行同材质几何合批
  if (batchGroups.size > 0) {
    for (const [matKey, list] of batchGroups) {
      stats.originalMeshes = (stats.originalMeshes ?? 0) + list.length;
      if (list.length === 1) {
        const c = list[0];
        emit(primitiveOf(c.name, c.name, c.geo, { attrs: c.attrs, packs: [], instanced: false }, c.pack, c.matrix, c.index, compressAttributes));
      } else {
        // 等效跨材质合批时按文件材质声明顺序稳定排序，保持 LEQUAL 共面胜负与分批次绘制一致
        if (matKey.startsWith('__eq__:') && canonicalMats && canonicalMats.order.size > 1) {
          list.sort(
            (a, b) =>
              (canonicalMats.order.get(a.passNames[0] ?? '') ?? 0) -
              (canonicalMats.order.get(b.passNames[0] ?? '') ?? 0)
          );
        }
        emit(mergeCandidates(list, compressAttributes));
      }
    }
  }

  // 数据自重叠：同单体、同位置、同绕向的重复三角形会互相压深度，出斜向摩尔纹。
  // 只在**单 geo** 的 primitive 上做：合批产物里多个 geo 的 batchId 各自从 0 起，
  // 混在一起会把「不同单体恰好共面」误判成同一条。
  // 默认开；显式关掉时连循环都不进（stats 里也不会出现 deduped）。
  if (options.dedupeCoincident !== false) {
    for (const p of primitives) {
      if (p.primitiveType !== 4 || !p.index) continue;
      if (p.geoNames.length > 1) continue;
      const positions = p.attributes.position?.array;
      if (!positions) continue;
      const batchIds = p.attributes.aBatchId?.array ?? null;
      const posStride = p.attributes.position.components ?? 3;
      const { index, dropped } = dropCoincidentTriangles(p.index, positions, batchIds, 1e-3, posStride);
      if (dropped > 0) {
        p.index = index;
        p.indexCount = index.length;
        stats.deduped = (stats.deduped ?? 0) + dropped;
      }
    }
  }

  // 逐顶点烘焙精确 Web 墨卡托（Issue #15）
  const tmpPoint = [0, 0, 0];
  if (options.bakeMercator && options.tileAnchor) {
    for (const p of primitives) {
      const positions = p.attributes.position?.array;
      if (!positions || p.vertexCount === 0) continue;
      const center = options.tileCenter ?? {
        x: p.bounds.sphereCenter[0],
        y: p.bounds.sphereCenter[1],
        z: p.bounds.sphereCenter[2],
      };
      // 分量数按实际（可能是 4）；带非单位矩阵的图元要先把矩阵烘进去再算 ——
      // 否则算出的是**局部**坐标的墨卡托偏移，而顶点在 GPU 上还要再乘一次矩阵，
      // 位置被变换两次（整块偏移到几公里外）。
      const comps = p.attributes.position?.components ?? 3;
      const m = p.matrix && !isIdentity4(p.matrix) ? p.matrix : null;
      let bakeSrc: ArrayLike<number> = positions;
      let bakeStride = comps;
      if (m) {
        const tmpPos = new Float32Array(p.vertexCount * 3);
        for (let i = 0; i < p.vertexCount; i++) {
          xformPoint(m, positions[i * comps], positions[i * comps + 1], positions[i * comps + 2], tmpPoint);
          tmpPos[i * 3] = tmpPoint[0];
          tmpPos[i * 3 + 1] = tmpPoint[1];
          tmpPos[i * 3 + 2] = tmpPoint[2];
        }
        bakeSrc = tmpPos;
        bakeStride = 3;
      }
      const offsets = bakeMercatorOffsets(bakeSrc, p.vertexCount, options.tileAnchor, center, bakeStride);
      p.attributes.aMercatorOffset = plainF32(offsets, 3);
    }
  }

  return { primitives, stats };
}
