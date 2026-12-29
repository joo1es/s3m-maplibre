/**
 * S3MB 瓦片解析器（S3M 1.0 / 2.0 / 3.0）
 *
 * 实现依据：SuperMap/s3m-spec 官方 S3M_SDK/S3M_JS/S3M_module/S3MParser/S3ModelParser.js
 * （Apache-2.0）+ Specification/S3MB/S3MBBinary.md。
 *
 * 与官方实现的差异：
 *   1. 不依赖 Cesium —— 输出纯数据对象，几何上传交给渲染层。
 *   2. 修复了官方 v3 非压缩分支把整个 ArrayBuffer（含文件头）当数据流的缺陷。
 *   3. Draco 点云 / MeshOpt 几何压缩都用内联 wasm 解码器还原，与标准骨架同路输出。
 */
import { BinaryReader, pushVertexAttr as pushAttr, safeJson } from './BinaryReader.js';
import { decompressPayload, type DecompressFn, type InflateFn } from './Decompress.js';
import { describeImageSize, isSaneImageSize } from './imageLimits.js';
import { parseDracoGeometry, setDracoDecoderLoader } from './Draco.js';
import { setCrunchDecoderLoader } from './CRNDecode.js';
import { parseMeshOptGeometry } from './MeshOpt.js';
export { setDracoDecoderLoader, setCrunchDecoderLoader };
export { setZstdDecompressor, decompressLZ4Frame, type DecompressFn, type InflateFn } from './Decompress.js';
export { parseSPZ, isSPZBuffer } from './SPZParser.js';
export { setKTX2TranscoderLoader, parseKTX2Container, decodeKTX2 } from './KTX2Decode.js';
export { setASTCDecoder } from './TextureDecode.js';
export { projectToLonLat, isSupportedProjectedEpsg, registerCrsConverter } from './CrsProjection.js';
import { applyCustomAttributeSemantics } from './CustomAttributes.js';
import { isS3M1Buffer, parseS3M1 } from './S3M1Parser.js';
import { isSPZBuffer, parseSPZ } from './SPZParser.js';
import type { DegradationKind } from './degradations.js';
import type {
  BoundingBox,
  GeoPackageEntry,
  Geode,
  GroupNode,
  IndexPackage,
  PageLOD,
  ParsedTile,
  PickEntry,
  S3MTexture,
  Vec3,
  VertexAttribute,
  VertexPackage,
} from './types.js';

export const S3M_VERSION = { V1: 1.0, V2: 2.0, V3: 3.0 } as const;

export const VertexTag = { UNKNOWN: 0, STANDARD: 1, COMPRESSED: 2, DRACO: 3 } as const;
export const VertexTagV3 = { STANDARD: 0, DRACO: 1, MESHOPT: 2 } as const;

const CompressOption = {
  VERTEX: 1,
  NORMAL: 2,
  VERTEX_COLOR: 4,
  SECOND_COLOR: 8,
  TEXCOORD: 16,
  TEXCOORD_IS_W: 32,
} as const;

const AttrTypeSize: Record<number, number> = { 0: 4, 1: 4, 2: 8, 3: 2 };
/**
 * 属性扩展的 `type` → 元素类型。缺了这张表时一律按 f32 解：
 * type=2（8 字节 double）会被当 4 字节读，type=3（u16）的步长按 4 算 ——
 * 一进 `deinterleave` 就 `RangeError`（尾顶点越界），或者读串位。
 */
const AttrTypeDType: Record<number, 'f32' | 'f64' | 'u16'> = { 0: 'f32', 1: 'f32', 2: 'f64', 3: 'u16' };

export interface ParseOptions {
  /** 自定义 zlib 解压实现，默认用 DecompressionStream('deflate')；Node 下传 zlib.inflateSync */
  inflate?: InflateFn;
  /** 自定义通用容器解压（覆盖全部非 0 的 compressedType，如 gzip / LZ4 / Zstd） */
  decompress?: DecompressFn;
  /** 逐段追踪偏移，调试解析用 */
  trace?: (section: string, detail?: unknown, offset?: number) => void;
  /** config.json 声明的顶点属性描述清单（用于语义重映射与维度判定） */
  vertexAttributeDescript?: unknown;
}

function newVertexPackage(): VertexPackage {
  return { vertexAttributes: [], attrLocation: {}, instanceCount: 0, instanceMode: 0, instanceIndex: -1, verticesCount: 0 };
}

/* ---------------------------------------------------------------- LOD 树 */

function parseGeode(r: BinaryReader): Geode {
  const matrix: number[] = new Array(16);
  for (let i = 0; i < 16; i++) matrix[i] = r.f64();
  return { matrix, skeletonNames: r.strings(r.u32()) };
}

