/**
 * 折线路径（弧长参数化）
 *
 * 为什么不能直接对顶点做插值：顶点疏密不均时，`lerp(p[i], p[i+1], t)` 的速度
 * 取决于顶点间距——顶点密的地方走得慢、疏的地方一下窜过去。所以先把折线展开成
 * **累计弧长表**，运动时按「已走距离 s」反解位置，缓动作用在距离上而不是顶点索引上。
 *
 * 纯数学，不依赖 three，可以单独测。
 */
export interface PathSmoothOptions {
  /** 每段原折线的样条细分数（默认 16，钳到 [2, 128]） */
  segments?: number;
  /**
   * Catmull-Rom 参数化指数 α（默认 0.5 = 向心 Catmull-Rom，顶点疏密不均也不打结/不尖刺；
   * 0 = 均匀，1 = 弦长）。非法值回退 0.5，范围钳到 [0, 1]。
   */
  alpha?: number;
}

export interface PathOptions {
  /** 是否首尾闭合 */
  closed?: boolean;
  /**
   * 可选曲线平滑（默认 false，不传时折线与旧版逐字一致）。
   * 开启后先用向心 Catmull-Rom 样条细分拐角，再构建累计弧长表，使沿路径运动与航向角
   * 在转弯处平滑连续（对应动画十二法则「弧线 Arcs」）。
   */
  smooth?: boolean | PathSmoothOptions;
}

const DEFAULT_SMOOTH_SEGMENTS = 16;
const MIN_SMOOTH_SEGMENTS = 2;
const MAX_SMOOTH_SEGMENTS = 128;
const DEFAULT_SMOOTH_ALPHA = 0.5;
const DUP_EPS_SQ = 1e-12;

