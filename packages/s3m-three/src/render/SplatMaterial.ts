/**
 * 高斯泼溅材质（屏幕空间 EWA 投影）
 *
 * 每个高斯是一个四边形，顶点在 **ndc** 里按自身协方差的两个特征轴展开，
 * 片元里做二维高斯衰减。公式与 core/SplatProjection.ts 逐行对应（那是它的
 * 可单测版本，改公式两边同步）：
 *
 *   Σ′ = J · (W R S Sᵀ Rᵀ Wᵀ) · Jᵀ
 *
 * J 是 ndc 对视图坐标的雅可比，直接用投影矩阵元素求 —— 本项目的
 * projectionMatrix 是 ENU→clip 的完整矩阵，w 行不是标准针孔的 (0,0,-1,0)，
 * 套教科书简式会算错。顶点输出是 clip.xy += ndcOffset * clip.w，与宿主投影
 * 矩阵的具体形式完全解耦。
 *
 * 为什么不是早先的「主轴投到垂直视线平面、丢掉 z 分量」：薄片高斯侧对相机时
 * 被丢的那根轴归零，四边形塌成一条线 → 满墙空洞。EWA 的 2×2 协方差不会退化。
 *
 * **半轴不放大，只剔除。** 官方顶点着色器在展开前有一句
 * `dot(cov.xy,cov.xy) < 4.0 && dot(cov.zw,cov.zw) < 4.0 → discard`，
 * 即两轴都短于 2px 的高斯根本不画。泼溅瓦片细分到亚像素时，一个像素上会压着
 * 几十个高斯，逐个抬成 1px 硬点就是那层彩色马赛克 —— 丢掉它们，画面才干净。
 *
 * 彩色噪点还有另一半原因：alpha 混合顺序相关，实例必须按视深 back-to-front，
 * 见 render/SplatSorter.ts（每帧相机变化时重排）。
 *
 * ⚠️ 改这个文件时注意：GLSL 是用模板字符串写的，**着色器源码里的注释绝不能出现反引号**。
 * 反引号会提前终止模板字符串，剩下的 GLSL 被当成 JS 求值 —— 报错信息通常是
 * "ReferenceError: position is not defined"，而且只在运行时炸，很难一眼看出根源。
 *
 * 裁剪走 three 的标准 clipping 通道（`clipping: true` + 四段 include），不自己维护一份
 * 平面 uniform：平面挂在每个 S3MLayer 各自的 renderer 上，模块级单例会在多图层之间串味；
 * GPU 拾取复用同一个 renderer，拾取材质加同样的 chunk 就自动跟着裁。
 * `vClipPosition` 由高斯中心算出，quad 四个顶点取到同一个值 —— 语义是「按中心整片剔除」，
 * 与网格按三角面丢弃的口径一致。
 */
import * as THREE from 'three';
import {
  SPLAT_SIGMA,
  SPLAT_LOW_PASS_PIXELS,
  SPLAT_MIN_AXIS_PIXELS,
  SPLAT_MAX_AXIS_PIXELS,
} from '../core/SplatProjection.js';

/**
 * 全瓦片共享的绘图缓冲尺寸（像素）。
 *
 * 泼溅材质与拾取材质都要把像素换算成 ndc，必须看到**同一个**尺寸；
 * 每帧由 `setSplatViewport()` 就地更新这一个 Vector2，所有引用它的 uniform 自动跟着变。
 */
export const SPLAT_VIEWPORT = new THREE.Vector2(1000, 1000);

/** 拾取时每个高斯至少撑开这么多像素半径（否则细高斯在 1px 采样下点不中） */
const PICK_MIN_PIXELS = 4;