function parsePageLOD(r: BinaryReader, version: number): PageLOD {
  const rangeValue = r.f32();
  const rangeMode = r.u16();
  const boundingSphere = { center: r.vec3f64(), radius: r.f64() };

  const pageLod: PageLOD = { rangeValue, rangeMode, boundingSphere, childTile: '', geodes: [] };

  if (version >= 3) {
    pageLod.obb = {
      center: r.vec3f64(),
      xExtent: r.vec3f64(),
      yExtent: r.vec3f64(),
      zExtent: r.vec3f64(),
    };
  }

  // childTile 里可能带 "Geometry" 后缀，官方在切分时去掉
  let childTile = r.string();
  const gi = childTile.indexOf('Geometry');
  if (gi !== -1) childTile = childTile.substring(0, gi);
  pageLod.childTile = childTile;

  const geodeCount = r.u32();
  for (let i = 0; i < geodeCount; i++) pageLod.geodes.push(parseGeode(r));

  if (version >= 3) {
    const animStr = r.string();
    if (animStr) {
      const parsed = safeJson(animStr) as PageLOD['animations'] | null;
      if (
        parsed &&
        typeof parsed === 'object' &&
        ((parsed.animationContents?.length ?? 0) > 0 ||
          (parsed.nodes?.length ?? 0) > 0 ||
          (parsed.skins?.length ?? 0) > 0)
      ) {
        pageLod.animations = parsed;
      }
    }
  }

  return pageLod;
}

/**
 * pageLOD 条目序列（无 streamSize 前缀）。
 * 经典 s3mb 的 groupNode 与 S3MBLOCK 的 shell 段共用这一段。
 */
export function parseGroupNodeEntries(r: BinaryReader, version: number): GroupNode {
  const count = r.u32();
  const pageLods: PageLOD[] = [];
  for (let i = 0; i < count; i++) pageLods.push(parsePageLOD(r, version));
  r.align4();
  return { pageLods };
}

export function parseGroupNode(r: BinaryReader, version: number): GroupNode {
  r.u32(); // streamSize
  return parseGroupNodeEntries(r, version);
}

/* ------------------------------------------------------------ 顶点数据包 */

/** 单块瓦片的顶点数上限：超过它只能是畸形长度字段（S3M1 那条路也用同一个量级） */
const MAX_VERTICES = 8_000_000;

/** @internal 仅供单测喂合成 buffer：畸形长度字段的上限校验 */
export function parseVertex(r: BinaryReader, vp: VertexPackage): void {
  const count = r.u32();
  vp.verticesCount = count;
  if (count === 0) return;
  const dim = r.u16();
  r.u16(); // stride 字段不可信，官方也忽略它
  // 畸形输入必须在这里拦住：`count = 0x3FFFFFFF` + `dim = 0` 时下面的 `bytes(0)` 合法，
  // 但把 verticesCount 记成 43 亿，随后 `parseVertexColor` 会 `new Uint8Array(count*4)`
  // —— 一次性 4.29 GB，页面直接 OOM 而不是报错。
  if (count > MAX_VERTICES || dim < 1 || dim > 4) {
    throw new Error(`[s3m] 顶点数据包异常：count=${count} dim=${dim}`);
  }
  pushAttr(vp, 'position', r.bytes(count * dim * 4), dim, dim * 4);
}

function parseNormal(r: BinaryReader, vp: VertexPackage): void {
  const count = r.u32();
  if (count <= 0) return;
  const dim = r.u16();
  const stride = r.u16();
  pushAttr(vp, 'normal', r.bytes(count * dim * 4), dim, stride || dim * 4);
}

function parseVertexColor(r: BinaryReader, vp: VertexPackage): void {
  const count = r.u32();
  let data: Uint8Array;
  if (count > 0) {
    r.u16(); // stride
    r.skip(2);
    data = r.bytes(count * 4);
  } else {
    // 缺省白色，保证 shader 拿得到 aColor
    data = new Uint8Array((vp.verticesCount || 0) * 4).fill(255);
  }
  pushAttr(vp, 'color', data, 4, 4, 0, undefined, 'u8');
}

function parseSecondColor(r: BinaryReader, vp: VertexPackage): void {
  const count = r.u32();
  if (count <= 0) return;
  r.u16();
  r.skip(2);
  pushAttr(vp, 'secondColor', r.bytes(count * 4), 4, 4, 0, undefined, 'u8');
}

function parseTexCoord(r: BinaryReader, vp: VertexPackage): void {
  const count = r.u16();
  r.skip(2);
  for (let i = 0; i < count; i++) {
    const n = r.u32();
    const dim = r.u16();
    const stride = r.u16();
    pushAttr(vp, i === 0 ? 'uv' : `uv${i + 1}`, r.bytes(n * dim * 4), dim, stride || dim * 4);
  }
}

/**
 * 实例化信息。官方按 dimension 分派：
 *   16    → 每实例一个 4x4 矩阵（另有 2/4 字节 per-instance 前缀，v3 与 v1/v2 不同）
 *   17/29 → 每实例一个矩阵 + 颜色
 * 其余情况按 dimension * count * 4 字节整体跳过。
 *
 * 导出**仅供单测**直接喂合成 buffer（不进 `index.ts`，不属于公共 API）。
 */
