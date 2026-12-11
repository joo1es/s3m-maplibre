/**
 * 共享 uniform 工厂与跨着色器复用的公共 GLSL 片段（单体状态纹理 + GPU 路径动画）
 */
import * as THREE from 'three';
import type { StyleUniforms } from '../../core/types.js';
import { GPUPathManager } from '../GPUPathManager.js';
import { STYLE } from './types.js';

const DUMMY_DATA = new Float32Array([
  -1, -1, -1, 0, // Row 0: color rgb, elevation/hidden
  0, 0, 0, 0,    // Row 1: translation xyz, opacity
  1, 0, 0, 0,    // Row 2: rot row 0, pivot.x
  0, 1, 0, 0,    // Row 3: rot row 1, pivot.y
  0, 0, 1, 0,    // Row 4: rot row 2, pivot.z
  -1, 0, 0, 0,   // Row 5: pathId (-1=none), speed, phase, modeFlag
]);
export const DUMMY_BATCH_TEX = new THREE.DataTexture(DUMMY_DATA, 1, 6, THREE.RGBAFormat, THREE.FloatType);
DUMMY_BATCH_TEX.minFilter = THREE.NearestFilter;
DUMMY_BATCH_TEX.magFilter = THREE.NearestFilter;
DUMMY_BATCH_TEX.needsUpdate = true;

/** 全局共享 uniform（所有材质引用同一批对象，改 .value 即全场景生效） */
export function createSharedUniforms(): StyleUniforms {
  return {
    uMode: { value: STYLE.TEXTURE },
    /** 主光世界方向（direct 管线的官方 Lambert 用；headlamp/fixed 都随 _updateLights 更新） */
    uSunDirection: { value: new THREE.Vector3(0.5, 0.5, 0.7071).normalize() },
    uColorA: { value: new THREE.Color('#dfe6ee') },
    uColorB: { value: new THREE.Color('#1d4ed8') },
    uColorC: { value: new THREE.Color('#fbbf24') },
    uTime: { value: 0 },
    uHeightMin: { value: 0 },
    uHeightMax: { value: 120 },
    uFloorHeight: { value: 3.2 },
    /** 0 = 不压暗其他建筑；1 = 选中时其余建筑压暗 */
    uDim: { value: 0 },
    /** 其余建筑压暗系数（默认 0.42） */
    uDimFactor: { value: 0.42 },
    /** 选中单体的高亮色 */
    uSelColor: { value: new THREE.Color('#22d3ee') },
    /** 高亮强度，0 表示不做选中着色 */
    uSelMix: { value: 0 },
    /** 选中高亮混合模式：0 = 纯色覆盖, 1 = 叠加原图(mix), 2 = 叠乘(multiply), 3 = 仅描边发光(glowOnly) */
    uSelMode: { value: 1 },
    /** 选中高亮叠色强度 / 透明度（0~1，默认 0.65） */
    uSelOpacity: { value: 0.65 },
    /** 选中自发光强度（0~1，默认 0.35） */
    uSelEmissive: { value: 0.35 },
    /** 选中单体垂直拔高高度（米，默认 0） */
    uSelElevation: { value: 0 },
    /** 高度过滤下界 */
    uFilterMinZ: { value: -99999 },
    /** 高度过滤上界 */
    uFilterMaxZ: { value: 99999 },
    /** 是否启用高度过滤 */
    uFilterHeightActive: { value: 0 },
    /** 顶面法线判定阈值：Z 分量余弦大于该值判定为顶面 */
    uRoofThreshold: { value: 0.65 },
    /** 与模型原色贴图混合强度：0 = 纯色覆盖，1 = 叠乘原色贴图 */
    uTexMix: { value: 0 },
    /** 基础底色增益 / 暗部补偿（0~1，默认 0.0） */
    uAmbientGain: { value: 0 },
    /** 金属度覆盖（<0 = 不覆盖，用材质自身的值） */
    uMetalness: { value: -1 },
    /** 粗糙度覆盖（<0 = 不覆盖，用材质自身的值） */
    uRoughness: { value: -1 },
    /** 双纹理交叉淡化插值系数（0 = 纯 uBatchTex, 1 = 纯 uBatchTex2） */
    uBatchMix: { value: 0 },
    /** GPU 路径数据采样纹理 */
    uPathTex: { value: GPUPathManager.DUMMY_PATH_TEX },
    /** GPU 路径纹理中包含的路径条数（高度） */
    uPathCount: { value: 1 },
    /** 是否激活 GPU 路径动画（0 = 未激活，1 = 激活） */
    uPathTexActive: { value: 0 },
    /** GPU 路径时间戳（秒） */
    uPathTime: { value: 0 },
    /**
     * 图层整体透明度：在片元里乘进 diffuseColor.a。
     *
     * 为什么不做成 `material.opacity`：那是逐材质写入，几百块瓦片就是 O(meshes)，
     * 而且跨 0.999 改 `material.transparent` 会换 program（`opaque` 参与缓存键）。
     * 放到共享 uniform 里，透明度动画就退化成一次 float 赋值。
     */
    uOpacity: { value: 1 },
    /** 棱线淡入淡出乘子：setEdges 过渡期间 0→1，新插入的瓦片自动继承 */
    uEdgeFade: { value: 1 },
    /**
     * 整体压暗乘子：`mode` 这类不可插值的切换用它做 fade-through
     * （压暗 → 换模式 → 亮回来），比硬切自然得多。
     */
    uFade: { value: 1 },
    /**
     * 平面 / 平滑着色开关：0 = 平滑（插值法线），1 = 平面（屏幕导数法线）。
     * 走 uniform 而不是 three 的 `flatShading` define，所以切换 shading 不会触发
     * 着色器重编译（旧实现靠 prewarm 把卡顿藏起来，现在连卡顿都没有）。
     */
    uFlatShading: { value: 1 },
  };
}

