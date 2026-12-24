/**
 * 轻量级、零外部依赖的扁平数组三角面 AABB BVH（专供 CPU 射线求交加速）。
 *
 * 为什么自建而不是引入 three-mesh-bvh：
 *   1. 零第三方依赖、不增大库体积（< 200 行）；
 *   2. 节点全存在 `Float32Array` + `Int32Array` 里，构建与查询零对象分配；
 *   3. 惰性构建并按 `BufferGeometry` 弱引用缓存，几何 `position.version` / `index.version`
 *      变动时自动失效，不占用未参与 CPU 射线求交的瓦片内存。
 *
 * 语义严格对齐 `THREE.Mesh.raycast`（Möller–Trumbore + FrontSide/BackSide/DoubleSide 剔除）。
 */
import * as THREE from 'three';

/** 叶子节点最多包含的三角形数 */
const LEAF_SIZE = 12;
/** 少于此三角面数的网格直接线性求交更快，无需建 BVH */
export const BVH_MIN_TRIANGLES = 128;

export interface BVHRayHit {
  /** 局部空间射线参数 t（与局部单位方向下的距离一致） */
  distance: number;
  /** 命中的三角形序号（0-based，同 Three.js `faceIndex`） */
  faceIndex: number;
  /** 局部空间交点 */
  x: number;
  y: number;
  z: number;
}

export class MeshBVH {
  /** 每个节点 6 个 float: [minX, minY, minZ, maxX, maxY, maxZ] */
  readonly bounds: Float32Array;
  /**
   * 每个节点 2 个 int32:
   *   - 内部节点: [rightChild, -splitAxis - 1]（左子节点固定为 nodeIndex + 1，count < 0 标示内部节点）
   *   - 叶子节点: [triStart, triCount]（triCount >= 0）
   */
  readonly meta: Int32Array;
  /** 重排后的三角形索引（指向原几何第 t 个三角形） */
  readonly triOrder: Uint32Array;
  readonly nodeCount: number;

  private readonly _pos: ArrayLike<number>;
  private readonly _posStride: number;
  private readonly _idx: ArrayLike<number> | null;

