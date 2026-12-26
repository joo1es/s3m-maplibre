/**
 * S3M v3 Draco 几何压缩（Skeleton 的 Draco 分支）
 *
 * 与 MeshOpt 一样，这里的布局不是照规范写的 —— 规范里的 Draco 分支描述和实际数据
 * 对不上，字段顺序是从真实瓦片逐字节标定出来的（两个瓦片 5 个骨架完全一致，
 * 且用 payloadSize / dracoSize / "DRACO" magic / skeletonStreamSize 四重自校验）。
 *
 * 二进制布局（v3.01 实测，偏移以 tag 字段之后为 0）：
 * ```
 * u32  payloadSize          // 覆盖 [本字段之后 .. 条目末尾 OBB 之前]
 * u32  unknown = 32         // 实测恒 32，语义未知
 * i32  posUniqueId          // draco 属性 uid，POSITION；-1 = 无
 * i32  normalUniqueId       // -1 = 无
 * i32  colorUniqueId        // -1 = 无
 * i32  secondColorUniqueId
 * u32  texCoordCount        // 自定义属性个数，实测 3
 * i32  texCoordUniqueIds[texCoordCount]   // 各自定义属性的 draco uid
 * u32  vertexAttrCount      // 实测恒 0
 * u32  dracoSize
 * byte draco[dracoSize]     // 标准 draco 比特流，开头 5 字节是 "DRACO" magic
 * pad4
 * String descript           // {"PointCloudClassCode":2,"PointCloudIntensity":1,"VertexWeight":0}
 * pad4
 * f64  obb[12]              // ← 由调用方 parseSkeletonEntries 统一按条目末尾读
 * ```
 *
 * descript 的 value 是「自定义属性在 texCoordUniqueIds 里的下标」：
 * VertexWeight→uid2(float 高度)、PointCloudIntensity→uid3、PointCloudClassCode→uid4。
 * uid1 没被 descript 引用（实测是 0~29 的 uint32，用途不明）。
 *
 * 官方 SDK 的 `parseDracoSkeleton` 字段顺序不一样（多了 materialCount，且
 * `version === 3` 的判定对 3.01 瓦片不成立），实际解析不了这个服务，所以以实测为准。
 */
import { type BinaryReader, pushVertexAttr, safeJson } from './BinaryReader.js';
import { POINT_CLOUD_CLASS_COLORS as CLASS_COLORS } from './CustomAttributes.js';
import type { IndexPackage, VertexPackage } from './types.js';
import type { DracoMesh, DracoModule, DracoPointAttribute, DracoPointCloud } from '../vendor/draco_decoder.module.js';

/* ------------------------------------------------------------ draco 枚举（本地副本） */

/** draco::GeometryAttribute::Type */
const ATTR_POSITION = 0;
const ATTR_NORMAL = 1;
const ATTR_COLOR = 2;
const ATTR_TEX_COORD = 3;

/** draco::DataType（DT_INVALID = 0 占位） */
const DT_INT8 = 1;
const DT_UINT8 = 2;
const DT_INT16 = 3;
const DT_UINT16 = 4;
const DT_INT32 = 5;
const DT_UINT32 = 6;
const DT_FLOAT32 = 9;
const DT_FLOAT64 = 10;

/** draco::EncodedGeometryType */
const GEOM_POINT_CLOUD = 0;
const GEOM_TRIANGULAR_MESH = 1;

const DRACO_MAGIC = 'DRACO';

/** primitiveType = 1：点云包（渲染层据此走 THREE.Points） */
const POINT_PRIMITIVE = 1;

/** primitiveType = 4：三角网格包（渲染层据此走 THREE.Mesh，对应 gl.TRIANGLES） */
const TRIANGLE_PRIMITIVE = 4;

/** 单个 skeleton 的点数上限，防头读错时开出天文数字的缓冲 */
const MAX_POINTS = 64 * 1024 * 1024;

/* ------------------------------------------------------------ 解码器 */

