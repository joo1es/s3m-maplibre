/**
 * GPU 描边后处理（深度 + 法线）
 *
 * 为什么不用「材质里求法线导数」：`dFdx` 只在 2×2 quad 内求差，quad 里落到三角形外的
 * 像素是**同一个三角形的外推值**，不是隔壁三角形的真实值 —— 所以片元着色器永远看不到
 * 三角形边界，而平面着色几何的折边恰好就是三角形边界，一条都描不出来（实测法线导数
 * 恒为 0）。业界做描边都走「法线/深度缓冲 + 后处理」，就是这里这套。
 *
 * 流程（每帧）：
 *   1. 用 `MeshNormalMaterial` 覆盖材质把整个场景渲进一张 RT：颜色 = 视空间法线，
 *      深度 = 深度纹理。这一遍没有贴图、没有光照，成本基本就是几何 + 填充。
 *   2. 画一个全屏 quad：在 RT 上按 `uRadius` 采样 4 邻域，取「法线差」和「相对深度差」
 *      的最大值当描边强度。采样偏移就是线宽，也就是「外扩」半径。
 *   3. quad 里 `gl_FragDepth` 写回该像素在 RT 里的深度，于是它和宿主（MapLibre 的底图 /
 *      地形 / 其他图层）共用同一个深度缓冲 —— 被地形挡住的地方描边也会被挡住。
 *
 * 只支持 WebGL2（`gl_FragDepth` + `DepthTexture` 都是核心特性）。WebGL1 上 `supported()`
 * 返回 false，调用方静默跳过，不影响其它画法。
 */
import * as THREE from 'three';
import { supportsFragDepth } from './viewer/gpuCaps.js';
import { QUAD_VERT, createPostTarget, FullscreenQuad, normalizePassSize } from './postPass.js';
import { runWithAuxSceneMaterials } from './analysis/auxScenePass.js';

/** 描边参数（全部来自 style，每帧传一次） */
export interface GpuEdgeParams {
  /** 描边颜色 */
  color: THREE.Color;
  /** 描边强度（已乘过 edgeOpacity / 整体不透明度 / 淡入系数） */
  opacity: number;
  /** 采样偏移（设备像素）：线宽 ≈ 2×radius，也就是「外扩」半径 */
  radius: number;
  /** 法线差阈值：相邻采样的法线差超过它就算棱（|Δn| = 2·sin(θ/2) 量级） */
  normalThreshold: number;
  /** 相对深度差阈值：深度突变（几何轮廓 / 前后遮挡）也算棱 */
  depthThreshold: number;
}

const QUAD_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D tNormal;
  uniform sampler2D tDepth;
  uniform vec2 uTexel;
  uniform float uRadius;
  uniform float uNormalThreshold;
  uniform float uDepthThreshold;
  uniform vec3 uColor;
  uniform float uOpacity;

  in vec2 vUv;
  out vec4 fragColor;

  /** 中心法线与邻域法线差（法线在 RT 里编码成 0.5 + n/2）；中心 nc 已由调用方提升复用 */
  float normalDelta( vec3 nc, vec2 b ) {
    vec3 nb = texture( tNormal, b ).xyz * 2.0 - 1.0;
    return length( nc - nb );
  }

  /**
   * 中心深度与邻域相对深度差；中心深度 dc 已由调用方提升复用。
   * 除以较小深度是为了让「远处同样米级的落差」也有可比性：深度缓冲是非线性的，
   * 远处 1 米的落差在缓冲里可能只差 1e-5，不归一化就永远达不到阈值。
   */
  float depthDelta( float dc, vec2 b ) {
    float db = texture( tDepth, b ).x;
    return abs( dc - db ) / max( min( dc, db ), 1e-6 );
  }

  void main() {
    float d = texture( tDepth, vUv ).x;
    // 没有几何的地方（清屏深度）不画，否则整片天空都会描边
    if ( d >= 0.999999 ) discard;

    vec3 nc = texture( tNormal, vUv ).xyz * 2.0 - 1.0;
    vec2 o = uTexel * max( uRadius, 1.0 );
    vec2 dx = vec2( o.x, 0.0 );
    vec2 dy = vec2( 0.0, o.y );

    float n = max(
      max( normalDelta( nc, vUv + dx ), normalDelta( nc, vUv - dx ) ),
      max( normalDelta( nc, vUv + dy ), normalDelta( nc, vUv - dy ) )
    );
    float dd = max(
      max( depthDelta( d, vUv + dx ), depthDelta( d, vUv - dx ) ),
      max( depthDelta( d, vUv + dy ), depthDelta( d, vUv - dy ) )
    );

    float m = max(
      smoothstep( uNormalThreshold, uNormalThreshold * 1.6, n ),
      smoothstep( uDepthThreshold, uDepthThreshold * 2.0, dd )
    );
    float a = m * uOpacity;
    if ( a <= 0.004 ) discard;

    // 写回该像素在本层里的深度：与宿主共用深度缓冲，被地形挡住就不显示
    gl_FragDepth = d;
    fragColor = vec4( uColor, a );
  }