  constructor(
    pos: ArrayLike<number>,
    posStride: number,
    idx: ArrayLike<number> | null,
    triCount: number
  ) {
    this._pos = pos;
    this._posStride = posStride;
    this._idx = idx;

    const triOrder = new Uint32Array(triCount);
    const centroids = new Float32Array(triCount * 3);
    const triBounds = new Float32Array(triCount * 6);

    for (let t = 0; t < triCount; t++) {
      triOrder[t] = t;
      const b = t * 3;
      const i0 = (idx ? idx[b]! : b) * posStride;
      const i1 = (idx ? idx[b + 1]! : b + 1) * posStride;
      const i2 = (idx ? idx[b + 2]! : b + 2) * posStride;

      const ax = pos[i0]!, ay = pos[i0 + 1]!, az = pos[i0 + 2]!;
      const bx = pos[i1]!, by = pos[i1 + 1]!, bz = pos[i1 + 2]!;
      const cx = pos[i2]!, cy = pos[i2 + 1]!, cz = pos[i2 + 2]!;

      const minX = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx);
      const minY = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy);
      const minZ = az < bz ? (az < cz ? az : cz) : (bz < cz ? bz : cz);
      const maxX = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx);
      const maxY = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy);
      const maxZ = az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz);

      const tb = t * 6;
      triBounds[tb] = minX;
      triBounds[tb + 1] = minY;
      triBounds[tb + 2] = minZ;
      triBounds[tb + 3] = maxX;
      triBounds[tb + 4] = maxY;
      triBounds[tb + 5] = maxZ;

      centroids[b] = (minX + maxX) * 0.5;
      centroids[b + 1] = (minY + maxY) * 0.5;
      centroids[b + 2] = (minZ + maxZ) * 0.5;
    }

    // 节点数上界：满二叉树 <= 2 * ceil(triCount / LEAF_SIZE) + 16，保守取 2 * triCount + 1
    const maxNodes = Math.max(4, Math.min(triCount * 2 + 1, Math.ceil((triCount * 4) / LEAF_SIZE) + 64));
    let bounds = new Float32Array(maxNodes * 6);
    let meta = new Int32Array(maxNodes * 2);
    let nextNode = 0;

    const ensureCapacity = (need: number): void => {
      if (need * 6 <= bounds.length) return;
      const newCap = Math.max(need + 64, (bounds.length / 6) * 2);
      const nb = new Float32Array(newCap * 6);
      nb.set(bounds);
      bounds = nb;
      const nm = new Int32Array(newCap * 2);
      nm.set(meta);
      meta = nm;
    };

    const build = (start: number, count: number): number => {
      const nodeIdx = nextNode++;
      ensureCapacity(nextNode);

      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
      let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

      const end = start + count;
      for (let i = start; i < end; i++) {
        const t = triOrder[i]!;
        const tb = t * 6;
        const x0 = triBounds[tb]!, y0 = triBounds[tb + 1]!, z0 = triBounds[tb + 2]!;
        const x1 = triBounds[tb + 3]!, y1 = triBounds[tb + 4]!, z1 = triBounds[tb + 5]!;
        if (x0 < minX) minX = x0;
        if (y0 < minY) minY = y0;
        if (z0 < minZ) minZ = z0;
        if (x1 > maxX) maxX = x1;
        if (y1 > maxY) maxY = y1;
        if (z1 > maxZ) maxZ = z1;

        const cb = t * 3;
        const cx = centroids[cb]!, cy = centroids[cb + 1]!, cz = centroids[cb + 2]!;
        if (cx < cMinX) cMinX = cx;
        if (cy < cMinY) cMinY = cy;
        if (cz < cMinZ) cMinZ = cz;
        if (cx > cMaxX) cMaxX = cx;
        if (cy > cMaxY) cMaxY = cy;
        if (cz > cMaxZ) cMaxZ = cz;
      }

      const nb = nodeIdx * 6;
      bounds[nb] = minX;
      bounds[nb + 1] = minY;
      bounds[nb + 2] = minZ;
      bounds[nb + 3] = maxX;
      bounds[nb + 4] = maxY;
      bounds[nb + 5] = maxZ;

      if (count <= LEAF_SIZE) {
        meta[nodeIdx * 2] = start;
        meta[nodeIdx * 2 + 1] = count;
        return nodeIdx;
      }

      const ex = cMaxX - cMinX;
      const ey = cMaxY - cMinY;
      const ez = cMaxZ - cMinZ;
      let axis = 0;
      let extent = ex;
      if (ey > extent) { axis = 1; extent = ey; }
      if (ez > extent) { axis = 2; extent = ez; }

      let mid: number;
      if (extent <= 1e-9) {
        // 所有质心几乎重合：直接均分防止退化递归
        mid = start + (count >> 1);
      } else {
        const splitPos =
          axis === 0 ? (cMinX + cMaxX) * 0.5 : axis === 1 ? (cMinY + cMaxY) * 0.5 : (cMinZ + cMaxZ) * 0.5;
        let lo = start;
        let hi = end - 1;
        while (lo <= hi) {
          if (centroids[triOrder[lo]! * 3 + axis]! < splitPos) {
            lo++;
          } else {
            const tmp = triOrder[lo]!;
            triOrder[lo] = triOrder[hi]!;
            triOrder[hi] = tmp;
            hi--;
          }
        }
        mid = lo;
        if (mid === start || mid === end) mid = start + (count >> 1);
      }

      // 左子节点紧跟 nodeIdx + 1（前序布局）
      build(start, mid - start);
      const rightIdx = build(mid, end - mid);
      meta[nodeIdx * 2] = rightIdx;
      meta[nodeIdx * 2 + 1] = -(axis + 1);
      return nodeIdx;
    };

    build(0, triCount);

    const usedBounds = nextNode * 6;
    const usedMeta = nextNode * 2;
    this.bounds = bounds.length > usedBounds ? bounds.slice(0, usedBounds) : bounds;
    this.meta = meta.length > usedMeta ? meta.slice(0, usedMeta) : meta;
    this.triOrder = triOrder;
    this.nodeCount = nextNode;
  }

  /**
   * 沿局部空间射线求**最近**交点。
   * @param ox,oy,oz 局部空间射线起点
   * @param dx,dy,dz 局部空间射线方向（不必单位化，t 为沿该方向的标量倍；若为单位向量则 t 即局部距离）
   * @param maxT 最大允许 t
   * @param side 材质面朝向（THREE.FrontSide=0 / BackSide=1 / DoubleSide=2）
   */
  raycastFirst(
    ox: number, oy: number, oz: number,
    dx: number, dy: number, dz: number,
    maxT: number,
    side: THREE.Side = THREE.FrontSide
  ): BVHRayHit | null {
    const invX = 1 / dx;
    const invY = 1 / dy;
    const invZ = 1 / dz;

    const bounds = this.bounds;
    const meta = this.meta;
    const triOrder = this.triOrder;
    const pos = this._pos;
    const stride = this._posStride;
    const idx = this._idx;

    let bestT = maxT;
    let bestFace = -1;

    // 检查根节点 AABB
    if (slabHit(bounds, 0, ox, oy, oz, invX, invY, invZ, bestT) === Infinity) {
      return null;
    }

    const stack = _bvhStack;
    let sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      const nodeIdx = stack[--sp]!;
      const m1 = meta[nodeIdx * 2 + 1]!;
      if (m1 >= 0) {
        // 叶子节点
        const start = meta[nodeIdx * 2]!;
        const end = start + m1;
        for (let i = start; i < end; i++) {
          const tIdx = triOrder[i]!;
          const b = tIdx * 3;
          const i0 = (idx ? idx[b]! : b) * stride;
          const i1 = (idx ? idx[b + 1]! : b + 1) * stride;
          const i2 = (idx ? idx[b + 2]! : b + 2) * stride;
          const hitT = intersectTriangle(
            ox, oy, oz, dx, dy, dz,
            pos[i0]!, pos[i0 + 1]!, pos[i0 + 2]!,
            pos[i1]!, pos[i1 + 1]!, pos[i1 + 2]!,
            pos[i2]!, pos[i2 + 1]!, pos[i2 + 2]!,
            side,
            bestT
          );
          if (hitT < bestT) {
            bestT = hitT;
            bestFace = tIdx;
          }
        }
      } else {
        const leftIdx = nodeIdx + 1;
        const rightIdx = meta[nodeIdx * 2]!;
        const tLeft = slabHit(bounds, leftIdx * 6, ox, oy, oz, invX, invY, invZ, bestT);
        const tRight = slabHit(bounds, rightIdx * 6, ox, oy, oz, invX, invY, invZ, bestT);

        // 先压远的、再压近的：出栈时先访问近的子树，尽快收紧 bestT 剪枝
        if (tLeft < tRight) {
          if (tRight < bestT) stack[sp++] = rightIdx;
          if (tLeft < bestT) stack[sp++] = leftIdx;
        } else {
          if (tLeft < bestT) stack[sp++] = leftIdx;
          if (tRight < bestT) stack[sp++] = rightIdx;
        }
      }
    }

    if (bestFace < 0) return null;
    return {
      distance: bestT,
      faceIndex: bestFace,
      x: ox + dx * bestT,
      y: oy + dy * bestT,
      z: oz + dz * bestT,
    };
  }

  /**
   * 沿局部空间射线求**全部**交点（供穿透拾取 `drillPick` 使用），追加到 `out` 并返回。
   */
  raycastAll(
    ox: number, oy: number, oz: number,
    dx: number, dy: number, dz: number,
    maxT: number,
    side: THREE.Side = THREE.FrontSide,
    out: BVHRayHit[] = []
  ): BVHRayHit[] {
    const invX = 1 / dx;
    const invY = 1 / dy;
    const invZ = 1 / dz;

    const bounds = this.bounds;
    const meta = this.meta;
    const triOrder = this.triOrder;
    const pos = this._pos;
    const stride = this._posStride;
    const idx = this._idx;

    if (slabHit(bounds, 0, ox, oy, oz, invX, invY, invZ, maxT) === Infinity) {
      return out;
    }

    const stack = _bvhStack;
    let sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      const nodeIdx = stack[--sp]!;
      const m1 = meta[nodeIdx * 2 + 1]!;
      if (m1 >= 0) {
        const start = meta[nodeIdx * 2]!;
        const end = start + m1;
        for (let i = start; i < end; i++) {
          const tIdx = triOrder[i]!;
          const b = tIdx * 3;
          const i0 = (idx ? idx[b]! : b) * stride;
          const i1 = (idx ? idx[b + 1]! : b + 1) * stride;
          const i2 = (idx ? idx[b + 2]! : b + 2) * stride;
          const hitT = intersectTriangle(
            ox, oy, oz, dx, dy, dz,
            pos[i0]!, pos[i0 + 1]!, pos[i0 + 2]!,
            pos[i1]!, pos[i1 + 1]!, pos[i1 + 2]!,
            pos[i2]!, pos[i2 + 1]!, pos[i2 + 2]!,
            side,
            maxT
          );
          if (hitT <= maxT) {
            out.push({
              distance: hitT,
              faceIndex: tIdx,
              x: ox + dx * hitT,
              y: oy + dy * hitT,
              z: oz + dz * hitT,
            });
          }
        }
      } else {
        const leftIdx = nodeIdx + 1;
        const rightIdx = meta[nodeIdx * 2]!;
        if (slabHit(bounds, rightIdx * 6, ox, oy, oz, invX, invY, invZ, maxT) <= maxT) {
          stack[sp++] = rightIdx;
        }
        if (slabHit(bounds, leftIdx * 6, ox, oy, oz, invX, invY, invZ, maxT) <= maxT) {
          stack[sp++] = leftIdx;
        }
      }
    }

    return out;
  }
}

