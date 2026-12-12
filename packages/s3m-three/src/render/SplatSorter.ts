/**
 * 把泼溅实例按视深重排（back-to-front）
 *
 * three 的 InstancedMesh 按 attribute 顺序画实例，所以「排序」在这里就是
 * 用排序索引把 iCenter / iScale / iQuat / iColor 四条流一起重排 —— 必须
 * 四条同步动，只排中心会把颜色和形状排串。
 *
 * 顺序已经正确时直接返回 false，不换 buffer、不触发上传（静止相机 + 静止
 * 数据时零开销）。scratch 数组按 attribute 缓存，避免每帧分配。
 */
import * as THREE from 'three';
import { splatDepthOrder } from '../core/SplatSort.js';

const SORTED_ATTRS = ['iCenter', 'iScale', 'iQuat', 'iColor'] as const;

const _view = new THREE.Matrix4();
const _scratch = new WeakMap<THREE.BufferAttribute, THREE.TypedArray>();
/** 排序下标缓冲：按 iCenter attribute 缓存，每帧重排不再分配 */
const _orderCache = new WeakMap<THREE.BufferAttribute, Uint32Array>();

/** @returns 是否真的重排了（false = 顺序本来就对，没动任何数据） */
export function sortSplatMesh(mesh: THREE.Mesh, viewMatrix: THREE.Matrix4): boolean {
  const geo = mesh.geometry as THREE.InstancedBufferGeometry;
  const center = geo.getAttribute('iCenter') as THREE.InstancedBufferAttribute | undefined;
  if (!center) return false;
  const count = Math.min(geo.instanceCount ?? Infinity, center.count);
  if (count <= 1) return false;

  _view.multiplyMatrices(viewMatrix, mesh.matrixWorld);
  let order = _orderCache.get(center);
  if (!order || order.length < count) {
    order = new Uint32Array(count);
    _orderCache.set(center, order);
  }
  splatDepthOrder(center.array as Float32Array, count, _view, order);

  // 快路径：存在 iOrder 间接寻址缓冲时，只重写单通道下标（4B/点），四条静态属性流永不搬运/重传
  const orderAttr = geo.getAttribute('iOrder') as THREE.InstancedBufferAttribute | undefined;
  if (orderAttr && orderAttr.array.length >= count) {
    const dst = orderAttr.array as Float32Array;
    let same = true;
    for (let i = 0; i < count; i++) {
      if (dst[i] !== order[i]) {
        same = false;
        break;
      }
    }
    if (same) return false;
    for (let i = 0; i < count; i++) dst[i] = order[i]!;
    orderAttr.needsUpdate = true;
    return true;
  }

  let sorted = true;
  for (let i = 0; i < count; i++) {
    if (order[i] !== i) {
      sorted = false;
      break;
    }
  }
  if (sorted) return false;

  for (const name of SORTED_ATTRS) {
    const attr = geo.getAttribute(name) as THREE.InstancedBufferAttribute | undefined;
    if (!attr) continue;
    // 四条属性必须等长：某条短了还按同一个 order 重排，就会从越界处读到
    // undefined（写进 TypedArray 变 0），颜色/姿态被静默清零。
    const instances = Math.floor(attr.count);
    const divisor = Math.max(1, attr.meshPerAttribute ?? 1);
    if (instances < count * divisor) continue;
    const src = attr.array;
    const itemSize = attr.itemSize;
    const needed = count * itemSize;
    let dst = _scratch.get(attr);
    if (!dst || dst.length < needed) {
      dst = new (src.constructor as new (n: number) => THREE.TypedArray)(needed);
      _scratch.set(attr, dst);
    }
    if (itemSize === 3) {
      for (let i = 0; i < count; i++) {
        const from = order[i]! * 3;
        const to = i * 3;
        dst[to] = src[from]!;
        dst[to + 1] = src[from + 1]!;
        dst[to + 2] = src[from + 2]!;
      }
    } else if (itemSize === 4) {
      for (let i = 0; i < count; i++) {
        const from = order[i]! * 4;
        const to = i * 4;
        dst[to] = src[from]!;
        dst[to + 1] = src[from + 1]!;
        dst[to + 2] = src[from + 2]!;
        dst[to + 3] = src[from + 3]!;
      }
    } else {
      for (let i = 0; i < count; i++) {
        const from = order[i]! * itemSize;
        const to = i * itemSize;
        for (let k = 0; k < itemSize; k++) dst[to + k] = src[from + k]!;
      }
    }
    src.set(dst.subarray(0, needed));
    attr.needsUpdate = true;
  }
  return true;
}