/** 占位 1×1 浮点纹理（未启用 uSplatTex 时的安全默认绑定） */
const DUMMY_SPLAT_TEX = (() => {
  const tex = new THREE.DataTexture(new Float32Array(16), 4, 1, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
})();

/**
 * 将单个 3DGS 图元的静态属性（center / scale / quat / color）一次性打包进 RGBA32F 数据纹理。
 *
 * 每行容纳 `splatsPerRow`（2 的幂，上限 1024）个高斯，每个高斯占连续 4 个 RGBA 纹素（64B，恰好对齐一条 GPU L1 纹理缓存行）：
 *   texel +0: (cx, cy, cz, 1)
 *   texel +1: (sx, sy, sz, 0)
 *   texel +2: (qx, qy, qz, qw)
 *   texel +3: (r,  g,  b,  a)
 * 旋转相机重排时只需更新 1 个 float/实例的 `iOrder` 下标缓冲（4B/点），彻底消除每帧 56B/点的主线程随机搬运与 4 路 VBO 上传。
 */
export function packSplatDataTexture(
  centers: Float32Array,
  scales: Float32Array,
  quats: Float32Array,
  colors: Float32Array,
  count: number
): { texture: THREE.DataTexture; layout: THREE.Vector3 } {
  let splatsPerRow = 1;
  const target = Math.min(1024, Math.max(1, count));
  while (splatsPerRow < target) splatsPerRow <<= 1;
  const texWidth = splatsPerRow * 4;
  const texHeight = Math.max(1, Math.ceil(count / splatsPerRow));
  const data = new Float32Array(texWidth * texHeight * 4);

  for (let i = 0; i < count; i++) {
    const dst = i * 16;
    const c3 = i * 3;
    const q4 = i * 4;
    data[dst] = centers[c3]!;
    data[dst + 1] = centers[c3 + 1]!;
    data[dst + 2] = centers[c3 + 2]!;
    data[dst + 3] = 1;
    data[dst + 4] = scales[c3]!;
    data[dst + 5] = scales[c3 + 1]!;
    data[dst + 6] = scales[c3 + 2]!;
    data[dst + 7] = 0;
    data[dst + 8] = quats[q4]!;
    data[dst + 9] = quats[q4 + 1]!;
    data[dst + 10] = quats[q4 + 2]!;
    data[dst + 11] = quats[q4 + 3]!;
    data[dst + 12] = colors[q4]!;
    data[dst + 13] = colors[q4 + 1]!;
    data[dst + 14] = colors[q4 + 2]!;
    data[dst + 15] = colors[q4 + 3]!;
  }

  const texture = new THREE.DataTexture(data, texWidth, texHeight, THREE.RGBAFormat, THREE.FloatType);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.flipY = false;
  texture.needsUpdate = true;

  return {
    texture,
    layout: new THREE.Vector3(splatsPerRow, 1 / texWidth, 1 / texHeight),
  };
}

/**
 * 将高阶球谐（SH degree 1..3）系数打包进 RGBA32F 数据纹理。
 * 每个高斯按 `shCoeffs`（1 阶 = 3, 2 阶 = 8, 3 阶 = 15）占连续 `shCoeffs` 个 RGBA 纹素（RGB 存系数，A=0）。
 */
export function packSplatSHTexture(
  sh: Float32Array,
  count: number,
  shCoeffs: number
): { texture: THREE.DataTexture; layout: THREE.Vector4 } {
  const maxPerRow = Math.max(1, Math.floor(4096 / Math.max(1, shCoeffs)));
  let splatsPerRow = 1;
  const target = Math.min(maxPerRow, Math.max(1, count));
  while (splatsPerRow * 2 <= target) splatsPerRow <<= 1;
  const texWidth = splatsPerRow * shCoeffs;
  const texHeight = Math.max(1, Math.ceil(count / splatsPerRow));
  const data = new Float32Array(texWidth * texHeight * 4);
  const floatsPerPoint = shCoeffs * 3;

  for (let i = 0; i < count; i++) {
    const srcBase = i * floatsPerPoint;
    const dstTexelBase = i * shCoeffs * 4;
    for (let k = 0; k < shCoeffs; k++) {
      const s = srcBase + k * 3;
      const d = dstTexelBase + k * 4;
      data[d] = sh[s] ?? 0;
      data[d + 1] = sh[s + 1] ?? 0;
      data[d + 2] = sh[s + 2] ?? 0;
      data[d + 3] = 0;
    }
  }

  const texture = new THREE.DataTexture(data, texWidth, texHeight, THREE.RGBAFormat, THREE.FloatType);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.flipY = false;
  texture.needsUpdate = true;

  return {
    texture,
    layout: new THREE.Vector4(splatsPerRow, 1 / texWidth, 1 / texHeight, shCoeffs),
  };
}

export interface SplatMaterialOptions {
  /** 不透明度整体缩放（0~1），默认 1 */
  opacity?: number;
  /** 可选共享不透明度 uniform 引用（直接跟随图层/数据集 setOpacity） */
  opacityUniform?: { value: number };
  /**
   * 两根轴都短于这个像素数就整片丢弃，默认 2（官方口径）。
   * 0 = 不剔除：亚像素高斯会全部绘制，密集区域立刻变成彩色噪点。
   */
  cullPixels?: number;
  /**
   * 半轴像素上限，默认 1024。中心贴近相机平面时 EWA 会数值爆炸（实测能到
   * 几百万像素），巨大 quad 与视锥只相交出一个角 → 锐角三角面 / 放射拉丝。
   * 0 = 不封顶。
   */
  maxPixels?: number;
  /** 静态打包的 RGBA32F 高斯属性纹理；传入后启用 USE_SPLAT_TEX + iOrder 间接寻址 */
  splatTexture?: THREE.DataTexture | null;
  /** (splatsPerRow, 1 / texWidth, 1 / texHeight) */
  splatTexLayout?: THREE.Vector3;
  /** 可选高阶球谐（SH degree 1..3）纹理与阶数 */
  shTexture?: THREE.DataTexture | null;
  shTexLayout?: THREE.Vector4;
  shDegree?: number;
}

export function createSplatMaterial(options: SplatMaterialOptions = {}): THREE.ShaderMaterial {
  const useSplatTex = !!options.splatTexture;
  const shDegree = options.shTexture && (options.shDegree ?? 0) > 0 ? Math.min(3, options.shDegree!) : 0;
  const defines: Record<string, string | number> = {};
  if (useSplatTex) defines.USE_SPLAT_TEX = '';
  if (shDegree > 0) {
    defines.USE_SPLAT_SH = '';
    defines.SPLAT_SH_DEGREE = shDegree;
  }
  return new THREE.ShaderMaterial({
    ...(Object.keys(defines).length > 0 ? { defines } : {}),
    uniforms: {
      uOpacity: options.opacityUniform ?? { value: options.opacity ?? 1 },
      uViewport: { value: SPLAT_VIEWPORT },
      uCullPixels: { value: options.cullPixels ?? 2.0 },
      uMaxPixels: { value: options.maxPixels ?? SPLAT_MAX_AXIS_PIXELS },
      uSplatTex: { value: options.splatTexture ?? DUMMY_SPLAT_TEX },
      uSplatTexLayout: { value: options.splatTexLayout ?? new THREE.Vector3(1, 0.25, 1) },
      ...(shDegree > 0
        ? {
            uShTex: { value: options.shTexture },
            uShTexLayout: { value: options.shTexLayout ?? new THREE.Vector4(1, 1, 1, 3) },
          }
        : {}),
    },
    // ShaderMaterial 必须显式打开，three 才会注入 clippingPlanes uniform（WebGLRenderer.js）
    clipping: true,
    vertexShader: /* glsl */ `
      #include <clipping_planes_pars_vertex>

      // position 由 three 的 ShaderMaterial 前缀自动声明（vec3），这里直接取 .xy
      #ifdef USE_SPLAT_TEX
        attribute float iOrder;
        uniform sampler2D uSplatTex;
        uniform vec3 uSplatTexLayout;
      #else
        attribute vec3 iCenter;
        attribute vec4 iQuat;    // (x, y, z, w)
        attribute vec3 iScale;   // 米
        attribute vec4 iColor;   // RGBA，已归一化到 0~1
      #endif

      uniform vec2 uViewport;
      uniform float uCullPixels;
      uniform float uMaxPixels;
      #ifdef USE_SPLAT_SH
        uniform sampler2D uShTex;
        uniform vec4 uShTexLayout;

        vec3 sampleSH(float idx, float k) {
          float row = floor(idx / uShTexLayout.x);
          float col = (idx - row * uShTexLayout.x) * uShTexLayout.w + k;
          return texture2D(uShTex, vec2((col + 0.5) * uShTexLayout.y, (row + 0.5) * uShTexLayout.z)).rgb;
        }
      #endif

      varying vec2 vQuad;
      varying vec4 vColor;

      void main() {
        #ifdef USE_SPLAT_TEX
          float sIdx = floor(iOrder + 0.5);
          float sRow = floor(sIdx / uSplatTexLayout.x);
          float sCol4 = (sIdx - sRow * uSplatTexLayout.x) * 4.0;
          float sV = (sRow + 0.5) * uSplatTexLayout.z;
          vec3 sCenter = texture2D(uSplatTex, vec2((sCol4 + 0.5) * uSplatTexLayout.y, sV)).xyz;
        #else
          vec3 sCenter = iCenter;
        #endif

        vec4 mvPosition = modelViewMatrix * vec4(sCenter, 1.0);
        vec4 clip = projectionMatrix * mvPosition;
        // 中心点的视图坐标，quad 四个顶点取到同一个值：按中心整片剔除
        #include <clipping_planes_vertex>

        // 相机后方 / 远近裁剪面外 / 屏幕视锥外（留 25% 屏幕边缘余量）提前剔除，
        // 跳过后续 3 次纹理采样、EWA 协方差投影与球谐计算（大瓦片近景立省 60%~80% 顶点开销）
        if (clip.w <= 0.000001
            || clip.z < -clip.w
            || clip.z > clip.w
            || abs(clip.x) > clip.w * 1.5
            || abs(clip.y) > clip.w * 1.5) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          vQuad = vec2(0.0);
          vColor = vec4(0.0);
          return;
        }

        #ifdef USE_SPLAT_TEX
          vec4 sColor = texture2D(uSplatTex, vec2((sCol4 + 3.5) * uSplatTexLayout.y, sV));
          if (sColor.a < 0.002) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            vQuad = vec2(0.0);
            vColor = vec4(0.0);
            return;
          }
          vec3 sScale = texture2D(uSplatTex, vec2((sCol4 + 1.5) * uSplatTexLayout.y, sV)).xyz;
          vec4 q = texture2D(uSplatTex, vec2((sCol4 + 2.5) * uSplatTexLayout.y, sV));
        #else
          vec4 sColor = iColor;
          if (sColor.a < 0.002) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            vQuad = vec2(0.0);
            vColor = vec4(0.0);
            return;
          }
          vec3 sScale = iScale;
          vec4 q = iQuat;
        #endif

        // M = W · R · diag(s)，R 由四元数展开（列主序）
        float xx = q.x * q.x, yy = q.y * q.y, zz = q.z * q.z;
        float xy = q.x * q.y, xz = q.x * q.z, yz = q.y * q.z;
        float wx = q.w * q.x, wy = q.w * q.y, wz = q.w * q.z;
        mat3 R = mat3(
          1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz),       2.0 * (xz - wy),
          2.0 * (xy - wz),       1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx),
          2.0 * (xz + wy),       2.0 * (yz - wx),       1.0 - 2.0 * (xx + yy)
        );
        mat3 M = mat3(modelViewMatrix) * R * mat3(
          sScale.x, 0.0, 0.0,
          0.0, sScale.y, 0.0,
          0.0, 0.0, sScale.z
        );

        // Σ = M Mᵀ，只算对称上三角（行向量点积）
        vec3 r0 = vec3(M[0][0], M[1][0], M[2][0]);
        vec3 r1 = vec3(M[0][1], M[1][1], M[2][1]);
        vec3 r2 = vec3(M[0][2], M[1][2], M[2][2]);
        float v00 = dot(r0, r0), v01 = dot(r0, r1), v02 = dot(r0, r2);
        float v11 = dot(r1, r1), v12 = dot(r1, r2), v22 = dot(r2, r2);

        // 雅可比：ndc = clip.xy / w 对视图坐标的偏导（通用投影矩阵）
        float w2 = clip.w * clip.w;
        vec3 J0 = (vec3(projectionMatrix[0][0], projectionMatrix[1][0], projectionMatrix[2][0]) * clip.w
                   - clip.x * vec3(projectionMatrix[0][3], projectionMatrix[1][3], projectionMatrix[2][3])) / w2;
        vec3 J1 = (vec3(projectionMatrix[0][1], projectionMatrix[1][1], projectionMatrix[2][1]) * clip.w
                   - clip.y * vec3(projectionMatrix[0][3], projectionMatrix[1][3], projectionMatrix[2][3])) / w2;

        // C = J Σ Jᵀ（2×2 对称）
        vec3 sJ0 = vec3(v00 * J0.x + v01 * J0.y + v02 * J0.z,
                        v01 * J0.x + v11 * J0.y + v12 * J0.z,
                        v02 * J0.x + v12 * J0.y + v22 * J0.z);
        vec3 sJ1 = vec3(v00 * J1.x + v01 * J1.y + v02 * J1.z,
                        v01 * J1.x + v11 * J1.y + v12 * J1.z,
                        v02 * J1.x + v12 * J1.y + v22 * J1.z);
        float c00 = dot(J0, sJ0);
        float c01 = dot(J0, sJ1);
        float c11 = dot(J1, sJ1);

        // 抗锯齿低通：对角各加 0.3px 的方差（3DGS 论文口径）
        // 视口为 0（画布还没布局 / 被隐藏）时除零会产出 Inf → 协方差 Inf → 整片 NaN，
        // 所以先给个下限
        vec2 vp = max( uViewport, vec2( 1.0 ) );
        vec2 lp = 2.0 * ${SPLAT_LOW_PASS_PIXELS.toFixed(1)} / vp;
        float d00 = c00 + lp.x * lp.x;
        float d11 = c11 + lp.y * lp.y;

        // 2×2 特征分解（解析解）
        float mid = 0.5 * (d00 + d11);
        float halfDiff = 0.5 * (d00 - d11);
        float disc = sqrt(max(halfDiff * halfDiff + c01 * c01, 0.0));
        float l1 = mid + disc;
        float l2 = max(mid - disc, 0.0);
        vec2 e1 = vec2(c01, l1 - d00);
        float elen = length(e1);
        e1 = elen > 1e-20 ? e1 / elen : vec2(1.0, 0.0);
        vec2 e2 = vec2(-e1.y, e1.x);

        vec2 A = e1 * (${SPLAT_SIGMA.toFixed(1)} * sqrt(max(l1, 0.0)));
        vec2 B = e2 * (${SPLAT_SIGMA.toFixed(1)} * sqrt(l2));

        // 两道像素级处理，口径逐字照抄官方顶点着色器：
        //
        // ① 细轴下限：官方 lambda2 = max(mid - radius, 0.1) 对应半轴 0.447px，
        //    只防完全退化，不把 1mm 的薄轴放大成可见的硬点。
        // ② 亚像素剔除：官方 dot(cov.xy,cov.xy) < 4.0 && dot(cov.zw,cov.zw) < 4.0
        //    就 discard。泼溅数据被过度细化时一个像素压着几十个亚像素高斯，
        //    逐个抬成 1px 硬点就是满屏彩色马赛克；丢掉它们，粗层的大高斯接管。
        vec2 pxScale = vp * 0.5;
        float la = length(A * pxScale);
        float lb = length(B * pxScale);

        // ③ 上限封顶：必须在下限之前。中心贴近相机平面时雅可比爆炸，半轴能到
        //    几百万像素；等比缩小两根轴（长宽比不变），quad 不再跨满屏。
        //    不封顶的表现就是散落的锐角三角面与放射状拉丝。
        if (uMaxPixels > 0.0) {
          float biggest = max(la, lb);
          if (biggest > uMaxPixels) {
            float k = uMaxPixels / biggest;
            A *= k;
            B *= k;
            la *= k;
            lb *= k;
          }
        }

        if (la < ${SPLAT_MIN_AXIS_PIXELS.toFixed(2)}) {
          A = la > 1e-20 ? A * (${SPLAT_MIN_AXIS_PIXELS.toFixed(2)} / la) : vec2(${(SPLAT_MIN_AXIS_PIXELS * 2).toFixed(2)} / vp.x, 0.0);
        }
        if (lb < ${SPLAT_MIN_AXIS_PIXELS.toFixed(2)}) {
          B = lb > 1e-20 ? B * (${SPLAT_MIN_AXIS_PIXELS.toFixed(2)} / lb) : vec2(0.0, ${(SPLAT_MIN_AXIS_PIXELS * 2).toFixed(2)} / vp.y);
        }
        if (uCullPixels > 0.0
            && length(A * pxScale) < uCullPixels
            && length(B * pxScale) < uCullPixels) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          vQuad = vec2(0.0);
          vColor = vec4(0.0);
          return;
        }

        // 低不透明度高斯按片元丢弃阈值（0.002）精确收紧展开框，零视觉差异并大幅减少透明光晕过绘
        float alphaScale = sColor.a < 0.11 ? sqrt(max(0.0, -0.25 * log(0.002 / sColor.a))) : 1.0;

        gl_Position = clip;
        gl_Position.xy += (position.x * A + position.y * B) * (alphaScale * clip.w);

        vQuad = position.xy * alphaScale;
        #ifdef USE_SPLAT_SH
          // 高阶球谐（degree 1..3）：沿视图方向叠加视角相关色偏
          // 用点积替代 transpose()，确保 GLSL 1.00 / WebGL1 与 WebGL2 均零错误编译
          vec3 mvT = modelViewMatrix[3].xyz;
          vec3 camLocal = -vec3(
            dot(modelViewMatrix[0].xyz, mvT),
            dot(modelViewMatrix[1].xyz, mvT),
            dot(modelViewMatrix[2].xyz, mvT)
          );
          vec3 dir = normalize(sCenter - camLocal);
          float x = dir.x, y = dir.y, z = dir.z;
          vec3 shAdd = vec3(0.0);
          shAdd += (-0.48860251 * y) * sampleSH(sIdx, 0.0)
                 + ( 0.48860251 * z) * sampleSH(sIdx, 1.0)
                 + (-0.48860251 * x) * sampleSH(sIdx, 2.0);
          #if SPLAT_SH_DEGREE >= 2
            float xx = x * x, yy = y * y, zz = z * z;
            shAdd += ( 1.09254843 * x * y) * sampleSH(sIdx, 3.0)
                   + (-1.09254843 * y * z) * sampleSH(sIdx, 4.0)
                   + ( 0.31539157 * (2.0 * zz - xx - yy)) * sampleSH(sIdx, 5.0)
                   + (-1.09254843 * x * z) * sampleSH(sIdx, 6.0)
                   + ( 0.54627422 * (xx - yy)) * sampleSH(sIdx, 7.0);
          #endif
          #if SPLAT_SH_DEGREE >= 3
            shAdd += (-0.59004359 * y * (3.0 * xx - yy)) * sampleSH(sIdx, 8.0)
                   + ( 2.89061144 * x * y * z) * sampleSH(sIdx, 9.0)
                   + (-0.45704580 * y * (4.0 * zz - xx - yy)) * sampleSH(sIdx, 10.0)
                   + ( 0.37317633 * z * (2.0 * zz - 3.0 * xx - 3.0 * yy)) * sampleSH(sIdx, 11.0)
                   + (-0.45704580 * x * (4.0 * zz - xx - yy)) * sampleSH(sIdx, 12.0)
                   + ( 1.44530572 * z * (xx - yy)) * sampleSH(sIdx, 13.0)
                   + (-0.59004359 * x * (xx - 3.0 * yy)) * sampleSH(sIdx, 14.0);
          #endif
          vColor = vec4(clamp(sColor.rgb + shAdd, 0.0, 1.0), sColor.a);
        #else
          vColor = sColor;
        #endif
      }
    `,
    fragmentShader: /* glsl */ `
      #include <clipping_planes_pars_fragment>

      uniform float uOpacity;

      varying vec2 vQuad;
      varying vec4 vColor;

      void main() {
        #include <clipping_planes_fragment>

        float r2 = dot(vQuad, vQuad);
        // 3σ 之外直接丢，配合下面的高斯核就是「椭圆边界」而不是硬切一个方框
        if (r2 > 1.0) discard;

        // 高斯核：r=0 时为 1，r=1（3σ）时降到 e^-4 ≈ 0.018
        float alpha = exp(-4.0 * r2) * vColor.a * uOpacity;
        if (alpha < 0.002) discard;

        // 预乘 alpha：混合用 One / OneMinusSrcAlpha
        gl_FragColor = vec4(vColor.rgb * alpha, alpha);
      }
    `,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    // 预乘 alpha 混合：src 已经是 rgb*alpha
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendEquation: THREE.AddEquation,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    // 泼溅是逐点混合，实例顺序由 SplatSorter 保证 back-to-front；
    // 瓦片之间交给 SplatLayer 归齐 groupOrder 并按包围球真实视深排 mesh.renderOrder
    side: THREE.DoubleSide,
  });
}

/**
 * 1×1 的四边形，所有实例共用。
 *
 * 使用 **4 个角顶点 + 6 元素索引 `[0,1,2, 2,1,3]`**（仍是 `gl.TRIANGLES` 两三角形拼满 `[-1,1]²`）：
 * 相比非索引 6 顶点，每个高斯的顶点着色器（含 EWA 协方差、特征分解与 4 次 `uSplatTex` 采样）
 * 执行次数从 6 次降至 4 次（-33% 顶点阶段与纹理采样开销）。
 */
export function createQuadGeometry(): THREE.InstancedBufferGeometry {
  const geo = new THREE.InstancedBufferGeometry();
  // 必须叫 `position` 且是 vec3：three 的 renderBufferDirect 拿它取 drawCount，
  // 找不到就直接 console.error 后 return —— 表现是「瓦片有请求、画面全空」。
  // ShaderMaterial 的顶点前缀会自己声明 `attribute vec3 position`，shader 里不要再写一遍。
  geo.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array([
        -1, -1, 0, // 0: 左下
         1, -1, 0, // 1: 右下
        -1,  1, 0, // 2: 左上
         1,  1, 0, // 3: 右上
      ]),
      3
    )
  );
  geo.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 2, 1, 3]), 1));
  // 顶点着色器完全用实例属性定位，包围球无意义；关掉剔除免得整块被误裁
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Infinity);
  return geo;
}