/** 共享遍历栈（64 层深度足以覆盖 2^64 个节点） */
const _bvhStack = new Int32Array(128);

/** 射线与 AABB 相交测试：相交返回进入距离 tMin（>= 0），否则返回 Infinity */
function slabHit(
  bounds: Float32Array,
  off: number,
  ox: number, oy: number, oz: number,
  invX: number, invY: number, invZ: number,
  maxT: number
): number {
  let tmin = -Infinity;
  let tmax = Infinity;

  if (Number.isFinite(invX)) {
    const tx1 = (bounds[off]! - ox) * invX;
    const tx2 = (bounds[off + 3]! - ox) * invX;
    tmin = tx1 < tx2 ? tx1 : tx2;
    tmax = tx1 > tx2 ? tx1 : tx2;
  } else if (ox < bounds[off]! || ox > bounds[off + 3]!) {
    return Infinity;
  }

  if (Number.isFinite(invY)) {
    const ty1 = (bounds[off + 1]! - oy) * invY;
    const ty2 = (bounds[off + 4]! - oy) * invY;
    const tyMin = ty1 < ty2 ? ty1 : ty2;
    const tyMax = ty1 > ty2 ? ty1 : ty2;
    if (tyMin > tmin) tmin = tyMin;
    if (tyMax < tmax) tmax = tyMax;
  } else if (oy < bounds[off + 1]! || oy > bounds[off + 4]!) {
    return Infinity;
  }

  if (Number.isFinite(invZ)) {
    const tz1 = (bounds[off + 2]! - oz) * invZ;
    const tz2 = (bounds[off + 5]! - oz) * invZ;
    const tzMin = tz1 < tz2 ? tz1 : tz2;
    const tzMax = tz1 > tz2 ? tz1 : tz2;
    if (tzMin > tmin) tmin = tzMin;
    if (tzMax < tmax) tmax = tzMax;
  } else if (oz < bounds[off + 2]! || oz > bounds[off + 5]!) {
    return Infinity;
  }

  if (tmax >= 0 && tmax >= tmin && tmin <= maxT) {
    return tmin > 0 ? tmin : 0;
  }
  return Infinity;
}