let decoderPromise: Promise<DracoModule> | null = null;
let customDracoLoader: (() => Promise<DracoModule>) | null = null;

/**
 * 注入外部 Draco 解码器加载函数（例如从业务自身 CDN 按需拉取，以便在自定义打包中剥离内联 Wasm）；
 * 传 `null` 恢复默认的按需内联加载。默认未注入时行为与旧版逐字一致。
 */
export function setDracoDecoderLoader(loader: (() => Promise<DracoModule>) | null): void {
  customDracoLoader = loader;
  decoderPromise = null;
}

/**
 * 懒加载 Draco 解码器（默认 wasm 内联，约 266KB）。
 * 只有真正遇到 Draco 瓦片时才会编译，标准 / MeshOpt 瓦片不受影响。
 */
export function loadDracoDecoder(): Promise<DracoModule> {
  if (!decoderPromise) {
    const start = customDracoLoader
      ? customDracoLoader()
      : import('../vendor/draco_decoder.module.js').then((mod) => mod.default());
    decoderPromise = start.catch((e) => {
      // 失败必须清掉缓存：否则一次网络抖动（wasm 模块加载失败）之后，
      // 同一个 rejected Promise 会被后续每一块 Draco 瓦片复用 —— 整层永久报同一个错，
      // 刷新页面才恢复。
      decoderPromise = null;
      throw e;
    });
  }
  return decoderPromise;
}

/* ------------------------------------------------------------ 属性取值 */

/** embind 数组包装：只暴露逐个取值 */
interface DracoScalarArray {
  size(): number;
  GetValue(index: number): number;
}

/**
 * 把 draco 的一个属性读成 JS 数组。
 *
 * 不能直接把 JS TypedArray 传给 `GetAttribute*ForAllPoints`：embind 会把期望
 * 对象的参数原样透传，TypedArray 没有 `.ptr` 就变成 undefined，wasm 侧写不进
 * 数据，函数却照样返回 true（实测取出来全是 0）。只能逐个 GetValue ——
 * 6 千点 × 3 分量实测 3.5ms，可以接受。
 *
 * 量化 / 八面体变换由 draco 解码时自动还原，这里拿到的是最终值。
 */