function smoothPolyline(raw: Float32Array, closed: boolean, opts: PathSmoothOptions): Float32Array {
  const rawCount = raw.length / 3;
  // 先剔除连续重复点，避免退化零长边把切线与参数化拉成 NaN
  const uniq: number[] = [];
  for (let i = 0; i < rawCount; i++) {
    const x = raw[i * 3];
    const y = raw[i * 3 + 1];
    const z = raw[i * 3 + 2];
    const uLen = uniq.length;
    if (uLen >= 3) {
      const dx = x - uniq[uLen - 3];
      const dy = y - uniq[uLen - 2];
      const dz = z - uniq[uLen - 1];
      if (dx * dx + dy * dy + dz * dz <= DUP_EPS_SQ) continue;
    }
    uniq.push(x, y, z);
  }
  // 闭合路径若尾点与首点重合，去掉尾点再做循环索引，保证接缝处 C1 连续
  if (closed && uniq.length >= 12) {
    const last = uniq.length - 3;
    const dx = uniq[last] - uniq[0];
    const dy = uniq[last + 1] - uniq[1];
    const dz = uniq[last + 2] - uniq[2];
    if (dx * dx + dy * dy + dz * dz <= DUP_EPS_SQ) {
      uniq.length -= 3;
    }
  }

  const m = uniq.length / 3;
  if (m < 3) {
    return Float32Array.from(uniq);
  }

  const segments = Number.isFinite(opts.segments)
    ? Math.min(MAX_SMOOTH_SEGMENTS, Math.max(MIN_SMOOTH_SEGMENTS, Math.round(opts.segments!)))
    : DEFAULT_SMOOTH_SEGMENTS;
  const alpha = Number.isFinite(opts.alpha)
    ? Math.min(1, Math.max(0, opts.alpha!))
    : DEFAULT_SMOOTH_ALPHA;

  const segCount = closed ? m : m - 1;
  const out = new Float32Array((segCount * segments + 1) * 3);
  let writeIdx = 0;

  const distPow = (ax: number, ay: number, az: number, bx: number, by: number, bz: number): number => {
    const d = Math.hypot(bx - ax, by - ay, bz - az);
    return Math.pow(Math.max(d, 1e-6), alpha);
  };

  for (let i = 0; i < segCount; i++) {
    const i1 = i;
    const i2 = closed ? (i + 1) % m : i + 1;

    const p1x = uniq[i1 * 3], p1y = uniq[i1 * 3 + 1], p1z = uniq[i1 * 3 + 2];
    const p2x = uniq[i2 * 3], p2y = uniq[i2 * 3 + 1], p2z = uniq[i2 * 3 + 2];

    let p0x: number, p0y: number, p0z: number;
    if (closed) {
      const i0 = (i - 1 + m) % m;
      p0x = uniq[i0 * 3]; p0y = uniq[i0 * 3 + 1]; p0z = uniq[i0 * 3 + 2];
    } else if (i > 0) {
      const i0 = i - 1;
      p0x = uniq[i0 * 3]; p0y = uniq[i0 * 3 + 1]; p0z = uniq[i0 * 3 + 2];
    } else {
      // 开放路径首端镜像虚点：保证端点精确落位且起手切线自然
      p0x = 2 * p1x - p2x; p0y = 2 * p1y - p2y; p0z = 2 * p1z - p2z;
    }

    let p3x: number, p3y: number, p3z: number;
    if (closed) {
      const i3 = (i + 2) % m;
      p3x = uniq[i3 * 3]; p3y = uniq[i3 * 3 + 1]; p3z = uniq[i3 * 3 + 2];
    } else if (i + 2 < m) {
      const i3 = i + 2;
      p3x = uniq[i3 * 3]; p3y = uniq[i3 * 3 + 1]; p3z = uniq[i3 * 3 + 2];
    } else {
      p3x = 2 * p2x - p1x; p3y = 2 * p2y - p1y; p3z = 2 * p2z - p1z;
    }

    const t0 = 0;
    const t1 = t0 + distPow(p0x, p0y, p0z, p1x, p1y, p1z);
    const t2 = t1 + distPow(p1x, p1y, p1z, p2x, p2y, p2z);
    const t3 = t2 + distPow(p2x, p2y, p2z, p3x, p3y, p3z);

    // k = 0 精确落于控制点 P1，零浮点漂移
    out[writeIdx++] = p1x;
    out[writeIdx++] = p1y;
    out[writeIdx++] = p1z;

    const dt10 = t1 - t0;
    const dt21 = t2 - t1;
    const dt32 = t3 - t2;
    const dt20 = t2 - t0;
    const dt31 = t3 - t1;

    for (let k = 1; k < segments; k++) {
      const t = t1 + (dt21 * k) / segments;
      const u10 = (t - t0) / dt10, v10 = 1 - u10;
      const u21 = (t - t1) / dt21, v21 = 1 - u21;
      const u32 = (t - t2) / dt32, v32 = 1 - u32;

      const a1x = v10 * p0x + u10 * p1x;
      const a1y = v10 * p0y + u10 * p1y;
      const a1z = v10 * p0z + u10 * p1z;

      const a2x = v21 * p1x + u21 * p2x;
      const a2y = v21 * p1y + u21 * p2y;
      const a2z = v21 * p1z + u21 * p2z;

      const a3x = v32 * p2x + u32 * p3x;
      const a3y = v32 * p2y + u32 * p3y;
      const a3z = v32 * p2z + u32 * p3z;

      const u20 = (t - t0) / dt20, v20 = 1 - u20;
      const u31 = (t - t1) / dt31, v31 = 1 - u31;

      const b1x = v20 * a1x + u20 * a2x;
      const b1y = v20 * a1y + u20 * a2y;
      const b1z = v20 * a1z + u20 * a2z;

      const b2x = v31 * a2x + u31 * a3x;
      const b2y = v31 * a2y + u31 * a3y;
      const b2z = v31 * a2z + u31 * a3z;

      out[writeIdx++] = v21 * b1x + u21 * b2x;
      out[writeIdx++] = v21 * b1y + u21 * b2y;
      out[writeIdx++] = v21 * b1z + u21 * b2z;
    }
  }

  const endIdx = closed ? 0 : (m - 1) * 3;
  out[writeIdx++] = uniq[endIdx];
  out[writeIdx++] = uniq[endIdx + 1];
  out[writeIdx++] = uniq[endIdx + 2];
  return out;
}