/**
 * Möller–Trumbore 射线-三角形求交（语义与 Three.js `Ray.intersectTriangle` 一致）。
 * 未命中返回 Infinity。
 */
function intersectTriangle(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  side: THREE.Side,
  maxT: number
): number {
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;

  // normal = e1 × e2
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;

  let DdN = dx * nx + dy * ny + dz * nz;
  let sign: number;
  if (DdN > 0) {
    // 射线从背面射入（FrontSide 剔除）
    if (side === THREE.FrontSide) return Infinity;
    sign = 1;
  } else if (DdN < 0) {
    // 射线从正面射入（BackSide 剔除）
    if (side === THREE.BackSide) return Infinity;
    sign = -1;
    DdN = -DdN;
  } else {
    return Infinity;
  }

  const diffX = ox - ax, diffY = oy - ay, diffZ = oz - az;

  // DdQxE2 = sign * dot(dir, diff × e2)
  const qx = diffY * e2z - diffZ * e2y;
  const qy = diffZ * e2x - diffX * e2z;
  const qz = diffX * e2y - diffY * e2x;
  const DdQxE2 = sign * (dx * qx + dy * qy + dz * qz);
  if (DdQxE2 < 0) return Infinity;

  // DdE1xQ = sign * dot(dir, e1 × diff)
  const rx = e1y * diffZ - e1z * diffY;
  const ry = e1z * diffX - e1x * diffZ;
  const rz = e1x * diffY - e1y * diffX;
  const DdE1xQ = sign * (dx * rx + dy * ry + dz * rz);
  if (DdE1xQ < 0) return Infinity;

  if (DdQxE2 + DdE1xQ > DdN) return Infinity;

  const QdN = -sign * (diffX * nx + diffY * ny + diffZ * nz);
  if (QdN < 0) return Infinity;

  const t = QdN / DdN;
  return t <= maxT ? t : Infinity;
}