export function parseInstanceInfo(r: BinaryReader, vp: VertexPackage, version: number): void {
  const count = r.u16();
  r.skip(2);

  for (let i = 0; i < count; i++) {
    const instanceCount = r.u32();
    const dim = r.u16();

    if (dim === 16) {
      r.offset -= 2; // 官方此处回退 2 字节，perInstance 前缀直接计入行长
      // `version` 是 `Number(f32().toFixed(2))`，真实 v3 瓦片多为 **3.01 / 3.02**，
      // 严格判等 `=== 3` 会错取 4 字节前缀 → 每实例多读 2 字节，`instanceBuffer`
      // 整体错位 2 字节，后续流也跟着偏 `2 * instanceCount` 字节。
      const prefix = version >= 3 ? 2 : 4;
      const rowLen = dim * 4 + prefix;
      const total = instanceCount * rowLen;
      const raw = r.bytes(total);
      const clean = new Uint8Array(instanceCount * dim * 4);
      for (let k = 0; k < instanceCount; k++) {
        clean.set(raw.subarray(k * rowLen + prefix, k * rowLen + rowLen), k * dim * 4);
      }
      vp.instanceCount = instanceCount;
      vp.instanceMode = dim;
      vp.instanceBuffer = clean;
      vp.instanceIndex = 1;
      const byteStride = 64;
      pushAttr(vp, 'instanceMatrix0', clean, 4, byteStride, 0, 1);
      pushAttr(vp, 'instanceMatrix1', clean, 4, byteStride, 16, 1);
      pushAttr(vp, 'instanceMatrix2', clean, 4, byteStride, 32, 1);
      pushAttr(vp, 'instanceColor', clean, 4, byteStride, 48, 1);
    } else {
      r.u16(); // stride
      const total = instanceCount * dim * 4;
      if (dim === 17 || dim === 29) {
        vp.instanceCount = instanceCount;
        vp.instanceMode = dim;
        vp.instanceBuffer = r.bytesCopy(total);
        vp.instanceIndex = 1;
      } else {
        r.skip(total);
      }
    }
  }
}

export { applyCustomAttributeSemantics } from './CustomAttributes.js';

/** @internal 仅供单测喂合成 buffer：属性扩展的 dtype 分派 */
export function parseVertexAttrExtension(r: BinaryReader, vp: VertexPackage): VertexAttribute[] {
  const n = r.u32();
  const attrs: VertexAttribute[] = [];
  for (let i = 0; i < n; i++) {
    const count = r.u32();
    const dim = r.u16();
    const type = r.u16();
    const size = AttrTypeSize[type] ?? 4;
    const dtype = AttrTypeDType[type] ?? 'f32';
    attrs.push(pushAttr(vp, `custom${i}`, r.bytes(count * dim * size), dim, dim * size, 0, undefined, dtype));
  }
  return attrs;
}

function parseTangent(r: BinaryReader, vp: VertexPackage): void {
  const n = r.u32();
  if (n <= 0) return;
  const dim = r.u16();
  const stride = r.u16();
  if (n > MAX_VERTICES || dim < 3 || dim > 4) {
    throw new Error(`[s3m] 切线数据包异常：count=${n} dim=${dim}`);
  }
  pushAttr(vp, 'tangent', r.bytes(n * dim * 4), dim, stride || dim * 4);
}

function parseStandardSkeleton(r: BinaryReader, vp: VertexPackage, version: number, options?: ParseOptions): void {
  if (version >= 3) r.u32(); // streamSize

  parseVertex(r, vp);
  parseNormal(r, vp);
  parseVertexColor(r, vp);
  if (version < 3) parseSecondColor(r, vp);
  parseTexCoord(r, vp);
  parseInstanceInfo(r, vp, version);

  if (version >= 3) {
    const extAttrs = parseVertexAttrExtension(r, vp);
    const descript = r.string();
    vp.customVertexAttribute = descript ? safeJson(descript) : options?.vertexAttributeDescript;
    applyCustomAttributeSemantics(vp, extAttrs, options?.vertexAttributeDescript);
    r.align4();
    parseTangent(r, vp);
  }
}

function octDecodeI16(x: number, y: number, out: Float32Array, o: number): void {
  let px = x;
  let py = y;
  const z = 1 - Math.abs(px) - Math.abs(py);
  if (z < 0) {
    const t = (1 - Math.abs(py)) * (px < 0 ? -1 : 1);
    py = (1 - Math.abs(px)) * (py < 0 ? -1 : 1);
    px = t;
  }
  // 逐顶点热路径：三参 Math.hypot 约 15ns/次，sqrt 约 2ns；分量恒在 [-1,1]，无上溢风险
  const len = Math.sqrt(px * px + py * py + z * z) || 1;
  out[o] = px / len;
  out[o + 1] = py / len;
  out[o + 2] = z / len;
}

/** S3MB v2 量化压缩顶点（CompressOption.VERTEX = 1）：min + i16 * scale → Float32 */
function parseCompressVertex(r: BinaryReader, vp: VertexPackage): void {
  const count = r.u32();
  vp.verticesCount = count;
  if (count === 0) return;
  const dim = r.u16();
  r.u16(); // stride
  if (count > MAX_VERTICES || dim < 1 || dim > 4) {
    throw new Error(`[s3m] v2 压缩顶点数据包异常：count=${count} dim=${dim}`);
  }
  const scale = r.f32();
  const minX = r.f32();
  const minY = r.f32();
  const minZ = r.f32();
  const minW = r.f32();
  const mins = [minX, minY, minZ, minW];

  const raw = r.bytes(count * dim * 2);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = new Float32Array(count * dim);
  for (let i = 0; i < count; i++) {
    const base = i * dim;
    for (let c = 0; c < dim; c++) {
      const q = dv.getInt16((base + c) * 2, true);
      out[base + c] = mins[c]! + q * scale;
    }
  }
  pushAttr(vp, 'position', new Uint8Array(out.buffer), dim, dim * 4);
}