export class Path {
  /** 扁平坐标 xyz */
  private readonly _pts: Float32Array;
  /**
   * 每个顶点处的累计弧长，长度与顶点数相同。
   *
   * ⚠️ 必须用 **Float64**：累计弧长是单调累加的，量级很快到 1e5 米，Float32 在那个
   * 量级的间隔是 0.0078 米 —— 末段只要比这更短，末段就被整个吞掉（`segLen` 算成 0，
   * `sampleAt(1)` 停在倒数第二个点）。同时 `length` 也必须取这张表的末值，
   * 否则「上界用 Float64、二分用 Float32」会出现 `d > _cum[n-1]` → `k > 1` 外推。
   */
  private readonly _cum: Float64Array;
  /** 总弧长（米） */
  readonly length: number;

  constructor(points: ArrayLike<number> | Array<[number, number, number]>, opts: PathOptions = {}) {
    const flat = Path._flatten(points);
    // 非有限坐标会让累计弧长变成 NaN，之后所有采样都是 NaN（单体直接消失）。
    // 构造期就拦，比让 NaN 一路渗到画面里好查。
    for (let i = 0; i < flat.length; i++) {
      if (!Number.isFinite(flat[i])) {
        throw new Error(`[s3m] 路径点含非有限坐标（第 ${Math.floor(i / 3)} 个点的第 ${i % 3} 分量）`);
      }
    }
    const closed = opts.closed === true && flat.length >= 9;
    const smoothSpec = opts.smooth === true ? {} : opts.smooth && typeof opts.smooth === 'object' ? opts.smooth : null;

    if (smoothSpec) {
      this._pts = smoothPolyline(flat, closed, smoothSpec);
    } else {
      const count = flat.length / 3;
      const n = closed ? count + 1 : count;
      this._pts = new Float32Array(n * 3);
      this._pts.set(flat);
      if (closed) {
        // 闭合路径：末尾补回起点，走完一圈刚好回到原处
        this._pts[n * 3 - 3] = flat[0];
        this._pts[n * 3 - 2] = flat[1];
        this._pts[n * 3 - 1] = flat[2];
      }
    }

    const n = this._pts.length / 3;
    this._cum = new Float64Array(Math.max(n, 1));
    let total = 0;
    for (let i = 1; i < n; i++) {
      const a = (i - 1) * 3;
      const b = i * 3;
      total += Math.hypot(
        this._pts[b] - this._pts[a],
        this._pts[b + 1] - this._pts[a + 1],
        this._pts[b + 2] - this._pts[a + 2]
      );
      this._cum[i] = total;
    }
    // 与 `_cum` 同源（同一个 Float64 末值），保证「上界 == 表末值」，绝不外推
    this.length = n > 0 ? this._cum[n - 1] : 0;
  }

