/**
 * 选中描边 / 全局外扩轮廓材质（背面外扩法）
 */
import * as THREE from 'three';
import type { StyleUniforms } from '../../core/types.js';
import {
  GLSL_BATCH_VERTEX_SUPPORT,
  GLSL_BAKED_MERCATOR_PARS,
  glslBakedMercatorPos,
  createBatchPathUniforms,
  createSelectionUniforms,
  glslBatchPathTransform,
  glslSelectionFactor,
  glslSelectionUniforms,
} from './sharedUniforms.js';

const OUTLINE_VERT = /* glsl */ `
  #include <clipping_planes_pars_vertex>
  attribute float aBatchId;
  ${glslSelectionUniforms('uElevation')}
  uniform float uWidth;
  ${GLSL_BAKED_MERCATOR_PARS}
  ${GLSL_BATCH_VERTEX_SUPPORT}
  varying float vSel;

  void main() {
    vSel = ${glslSelectionFactor('aBatchId')};
    vec3 s3mCustomOffset = vec3( 0.0 );
    mat3 s3mRot = mat3( 1.0 );
    vec3 s3mPivot = vec3( 0.0 );
    ${glslBatchPathTransform({
      batchVar: 'aBatchId',
      onHidden: 'vSel = 0.0;',
      headingMat3: 'mat3( c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0 )',
    })}
    // 外扩量必须在**未旋转的局部空间**里加：下一行会把整个 p 绕 pivot 转一次，
    // 法线再乘一次 s3mRot 就等于转了 2θ —— 旋转过的单体轮廓会扭/内陷。
    vec3 p = position;
    ${glslBakedMercatorPos('p')}
    p += normal * uWidth * vSel;
    p = s3mRot * ( p - s3mPivot ) + s3mPivot + s3mCustomOffset;
    p.z += vSel * uElevation;
    vec4 mvPosition = modelViewMatrix * vec4( p, 1.0 );
    #include <clipping_planes_vertex>
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const OUTLINE_FRAG = /* glsl */ `
  #include <clipping_planes_pars_fragment>
  uniform vec3 uColor;
  uniform float uOpacity;
  varying float vSel;
  void main() {
    #include <clipping_planes_fragment>
    if ( vSel < 0.5 ) discard;
    if ( uOpacity <= 0.003 ) discard;
    gl_FragColor = vec4( uColor, uOpacity );
  }
`;

/**
 * 外扩轮廓的「外观」uniform。
 *
 * 与棱线一样，全局外扩是逐网格一份材质（要各绑各的单体状态纹理），但颜色 / 厚度 /
 * 不透明度必须全局统一 —— 所以这些 `{ value }` 对象由调用方持有并共享给每一份材质，
 * 改一次全场景生效。
 */
export interface OutlineStyleUniforms {
  uColor: { value: THREE.Color };
  uWidth: { value: number };
  uOpacity: { value: number };
}

export interface OutlineMaterial extends THREE.ShaderMaterial {
  uniforms: {
    uSelBatch: { value: number };
    uSelWhole: { value: number };
    uWidth: { value: number };
    uOpacity: { value: number };
    uElevation: { value: number };
    uBatchTex: { value: THREE.Texture };
    uBatchTex2: { value: THREE.Texture };
    uBatchMix: { value: number };
    uBatchTexWidth: { value: number };
    uBatchTexActive: { value: number };
    uPathTex: { value: unknown };
    uPathCount: { value: number };
    uPathTexActive: { value: number };
    uPathTime: { value: number };
    uColor: { value: THREE.Color };
  };
}

/**
 * 描边材质（背面外扩法）。
 *
 * 选中侧与全局棱线共用这一份实现，差别只在 uniform：
 *   - 选中：`uSelBatch` = 选中单体的 batchId，只扩那一栋，不透明
 *   - 全局：`uSelWhole` = 1，整块几何都扩，走 `edgeOpacity` 混合
 *
 * @param styleUniforms 传入时**直接复用这些 `{ value }` 对象**，让逐网格材质共享外观
 * @param transparent   全局外扩要能吃 `edgeOpacity`，选中侧保持不透明（默认 false）
 */
export function createOutlineMaterial(
  shared: StyleUniforms,
  initialWidth = 0.9,
  styleUniforms?: OutlineStyleUniforms,
  transparent = false
): OutlineMaterial {
  const style: OutlineStyleUniforms = styleUniforms ?? {
    uColor: { value: shared.uSelColor.value.clone() },
    uWidth: { value: initialWidth },
    uOpacity: { value: 1 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...createSelectionUniforms(),
      uWidth: style.uWidth,
      uOpacity: style.uOpacity,
      uElevation: { value: 0 },
      ...createBatchPathUniforms({
        uBatchMix: shared.uBatchMix,
        uPathTex: shared.uPathTex,
        uPathCount: shared.uPathCount,
        uPathTexActive: shared.uPathTexActive,
        uPathTime: shared.uPathTime,
      }),
      uColor: style.uColor,
    },
    vertexShader: OUTLINE_VERT,
    fragmentShader: OUTLINE_FRAG,
    clipping: true,
    side: THREE.BackSide,
    depthWrite: false,
    transparent,
    // 描边要压在建筑后面一点，避免和本体 z-fighting
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  }) as OutlineMaterial;
  (mat.userData as Record<string, unknown>).isOutline = true;
  // viewer 级单例：所有选中网格共用这一份，卸载任意一块瓦片都不能把它 dispose 掉
  (mat.userData as Record<string, unknown>).s3mShared = true;
  return mat;
}