/** S3MB v2 压缩法线（CompressOption.NORMAL = 2）：2 × int16 八面体编码 → Float32 单位法线 */
function parseCompressNormal(r: BinaryReader, vp: VertexPackage): void {
  const count = r.u32();
  if (count <= 0) return;
  r.u16(); // normalDimension
  r.u16(); // normalStride
  if (count > MAX_VERTICES) {
    throw new Error(`[s3m] v2 压缩法线数量异常：count=${count}`);
  }
  const raw = r.bytes(count * 4);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const ox = dv.getInt16(i * 4, true) / 32767;
    const oy = dv.getInt16(i * 4 + 2, true) / 32767;
    octDecodeI16(ox, oy, out, i * 3);
  }
  pushAttr(vp, 'normal', new Uint8Array(out.buffer), 3, 12);
}

/** S3MB v2 压缩纹理坐标（CompressOption.TEXCOORD = 16）：min + i16 * scale + 可选 TexCoordZ */
function parseCompressTexCoord(r: BinaryReader, vp: VertexPackage): void {
  const count = r.u16();
  r.skip(2);
  for (let i = 0; i < count; i++) {
    const bNeedTexCoordZ = r.u8();
    r.skip(3);
    const n = r.u32();
    const dim = r.u16();
    r.u16(); // stride
    if (n > MAX_VERTICES || dim < 1 || dim > 4) {
      throw new Error(`[s3m] v2 压缩纹理坐标异常：count=${n} dim=${dim}`);
    }
    const scale = r.f32();
    const minX = r.f32();
    const minY = r.f32();
    const minZ = r.f32();
    const minW = r.f32();
    const mins = [minX, minY, minZ, minW];

    const raw = r.bytes(n * dim * 2);
    r.align4();
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const out = new Float32Array(n * dim);
    for (let v = 0; v < n; v++) {
      const base = v * dim;
      for (let c = 0; c < dim; c++) {
        out[base + c] = mins[c]! + dv.getInt16((base + c) * 2, true) * scale;
      }
    }
    pushAttr(vp, i === 0 ? 'uv' : `uv${i + 1}`, new Uint8Array(out.buffer), dim, dim * 4);

    if (bNeedTexCoordZ) {
      const zBytes = r.bytes(n * 4);
      if (i === 0) {
        pushAttr(vp, 'TextureCoordMatrix', zBytes, 1, 4, 0, undefined, 'f32');
      }
    }
  }
}

function parseCompressedSkeleton(r: BinaryReader, vp: VertexPackage, version: number): void {
  const flags = r.u32();
  vp.compressOptions = flags;

  if (flags & CompressOption.VERTEX) parseCompressVertex(r, vp);
  else parseVertex(r, vp);

  if (flags & CompressOption.NORMAL) parseCompressNormal(r, vp);
  else parseNormal(r, vp);

  parseVertexColor(r, vp);
  parseSecondColor(r, vp);

  if (flags & CompressOption.TEXCOORD) parseCompressTexCoord(r, vp);
  else parseTexCoord(r, vp);

  if (flags & CompressOption.TEXCOORD_IS_W) vp.textureCoordIsW = true;
  parseInstanceInfo(r, vp, version);
}

/* ---------------------------------------------------------------- 索引包 */

function parseIndexPackages(r: BinaryReader, version: number): IndexPackage[] {
  const count = r.u32();
  const packs: IndexPackage[] = [];

  for (let i = 0; i < count; i++) {
    if (version >= 3) r.u32(); // streamSize

    const indexCount = r.u32();
    const indexType = r.u8();
    const useIndex = r.u8();
    const primitiveType = r.u8();
    r.skip(1);

    let indices: Uint8Array | null = null;
    if (indexCount > 0) {
      const wide = indexType === 1 || indexType === 3;
      const size = wide ? 4 : 2;
      indices = r.bytes(indexCount * size);
      if (!wide && indexCount % 2 !== 0) r.skip(2); // 16 位奇数索引补齐
    }

    const passNames = r.strings(r.u32());
    r.align4();

    packs.push({ indexCount, indexType, useIndex, primitiveType, indices, passNames });
  }
  return packs;
}

/* ------------------------------------------------------------------ 骨架 */

/** v3 骨架条目末尾的包围盒大小：center + xExtent/yExtent/zExtent 各 3 个 float64 */
const OBB_V3_SIZE = 96;