/** 跨主着色器 / 描边 / 棱线 / 拾取共用的 6 行单体状态与 GPU 路径 uniform 声明 */
export const GLSL_BATCH_PATH_UNIFORMS = /* glsl */ `
  uniform sampler2D uBatchTex;
  uniform sampler2D uBatchTex2;
  uniform float uBatchMix;
  uniform float uBatchTexWidth;
  uniform int uBatchTexActive;
  uniform sampler2D uPathTex;
  uniform float uPathCount;
  uniform float uPathTime;
  uniform int uPathTexActive;
`;

export const GLSL_SAMPLE_BATCH = /* glsl */ `
  vec4 s3mSampleBatch( sampler2D texA, sampler2D texB, vec2 uv, float mixVal ) {
    vec4 vA = texture2D( texA, uv );
    if ( mixVal <= 0.0001 ) return vA;
    vec4 vB = texture2D( texB, uv );
    return mix( vA, vB, mixVal );
  }
`;

/**
 * 单体隐藏哨兵：写在状态纹理 Row 0 的 alpha 里（这一格同时是「单体拔高」）。
 *
 * 取浮点远端值而不是以前的 `-1`：`-1` 是**合法高程**，任何下沉超过 0.5 米的单体
 * （地下室、下沉广场、桥下净空）都会被当成「已隐藏」直接 discard —— 整栋楼消失，
 * 而且 API（`setFeatureStyle({ elevation })`）完全合法，使用者只会觉得见了鬼。
 * 取值必须**在 f32/f64 里都精确可表示**：状态纹理是 Float32Array，`-3e38` 这种
 * 十进制常数写进去会被舍入（`-3.0000000054977558e+38`），`=== 常量` 永远不成立。
 * `2^127` 是 2 的幂，两边都精确。真实高程永远到不了这个量级。
 */
export const FEATURE_HIDDEN_SENTINEL = -(2 ** 127);
/** 着色器侧的判定阈值（任何低于它的 a 都视为隐藏） */
export const FEATURE_HIDDEN_TEST = '-1.0e30';

export const GLSL_BATCH_ROW_SAMPLERS = /* glsl */ `
  vec4 s3mSampleBatchRow0( sampler2D texA, sampler2D texB, vec2 uv, float mixVal ) {
    vec4 vA = texture2D( texA, uv );
    if ( mixVal <= 0.0001 ) return vA;
    vec4 vB = texture2D( texB, uv );
    vec4 res = mix( vA, vB, mixVal );
    if ( vA.r < 0.0 && vB.r >= 0.0 ) res.rgb = vB.rgb;
    else if ( vA.r >= 0.0 && vB.r < 0.0 ) res.rgb = vA.rgb;
    if ( vA.a < ${FEATURE_HIDDEN_TEST} || vB.a < ${FEATURE_HIDDEN_TEST} ) res.a = ( mixVal >= 0.5 ) ? vB.a : vA.a;
    return res;
  }

  vec4 s3mSampleBatchRow1( sampler2D texA, sampler2D texB, vec2 uv, float mixVal ) {
    vec4 vA = texture2D( texA, uv );
    if ( mixVal <= 0.0001 ) return vA;
    vec4 vB = texture2D( texB, uv );
    vec4 res = mix( vA, vB, mixVal );
    if ( vA.a == 0.0 && vB.a > 0.0 ) res.a = mix( 1.0, vB.a, mixVal );
    else if ( vA.a > 0.0 && vB.a == 0.0 ) res.a = mix( vA.a, 1.0, mixVal );
    return res;
  }
`;