function readAttribute(
  draco: DracoModule,
  decoder: InstanceType<DracoModule['Decoder']>,
  geometry: DracoPointCloud,
  attr: DracoPointAttribute
): Float32Array | Int8Array | Uint8Array | Int16Array | Uint16Array | Int32Array | Uint32Array | null {
  const comps = Math.max(1, attr.num_components());
  const n = geometry.num_points() * comps;
  // `n` 是乘出来的：num_points 有 MAX_POINTS 兜底，但 comps 没有上限（畸形头可以是 1000）。
  // 分配前先拦一道，否则 `new Float32Array(n)` 直接抛 RangeError。
  if (!Number.isInteger(n) || n < 0 || n > MAX_POINTS * 4) return null;

  let src: DracoScalarArray | null = null;
  try {
    let out: Float32Array | Int8Array | Uint8Array | Int16Array | Uint16Array | Int32Array | Uint32Array;
    let ok: boolean;

    const dMod = draco as DracoModule & {
      DracoInt8Array?: new () => DracoScalarArray;
      DracoInt16Array?: new () => DracoScalarArray;
    };
    const dec = decoder as InstanceType<DracoModule['Decoder']> & {
      GetAttributeInt8ForAllPoints?: (g: DracoPointCloud, a: DracoPointAttribute, s: never) => boolean;
      GetAttributeInt16ForAllPoints?: (g: DracoPointCloud, a: DracoPointAttribute, s: never) => boolean;
      GetAttributeInt32ForAllPoints?: (g: DracoPointCloud, a: DracoPointAttribute, s: never) => boolean;
    };

    switch (attr.data_type()) {
      case DT_FLOAT32:
      case DT_FLOAT64:
        src = new draco.DracoFloat32Array();
        ok = decoder.GetAttributeFloatForAllPoints(geometry, attr, src as never);
        out = new Float32Array(n);
        break;
      case DT_INT8:
        if (dMod.DracoInt8Array && dec.GetAttributeInt8ForAllPoints) {
          src = new dMod.DracoInt8Array();
          ok = dec.GetAttributeInt8ForAllPoints(geometry, attr, src as never);
          out = new Int8Array(n);
        } else {
          src = new draco.DracoInt32Array();
          ok = dec.GetAttributeInt32ForAllPoints?.(geometry, attr, src as never) ?? false;
          out = new Int8Array(n);
        }
        break;
      case DT_UINT8:
        src = new draco.DracoUInt8Array();
        ok = decoder.GetAttributeUInt8ForAllPoints(geometry, attr, src as never);
        out = new Uint8Array(n);
        break;
      case DT_INT16:
        if (dMod.DracoInt16Array && dec.GetAttributeInt16ForAllPoints) {
          src = new dMod.DracoInt16Array();
          ok = dec.GetAttributeInt16ForAllPoints(geometry, attr, src as never);
          out = new Int16Array(n);
        } else {
          src = new draco.DracoInt32Array();
          ok = dec.GetAttributeInt32ForAllPoints?.(geometry, attr, src as never) ?? false;
          out = new Int16Array(n);
        }
        break;
      case DT_UINT16:
        src = new draco.DracoUInt16Array();
        ok = decoder.GetAttributeUInt16ForAllPoints(geometry, attr, src as never);
        out = new Uint16Array(n);
        break;
      case DT_INT32:
        src = new draco.DracoInt32Array();
        ok = dec.GetAttributeInt32ForAllPoints?.(geometry, attr, src as never) ?? false;
        out = new Int32Array(n);
        break;
      case DT_UINT32:
        src = new draco.DracoUInt32Array();
        ok = decoder.GetAttributeUInt32ForAllPoints(geometry, attr, src as never);
        out = new Uint32Array(n);
        break;
      default:
        return null;
    }

    if (!ok) return null;
    const size = Math.min(src.size(), n);
    for (let i = 0; i < size; i++) out[i] = src.GetValue(i);
    return out;
  } finally {
    // Draco*Array 是 new 出来的，占 wasm 堆；不解引用会一直涨。
    // 放 finally：分配 out 抛错、或读取中途抛错时也要释放（以前这两条路径都漏了）。
    if (src) {
      try { draco.destroy(src); } catch { /* 某些构建没有 destroy */ }
    }
  }
}

/** 抽取前 3 分量打包成紧密 Float32Array（draco 偶尔按 >3 分量存位置/法线/尺度） */
function copyVec3(raw: Float32Array, numPoints: number, comps: number): Float32Array {
  const out = new Float32Array(numPoints * 3);
  for (let p = 0; p < numPoints; p++) {
    const o = p * comps;
    out[p * 3] = raw[o] ?? 0;
    out[p * 3 + 1] = raw[o + 1] ?? 0;
    out[p * 3 + 2] = raw[o + 2] ?? 0;
  }
  return out;
}

