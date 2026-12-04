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

export function createPostTarget(
  width: number,
  height: number,
  opts: {
    type?: THREE.TextureDataType;
    filter?: THREE.MinificationTextureFilter;
    depth?: boolean;
  } = {}
): THREE.WebGLRenderTarget {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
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
    renderer.setRenderTarget(target);
    renderer.setViewport(0, 0, width, height);
    if (reset) renderer.resetState();
    renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
  }
}
