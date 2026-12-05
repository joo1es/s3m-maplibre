/**
 * 全屏后处理 pass（MotionBlurPass / GpuEdgePass / PresenterTarget）共用的 RT 与全屏 Quad 设施。
 */
import * as THREE from 'three';

/** GLSL3 全屏 quad 顶点着色器：直接给裁剪空间坐标，不走任何矩阵 */
export const QUAD_VERT = /* glsl */ `
  out vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4( position.xy, 0.0, 1.0 );
  }
`;

/**
 * 绘图缓冲尺寸归一化：非有限 / 非正 → null（调用方必须跳过这一帧）。
 *
 * 为什么不能只在 `createPostTarget` 里 floor：各 pass 用「原始入参」跟缓存尺寸比，
 * 小数尺寸（如 `devicePixelRatio` 参与后的 100.7）会每帧判定为「变了」而反复
 * 重建 RT；`NaN` 更糟 —— `NaN === NaN` 恒假，于是每帧 dispose + 重建，显存抖动。
 * 统一在这里取整并做有限性校验，pass 内部一律用归一化后的值。
 */
export function normalizePassSize(
  width: number,
  height: number
): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return { width: Math.max(1, Math.floor(width)), height: Math.max(1, Math.floor(height)) };
}

export function createPostTarget(
  width: number,
  height: number,
  opts: {
    type?: THREE.TextureDataType;
    filter?: THREE.MinificationTextureFilter;
    depth?: boolean;
  } = {}
): THREE.WebGLRenderTarget {
  const size = normalizePassSize(width, height) ?? { width: 1, height: 1 };
  const w = size.width;
  const h = size.height;
  const filter = opts.filter ?? THREE.LinearFilter;
  const depth = opts.depth !== false;
  const rt = new THREE.WebGLRenderTarget(w, h, {
    minFilter: filter,
    magFilter: filter as THREE.MagnificationTextureFilter,
    format: THREE.RGBAFormat,
    type: opts.type ?? THREE.HalfFloatType,
    depthBuffer: depth,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  rt.texture.generateMipmaps = false;
  if (depth) rt.depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
  return rt;
}

export class FullscreenQuad {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly mesh: THREE.Mesh;

  constructor(material: THREE.Material) {
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
    this.mesh.frustumCulled = false;
    this.mesh.raycast = () => {};
    this.scene.add(this.mesh);
  }

  render(
    renderer: THREE.WebGLRenderer,
    material: THREE.Material,
    target: THREE.WebGLRenderTarget | null,
    width: number,
    height: number,
    reset = target === null
  ): void {
    this.mesh.material = material;
    // 顺序不能反：`resetState()` 会把 three 的状态缓存（含当前绑定的 framebuffer）
    // 拉回默认，也就是「屏幕」。先 reset 再绑 target，才不会把这一趟画到主屏上去。
    if (reset) renderer.resetState();
    renderer.setRenderTarget(target);
    renderer.setViewport(0, 0, width, height);
    renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
  }
}