/**
 * 泼溅网格的 raycast。
 *
 * 原来这里挂的是 `() => {}`（完全不参与射线求交），后果不只是「点不中」：拾取结果里
 * 的精确命中点也拿不到，回退去算 `geometry.boundingBox` —— 而那只是原点处那个
 * 2×2 方块的包围盒，于是返回的经纬度/高程全是错的。
 *
 * 每个高斯近似成一个球，半径取 3σ 里最长的那根轴（跟画面上看到的范围一致）。
 */
export function splatRaycast(
  this: THREE.Mesh,
  raycaster: THREE.Raycaster,
  intersects: THREE.Intersection[]
): void {
  const geo = this.geometry as THREE.InstancedBufferGeometry;
  const center = geo.getAttribute('iCenter');
  const scale = geo.getAttribute('iScale');
  // `InstancedBufferGeometry.instanceCount` 的默认值是 **Infinity**（three 的原样），
  // 直接当循环上限就是死循环 + 越界读。必须夹到属性真实长度上：
  // 属性条数才是「到底有多少个高斯」的唯一可信来源。
  const cap = Math.min(center?.count ?? 0, scale?.count ?? 0);
  const raw = geo.instanceCount;
  const n = Number.isFinite(raw) ? Math.max(0, Math.min(raw as number, cap)) : cap;
  if (!center || !scale || n <= 0) return;

  const sphere = geo.boundingSphere;
  if (sphere && Number.isFinite(sphere.radius)) {
    _raySphere.copy(sphere).applyMatrix4(this.matrixWorld);
    if (!raycaster.ray.intersectsSphere(_raySphere)) return;
  }

  _rayInv.copy(this.matrixWorld).invert();
  _rayLocal.copy(raycaster.ray).applyMatrix4(_rayInv);
  const o = _rayLocal.origin;
  const d = _rayLocal.direction;
  // 局部射线参数 → 世界距离的换算比例（transformDirection 会把方向归一化，
  // 缩放信息只能从矩阵里另取）
  const tScale = this.matrixWorld.getMaxScaleOnAxis();
  const near = raycaster.near;
  const far = raycaster.far;

  let bestT = Infinity;
  let bestIdx = -1;
  const ca = center.array as Float32Array;
  const sa = scale.array as Float32Array;

  for (let i = 0; i < n; i++) {
    const cx = ca[i * 3]!;
    const cy = ca[i * 3 + 1]!;
    const cz = ca[i * 3 + 2]!;
    const vx = cx - o.x;
    const vy = cy - o.y;
    const vz = cz - o.z;
    const t = vx * d.x + vy * d.y + vz * d.z;
    if (t <= 0 || t >= bestT) continue;
    // raycaster.near / far 是世界距离：区间外的命中不算（与 Mesh.raycast 口径一致），
    // 否则被 near 裁掉的高斯仍能被点中
    const worldT = t * tScale;
    if (worldT < near || worldT > far) continue;
    // 垂距² 与球半径² 比较：半径 = 3 × 最长轴
    const r = SPLAT_SIGMA * Math.max(sa[i * 3]!, sa[i * 3 + 1]!, sa[i * 3 + 2]!);
    const perp2 = vx * vx + vy * vy + vz * vz - t * t;
    if (perp2 > r * r) continue;
    bestT = t;
    bestIdx = i;
  }
  if (bestIdx < 0) return;

  const point = new THREE.Vector3(
    ca[bestIdx * 3]!,
    ca[bestIdx * 3 + 1]!,
    ca[bestIdx * 3 + 2]!
  ).applyMatrix4(this.matrixWorld);

  const distance = raycaster.ray.origin.distanceTo(point);
  // 再用精确距离复核一次（矩阵非均匀缩放时 tScale 只是近似）
  if (distance < near || distance > far) return;

  intersects.push({
    distance,
    point,
    object: this,
    instanceId: bestIdx,
  });
}

