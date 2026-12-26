/**
 * 3DGS（高斯泼溅）瓦片几何与材质组装器 —— 由 GeometryBuilder 按需动态加载。
 *
 * 只有当瓦片实际包含 `gsScale` / `gsRotation` 顶点属性时才会触发 `import('./SplatBuilder.js')`，
 * 让纯 BIM / CBD / 倾斜摄影场景在 ESM 打包器下把 3DGS 着色器与解包代码干净拆出首屏。
 */
import * as THREE from 'three';
import type { PrimitiveData } from '../core/TileGeometry.js';
import type { VertexPackage } from '../core/types.js';
import {
  decodeScale,
  decodeRotation,
  decodeRotationSmallestThree,
  lastRotationResidual,
  decodeScaleF32,
  decodeRotationF32,
  shCoeffCountForDegree,
} from '../core/GaussianSplat.js';
import {
  createSplatMaterial,
  createQuadGeometry,
  packSplatDataTexture,
  packSplatSHTexture,
  splatRaycast,
  SPLAT_VIEWPORT,
} from './SplatMaterial.js';
import { SPLAT_SIGMA } from '../core/SplatProjection.js';

export function syncSplatViewport(w: number, h: number): void {
  SPLAT_VIEWPORT.set(w, h);
}

/**
 * 最长轴的中位长度（米）。抽样上限 512 个，够稳且不拖慢瓦片构建。
 * 全部非正 / 非有限值时返回 0，调用方据此退回通用 LOD 判据。
 */
function medianLongAxis(scales: Float32Array, count: number): number {
  const step = Math.max(1, Math.floor(count / 512));
  const xs: number[] = [];
  for (let i = 0; i < count; i += step) {
    const m = Math.max(scales[i * 3]!, scales[i * 3 + 1]!, scales[i * 3 + 2]!);
    if (Number.isFinite(m) && m > 0) xs.push(m);
  }
  if (!xs.length) return 0;
  xs.sort((a, b) => a - b);
  return xs[xs.length >> 1]!;
}

export interface SplatBuildHint {
  isSPZCompress?: boolean;
  spzVersion?: number;
  shDegree?: number;
}

/**
 * 点云包 → 实例化四边形（每个高斯一片）。
 *
 * 返回 `null` 表示这不是泼溅数据（缺 gsScale / gsRotation），调用方退回 `THREE.Points`。
 */
