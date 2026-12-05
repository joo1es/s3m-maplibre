/**
 * `S3MViewer` 与 `viewer/TileRegistry.ts` 共用的材质 / 对象判定小工具。
 *
 * 这四样原本是 `S3MViewer.ts` 的顶层私有函数，瓦片注册搬出去之后两边都要用，
 * 所以抬成共享模块（issue #27 第二轮）。都是纯函数，没有状态。
 */
import type * as THREE from 'three';
import type { StyledMaterial } from '../StyleMaterial.js';

export function styledMaterialOf(mesh: THREE.Mesh): StyledMaterial | null {
  const m = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  const styled = m as StyledMaterial | undefined;
  return styled?.userData?.isStyled ? styled : null;
}

/** 点云是 THREE.Points 不是 Mesh，样式 / 拾取 / 卸载链路都靠这个判定放行 */
export function isPointCloudObject(o: THREE.Object3D): o is THREE.Points {
  return (o as unknown as THREE.Points).isPoints === true;
}

/**
 * 给「跨瓦片共用的单例材质」打标记。
 *
 * 泼溅 / 点云 / 选中外扩这几份材质是模块级或 viewer 级**一份**，所有瓦片共享。
 * 卸载瓦片时若无条件 `material.dispose()`，淘汰任意一块就会把同场景（甚至同页面
 * 其他图层）的材质一起销毁：program、uniform 全部作废，别的瓦片当场不画或画错。
 */
export function markSharedMaterial<T extends THREE.Material>(mat: T): T {
  (mat.userData as { s3mShared?: boolean }).s3mShared = true;
  return mat;
}

/** 这份材质是否跨瓦片共用（卸载时跳过 dispose） */
export function isSharedMaterial(mat: THREE.Material | THREE.Material[] | undefined): boolean {
  const m = Array.isArray(mat) ? mat[0] : mat;
  return !!m && (m.userData as { s3mShared?: boolean } | undefined)?.s3mShared === true;
}

/**
 * 全局透明度钳到 [0, 1]，**允许到 0**。
 *
 * 以前这里有个 0.05 下限，本意是「别让整层彻底看不见、又还在挡东西」。但那个问题
 * 真正的来源不是透明度，而是「透明物体仍然写深度」：全透明还写深度就会在底图上挖洞。
 * 现在到 0 时 `renderFrame()` 直接跳过绘制（不写颜色也不写深度），语义就干净了。
 */
export function clampOpacity(v: number | null | undefined): number {
  // NaN 的两次比较都是 false，会原样穿透把 NaN 写进 material.opacity ——
  // three 对 NaN 透明度的行为是整个 mesh 消失。非有限值一律按 1 处理。
  const n = v ?? 1;
  if (!Number.isFinite(n)) return 1;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

/** 低于这个透明度就当作完全不可见：跳过绘制，避免全透明物体写深度 */
export const OPACITY_EPS = 1e-3;

