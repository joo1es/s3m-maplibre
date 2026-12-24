/**
 * 轻量版顶点焊合（只按位置）
 *
 * 为什么不用 three/examples/jsm/utils/BufferGeometryUtils.js 的 mergeVertices：
 * 1. jsm 子路径导入会在宿主打包器里给 three 制造第二个依赖入口，
 *    典型症状就是控制台「WARNING: Multiple instances of Three.js being imported.」
 *    ——同一页面出现两份 three，instanceof 全部失灵。库端唯一治本的办法是
 *    不引入 jsm 子路径，把 import 面收敛到 `three` 一个入口。
 * 2. 对「提棱线」这个用途，位置焊合反而是更对的行为：完整版 mergeVertices
 *    要求所有属性都在容差内匹配，而 S3M 几何常是「每面独立顶点 + 各自 UV」，
 *    重合顶点会因 UV 不同而焊不上，EdgesGeometry 照样把每条三角形边当边界。
 *
 * 输出只保留 position（EdgesGeometry 只消费位置），并把原索引重映射到焊后顶点。
 */
import * as THREE from 'three';

/**
 * 位置量化 key：坐标落到 tolerance 网格上取整。
 *
 * 单独导出是因为棱线的「位置 → batchId」回填（见 EdgeLines.buildPositionBatchMap）
 * 必须用同一套网格，否则焊过的顶点对不上号。
 */
export function positionQuantKey(x: number, y: number, z: number, inv: number): string {
  return `${Math.round(x * inv)},${Math.round(y * inv)},${Math.round(z * inv)}`;
}

/** 回退路径：超大坐标（量化值超 int32）时使用字符串哈希 */
function mergeVerticesByPositionFallback(
  geometry: THREE.BufferGeometry,
  pos: THREE.BufferAttribute,
  inv: number
): THREE.BufferGeometry {
  const bid = geometry.getAttribute('aBatchId') as THREE.BufferAttribute | undefined;
  const hasBid = !!bid && bid.count === pos.count;
  const map = new Map<string, number>();
  const out: number[] = [];
  const outBatch: number[] | null = hasBid ? [] : null;
  const remap = new Int32Array(pos.count);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const key = positionQuantKey(x, y, z, inv);
    let id = map.get(key);
    if (id === undefined) {
      id = out.length / 3;
      out.push(x, y, z);
      if (outBatch) outBatch.push(bid!.getX(i));
      map.set(key, id);
    }
    remap[i] = id;
  }

  const srcIndex = geometry.getIndex();
  const triCount = srcIndex ? srcIndex.count : pos.count;
  const outIndex = new Uint32Array(triCount);
  for (let i = 0; i < triCount; i++) {
    outIndex[i] = remap[srcIndex ? srcIndex.getX(i) : i]!;
  }

  const welded = new THREE.BufferGeometry();
  welded.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  if (outBatch) {
    welded.setAttribute('aBatchId', new THREE.Float32BufferAttribute(outBatch, 1));
  }
  welded.setIndex(new THREE.BufferAttribute(outIndex, 1));
  return welded;
}

export function mergeVerticesByPosition(
  geometry: THREE.BufferGeometry,
  tolerance: number
): THREE.BufferGeometry {
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!pos || pos.count === 0) return geometry;

  // NaN 容差会让 inv 也是 NaN，量化 key 全是 "NaN" —— 所有顶点塌成一个点
  const inv = 1 / (Number.isFinite(tolerance) ? Math.max(tolerance, 1e-9) : 1e-9);
  const count = pos.count;

  // 开放寻址整型哈希表：容量取 >= count * 2 的 2 的幂，消除每顶点字符串分配
  let cap = 64;
  const minCap = count * 2;
  while (cap < minCap) cap <<= 1;
  const buckets = new Int32Array(cap).fill(-1);
  const mask = cap - 1;

  const qx = new Int32Array(count);
  const qy = new Int32Array(count);
  const qz = new Int32Array(count);
  const outPos = new Float32Array(count * 3);
  const remap = new Int32Array(count);
  let unique = 0;

  // 透传 aBatchId：让棱线提取一步拿到每段 batchId，省掉整张网格的二次空间哈希回查
  const bid = geometry.getAttribute('aBatchId') as THREE.BufferAttribute | undefined;
  const hasBid = !!bid && bid.count === count;
  const outBatch = hasBid ? new Float32Array(count) : null;
  const bidDirect =
    hasBid &&
    !(bid as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute &&
    bid.itemSize >= 1;
  const bidArr = bidDirect ? (bid.array as ArrayLike<number>) : null;
  const bidStride = bid ? bid.itemSize : 1;

  const isDirect = !(pos as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute && pos.itemSize >= 3;
  const arr = isDirect ? (pos.array as ArrayLike<number>) : null;
  const stride = pos.itemSize;
  const INT32_SAFE = 2147483640;

  for (let i = 0; i < count; i++) {
    const x = arr ? arr[i * stride]! : pos.getX(i);
    const y = arr ? arr[i * stride + 1]! : pos.getY(i);
    const z = arr ? arr[i * stride + 2]! : pos.getZ(i);
    const ix = Math.round(x * inv);
    const iy = Math.round(y * inv);
    const iz = Math.round(z * inv);
    if (
      !(ix >= -INT32_SAFE && ix <= INT32_SAFE) ||
      !(iy >= -INT32_SAFE && iy <= INT32_SAFE) ||
      !(iz >= -INT32_SAFE && iz <= INT32_SAFE)
    ) {
      return mergeVerticesByPositionFallback(geometry, pos, inv);
    }

    let h = Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791);
    h ^= h >>> 16;
    let slot = h & mask;
    let id = -1;
    while (true) {
      const existing = buckets[slot]!;
      if (existing === -1) {
        id = unique++;
        buckets[slot] = id;
        qx[id] = ix;
        qy[id] = iy;
        qz[id] = iz;
        const o = id * 3;
        outPos[o] = x;
        outPos[o + 1] = y;
        outPos[o + 2] = z;
        if (outBatch) outBatch[id] = bidArr ? bidArr[i * bidStride]! : bid!.getX(i);
        break;
      }
      if (qx[existing] === ix && qy[existing] === iy && qz[existing] === iz) {
        id = existing;
        break;
      }
      slot = (slot + 1) & mask;
    }
    remap[i] = id;
  }

  // 原几何可能带索引：按原三角形拓扑重映射，不能按顶点顺序重造三角形
  const srcIndex = geometry.getIndex();
  const triCount = srcIndex ? srcIndex.count : count;
  const outIndex = new Uint32Array(triCount);
  if (srcIndex) {
    const idxArr = srcIndex.array as ArrayLike<number>;
    for (let i = 0; i < triCount; i++) {
      outIndex[i] = remap[idxArr[i]!]!;
    }
  } else {
    for (let i = 0; i < triCount; i++) {
      outIndex[i] = remap[i]!;
    }
  }

  const welded = new THREE.BufferGeometry();
  welded.setAttribute('position', new THREE.BufferAttribute(outPos.subarray(0, unique * 3), 3));
  if (outBatch) {
    welded.setAttribute('aBatchId', new THREE.BufferAttribute(outBatch.subarray(0, unique), 1));
  }
  welded.setIndex(new THREE.BufferAttribute(outIndex, 1));
  return welded;
}
