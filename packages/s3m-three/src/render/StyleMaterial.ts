/**
 * S3M 着色系统（barrel 入口）
 *
 * 设计要点：**不重建几何、不重建材质**，所有样式靠 uniform 在片元着色器里算。
 * 这样「白膜 → 按高度 → 动态扫描」之间切换只是改一个 int，几十万三角面零开销。
 *
 * 实现按职责拆在 `./material/` 下，本文件保留完整 re-export 以维持所有既有 import 兼容。
 */
export {
  STYLE,
  STYLE_LABELS,
  SELECT_MODE,
  SELECT_MODE_LABELS,
  resolveEdgeModes,
  sameEdgeModes,
  DEFAULT_STYLE,
  normalizeMaterialQuality,
  setMaterialQuality,
  getMaterialQuality,
  setColorPipeline,
  getColorPipeline,
  normalizeColorPipeline,
  type StyleMode,
  type SelectMode,
  type EdgeStyle,
  type EdgesOption,
  type EdgeModes,
  type S3MStyle,
  type MaterialQuality,
  type ColorPipeline,
  type StyledMaterial,
  type StyledMaterialOptions,
} from './material/types.js';

export {
  DUMMY_BATCH_TEX,
  createSharedUniforms,
  GLSL_BATCH_PATH_UNIFORMS,
  GLSL_SAMPLE_BATCH,
  GLSL_BATCH_ROW_SAMPLERS,
  GLSL_BATCH_VERTEX_SUPPORT,
  GLSL_BAKED_MERCATOR_PARS,
  glslBakedMercatorPos,
  FEATURE_HIDDEN_SENTINEL,
  glslBatchPathTransform,
  createBatchPathUniforms,
  GLSL_SELECTION_UNIFORMS,
  glslSelectionUniforms,
  glslSelectionFactor,
  createSelectionUniforms,
} from './material/sharedUniforms.js';

export {
  STYLED_SHADER_HOOKS,
  applyShaderPatches,
  type ShaderStage,
  type ShaderPatchMode,
  type ShaderPatch,
  type ShaderHookSpec,
  type ApplyShaderPatchesResult,
} from './material/shaderPatch.js';

export {
  buildStyledShaderPatches,
  createStyledMaterial,
  restoreBaseBlendState,
} from './material/styledMaterial.js';

export {
  createOutlineMaterial,
  type OutlineStyleUniforms,
  type OutlineMaterial,
} from './material/outlineMaterial.js';