/**
 * v3 骨架末尾的包围盒。
 *
 * v3.01 的实际数据在索引包之后、包围盒之前多了一个 4 字节字段（实测恒为 0，
 * 推测是线框几何的长度）。规范里没有写，标准骨架是否也有无法验证。
 *
 * 首选路径是 parseSkeletonEntries 里按 skeletonStreamSize 直接定位到「条目末尾
 * 96 字节」——那是生产端写死的权威边界，不用猜。这里只保留 streamSize 不可用时
 * （S3MBLOCK 内层、末条越界）的启发式兜底：读一遍看像不像包围盒，不像就跳 4 字节重读。
 *
 * 注意「不像」的判定必须只针对垃圾值（非有限 / 超出地球量级）：
 * 点云叶子瓦片只有一个点，extent 合法地为 0，退化包围盒是正常数据，
 * 不能因为 extent≈0 就认定错位 —— 否则流会整体偏 4 字节，
 * 下一个骨架的名字长度会读到 ASCII 数字上（如 858992690 = "2033"），
 * 直接 RangeError。
 */
function readV3BoundingBox(r: BinaryReader): BoundingBox {
  const start = r.offset;
  const box = r.boundingBox();
  if (isFiniteBox(box)) return box;
  // 流尾仅剩 96~99 字节时绝不 +4 重读，避免越界抛 RangeError 拖崩整块瓦片解析
  if (start + 4 + 96 > r.view.byteLength) return box;
  r.offset = start + 4;
  return r.boundingBox();
}

/** 只排除垃圾值； extent 为 0 的退化包围盒（单点点云）是合法数据 */
function isFiniteBox(box: { center: Vec3; xExtent: Vec3; yExtent: Vec3; zExtent: Vec3 }): boolean {
  const all = [box.center, box.xExtent, box.yExtent, box.zExtent];
  for (const v of all) {
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) return false;
    if (Math.abs(v.x) > 1e7 || Math.abs(v.y) > 1e7 || Math.abs(v.z) > 1e7) return false;
  }
  return true;
}

/**
 * 骨架条目序列（count 已由调用方语境决定是否读过）。
 * 经典 s3mb 与 S3MBLOCK 的骨架段都长这样，区别只是外层有没有 streamSize / 附加流。
 */
export async function parseSkeletonEntries(
  r: BinaryReader,
  version: number,
  trace?: ParseOptions['trace'],
  options?: ParseOptions
): Promise<Record<string, GeoPackageEntry>> {
  const count = r.u32();
  const geoPackage: Record<string, GeoPackageEntry> = {};

  for (let i = 0; i < count; i++) {
    // v3 起每块骨架自带 streamSize，覆盖「本字段之后 → 下一条记录开头」整段。
    // 这是唯一可靠的条目边界：几何段与末尾 OBB 之间可能还有对齐填充
    // （实测高斯泼溅/点云的多块瓦片里，第 3 块就比别块多 4 字节 pad），
    // 靠「读够固定长度」往后推会整条流错位。
    let entryEnd = -1;
    if (version >= 3) {
      const streamSize = r.u32();
      const end = r.offset + streamSize;
      if (streamSize >= OBB_V3_SIZE && end <= r.view.byteLength) entryEnd = end;
    }

    const name = r.string();
    r.align4();

    let tag: number = r.u32();
    if (version >= 3) {
      tag =
        tag === VertexTagV3.STANDARD ? VertexTag.STANDARD
        : tag === VertexTagV3.DRACO ? VertexTag.DRACO
        : tag === VertexTagV3.MESHOPT ? VertexTag.COMPRESSED
        : VertexTag.UNKNOWN;
    }

    const vp = newVertexPackage();
    let indexPackages: IndexPackage[] = [];

    if (tag === VertexTag.STANDARD) {
      parseStandardSkeleton(r, vp, version, options);
      indexPackages = parseIndexPackages(r, version);
    } else if (tag === VertexTag.COMPRESSED) {
      if (version >= 3) {
        // 索引包夹在块之间，不能拆成「先骨架后索引」两步读
        indexPackages = (await parseMeshOptGeometry(r, vp)).indexPackages;
      } else {
        parseCompressedSkeleton(r, vp, version);
        indexPackages = parseIndexPackages(r, version);
      }
    } else if (tag === VertexTag.DRACO) {
      // 点云分支：容器自带属性 uid 表，解出来的顶点即点，索引包由解析器合成
      indexPackages = await parseDracoGeometry(r, vp);
    } else {
      throw new Error(`[s3m] 未知骨架标记 ${tag}（${name}）`);
    }

    let obb: BoundingBox | undefined;
    if (version >= 3) {
      if (entryEnd >= 0 && entryEnd - r.offset >= OBB_V3_SIZE) {
        // OBB 恒定在条目末尾 96 字节：中间多出来的按填充丢掉，
        // 这样即使几何段里还有个我们没认出来的字段，也不会波及后面的记录
        const pad = entryEnd - r.offset - OBB_V3_SIZE;
        if (pad > 0) trace?.('  skelPad', pad, r.offset);
        r.offset = entryEnd - OBB_V3_SIZE;
        obb = readV3BoundingBox(r);
        r.offset = entryEnd;
      } else if (r.offset + OBB_V3_SIZE <= r.view.byteLength) {
        // 没有可用的 streamSize（S3MBLOCK 内层、或末条越界），只能按启发式读。
        // 但必须先确认**整块 96 字节都在**：`BinaryReader` 越界会抛（这是有意的边界
        // 防御），末条记录被截断时这里会直接把整块瓦片解析带崩，而不是「少一个 OBB」。
        obb = readV3BoundingBox(r);
      }
    }
    trace?.('  skel', name, r.offset);

    geoPackage[name] = { name, vertexPackage: vp, indexPackages, obb };
  }

  return geoPackage;
}

