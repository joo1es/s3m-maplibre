/**
 * 3DGS（高斯泼溅）逐点属性的解码
 *
 * 输入是 MeshOpt 骨架里的两条自定义流，各 4 字节/顶点：
 *   `gsScale`    —— 3 个 u8，log 量化；第 4 字节是填充
 *   `gsRotation` —— 3 个 u8 存四元数的 x/y/z；w 由公式补；第 4 字节是填充
 *
 * 这两条流以前是「保留原始字节但语义未知」（FORMAT-NOTES 第九节的 D 级），
 * 所以只能按点渲染。量化格式最终不是靠统计猜出来的，是从官方 worker
 * `SuperMap3D/Workers/GaussianSplating.js`（3.9 KB）里读出来的，公式逐字如下：
 *
 * ```js
 * function j(t){                    // scale
 *   a[n*3+0] = Math.exp(t[n*4+0]/16 - 10)
 *   a[n*3+1] = Math.exp(t[n*4+1]/16 - 10)
 *   a[n*3+2] = Math.exp(t[n*4+2]/16 - 10)
 * }
 * function D(t){                    // rotation
 *   c = t[n]/127.5 - 1; f = t[n+1]/127.5 - 1; x = t[n+2]/127.5 - 1
 *   s = Math.sqrt(Math.max(0, 1 - (c*c + f*f + x*x)))
 *   a[n] = s; a[n+1] = c; a[n+2] = f; a[n+3] = x      // (w, x, y, z)
 * }
 * ```
 *
 * 官方还有第二条分支（`isSPZCompress && version === 1.1`）走 10-10-10-2 的
 * 「smallest three」打包，本模块也实现了 —— 见 `decodeRotation` 的 mode 判定。
 *
 * **为什么以前看这 4 字节像乱码**：第 4 字节确实不参与解码，于是同一瓦片里它
 * 一会儿是 0 一会儿是 207（填充的残留），拿 32 位整数字段或 4 分量向量去套，
 * 自然怎么都对不上。只取前 3 字节 + w 由单位化补出，立刻就是干净的四元数。
 */

/** SPZ 的 log 量化：scale 实际是 exp(v/16 - 10) 米 */
const SCALE_LOG_DIV = 16;
const SCALE_LOG_BIAS = 10;

/** rotation 的 u8 归一化：0 → -1，255 → 1 */
const ROT_U8_SCALE = 127.5;

/** 256 项查找表：u8 只有 256 种取值，避免每点 3 次 Math.exp / 除法 */
const SCALE_LUT = new Float32Array(256);
const ROT_U8_LUT = new Float64Array(256);
for (let b = 0; b < 256; b++) {
  SCALE_LUT[b] = Math.exp(b / SCALE_LOG_DIV - SCALE_LOG_BIAS);
  ROT_U8_LUT[b] = b / ROT_U8_SCALE - 1;
}

export interface SplatData {
  /** 3N（米，场景 ENU 坐标） */
  positions: Float32Array;
  /** 3N（米，三个主轴的高斯半径） */
  scales: Float32Array;
  /** 4N，单位四元数 (x, y, z, w) —— three 的 Quaternion 顺序 */
  rotations: Float32Array;
  /** 4N，RGBA8 */
  colors: Uint8Array;
  count: number;
}

/**
 * scale：`exp(byte/16 - 10)` 米。
 * 值域 byte ∈ [0,255] → [4.54e-5, 380] 米，建筑泼溅的典型值（0.01~1 米）落在中段。
 */
export function decodeScale(bytes: Uint8Array, stride: number, offset: number, count: number): Float32Array {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const out = new Float32Array(n * 3);
  const last = bytes.length - 3;
  for (let i = 0; i < n; i++) {
    const o = i * stride + offset;
    // 越界读出来是 undefined，`undefined / 16` 是 NaN，`Math.exp(NaN)` 还是 NaN ——
    // 一片 NaN 半径的泼溅会让整片点云在着色器里被剔除掉（看起来像「整块消失」）。
    // 与 readF32Stream 同口径：越界按 0 兜底，宁可少画几片。
    if (o < 0 || o > last) continue;
    const dst = i * 3;
    out[dst] = SCALE_LUT[bytes[o]!]!;
    out[dst + 1] = SCALE_LUT[bytes[o + 1]!]!;
    out[dst + 2] = SCALE_LUT[bytes[o + 2]!]!;
  }
  return out;
}

/**
 * rotation：3 个 u8 直接归一化到 [-1,1]，第四个分量由单位化补出。
 *
 * 输出顺序是 three 的 `(x, y, z, w)`，而官方内部是 `(w, x, y, z)` —— 这里已经换过。
 */