/** 全部顶点着色器共用的单体状态 + GPU 路径声明与采样器打包片段 */
export const GLSL_BATCH_VERTEX_SUPPORT = /* glsl */ `
  ${GLSL_BATCH_PATH_UNIFORMS}
  ${GLSL_SAMPLE_BATCH}
  ${GLSL_BATCH_ROW_SAMPLERS}
`;

/** `S3M_BAKED_MERCATOR` 逐顶点烘焙位置的 uniform/attribute 声明（主渲染/拾取/轮廓共用） */
export const GLSL_BAKED_MERCATOR_PARS = /* glsl */ `
  #ifdef S3M_BAKED_MERCATOR
    attribute vec3 aMercatorOffset;
    uniform vec3 uTilePivot;
    uniform vec3 uInvTileScale;
  #endif
`;

/** 将 `posVar` 按 `S3M_BAKED_MERCATOR` 还原到 object space（主渲染/拾取/轮廓共用同一公式） */
export function glslBakedMercatorPos(posVar: string): string {
  return /* glsl */ `
    #ifdef S3M_BAKED_MERCATOR
      ${posVar} = uTilePivot + vec3(
        aMercatorOffset.x * uInvTileScale.x,
        -aMercatorOffset.y * uInvTileScale.y,
        aMercatorOffset.z * uInvTileScale.z
      );
    #endif
  `;
}

/** 构造 6 行单体状态 + GPU 路径动画的顶点变换 GLSL 片段（4 处着色器共用同一套语义） */
export function glslBatchPathTransform(opts: {
  batchVar: string;
  headingMat3: string;
  row0Fn?: string;
  row1Fn?: string;
  rotVar?: string;
  pivotVar?: string;
  offsetVar?: string;
  onHidden?: string;
}): string {
  // 默认强制走 s3mSampleBatchRow0：确保 4 处着色器对 crossFadeStyles 隐藏哨兵保持一致的 0.5 阶跃口径
  const r0 = opts.row0Fn ?? 's3mSampleBatchRow0';
  const r1 = opts.row1Fn ?? 's3mSampleBatch';
  const rot = opts.rotVar ?? 's3mRot';
  const piv = opts.pivotVar ?? 's3mPivot';
  const off = opts.offsetVar ?? 's3mCustomOffset';
  const body = /* glsl */ `
      vec4 bOffset = ${r1}( uBatchTex, uBatchTex2, vec2( s3mU, 0.25 ), uBatchMix );
      ${off} = bOffset.xyz;
      if ( ${off}.z == 0.0 && bState.a > 0.0 ) ${off}.z = bState.a;
      vec4 r2 = s3mSampleBatch( uBatchTex, uBatchTex2, vec2( s3mU, 0.41666667 ), uBatchMix );
      vec4 r3 = s3mSampleBatch( uBatchTex, uBatchTex2, vec2( s3mU, 0.58333333 ), uBatchMix );
      vec4 r4 = s3mSampleBatch( uBatchTex, uBatchTex2, vec2( s3mU, 0.75 ), uBatchMix );
      ${rot} = mat3( vec3( r2.x, r3.x, r4.x ), vec3( r2.y, r3.y, r4.y ), vec3( r2.z, r3.z, r4.z ) );
      ${piv} = vec3( r2.w, r3.w, r4.w );
      if ( uPathTexActive > 0 ) {
        vec4 r5 = s3mSampleBatch( uBatchTex, uBatchTex2, vec2( s3mU, 0.91666667 ), uBatchMix );
        float pathId = r5.x;
        float speed = r5.y;
        float phase = r5.z;
        float mode = r5.w;
        if ( pathId >= 0.0 && mode > 0.5 && uPathCount > 0.0 ) {
          float t = phase + uPathTime * speed;
          bool autoHeading = true;
          if ( mode >= 4.0 ) { autoHeading = false; mode -= 3.0; }
          if ( mode < 1.5 ) t = fract( t );
          else if ( mode < 2.5 ) t = clamp( t, 0.0, 1.0 );
          else { t = mod( t, 2.0 ); t = ( t > 1.0 ) ? ( 2.0 - t ) : t; }
          vec4 pathSample = texture2D( uPathTex, vec2( ( t * 255.0 + 0.5 ) / 256.0, ( pathId + 0.5 ) / uPathCount ) );
          if ( autoHeading ) {
            float c = cos( pathSample.w );
            float s = sin( pathSample.w );
            ${rot} = ${opts.headingMat3} * ${rot};
          }
          ${off} += pathSample.xyz;
        }
      }
  `;
  const branch = opts.onHidden
    ? `if ( bState.a < ${FEATURE_HIDDEN_TEST} ) { ${opts.onHidden} } else { ${body} }`
    : `if ( bState.a >= ${FEATURE_HIDDEN_TEST} ) { ${body} }`;
  return /* glsl */ `
    if ( uBatchTexActive > 0 && ${opts.batchVar} >= 0.0 ) {
      float s3mU = ( ${opts.batchVar} + 0.5 ) / uBatchTexWidth;
      vec4 bState = ${r0}( uBatchTex, uBatchTex2, vec2( s3mU, 0.08333333 ), uBatchMix );
      ${branch}
    }
  `;
}