export async function parseSkeletons(
  r: BinaryReader,
  version: number,
  trace?: ParseOptions['trace'],
  options?: ParseOptions
): Promise<Record<string, GeoPackageEntry>> {
  const streamSize = r.u32();
  const skelEnd = streamSize > 0 ? Math.min(r.view.byteLength, r.offset + streamSize) : r.view.byteLength;
  const geoPackage = await parseSkeletonEntries(r, version, trace, options);

  // v1/v2 在骨架数组之后还有一段附加流。官方写法是
  //   bytesOffset += secColorSize; bytesOffset += 4;
  // 其中读取 secColorSize 时不推进指针，等价于「起点 + 长度 + 4」。
  // 此时 r.offset 已在长度字段之后，所以只补长度即可。
  // （S3MBLOCK 没有这一段——secondColor 在段目录里是独立条目）
  //
  // 实测部分 v2 白模（如 3D-XinBaiMo/一般家屋）骨架末尾附带了未声明长度的 AABB 块，
  // 导致 parseSkeletonEntries 结束时 r.offset < skelEnd；先对齐到段头声明的权威边界 skelEnd，
  // 再按旧口径读紧随其后的附加流（secColor），正常瓦片 r.offset === skelEnd 行为完全不变。
  if (version < 3) {
    if (streamSize > 0 && r.offset < skelEnd) {
      r.offset = skelEnd;
    }
    const extra = r.u32();
    r.skip(extra);
  }

  return geoPackage;
}

/* ------------------------------------------------------------------ 纹理 */

function parseTextures(r: BinaryReader): Record<string, S3MTexture> {
  const streamSize = r.u32();
  const start = r.offset;
  const end = Math.min(r.view.byteLength, start + streamSize);

  const count = r.u32();
  const textures: Record<string, S3MTexture> = {};
  /** 被丢弃的异常纹理（只用于最后 warn 一次，避免逐条刷屏） */
  const dropped: string[] = [];

  for (let i = 0; i < count; i++) {
    if (r.offset + 4 > end) {
      dropped.push(`…记录头被流尾截断（第 ${i}/${count} 条）`);
      break;
    }
    const code = r.string();
    r.align4(start);

    // 循环必须严格限定在 `streamSize` 之内：`count` 是 u32 直读，数据错位时
    // 可能是 4e9，继续读下去会把后面的段（骨架 / 几何）当成纹理头一路解析。
    if (r.offset + 24 > end) {
      dropped.push(`…记录被流尾截断（第 ${i}/${count} 条）`);
      break;
    }

    const level = r.u32();
    const width = r.u32();
    const height = r.u32();
    const compressType = r.u32();
    const dataSize = r.u32();
    const pixelFormat = r.u32();
    // 先**校验再拷贝**：旧实现无条件 `bytesCopy(dataSize)`，一个畸形长度就
    // 直接 new 出 4GB 的 Uint8Array（页面 OOM，而不是干净地丢掉这条记录）。
    if (dataSize < 0 || r.offset + dataSize > end) {
      dropped.push(`${code || '?'} dataSize=${dataSize} 越过纹理流尾`);
      break;
    }

    // 宽高是 u32 直读、没有校验。数据错位时这里是 4e9 这种值，下游
    // new Uint8Array(w*h*4) 会抛 RangeError 把**整页**拖崩（且报错和真 OOM
    // 无法区分）。丢掉这一条，代价只是这块瓦片少一张贴图。
    if (!isSaneImageSize(width, height)) {
      dropped.push(`${code || '?'} ${describeImageSize(width, height)}`);
      r.skip(dataSize); // 跳过数据，保持流位置正确（否则下一条从图中间开始）
      continue;
    }
    const data = r.bytesCopy(dataSize);

    textures[code] = { code, level, width, height, compressType, pixelFormat, data };
  }

  if (dropped.length) {
    console.warn(
      `[s3m] 丢弃 ${dropped.length} 张尺寸异常的纹理（超过 ${'16384'}px 或 256MB）：`,
      dropped.slice(0, 5)
    );
  }

  r.offset = end;
  return textures;
}

/* ------------------------------------------------------------ 材质与拾取 */

function parseMaterials(r: BinaryReader): unknown {
  const len = r.u32();
  const str = new TextDecoder('utf-8').decode(r.bytes(len));
  return str ? JSON.parse(str) : [];
}

/**
 * 单体化信息。非实例化数据里每个单体对应一段连续的顶点区间，
 * 这里把它展开成逐顶点的 batchId 属性，渲染层可直接做 GPU picking。
 */
export function parsePickInfo(
  r: BinaryReader,
  options: number,
  geoPackage: Record<string, GeoPackageEntry>,
  version: number
): Record<string, unknown> | null {
  let flags = options;
  if ((flags & 1) !== 1) return null;

  if (version >= 3) flags = r.u32();
  if ((flags & 1) !== 1) return null;

  const streamSize = r.u32();
  // 段末偏移交给 entries：缺几何体时（v3 以前的记录布局无从判断）可以整段跳过，
  // 而不是把后面的字节当成单体信息接着读
  return parsePickInfoEntries(r, geoPackage, version, r.offset + streamSize);
}