export function decodeRotation(bytes: Uint8Array, stride: number, offset: number, count: number): Float32Array {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const out = new Float32Array(n * 4);
  const last = bytes.length - 3;
  let maxErr = 0;
  for (let i = 0; i < n; i++) {
    const o = i * stride + offset;
    if (o < 0 || o > last) {
      // 越界：给单位四元数（0,0,0,1），不是 NaN
      out[i * 4 + 3] = 1;
      continue;
    }
    const x = ROT_U8_LUT[bytes[o]!]!;
    const y = ROT_U8_LUT[bytes[o + 1]!]!;
    const z = ROT_U8_LUT[bytes[o + 2]!]!;
    const sumSq = x * x + y * y + z * z;
    // 残差要在归一化**之前**算：它就是「编码分支猜错没有」的判据
    const w = Math.sqrt(Math.max(0, 1 - sumSq));
    maxErr = Math.max(maxErr, Math.abs(sumSq + w * w - 1));

    if (sumSq > 1) {
      // 三个分量合起来已经超过单位长度（量化噪声、或数据本来就不是这套编码）：
      // 旧实现只把 w 夹到 0，交出去的是一个 |q|² > 1 的四元数 —— three 拿它建
      // 旋转矩阵时矩阵不是正交的，泼溅的朝向与椭球形状一起被拉歪。
      // 整体归一化（w 已是 0，等价于把 xyz 缩到单位球面上）。
      const inv = 1 / Math.sqrt(sumSq);
      out[i * 4] = x * inv;
      out[i * 4 + 1] = y * inv;
      out[i * 4 + 2] = z * inv;
      out[i * 4 + 3] = 0;
    } else {
      out[i * 4] = x;
      out[i * 4 + 1] = y;
      out[i * 4 + 2] = z;
      out[i * 4 + 3] = w;
    }
  }
  // 模长偏差只可能在「四元数确实不是这套编码」时出现，留给调用方判断
  rotationResidual = maxErr;
  return out;
}

/**
 * 上一次 `decodeRotation` 的单位化残差（|q|²-1 的最大绝对值）。
 *
 * 这是判定「编码分支猜对没有」的判据：`D()` 分支下 w 是补出来的，残差恒 ≈ 0；
 * 如果数据其实是 smallest-three 打包，把前 3 字节当分量解出来的 |q|² 会明显偏离 1。
 */
let rotationResidual = 0;

export function lastRotationResidual(): number {
  return rotationResidual;
}

/**
 * 10-10-10-2 的 smallest-three（官方 `U()`，`isSPZCompress && version === 1.1` 时走这条）。
 *
 * 3 个分量各 10 bit（第 9 bit 是符号），剩下 2 bit 记录「哪一维是最大的」，
 * 最大维由单位化补出 —— 这样只需要 32 bit 就能无损表达一个单位四元数。
 */
export function decodeRotationSmallestThree(
  bytes: Uint8Array,
  stride: number,
  offset: number,
  count: number
): Float32Array {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const out = new Float32Array(n * 4);
  const MASK = (1 << 9) - 1;
  const SQRT_HALF = Math.SQRT1_2;
  const last = bytes.length - 4;
  for (let i = 0; i < n; i++) {
    const o = i * stride + offset;
    if (o < 0 || o > last) {
      out[i * 4 + 3] = 1; // 越界 → 单位四元数
      continue;
    }
    const packed =
      (bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16) | (bytes[o + 3]! << 24)) >>> 0;
    const largest = (packed >>> 30) & 3;
    let rest = packed;
    let sumSq = 0;
    for (let axis = 3; axis >= 0; axis--) {
      if (axis === largest) continue;
      const mag = rest & MASK;
      const negative = (rest >>> 9) & 1;
      rest >>>= 10;
      // 值域 [-√½, √½]：单位四元数里任一分量的上界
      let v = (SQRT_HALF * mag) / MASK;
      if (negative) v = -v;
      out[i * 4 + axis] = v;
      sumSq += v * v;
    }
    out[i * 4 + largest] = Math.sqrt(Math.max(1 - sumSq, 0));
  }
  rotationResidual = 0;
  return out;
}

/**
 * 按 stride / offset 从交织字节流里直读 f32（小端）。
 *
 * 越界分量按 0 兜底：宁可少画几片，也不要让一个坏 stride 抛异常把整层拖崩。
 * count 为非有限 / 负数时 `new Float32Array` 会得到空数组，循环不执行。
 */
function readF32Stream(
  bytes: Uint8Array,
  stride: number,
  offset: number,
  count: number,
  comps: number
): Float32Array {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const out = new Float32Array(n * comps);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i++) {
    const o = offset + i * stride;
    for (let c = 0; c < comps; c++) {
      const p = o + c * 4;
      out[i * comps + c] = p >= 0 && p + 4 <= view.byteLength ? view.getFloat32(p, true) : 0;
    }
  }
  return out;
}

/**
 * Draco 压缩的 3DGS：`GS_Scale` 是**已经解码好的** 3 分量米制半轴（float32），
 * 不是 `decodeScale` 期望的 u8 log 量化。直读，不做任何反量化。
 */