/** @internal 仅供单测：颜色归一化（u8/u16/u32/f32 × RGB/RGBA） */
export function decodeColorRgba8(
  raw: Float32Array | Int8Array | Uint8Array | Int16Array | Uint16Array | Int32Array | Uint32Array,
  numPoints: number,
  comps: number
): Uint8Array {
  const out = new Uint8Array(numPoints * 4);
  const isFloat = raw instanceof Float32Array;
  // 整数色可能是 u8 / u16 / u32：后两者按各自量程归一化。
  // 之前直接把 u16/u32 写进 Uint8Array —— 相当于 mod 256，颜色整片乱掉。
  const maxValue = raw instanceof Uint16Array ? 65535 : raw instanceof Uint32Array ? 4294967295 : 255;
  const toByte = (v: number): number =>
    isFloat ? clamp255(v) : Math.round(Math.max(0, Math.min(1, v / maxValue)) * 255);
  for (let p = 0; p < numPoints; p++) {
    const o = p * comps;
    out[p * 4] = toByte(raw[o] ?? (isFloat ? 1 : maxValue));
    out[p * 4 + 1] = toByte(raw[o + 1] ?? (isFloat ? 1 : maxValue));
    out[p * 4 + 2] = toByte(raw[o + 2] ?? (isFloat ? 1 : maxValue));
    // 四分量时 alpha 必须真的取过来 —— 浮点颜色的 alpha 也是 0..1，之前写死 255
    // 等于把所有半透明点云变实心。
    out[p * 4 + 3] = comps >= 4 ? toByte(raw[o + 3] ?? (isFloat ? 1 : maxValue)) : 255;
  }
  return out;
}

/* ------------------------------------------------------------ 分类着色 */
// 分类色带统一维护在 CustomAttributes.ts（POINT_CLOUD_CLASS_COLORS），Draco 与 MeshOpt 共用。

/* ------------------------------------------------------------ 骨架 */

/**
 * 读取一个 Draco 压缩的 Skeleton。
 *
 * 点云没有索引包（顶点即点），但渲染层是「有 indexPackages 才建几何」，
 * 所以这里合成一个 primitiveType = 1 的空点包，让下游走 THREE.Points 路径。
 *
 * 包围盒不在这里读：调用方 parseSkeletonEntries 统一按 skeletonStreamSize
 * 定位到条目末尾的 OBB，各分支行为保持一致。
 */