/** 构造 6 行单体状态 + GPU 路径的默认 / 共享 uniform 集合 */
export function createBatchPathUniforms(src?: {
  uBatchTex?: { value: THREE.Texture };
  uBatchTex2?: { value: THREE.Texture };
  uBatchMix?: { value: number };
  uBatchTexWidth?: { value: number };
  uBatchTexActive?: { value: number };
  uPathTex?: { value: unknown };
  uPathCount?: { value: number };
  uPathTexActive?: { value: number };
  uPathTime?: { value: number };
}) {
  return {
    uBatchTex: src?.uBatchTex ?? { value: DUMMY_BATCH_TEX },
    uBatchTex2: src?.uBatchTex2 ?? { value: DUMMY_BATCH_TEX },
    uBatchMix: src?.uBatchMix ?? { value: 0 },
    uBatchTexWidth: src?.uBatchTexWidth ?? { value: 1.0 },
    uBatchTexActive: src?.uBatchTexActive ?? { value: 0 },
    uPathTex: src?.uPathTex ?? { value: GPUPathManager.DUMMY_PATH_TEX },
    uPathCount: src?.uPathCount ?? { value: 1 },
    uPathTexActive: src?.uPathTexActive ?? { value: 0 },
    uPathTime: src?.uPathTime ?? { value: 0 },
  };
}

/** 跨主着色器 / 描边 / 拾取共用的逐网格选中状态 uniform 声明 */
export const GLSL_SELECTION_UNIFORMS = /* glsl */ `
  uniform float uSelBatch;
  uniform float uSelWhole;
`;

/** 构造选中状态 uniform 声明（可选附带选中抬升 uniform，如 uSelElevation / uElevation） */
export function glslSelectionUniforms(elevationUniform?: string): string {
  return elevationUniform
    ? `${GLSL_SELECTION_UNIFORMS}  uniform float ${elevationUniform};\n`
    : GLSL_SELECTION_UNIFORMS;
}

/** 统一的单体选中判定 GLSL 表达式（主材质 / 轮廓 / 拾取共用同一口径，返回值 0 或 1） */
export function glslSelectionFactor(batchExpr: string): string {
  return `max( step( 0.0, uSelBatch ) * step( abs( ${batchExpr} - uSelBatch ), 0.5 ), uSelWhole )`;
}

/** 构造逐网格选中状态 uniform（默认 uSelBatch = -1、uSelWhole = 0；传入时复用引用） */
export function createSelectionUniforms(src?: {
  uSelBatch?: { value: number };
  uSelWhole?: { value: number };
}): {
  uSelBatch: { value: number };
  uSelWhole: { value: number };
} {
  return {
    uSelBatch: src?.uSelBatch ?? { value: -1 },
    uSelWhole: src?.uSelWhole ?? { value: 0 },
  };
}