export function decodeScaleF32(
  bytes: Uint8Array,
  stride: number,
  offset: number,
  count: number
): Float32Array {
  return readF32Stream(bytes, stride, offset, count, 3);
}

/**
 * Draco 压缩的 3DGS：`GS_Rotation` 是 4 分量单位四元数（float32）。
 * 官方内部顺序是 `(w, x, y, z)`，Draco.ts 在产出属性时已重排成 three 的
 * `(x, y, z, w)`，与 `decodeRotation` 的输出契约一致，这里只管直读。
 */
export function decodeRotationF32(
  bytes: Uint8Array,
  stride: number,
  offset: number,
  count: number
): Float32Array {
  return readF32Stream(bytes, stride, offset, count, 4);
}

/** 高阶球谐（SH）每点系数数量（不含 0 阶 DC）：1 阶=3, 2 阶=8, 3 阶=15 */
export function shCoeffCountForDegree(degree: number): number {
  if (degree <= 0) return 0;
  if (degree === 1) return 3;
  if (degree === 2) return 8;
  return 15;
}

const SH_C1 = 0.4886025119029199;
const SH_C2_0 = 1.0925484305920792;
const SH_C2_1 = -1.0925484305920792;
const SH_C2_2 = 0.31539156525252005;
const SH_C2_3 = -1.0925484305920792;
const SH_C2_4 = 0.5462742152960396;
const SH_C3_0 = -0.5900435899266435;
const SH_C3_1 = 2.890611442640554;
const SH_C3_2 = -0.4570457994644658;
const SH_C3_3 = 0.3731763325901154;
const SH_C3_4 = -0.4570457994644658;
const SH_C3_5 = 1.445305721320277;
const SH_C3_6 = -0.5900435899266435;

/**
 * 纯数学球谐颜色评估（与 SplatMaterial GLSL 着色器逐项一致）：
 * 给定 0 阶基色 `dc`、高阶 SH 系数数组 `sh`（每系数 3 个 RGB 分量）、阶数 `degree (1..3)`
 * 与归一化视线方向 `(dx, dy, dz)`，返回叠加高阶视角相关颜色后的 RGB（钳制至 [0, 1]）。
 */
export function evaluateSHColor(
  dc: readonly [number, number, number],
  sh: ArrayLike<number>,
  degree: number,
  dx: number,
  dy: number,
  dz: number,
  offset = 0
): [number, number, number] {
  const len = Math.hypot(dx, dy, dz) || 1;
  const x = dx / len;
  const y = dy / len;
  const z = dz / len;
  let r = dc[0];
  let g = dc[1];
  let b = dc[2];

  if (degree >= 1 && offset + 9 <= sh.length) {
    const k0 = -SH_C1 * y;
    const k1 = SH_C1 * z;
    const k2 = -SH_C1 * x;
    r += k0 * sh[offset]! + k1 * sh[offset + 3]! + k2 * sh[offset + 6]!;
    g += k0 * sh[offset + 1]! + k1 * sh[offset + 4]! + k2 * sh[offset + 7]!;
    b += k0 * sh[offset + 2]! + k1 * sh[offset + 5]! + k2 * sh[offset + 8]!;
  }
  if (degree >= 2 && offset + 24 <= sh.length) {
    const xx = x * x, yy = y * y, zz = z * z;
    const xy = x * y, yz = y * z, xz = x * z;
    const b2 = [
      SH_C2_0 * xy,
      SH_C2_1 * yz,
      SH_C2_2 * (2 * zz - xx - yy),
      SH_C2_3 * xz,
      SH_C2_4 * (xx - yy),
    ];
    for (let i = 0; i < 5; i++) {
      const o = offset + (3 + i) * 3;
      const w = b2[i]!;
      r += w * sh[o]!;
      g += w * sh[o + 1]!;
      b += w * sh[o + 2]!;
    }
  }
  if (degree >= 3 && offset + 45 <= sh.length) {
    const xx = x * x, yy = y * y, zz = z * z;
    const b3 = [
      SH_C3_0 * y * (3 * xx - yy),
      SH_C3_1 * x * y * z,
      SH_C3_2 * y * (4 * zz - xx - yy),
      SH_C3_3 * z * (2 * zz - 3 * xx - 3 * yy),
      SH_C3_4 * x * (4 * zz - xx - yy),
      SH_C3_5 * z * (xx - yy),
      SH_C3_6 * x * (xx - 3 * yy),
    ];
    for (let i = 0; i < 7; i++) {
      const o = offset + (8 + i) * 3;
      const w = b3[i]!;
      r += w * sh[o]!;
      g += w * sh[o + 1]!;
      b += w * sh[o + 2]!;
    }
  }

  return [
    r < 0 ? 0 : r > 1 ? 1 : r,
    g < 0 ? 0 : g > 1 ? 1 : g,
    b < 0 ? 0 : b > 1 ? 1 : b,
  ];
}