/**
 * 单体化条目序列（无 flags / streamSize 前缀）。
 * 经典 s3mb 在流内自带 streamSize；S3MBLOCK 的段目录里没有，由调用方按目录切好传入。
 */
export function parsePickInfoEntries(
  r: BinaryReader,
  geoPackage: Record<string, GeoPackageEntry>,
  version: number,
  /** 段末偏移（含）；缺省 = 读到 Buffer 末尾。缺几何体时用它兜底跳过本段 */
  endOffset?: number
): Record<string, unknown> {
  const count = r.u32();
  const result: Record<string, unknown> = {};

  for (let i = 0; i < count; i++) {
    const geometryName = r.string();
    const geo = geoPackage[geometryName];
    const selectCount = r.u32();
    const pickInfo: Record<number, PickEntry> = {};
    if (!geo) {
      // 这条几何体不在本瓦片里（跨块引用 / 导出缺件）。**必须把 selectCount 条记录
      // 消费掉**，否则流指针停在半条记录上，后面所有几何体的 SMID → 批次号全串位
      // （症状是点 A 楼选中 B 楼）。
      //
      // 每条记录的形状：`u32 id + u32 子项数`，然后每条子项：
      //   · 非实例化：vertexOffset(u32) + vertexCount(u32)
      //   · 实例化：  instanceId(u32)，version ≥ 3 时再跟一个 u32
      // 两者在 v3 下都是 8 字节/条，可以直接按 2 个 u32 跳过；v3 以前的实例化布局
      // 只有 4 字节/条，缺少几何体就无从判断，只能整段放弃（宁可少几条单体信息，
      // 也不要把后面的数据当成单体解析）。
      if (version >= 3) {
        for (let j = 0; j < selectCount; j++) {
          r.u32(); // id
          const n = r.u32();
          for (let k = 0; k < n; k++) {
            r.u32();
            r.u32();
          }
        }
      } else {
        r.offset = endOffset ?? r.offset + r.remaining;
        return result;
      }
      continue;
    }

    const vp = geo.vertexPackage;
    const instanced = vp.instanceIndex !== -1;

    if (!instanced) {
      // 默认 **-1**（「没有绑到任何单体」），不能是 0：`Float32Array` 零初始化会把
      // 所有没被任何单体覆盖的顶点都算成 0 号单体 —— 选中 / 改色 / 隐藏 0 号单体时
      // 这些顶点会一起跟着变。着色器里 `batchVar >= 0.0` 才是「有单体」，
      // 实例化路径（`instanceBatchIds`）与 `TileGeometry` 也一律填 -1。
      const batchIds = new Float32Array(vp.verticesCount || 0).fill(-1);
      for (let j = 0; j < selectCount; j++) {
        const id = r.u32();
        const segCount = r.u32();
        const entry: PickEntry = { batchId: j, segments: [] };
        pickInfo[id] = entry;
        for (let k = 0; k < segCount; k++) {
          const vertexOffset = r.u32();
          const vertexCount = r.u32();
          entry.segments!.push({ vertexOffset, vertexCount });
          batchIds.fill(j, vertexOffset, vertexOffset + vertexCount);
        }
      }
      pushAttr(vp, 'batchId', new Uint8Array(batchIds.buffer), 1, 4, 0, undefined, 'f32');
    } else {
      const instanceCount = vp.instanceCount;
      const instanceBatchIds = new Float32Array(instanceCount).fill(-1);
      for (let j = 0; j < selectCount; j++) {
        const id = r.u32();
        const n = r.u32();
        const entry: PickEntry = { instanceIds: [], instanceBatchId: j };
        pickInfo[id] = entry;
        for (let k = 0; k < n; k++) {
          const instanceId = r.u32();
          if (version >= 3) r.u32();
          if (instanceId >= 0 && instanceId < instanceCount) {
            entry.instanceIds!.push(instanceId);
            instanceBatchIds[instanceId] = j;
          }
        }
      }
      // 实例化的单体粒度是「逐实例」的，不能塞进逐顶点属性：
      // 顶点数（base mesh）和实例数根本不是一个量级，长度对不上会被 three 当成坏 buffer。
      vp.instanceBatchIds = instanceBatchIds;
    }

    geo.pickInfo = pickInfo;
    result[geometryName] = pickInfo;
  }

  return result;
}

/* ------------------------------------------------------------------ 入口 */

/**
 * 容器层面的永久错误（格式不认识、重试一万次也不会变好）。
 * 瓦片调度看到 permanent 就不再退避重试，免得反复重下一整块瓦片。
 */
export class S3MFormatError extends Error {
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = 'S3MFormatError';
  }
}