export async function parseDracoGeometry(r: BinaryReader, vp: VertexPackage): Promise<IndexPackage[]> {
  const draco = await loadDracoDecoder();

  /* ---- 1. 容器头 ---- */

  const payloadSize = r.u32();
  const payloadStart = r.offset;
  r.u32(); // 实测恒 32，语义未知

  const posUniqueId = r.i32();
  const normalUniqueId = r.i32();
  const colorUniqueId = r.i32();
  const secondColorUniqueId = r.i32();

  const texCoordCount = r.u32();
  if (texCoordCount > 16) {
    throw new Error(`[s3m] Draco 自定义属性个数异常：texCoordCount=${texCoordCount}`);
  }
  const texCoordUniqueIds: number[] = [];
  for (let i = 0; i < texCoordCount; i++) texCoordUniqueIds.push(r.i32());

  const vertexAttrCount = r.u32();
  if (vertexAttrCount > 16) {
    throw new Error(`[s3m] Draco 扩展属性个数异常：vertexAttrCount=${vertexAttrCount}`);
  }
  const vertexAttrUniqueIds: number[] = [];
  for (let i = 0; i < vertexAttrCount; i++) vertexAttrUniqueIds.push(r.i32());

  // 兼容两种 Draco 容器头布局：
  //   A) v3.01 点云/3DGS 实测布局：紧接 dracoSize + "DRACO" magic（无 materialCount）
  //   B) 官方 ParseDraco.js 网格布局：先读 materialCount + passNames[] + align4，再读 dracoSize + "DRACO" magic
  // 用 "DRACO" magic 精确判别，两条路零歧义。
  const checkMagicAt = (off: number): boolean =>
    off + 5 <= r.view.byteLength &&
    r.view.getUint8(off) === 0x44 && // D
    r.view.getUint8(off + 1) === 0x52 && // R
    r.view.getUint8(off + 2) === 0x41 && // A
    r.view.getUint8(off + 3) === 0x43 && // C
    r.view.getUint8(off + 4) === 0x4f; // O

  const passNames: string[] = [];
  if (!checkMagicAt(r.offset + 4)) {
    const saved = r.offset;
    const matCount = r.u32();
    if (matCount > 0 && matCount <= 16) {
      let ok = true;
      const names: string[] = [];
      for (let i = 0; i < matCount; i++) {
        if (r.remaining < 4) { ok = false; break; }
        const sLen = r.view.getUint32(r.offset, true);
        if (sLen > 1024 || sLen + 4 > r.remaining) { ok = false; break; }
        names.push(r.string());
      }
      if (ok) {
        r.align4();
        if (checkMagicAt(r.offset + 4)) {
          passNames.push(...names);
        } else {
          r.offset = saved;
        }
      } else {
        r.offset = saved;
      }
    } else {
      r.offset = saved;
    }
  }

  const dracoSize = r.u32();
  if (dracoSize < 16 || dracoSize > r.remaining) {
    throw new Error(`[s3m] Draco 流长度异常：dracoSize=${dracoSize}，剩余 ${r.remaining} 字节`);
  }

  const data = r.bytes(dracoSize);
  // 头读错时这里必然对不上，比让 wasm 报一句看不懂的错有用
  if (String.fromCharCode(...data.subarray(0, 5)) !== DRACO_MAGIC) {
    throw new Error('[s3m] Draco 流缺少 "DRACO" magic，容器头解析错位');
  }
  r.align4();

  const descript = r.string();
  r.align4();

  // 自定义属性 uid → 语义名：{"PointCloudClassCode":2,...} 的 value 可能是
  // texCoordUniqueIds 下标（点云/3DGS）或 vertexAttrUniqueIds 下标（网格）
  const customNames = new Map<number, string>();
  try {
    const map = JSON.parse(descript) as Record<string, number>;
    for (const [name, idx] of Object.entries(map)) {
      const uid = vertexAttrUniqueIds.length > 0 ? vertexAttrUniqueIds[idx] : texCoordUniqueIds[idx];
      if (uid !== undefined) customNames.set(uid, name);
    }
  } catch {
    // descript 不是 JSON 也不影响渲染，只是自定义属性没名字
  }
  vp.customVertexAttribute = descript ? safeJson(descript) : undefined;

  if (payloadSize > 0) {
    const consumed = r.offset - payloadStart;
    if (consumed !== payloadSize) {
      // 条目末尾由 streamSize 兜着，错位不会波及后面的骨架，只提示
      console.warn(`[s3m] Draco 载荷长度不符：声明 ${payloadSize}，实读 ${consumed}`);
    }
  }

  /* ---- 2. 解码 ---- */

  const decoder = new draco.Decoder();
  try {
    const geomType = decoder.GetEncodedGeometryType(data);

    if (geomType === GEOM_TRIANGULAR_MESH) {
      // 三角网格分支：draco mesh 内部自带面索引，不需要容器里的 IndexPackage
      // 官方 S3ModelParser 对 Draco 分支的索引包解析阶段是空操作（see Issue #5）
      const mesh = new draco.Mesh();
      try {
        return decodeDracoMesh(
          draco,
          decoder,
          mesh,
          data,
          vp,
          posUniqueId,
          normalUniqueId,
          colorUniqueId,
          secondColorUniqueId,
          texCoordUniqueIds,
          customNames,
          passNames
        );
      } finally {
        try { draco.destroy(mesh); } catch { /* ignore */ }
      }
    }

    // 点云分支（GEOM_POINT_CLOUD）或其他未知类型
    const geometry = new draco.PointCloud();
    try {
    if (geomType !== GEOM_POINT_CLOUD) {
      // 未知几何类型：warn 并降级为空包，避免整层崩溃
      console.warn(`[s3m] Draco 未知几何类型 ${geomType}，跳过该骨架`);
      vp.verticesCount = 0;
      return [makePack(POINT_PRIMITIVE)];
    }

    const status = decoder.DecodeArrayToPointCloud(data, data.length, geometry);
    if (!status.ok()) throw new Error(`[s3m] Draco 解码失败：${status.error_msg()}`);

    const numPoints = geometry.num_points();
    if (!Number.isInteger(numPoints) || numPoints < 0 || numPoints > MAX_POINTS) {
      throw new Error(`[s3m] Draco 点数异常：${numPoints}`);
    }
    if (numPoints === 0) {
      vp.verticesCount = 0;
      return [makePack(POINT_PRIMITIVE)];
    }

    /* ---- 3. 属性装配 ---- */

    let classCode: Uint8Array | null = null;

    for (let i = 0; i < geometry.num_attributes(); i++) {
      const attr = decoder.GetAttribute(geometry, i);
      const uid = attr.unique_id();
      const comps = Math.max(1, attr.num_components());

      if (uid === posUniqueId || attr.attribute_type() === ATTR_POSITION) {
        if (attr.data_type() !== DT_FLOAT32) {
          throw new Error(`[s3m] Draco 位置属性不是 float32（dt=${attr.data_type()}）`);
        }
        const raw = readAttribute(draco, decoder, geometry, attr) as Float32Array | null;
        if (!raw) throw new Error('[s3m] Draco 位置属性读取失败');
        pushVertexAttr(vp, 'position', new Uint8Array(copyVec3(raw, numPoints, comps).buffer), 3, 12, 0, undefined, 'f32');
        continue;
      }

      if (uid === colorUniqueId || attr.attribute_type() === ATTR_COLOR) {
        const raw = readAttribute(draco, decoder, geometry, attr);
        if (raw) pushVertexAttr(vp, 'color', decodeColorRgba8(raw, numPoints, comps), 4, 4, 0, undefined, 'u8');
        continue;
      }

      if (uid === normalUniqueId || attr.attribute_type() === ATTR_NORMAL) continue;

      // 自定义属性：分类码给点云着色，3DGS 的两条泼溅流要无损透传到渲染层。
      // Draco 版本里它们是已解码的 f32 真实值（GS_Scale 米制半轴、GS_Rotation (w,x,y,z) 单位四元数），
      // 与 MeshOpt 的 u8 log 量化不同，不能反量化回去。
      const name = customNames.get(uid);
      if (name === 'PointCloudClassCode' && comps === 1) {
        const raw = readAttribute(draco, decoder, geometry, attr);
        if (raw) {
          // 实测部分 Draco 点云（如 3D-DianYunFenLei/LAS_3_4）将 PointCloudClassCode 存为 Float32Array，
          // 必须兼容浮点与整型两种编码。
          classCode = new Uint8Array(numPoints);
          for (let p = 0; p < numPoints; p++) {
            const v = raw[p] ?? 0;
            classCode[p] = Number.isFinite(v) ? Math.max(0, Math.min(255, Math.round(v))) : 0;
          }
        }
      } else if (name === 'GS_Scale' || name === 'GS_Rotation') {
        const raw = readAttribute(draco, decoder, geometry, attr);
        if (raw instanceof Float32Array) {
          if (name === 'GS_Scale' && comps >= 3) {
            pushVertexAttr(vp, 'gsScale', new Uint8Array(copyVec3(raw, numPoints, comps).buffer), 3, 12, 0, undefined, 'f32');
          } else if (name === 'GS_Rotation' && comps >= 4) {
            // 官方内部 (w,x,y,z) → three 的 (x,y,z,w)，与 decodeRotation 的输出契约一致
            const out = new Float32Array(numPoints * 4);
            for (let p = 0; p < numPoints; p++) {
              const o = p * comps;
              out[p * 4] = raw[o + 1] ?? 0;
              out[p * 4 + 1] = raw[o + 2] ?? 0;
              out[p * 4 + 2] = raw[o + 3] ?? 0;
              out[p * 4 + 3] = raw[o] ?? 0;
            }
            pushVertexAttr(vp, 'gsRotation', new Uint8Array(out.buffer), 4, 16, 0, undefined, 'f32');
          }
        }
      }
    }

    if (vp.attrLocation.position === undefined) {
      throw new Error('[s3m] Draco 点云缺少 position 属性');
    }

    // 数据自带有效 RGB 顶点色优先；缺失或全黑占位色 (0,0,0,255) 且带分类码时，用分类色带烘一份 RGBA8
    if (classCode) {
      const existingColorIdx = vp.attrLocation.color;
      const existingColor = existingColorIdx !== undefined ? vp.vertexAttributes[existingColorIdx] : undefined;
      let isAllBlack = !existingColor?.data;
      if (!isAllBlack && existingColor?.data) {
        const d = existingColor.data;
        isAllBlack = true;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i]! > 0 || d[i + 1]! > 0 || d[i + 2]! > 0) {
            isAllBlack = false;
            break;
          }
        }
      }
      if (isAllBlack) {
        const out = new Uint8Array(numPoints * 4);
        for (let p = 0; p < numPoints; p++) {
          const c = CLASS_COLORS[classCode[p]!] ?? CLASS_COLORS[0]!;
          out[p * 4] = c[0];
          out[p * 4 + 1] = c[1];
          out[p * 4 + 2] = c[2];
          out[p * 4 + 3] = 255;
        }
        if (existingColor) {
          existingColor.data = out;
        } else {
          pushVertexAttr(vp, 'color', out, 4, 4, 0, undefined, 'u8');
        }
      }
    }

    vp.verticesCount = numPoints;
    return [makePack(POINT_PRIMITIVE)];
    } finally {
      // embind 对象占的是 wasm 堆，不显式释放会一直涨
      try {
        draco.destroy(geometry);
      } catch {
        // 某些构建没有 destroy，忽略
      }
    }
  } finally {
    try {
      draco.destroy(decoder);
    } catch {
      // 某些构建没有 destroy，忽略
    }
  }
}