`;

export class GpuEdgePass {
  private rt: THREE.WebGLRenderTarget | null = null;
  private width = 0;
  private height = 0;
  /** 法线通道用的覆盖材质：视空间法线编码进颜色，深度走深度纹理 */
  private readonly normalMaterial = new THREE.MeshNormalMaterial();
  private readonly _prevClear = new THREE.Color();
  private readonly quad: FullscreenQuad;
  readonly material: THREE.ShaderMaterial;

  constructor() {
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        tNormal: { value: null },
        tDepth: { value: null },
        uTexel: { value: new THREE.Vector2(1, 1) },
        uRadius: { value: 1.5 },
        uNormalThreshold: { value: 0.55 },
        uDepthThreshold: { value: 0.08 },
        uColor: { value: new THREE.Color('#334155') },
        uOpacity: { value: 0.6 },
      },
      vertexShader: QUAD_VERT,
      fragmentShader: QUAD_FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
    });
    this.quad = new FullscreenQuad(this.material);
  }

  /** 只依赖 gl_FragDepth（RT 是 RGBA8），见 viewer/gpuCaps.ts */
  supported(renderer: THREE.WebGLRenderer): boolean {
    return supportsFragDepth(renderer);
  }

  /** 尺寸变了就重建 RT（canvas 跟着宿主缩放，必须每帧校验） */
  private ensureTarget(width: number, height: number): THREE.WebGLRenderTarget {
    if (this.rt && this.width === width && this.height === height) return this.rt;
    this.disposeTarget();
    const rt = createPostTarget(width, height, {
      type: THREE.UnsignedByteType,
      filter: THREE.NearestFilter,
      depth: true,
    });
    this.rt = rt;
    this.width = width;
    this.height = height;
    return rt;
  }

  /**
   * 渲一遍法线 + 深度，再把描边叠加到当前 framebuffer（调用方已画完主场景）。
   */
  render(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    width: number,
    height: number,
    params: GpuEdgeParams
  ): void {
    // NaN / 小数尺寸会让 ensureTarget 每帧判定「变了」而反复重建 RT（与 MotionBlurPass 同理）
    const size = normalizePassSize(width, height);
    if (!this.supported(renderer) || !size) return;
    const w = size.width;
    const h = size.height;
    const rt = this.ensureTarget(w, h);

    const prevTarget = typeof renderer.getRenderTarget === 'function' ? renderer.getRenderTarget() : null;
    const prevClear = renderer.getClearColor(this._prevClear);
    const prevClearAlpha = renderer.getClearAlpha();
    let completed = false;
    try {
      runWithAuxSceneMaterials(scene, this.normalMaterial, { mode: 'normal' }, () => {
        renderer.setRenderTarget(rt);
        renderer.setClearColor(0x000000, 0);
        renderer.clear(true, true, true);
        renderer.render(scene, camera);
      });
      completed = true;
    } finally {
      // 清屏色与异常退出时的 renderTarget 是「借来的」：中途抛错也必须还回去
      if (!completed) renderer.setRenderTarget(prevTarget);
      renderer.setClearColor(prevClear, prevClearAlpha);
    }

    const u = this.material.uniforms;
    u.tNormal.value = rt.texture;
    u.tDepth.value = rt.depthTexture;
    (u.uTexel.value as THREE.Vector2).set(1 / w, 1 / h);
    u.uRadius.value = Math.max(1, params.radius);
    u.uNormalThreshold.value = Math.max(0.001, params.normalThreshold);
    u.uDepthThreshold.value = Math.max(0.001, params.depthThreshold);
    (u.uColor.value as THREE.Color).copy(params.color);
    u.uOpacity.value = params.opacity;

    this.quad.render(renderer, this.material, null, w, h);
  }

  private disposeTarget(): void {
    if (!this.rt) return;
    this.rt.depthTexture?.dispose();
    this.rt.dispose();
    this.rt = null;
    this.width = 0;
    this.height = 0;
  }

  dispose(): void {
    this.disposeTarget();
    this.material.dispose();
    this.normalMaterial.dispose();
    this.quad.dispose();
  }
}