export function buildSplatMesh(
  prim: PrimitiveData,
  vp: VertexPackage,
  opacityUniform: THREE.IUniform<number> | undefined,
  renderOrder: number,
  hint?: SplatBuildHint
): { mesh: THREE.Mesh; sigma: number; count: number } | null {
  const scaleAttr = vp.vertexAttributes.find((a) => a.semantic === 'gsScale');
  const rotAttr = vp.vertexAttributes.find((a) => a.semantic === 'gsRotation');
  const posAttr = prim.attributes.position;
  if (!scaleAttr || !rotAttr || !posAttr) return null;

  const count = Math.min(
    vp.verticesCount,
    Math.floor(posAttr.array.length / posAttr.components)
  );
  if (count <= 0) return null;

  const f32 = scaleAttr.dtype === 'f32' && rotAttr.dtype === 'f32';
  const scales = f32
    ? decodeScaleF32(scaleAttr.data, scaleAttr.stride, scaleAttr.offsetInBytes, count)
    : decodeScale(scaleAttr.data, scaleAttr.stride, scaleAttr.offsetInBytes, count);
  let quats: Float32Array;
  if (f32) {
    quats = decodeRotationF32(rotAttr.data, rotAttr.stride, rotAttr.offsetInBytes, count);
  } else if (hint?.isSPZCompress && (hint.spzVersion === 1.1 || (hint.spzVersion ?? 0) >= 3)) {
    quats = decodeRotationSmallestThree(rotAttr.data, rotAttr.stride, rotAttr.offsetInBytes, count);
  } else {
    quats = decodeRotation(rotAttr.data, rotAttr.stride, rotAttr.offsetInBytes, count);
    // 残差自检兜底：若按 3-u8 解出的 |q|² 严重偏离 1，说明流是 smallest-three 10-10-10-2 打包
    if (lastRotationResidual() > 0.08 && rotAttr.stride >= 4) {
      quats = decodeRotationSmallestThree(rotAttr.data, rotAttr.stride, rotAttr.offsetInBytes, count);
    }
  }

  const sigma = medianLongAxis(scales, count);

  const geo = createQuadGeometry();
  geo.instanceCount = count;

  const alignedF32 = (v: unknown): Float32Array => {
    const a = v as Float32Array;
    return a instanceof Float32Array && a.byteOffset % 4 === 0 ? a : Float32Array.from(a as ArrayLike<number>);
  };
  const centerF32 = alignedF32(posAttr.array);
  const scaleF32 = alignedF32(scales);
  const quatF32 = alignedF32(quats);
  geo.setAttribute('iCenter', new THREE.InstancedBufferAttribute(centerF32, 3));
  geo.setAttribute('iScale', new THREE.InstancedBufferAttribute(scaleF32, 3));
  geo.setAttribute('iQuat', new THREE.InstancedBufferAttribute(quatF32, 4));

  const rgba = new Float32Array(count * 4);
  rgba.fill(1);
  const colorAttr = vp.vertexAttributes.find((a) => a.semantic === 'color');
  if (colorAttr && colorAttr.dtype === 'u8') {
    const comp = colorAttr.components ?? 4;
    const usable = Math.max(0, colorAttr.data.length - colorAttr.offsetInBytes);
    const n = Math.min(count, Math.floor(usable / colorAttr.stride));
    for (let i = 0; i < n; i++) {
      const o = i * colorAttr.stride + colorAttr.offsetInBytes;
      rgba[i * 4] = colorAttr.data[o]! / 255;
      rgba[i * 4 + 1] = colorAttr.data[o + 1]! / 255;
      rgba[i * 4 + 2] = colorAttr.data[o + 2]! / 255;
      if (comp >= 4) rgba[i * 4 + 3] = colorAttr.data[o + 3]! / 255;
    }
  } else if (prim.attributes.aColor) {
    const src = prim.attributes.aColor;
    const comp = src.components ?? 4;
    const scale = src.normalized && src.array instanceof Uint8Array ? 1 / 255 : 1;
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < Math.min(comp, 4); k++) rgba[i * 4 + k] = src.array[i * comp + k]! * scale;
    }
  }
  geo.setAttribute('iColor', new THREE.InstancedBufferAttribute(rgba, 4));

  const orderArr = new Float32Array(count);
  for (let i = 0; i < count; i++) orderArr[i] = i;
  const orderAttr = new THREE.InstancedBufferAttribute(orderArr, 1);
  orderAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('iOrder', orderAttr);
  const packed = packSplatDataTexture(centerF32, scaleF32, quatF32, rgba, count);

  // 高阶球谐（SH degree 1..3）：从 gsSh 属性打包成可选 SH 数据纹理
  const shAttr = vp.vertexAttributes.find((a) => a.semantic === 'gsSh' || a.semantic === 'GS_SH');
  let shPacked: { texture: THREE.DataTexture; layout: THREE.Vector4; degree: number } | null = null;
  if (shAttr && shAttr.dtype === 'f32' && shAttr.components >= 9) {
    const inferredDeg = shAttr.components >= 45 ? 3 : shAttr.components >= 24 ? 2 : 1;
    const deg = Math.min(inferredDeg, hint?.shDegree && hint.shDegree > 0 ? hint.shDegree : inferredDeg);
    const shCoeffs = shCoeffCountForDegree(deg);
    if (shCoeffs > 0) {
      const shF32 = new Float32Array(shAttr.data.buffer, shAttr.data.byteOffset, Math.min(count * shAttr.components, shAttr.data.byteLength >> 2));
      const pSh = packSplatSHTexture(shF32, count, shCoeffs);
      shPacked = { ...pSh, degree: deg };
    }
  }

  const pos = posAttr.array;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let maxAxis = 0;
  for (let i = 0; i < count; i++) {
    const x = pos[i * 3]!;
    const y = pos[i * 3 + 1]!;
    const z = pos[i * 3 + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    const sx = scales[i * 3]!;
    const sy = scales[i * 3 + 1]!;
    const sz = scales[i * 3 + 2]!;
    if (sx > maxAxis) maxAxis = sx;
    if (sy > maxAxis) maxAxis = sy;
    if (sz > maxAxis) maxAxis = sz;
  }
  const box = new THREE.Box3();
  if (count > 0) {
    box.min.set(minX, minY, minZ);
    box.max.set(maxX, maxY, maxZ);
  }
  const sphere = new THREE.Sphere(new THREE.Vector3(), 0);
  if (!box.isEmpty()) box.getBoundingSphere(sphere);
  sphere.radius += SPLAT_SIGMA * maxAxis;
  geo.boundingSphere = sphere;

  const mat = createSplatMaterial({
    opacityUniform,
    splatTexture: packed.texture,
    splatTexLayout: packed.layout,
    ...(shPacked ? { shTexture: shPacked.texture, shTexLayout: shPacked.layout, shDegree: shPacked.degree } : {}),
  });
  // geo 已是 InstancedBufferGeometry（instanceCount = count），着色器完全不读 instanceMatrix；
  // 用 THREE.Mesh 而非 THREE.InstancedMesh 可避免每点白分配 64 B 的 instanceMatrix 死显存（50 万点省 32 MB）。
  const mesh = new THREE.Mesh(geo, mat);
  mesh.raycast = splatRaycast;
  mesh.frustumCulled = false;
  mesh.renderOrder = renderOrder;
  mesh.userData.isPointCloud = true;
  mesh.userData.isGaussianSplat = true;
  mesh.userData.splatTexture = packed.texture;
  if (shPacked) mesh.userData.splatShTexture = shPacked.texture;

  return { mesh, sigma, count };
}