  /**
   * 取弧长 s 处的位置。
   * @param s 已走距离（米），会被夹到 [0, length]
   * @param out 结果写入这里（长度 ≥ 3 的数组）
   */
  sample(s: number, out: Float32Array | number[]): void {
    const n = this._pts.length / 3;
    if (n === 0) {
      out[0] = out[1] = out[2] = 0;
      return;
    }
    if (n === 1 || this.length <= 0) {
      out[0] = this._pts[0];
      out[1] = this._pts[1];
      out[2] = this._pts[2];
      return;
    }

    // NaN 会让 `cum[mid] <= d` 恒为 false，二分直接塌到第一段并算出 NaN 的 k：
    // 非有限输入一律按起点处理。
    const d = Number.isFinite(s) ? Math.min(this.length, Math.max(0, s)) : 0;
    // 二分查段：cum[i] <= d <= cum[i+1]
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this._cum[mid] <= d) lo = mid;
      else hi = mid;
    }

    const segLen = this._cum[hi] - this._cum[lo];
    const k = segLen > 0 ? (d - this._cum[lo]) / segLen : 0;
    const a = lo * 3;
    const b = hi * 3;
    out[0] = this._pts[a] + (this._pts[b] - this._pts[a]) * k;
    out[1] = this._pts[a + 1] + (this._pts[b + 1] - this._pts[a + 1]) * k;
    out[2] = this._pts[a + 2] + (this._pts[b + 2] - this._pts[a + 2]) * k;
  }

  /** 按归一化进度取位置（0 → 起点，1 → 终点） */
  sampleAt(t: number, out: Float32Array | number[]): void {
    const p = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
    this.sample(p * this.length, out);
  }

  /**
   * 取弧长 s 处的单位切线方向（零长或单点路径返回 `[0, 0, 0]`）。
   * 配合 `smooth: true` 可获得连续旋转的航向/姿态向量。
   */
  sampleTangent(s: number, out: Float32Array | number[]): void {
    const n = this._pts.length / 3;
    if (n < 2 || this.length <= 0) {
      out[0] = out[1] = out[2] = 0;
      return;
    }
    const d = Number.isFinite(s) ? Math.min(this.length, Math.max(0, s)) : 0;
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this._cum[mid] <= d) lo = mid;
      else hi = mid;
    }
    // 若落到零长退化段（非平滑折线含连续重复点），向两侧寻最近的非零段
    let a = lo;
    let b = hi;
    let segLen = this._cum[b] - this._cum[a];
    if (segLen <= 0) {
      for (let i = hi; i < n - 1 && segLen <= 0; i++) {
        segLen = this._cum[i + 1] - this._cum[i];
        if (segLen > 0) { a = i; b = i + 1; }
      }
      for (let i = lo; i > 0 && segLen <= 0; i--) {
        segLen = this._cum[i] - this._cum[i - 1];
        if (segLen > 0) { a = i - 1; b = i; }
      }
    }
    if (segLen <= 0) {
      out[0] = out[1] = out[2] = 0;
      return;
    }
    const ia = a * 3;
    const ib = b * 3;
    const dx = this._pts[ib] - this._pts[ia];
    const dy = this._pts[ib + 1] - this._pts[ia + 1];
    const dz = this._pts[ib + 2] - this._pts[ia + 2];
    const inv = 1 / (Math.hypot(dx, dy, dz) || 1);
    out[0] = dx * inv;
    out[1] = dy * inv;
    out[2] = dz * inv;
  }

  /** 按归一化进度取单位切线方向（0 → 起点，1 → 终点） */
  tangentAt(t: number, out: Float32Array | number[]): void {
    const p = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
    this.sampleTangent(p * this.length, out);
  }

  private static _flatten(points: ArrayLike<number> | Array<[number, number, number]>): Float32Array {
    if (points.length === 0) return new Float32Array(0);
    // 扁平数组：[x,y,z, x,y,z, ...]
    if (typeof (points as ArrayLike<number>)[0] === 'number') {
      const arr = points as ArrayLike<number>;
      if (arr.length % 3 !== 0) throw new Error('[s3m] 路径点数组长度必须是 3 的倍数');
      return Float32Array.from(arr as ArrayLike<number>);
    }
    const tuples = points as Array<[number, number, number]>;
    const out = new Float32Array(tuples.length * 3);
    for (let i = 0; i < tuples.length; i++) {
      out[i * 3] = tuples[i][0];
      out[i * 3 + 1] = tuples[i][1];
      out[i * 3 + 2] = tuples[i][2];
    }
    return out;
  }
}