const _raySphere = new THREE.Sphere();
const _rayInv = new THREE.Matrix4();
const _rayLocal = new THREE.Ray();

/**
 * 泼溅专用的 **拾取材质**（走 GPU 拾取那一趟渲染）。
 *
 * 为什么必须单独做：拾取通道（render/Picker.ts）换的是它自己的通用拾取着色器，
 * 那个着色器只读 `position`，根本不知道 `iCenter`。把泼溅的几何交给它，每个实例
 * 都会塌在模型原点，画出一个 2×2 的像素块 —— 表现就是「模型完全点不中」。
 *
 * 这里只需要把每个高斯的**中心**摊成一个 `PICK_MIN_PIXELS` 半径的屏幕方块，
 * 不需要复刻 EWA（拾取只关心「这个像素属于哪块瓦片」以及谁更近）。颜色编码
 * 与 Picker 的 PICK_FRAG 逐位一致：R/G 存 objectId + 1，B/A 留 0。
 */
export function createSplatPickMaterial(objectId: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uObjectId: { value: objectId },
      uViewport: { value: SPLAT_VIEWPORT },
    },
    // 拾取必须与显示用同一套裁剪，否则能点中被切掉的高斯
    clipping: true,
    vertexShader: /* glsl */ `
      #include <clipping_planes_pars_vertex>

      attribute vec3 iCenter;

      uniform vec2 uViewport;

      void main() {
        vec4 mvPosition = modelViewMatrix * vec4(iCenter, 1.0);
        vec4 clip = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
        // 相机后方：扔出裁剪体，避免透视除法把方块翻到屏幕另一侧
        if (clip.w <= 0.000001) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        // position ∈ [-1,1]，乘上「半个方块以 ndc 计」的尺寸（视口为 0 时给下限，避免除零）
        vec2 half2 = (${(PICK_MIN_PIXELS * 2).toFixed(1)} / max( uViewport, vec2( 1.0 ) ));
        gl_Position = clip;
        gl_Position.xy += position.xy * half2 * clip.w;
      }
    `,
    fragmentShader: /* glsl */ `
      #include <clipping_planes_pars_fragment>

      uniform float uObjectId;

      void main() {
        #include <clipping_planes_fragment>

        float o = uObjectId + 1.0;
        gl_FragColor = vec4(mod(o, 256.0) / 255.0, floor(o / 256.0) / 255.0, 0.0, 0.0);
      }
    `,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: true,
  });
}

/** 泼溅实例中心的局部 AABB */
export interface SplatBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  count: number;
}

/**
 * 泼溅的包围盒只能由 `iCenter` 算。
 *
 * geometry 的 `position` 只是 `[-1,1]²` 的四边形角点，真实位置全在实例属性里；
 * 拿 `position` 去 computeBoundingBox 会得到一个跟模型毫无关系的 2m 立方体，
 * 拾取结果里的中心经纬度、包围盒属性就全是错的。
 */
export function splatCenterBounds(geo: THREE.BufferGeometry): SplatBounds | null {
  const attr = geo.getAttribute('iCenter') as THREE.BufferAttribute | undefined;
  if (!attr) return null;
  const a = attr.array as ArrayLike<number>;
  const n = attr.count;
  if (!n) return null;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = a[i * 3]!;
    const y = a[i * 3 + 1]!;
    const z = a[i * 3 + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, minY, minZ, maxX, maxY, maxZ, count: n };
}