export async function parseS3MB(arrayBuffer: ArrayBuffer, options: ParseOptions = {}): Promise<ParsedTile> {
  // S3M 1.x（SuperMapCache，.s3m）不是「float32 版本号开头」的容器：头 4 字节是魔数
  // s3m\0，紧接 zlib。不当场分流的话，这 4 字节会被读成 1e-38 的「版本号」，再把 zlib
  // 头当压缩长度，最后报出 RangeError: Invalid typed array length 这种看不出根因的错。
  // 容器与结构标定见 S3M1Parser.ts。
  if (isS3M1Buffer(arrayBuffer)) return parseS3M1(arrayBuffer, options);
  if (isSPZBuffer(arrayBuffer)) return parseSPZ(arrayBuffer);

  // 识别常见非 S3MB 容器，直接抛出永久错误（S3MFormatError），避免走无意义的退避重试或误导性解压报错
  if (arrayBuffer.byteLength >= 8) {
    const headDv = new DataView(arrayBuffer);
    // OpenSceneGraph 原生二进制 (.osgb)：magic = 0x6C910EA1, 0x1AFB4545（实测 3D-saercibao_dantihua_*）
    if (headDv.getUint32(0, true) === 0x6c910ea1 && headDv.getUint32(4, true) === 0x1afb4545) {
      throw new S3MFormatError(
        '[s3m] 文件是 OpenSceneGraph 原生二进制 (.osgb)，非 S3M/S3MB 格式；请在服务端导出为 S3M 缓存'
      );
    }
    const b0 = headDv.getUint8(0);
    if (b0 === 0x3c /* '<' */ || b0 === 0x7b /* '{' */) {
      throw new S3MFormatError('[s3m] 瓦片响应不是 S3MB 二进制（收到 HTML/XML/JSON 文本，请检查服务端路径或权限）');
    }
  }

  const trace = options.trace;
  const r = new BinaryReader(arrayBuffer);
  if (r.remaining < 8) {
    throw new S3MFormatError(`[s3m] S3MB 文件头截断（仅 ${arrayBuffer.byteLength} 字节）`);
  }

  const rawVer = r.f32();
  const version = Number(rawVer.toFixed(2));
  if (!Number.isFinite(version) || version < 0.5 || version > 10) {
    throw new S3MFormatError(`[s3m] 非法 S3MB 版本号：${rawVer}（可能不是 S3MB 容器）`);
  }

  let compressedType = 0;
  if (version >= 3) compressedType = r.u32();
  if (version >= 2) r.u32(); // uncompressedSize
  const compressedSize = r.u32();
  if (compressedSize > r.remaining) {
    throw new S3MFormatError(
      `[s3m] S3MB 压缩载荷长度越界：声明 ${compressedSize} 字节，实际剩余 ${r.remaining} 字节`
    );
  }

  const payload = new Uint8Array(arrayBuffer, r.base + r.offset, compressedSize);

  const raw = await decompressPayload(payload, compressedType, {
    inflate: options.inflate,
    decompress: options.decompress,
    allowUncompressed: version >= 3,
  });

  const t = new BinaryReader(raw.buffer as ArrayBuffer, raw.byteOffset ?? 0, raw.byteLength);

  const fileOptions = t.u32();
  trace?.('fileOptions', fileOptions, t.offset);
  const groupNode = parseGroupNode(t, version);
  trace?.('groupNode', groupNode.pageLods.length, t.offset);
  const geoPackage = await parseSkeletons(t, version, trace, options);
  trace?.('skeletons', Object.keys(geoPackage).length, t.offset);
  const textures = parseTextures(t);
  trace?.('textures', Object.keys(textures).length, t.offset);
  const materials = parseMaterials(t);
  trace?.('materials', t.offset);
  const pickInfo = parsePickInfo(t, fileOptions, geoPackage, version);
  trace?.('pickInfo', t.offset);

  let extensions: unknown;
  if (version >= 3) {
    const s = t.string();
    extensions = s ? JSON.parse(s) : undefined;
  } else if (version >= 2 && t.remaining === 4 && t.view.getUint32(t.offset, true) === 0) {
    // 部分 S3MB v2.0 导出工具在末尾附带 4 字节空 extensions 长度 0（实测 3D-CQmodel / 3D-OlympicGreen_Plan 等 13 组线上服务）
    t.u32();
  }

  // 3DGS：泼溅参数（gsScale / gsRotation）的量化格式已经标定（见 core/GaussianSplat.ts），
  // 正常数据会被渲染成各向异性的高斯片，**这不再是降级**。
  // 只有「数据声称自己是 3DGS、但骨架里根本没有这两条流」时才退回点渲染 ——
  // 那种情况没有任何东西可以补，只能如实上报，而不是画一堆点让人猜。
  const degradations: DegradationKind[] = [];
  const gs = (extensions as { GaussianSplatting?: { isGaussianSplatting?: boolean } } | undefined)
    ?.GaussianSplatting;
  if (gs?.isGaussianSplatting) {
    const hasSplatStreams = Object.values(geoPackage).some((e) =>
      e.vertexPackage.vertexAttributes.some(
        (a) => a.semantic === 'gsScale' || a.semantic === 'gsRotation'
      )
    );
    if (!hasSplatStreams) degradations.push('gaussian-splatting-points');
  }

  return {
    version,
    compressedType,
    options: fileOptions,
    groupNode,
    geoPackage,
    textures,
    materials,
    pickInfo,
    extensions,
    ...(degradations.length > 0 ? { degradations } : {}),
    bytesRead: t.offset,
    bytesTotal: t.view.byteLength,
  };
}

export type { VertexAttribute };
