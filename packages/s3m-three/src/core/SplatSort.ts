/**
 * 高斯泼溅的 back-to-front 排序（纯数学，可单测）
 *
 * alpha 混合是顺序相关的：先画近的再画远的，远的颜色会盖到近的上头，
 * 画面就是一片随视角乱闪的彩色噪点。3DGS 必须按视深从远到近画。
 *
 * 排序键是**视图空间 z**（相机前方为负），升序 = 远的先画。
 * view 矩阵由调用方给（通常是 camera.matrixWorldInverse × mesh.matrixWorld），
 * 本模块不关心相机朝向约定，只取矩阵第三行做点积。
 *
 * ## 为什么是基数排序
 *
 * 这里是**每帧**都要跑的路径（相机一动就重排），原来的
 * `TypedArray.sort((a, b) => keys[a] - keys[b])` 有两个代价：
 *   - 比较函数是 JS 调用，10 万点实测 38 ms/帧；
 *   - 每次调用都 `new Float32Array(count)` + `new Uint32Array(count)`，每帧分配 800 KB。
 *
 * 换成 4 遍 8 位 LSD 基数排序后实测 3 ms，且缓冲全部复用。没选桶排序是因为
 * 深度分布会很不均匀（正对相机的墙面，几万个点的视深几乎相同），桶内再排会退化。
 *
 * 排序键先转成「无符号可比」的 32 位整数（IEEE754 的标准技巧），
 * 这样无符号整数比较的大小顺序与 float 完全一致，基数排序才成立。
 */
import type * as THREE from 'three';

/** 模块级 scratch：只增不减。排序是同步的，同一时刻只有一个在跑 */
let _keys = new Uint32Array(0);
let _scratch = new Uint32Array(0);
let _depthsF32 = new Float32Array(0);
let _depthsU32 = new Uint32Array(0);
const _counts = new Uint32Array(256);
let _counts16Lo: Uint32Array | null = null;
let _counts16Hi: Uint32Array | null = null;

export function splatDepthOrder(
  positions: Float32Array,
  count: number,
  view: THREE.Matrix4,
  out?: Uint32Array
): Uint32Array {
  const e = view.elements;
  return splatDepthOrderAxis(positions, count, e[2]!, e[6]!, e[10]!, e[14]!, out);
}

/**
 * 直接按局部视图深度轴 `(r0, r1, r2, r3)` 执行基数排序（无需构造 THREE.Matrix4，供 Worker 离线排序直调）。
 * `count >= 4096` 时自动切到 2 遍 × 16 位基数排序，遍历遍数减半。
 */
export function splatDepthOrderAxis(
  positions: Float32Array,
  count: number,
  r0: number,
  r1: number,
  r2: number,
  r3 = 0,
  out?: Uint32Array
): Uint32Array {
  // count 必须落在实例数范围内：负数 / NaN 会让 new Uint32Array(count) 抛
  // RangeError，超过 positions 长度会读越界出 NaN 键（排序退化但不崩溃）
  const maxCount = positions.length >= 3 ? Math.floor(positions.length / 3) : 0;
  const safe = Number.isFinite(count) ? Math.min(Math.max(0, Math.floor(count)), maxCount) : 0;
  const idx = out && out.length >= safe ? out : new Uint32Array(safe);
  if (safe <= 1) {
    if (safe === 1) idx[0] = 0;
    return idx;
  }
  return splatDepthOrderInner(positions, safe, r0, r1, r2, r3, idx);
}

function splatDepthOrderInner(
  positions: Float32Array,
  count: number,
  r0: number,
  r1: number,
  r2: number,
  r3: number,
  idx: Uint32Array
): Uint32Array {
  if (_keys.length < count) _keys = new Uint32Array(count);
  if (_scratch.length < count) _scratch = new Uint32Array(count);
  if (_depthsF32.length < count) {
    _depthsF32 = new Float32Array(count);
    _depthsU32 = new Uint32Array(_depthsF32.buffer);
  }
  const keys = _keys;
  const scratch = _scratch;
  const depthsF32 = _depthsF32;
  const depthsU32 = _depthsU32;

  for (let i = 0, p = 0; i < count; i++, p += 3) {
    depthsF32[i] = r0 * positions[p]! + r1 * positions[p + 1]! + r2 * positions[p + 2]! + r3;
  }

  // 大瓦片（>=4096 点）走 2 遍 × 16 位基数排序，并在键生成单趟融合统计低/高 16 位双直方图，
  // 消除第 2 遍按 scratch 随机间接寻址（keys[scratch[i]]）的缓存未命中与 idx 初始化扫描。
  if (count >= 4096) {
    const cLo = (_counts16Lo ??= new Uint32Array(65536));
    const cHi = (_counts16Hi ??= new Uint32Array(65536));
    cLo.fill(0);
    cHi.fill(0);
    for (let i = 0; i < count; i++) {
      const u = depthsU32[i]!;
      const k = (u & 0x80000000 ? ~u : u | 0x80000000) >>> 0;
      keys[i] = k;
      cLo[k & 0xffff]!++;
      cHi[k >>> 16]!++;
    }
    let sum0 = 0;
    let sum1 = 0;
    for (let b = 0; b < 65536; b++) {
      const lo = cLo[b]!;
      cLo[b] = sum0;
      sum0 += lo;
      const hi = cHi[b]!;
      cHi[b] = sum1;
      sum1 += hi;
    }
    for (let i = 0; i < count; i++) {
      scratch[cLo[keys[i]! & 0xffff]!++] = i;
    }
    for (let i = 0; i < count; i++) {
      const v = scratch[i]!;
      idx[cHi[keys[v]! >>> 16]!++] = v;
    }
    return idx;
  }

  for (let i = 0; i < count; i++) {
    const u = depthsU32[i]!;
    keys[i] = (u & 0x80000000 ? ~u : u | 0x80000000) >>> 0;
    idx[i] = i;
  }

  // 4 遍 × 8 位。偶数遍 → 结果一定回到 idx，不用再拷一次
  let src = idx;
  let dst = scratch;
  for (let pass = 0; pass < 4; pass++) {
    const shift = pass * 8;
    _counts.fill(0);
    for (let i = 0; i < count; i++) _counts[(keys[src[i]!]! >>> shift) & 0xff]!++;
    // 前缀和 → 每个桶的起始写位置
    let sum = 0;
    for (let b = 0; b < 256; b++) {
      const c = _counts[b]!;
      _counts[b] = sum;
      sum += c;
    }
    for (let i = 0; i < count; i++) {
      const v = src[i]!;
      dst[_counts[(keys[v]! >>> shift) & 0xff]!++] = v;
    }
    const t = src;
    src = dst;
    dst = t;
  }

  // 4 遍之后 src 就是 idx（起始 src=idx，偶数次交换后回到 idx）；防御性兜一下
  if (src !== idx) idx.set(src);
  return idx;
}