/* ------------------------------------------------------------------ 弱引用缓存 */

interface CachedBVH {
  posVersion: number;
  idxVersion: number;
  bvh: MeshBVH | null;
}

const _bvhCache = new WeakMap<THREE.BufferGeometry, CachedBVH>();

/**
 * 获取或惰性构建几何的三角面 BVH。
 * 若几何不符合安全加速条件（三角面过少、交错缓冲、含 drawRange 裁剪、含 morphAttributes），返回 null，
 * 调用方无缝回退到 Three.js 原生 `Raycaster.intersectObject`。
 */
export function getOrBuildMeshBVH(geometry: THREE.BufferGeometry): MeshBVH | null {
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!pos || (pos as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute) {
    return null;
  }
  if (pos.itemSize < 3) return null;
  if (geometry.morphAttributes && Object.keys(geometry.morphAttributes).length > 0) return null;

  const idx = geometry.getIndex();
  const totalElems = idx ? idx.count : pos.count;
  const triCount = Math.floor(totalElems / 3);
  if (triCount < BVH_MIN_TRIANGLES) return null;

  // 有 drawRange 裁剪时走原生 raycast，保证语义完全一致
  if (geometry.drawRange.start !== 0 || geometry.drawRange.count < totalElems) return null;

  const posVersion = pos.version;
  const idxVersion = idx ? idx.version : -1;
  const cached = _bvhCache.get(geometry);
  if (cached && cached.posVersion === posVersion && cached.idxVersion === idxVersion) {
    return cached.bvh;
  }

  const bvh = new MeshBVH(
    pos.array as ArrayLike<number>,
    pos.itemSize,
    idx ? (idx.array as ArrayLike<number>) : null,
    triCount
  );
  _bvhCache.set(geometry, { posVersion, idxVersion, bvh });
  return bvh;
}