/* ------------------------------------------------------------ 工具 */

function makePack(
  primitiveType: number,
  indicesBytes: Uint8Array | null = null,
  indexCount = 0,
  indexType = 0,
  passNames: string[] = []
): IndexPackage {
  return {
    indexCount,
    indexType,
    useIndex: primitiveType === TRIANGLE_PRIMITIVE ? 1 : 0,
    primitiveType,
    indices: indexCount > 0 ? indicesBytes : null,
    passNames,
  };
}

/**
 * 解码 Draco TRIANGULAR_MESH 几何体，填充 VertexPackage 并返回带索引的 IndexPackage。
 * 调用方负责 destroy(decoder) 和 destroy(mesh)。
 */
function decodeDracoMesh(
  draco: DracoModule,
  decoder: InstanceType<DracoModule['Decoder']>,
  mesh: DracoMesh,
  data: Uint8Array,
  vp: VertexPackage,
  posUniqueId: number,
  normalUniqueId: number,
  colorUniqueId: number,
  secondColorUniqueId: number,
  texCoordUniqueIds: readonly number[],
  customNames: ReadonlyMap<number, string>,
  passNames: string[]
): IndexPackage[] {
  const status = decoder.DecodeArrayToMesh(data, data.length, mesh);
  if (!status.ok()) throw new Error(`[s3m] Draco mesh 解码失败：${status.error_msg()}`);

  const numPoints = mesh.num_points();
  if (!Number.isInteger(numPoints) || numPoints < 0 || numPoints > MAX_POINTS) {
    throw new Error(`[s3m] Draco mesh 顶点数异常：${numPoints}`);
  }
  const numFaces = mesh.num_faces();
  // 面数也要有上限：`new Uint16Array(numFaces * 3)` 之前必须拦住，否则畸形流
  // 会一次性要几 GB（页面 OOM，而不是干净地报「这包坏了」）。
  if (!Number.isInteger(numFaces) || numFaces < 0 || numFaces > MAX_POINTS) {
    throw new Error(`[s3m] Draco mesh 面数异常：${numFaces}`);
  }

  if (numPoints === 0 || numFaces === 0) {
    vp.verticesCount = 0;
    return [makePack(TRIANGLE_PRIMITIVE, null, 0, 0, passNames)];
  }

  let uvSlotFallback = 0;
  for (let i = 0; i < mesh.num_attributes(); i++) {
    const attr = decoder.GetAttribute(mesh, i);
    const uid = attr.unique_id();
    const comps = Math.max(1, attr.num_components());

    if (uid === posUniqueId || attr.attribute_type() === ATTR_POSITION) {
      if (attr.data_type() !== DT_FLOAT32) {
        throw new Error(`[s3m] Draco mesh 位置属性不是 float32（dt=${attr.data_type()}）`);
      }
      const raw = readAttribute(draco, decoder, mesh, attr) as Float32Array | null;
      if (!raw) throw new Error('[s3m] Draco mesh 位置属性读取失败');
      pushVertexAttr(vp, 'position', new Uint8Array(copyVec3(raw, numPoints, comps).buffer), 3, 12, 0, undefined, 'f32');
    } else if (uid === normalUniqueId || attr.attribute_type() === ATTR_NORMAL) {
      if (attr.data_type() === DT_FLOAT32) {
        const raw = readAttribute(draco, decoder, mesh, attr) as Float32Array | null;
        if (raw) pushVertexAttr(vp, 'normal', new Uint8Array(copyVec3(raw, numPoints, comps).buffer), 3, 12, 0, undefined, 'f32');
      }
    } else if (uid === colorUniqueId || attr.attribute_type() === ATTR_COLOR) {
      const raw = readAttribute(draco, decoder, mesh, attr);
      if (raw) pushVertexAttr(vp, 'color', decodeColorRgba8(raw, numPoints, comps), 4, 4, 0, undefined, 'u8');
    } else if (secondColorUniqueId >= 0 && uid === secondColorUniqueId) {
      const raw = readAttribute(draco, decoder, mesh, attr);
      if (raw) pushVertexAttr(vp, 'secondColor', decodeColorRgba8(raw, numPoints, comps), 4, 4, 0, undefined, 'u8');
    } else {
      const texSlot = texCoordUniqueIds.indexOf(uid);
      if (texSlot >= 0 || attr.attribute_type() === ATTR_TEX_COORD) {
        const raw = readAttribute(draco, decoder, mesh, attr);
        if (raw) {
          const slot = texSlot >= 0 ? texSlot : uvSlotFallback++;
          const sem = slot === 0 ? 'uv' : `uv${slot + 1}`;
          const f32 = raw instanceof Float32Array ? raw : Float32Array.from(raw);
          pushVertexAttr(vp, sem, new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength), comps, comps * 4, 0, undefined, 'f32');
        }
      } else {
        const customName = customNames.get(uid);
        if (customName) {
          const raw = readAttribute(draco, decoder, mesh, attr);
          if (raw) {
            const f32 = raw instanceof Float32Array ? raw : Float32Array.from(raw);
            pushVertexAttr(vp, customName, new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength), comps, comps * 4, 0, undefined, 'f32');
          }
        }
      }
    }
  }

  if (vp.attrLocation.position === undefined) {
    throw new Error('[s3m] Draco mesh 缺少 position 属性');
  }

  vp.verticesCount = numPoints;

  /* ---- 三角面索引构建（按官方逻辑：numPoints <= 65535 用 U16，否则 U32） ---- */
  const useU16 = numPoints <= 65535;
  const indices = useU16 ? new Uint16Array(numFaces * 3) : new Uint32Array(numFaces * 3);

  const face = new draco.DracoInt32Array();
  try {
    for (let f = 0, n = 0; f < numFaces; f++) {
      decoder.GetFaceFromMesh(mesh, f, face);
      indices[n++] = face.GetValue(0);
      indices[n++] = face.GetValue(1);
      indices[n++] = face.GetValue(2);
    }
  } finally {
    draco.destroy(face);
  }

  return [makePack(TRIANGLE_PRIMITIVE, new Uint8Array(indices.buffer), numFaces * 3, useU16 ? 0 : 1, passNames)];
}

function clamp255(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255);
}
