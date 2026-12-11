/**
 * 零字符串分配的 3D 整型量化空间哈希表：(x, y, z) → number。
 *
 * 替代 `Map<string, number>` + `positionQuantKey` 模板字符串拼接，用于：
 *   - 棱线回填「位置 → batchId」（`EdgeLines.buildPositionBatchLookup`）
 *   - 非索引几何的顶点归一化（`EdgeLines.buildFeatureEdgeSegments`）
 *
 * 坐标量化值超出 int32 安全范围（±2.14e9）时自动落入字符串回退 Map，
 * 保证任意极端坐标下行为与 `Map<string, number>` 逐字一致。
 */

const INT32_SAFE = 2147483640;

export class Int32SpatialMap {
  private readonly _inv: number;
  private _buckets: Int32Array;
  private _mask: number;
  private _qx: Int32Array;
  private _qy: Int32Array;
  private _qz: Int32Array;
  private _vals: Float64Array;
  private _size = 0;
  private _fallback: Map<string, number> | null = null;

  constructor(inv: number, expectedEntries = 64) {
    this._inv = inv;
    let cap = 64;
    const minCap = Math.max(64, expectedEntries * 2);
    while (cap < minCap) cap <<= 1;
    this._buckets = new Int32Array(cap).fill(-1);
    this._mask = cap - 1;
    const dataCap = Math.max(32, expectedEntries);
    this._qx = new Int32Array(dataCap);
    this._qy = new Int32Array(dataCap);
    this._qz = new Int32Array(dataCap);
    this._vals = new Float64Array(dataCap);
  }

  get size(): number {
    return this._size + (this._fallback ? this._fallback.size : 0);
  }

  /** 若不存在该量化格则写入并返回 true，否则保持原值并返回 false */
  setIfAbsent(x: number, y: number, z: number, value: number): boolean {
    const ix = Math.round(x * this._inv);
    const iy = Math.round(y * this._inv);
    const iz = Math.round(z * this._inv);
    if (
      !(ix >= -INT32_SAFE && ix <= INT32_SAFE) ||
      !(iy >= -INT32_SAFE && iy <= INT32_SAFE) ||
      !(iz >= -INT32_SAFE && iz <= INT32_SAFE)
    ) {
      const fb = (this._fallback ??= new Map());
      const key = `${ix},${iy},${iz}`;
      if (fb.has(key)) return false;
      fb.set(key, value);
      return true;
    }

    if ((this._size + 1) * 2 > this._buckets.length) {
      this._rehash();
    }

    let h = Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791);
    h ^= h >>> 16;
    let slot = h & this._mask;
    const buckets = this._buckets;
    const qx = this._qx, qy = this._qy, qz = this._qz;
    while (true) {
      const idx = buckets[slot]!;
      if (idx === -1) {
        const id = this._size++;
        if (id >= this._qx.length) this._growData();
        buckets[slot] = id;
        this._qx[id] = ix;
        this._qy[id] = iy;
        this._qz[id] = iz;
        this._vals[id] = value;
        return true;
      }
      if (qx[idx] === ix && qy[idx] === iy && qz[idx] === iz) {
        return false;
      }
      slot = (slot + 1) & this._mask;
    }
  }

  /** 获取已有值，若不存在则写入 defaultValue 并返回 defaultValue */
  getOrSet(x: number, y: number, z: number, defaultValue: number): number {
    const ix = Math.round(x * this._inv);
    const iy = Math.round(y * this._inv);
    const iz = Math.round(z * this._inv);
    if (
      !(ix >= -INT32_SAFE && ix <= INT32_SAFE) ||
      !(iy >= -INT32_SAFE && iy <= INT32_SAFE) ||
      !(iz >= -INT32_SAFE && iz <= INT32_SAFE)
    ) {
      const fb = (this._fallback ??= new Map());
      const key = `${ix},${iy},${iz}`;
      const hit = fb.get(key);
      if (hit !== undefined) return hit;
      fb.set(key, defaultValue);
      return defaultValue;
    }

    if ((this._size + 1) * 2 > this._buckets.length) {
      this._rehash();
    }

    let h = Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791);
    h ^= h >>> 16;
    let slot = h & this._mask;
    const buckets = this._buckets;
    const qx = this._qx, qy = this._qy, qz = this._qz;
    while (true) {
      const idx = buckets[slot]!;
      if (idx === -1) {
        const id = this._size++;
        if (id >= this._qx.length) this._growData();
        buckets[slot] = id;
        this._qx[id] = ix;
        this._qy[id] = iy;
        this._qz[id] = iz;
        this._vals[id] = defaultValue;
        return defaultValue;
      }
      if (qx[idx] === ix && qy[idx] === iy && qz[idx] === iz) {
        return this._vals[idx]!;
      }
      slot = (slot + 1) & this._mask;
    }
  }

  get(x: number, y: number, z: number): number | undefined {
    const ix = Math.round(x * this._inv);
    const iy = Math.round(y * this._inv);
    const iz = Math.round(z * this._inv);
    if (
      !(ix >= -INT32_SAFE && ix <= INT32_SAFE) ||
      !(iy >= -INT32_SAFE && iy <= INT32_SAFE) ||
      !(iz >= -INT32_SAFE && iz <= INT32_SAFE)
    ) {
      return this._fallback?.get(`${ix},${iy},${iz}`);
    }

    let h = Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791);
    h ^= h >>> 16;
    let slot = h & this._mask;
    const buckets = this._buckets;
    const qx = this._qx, qy = this._qy, qz = this._qz;
    while (true) {
      const idx = buckets[slot]!;
      if (idx === -1) return undefined;
      if (qx[idx] === ix && qy[idx] === iy && qz[idx] === iz) {
        return this._vals[idx]!;
      }
      slot = (slot + 1) & this._mask;
    }
  }

  private _growData(): void {
    const newCap = this._qx.length * 2;
    const nqx = new Int32Array(newCap); nqx.set(this._qx); this._qx = nqx;
    const nqy = new Int32Array(newCap); nqy.set(this._qy); this._qy = nqy;
    const nqz = new Int32Array(newCap); nqz.set(this._qz); this._qz = nqz;
    const nvals = new Float64Array(newCap); nvals.set(this._vals); this._vals = nvals;
  }

  private _rehash(): void {
    const newCap = this._buckets.length * 2;
    const newBuckets = new Int32Array(newCap).fill(-1);
    const newMask = newCap - 1;
    const qx = this._qx, qy = this._qy, qz = this._qz;
    for (let id = 0; id < this._size; id++) {
      let h = Math.imul(qx[id]!, 73856093) ^ Math.imul(qy[id]!, 19349663) ^ Math.imul(qz[id]!, 83492791);
      h ^= h >>> 16;
      let slot = h & newMask;
      while (newBuckets[slot] !== -1) slot = (slot + 1) & newMask;
      newBuckets[slot] = id;
    }
    this._buckets = newBuckets;
    this._mask = newMask;
  }
}
