/**
 * 声明式着色器注入器
 *
 * 把分散在 onBeforeCompile 里的字符串 `.replace('#include <xxx>', ...)` 收敛为
 * 显式的「锚点清单 + 注入规则」。单测直接遍历 `STYLED_SHADER_HOOKS` 校验每个
 * include 名在 three 的内置模板里确实存在，防止 three 升级改名后静默 no-op。
 */

export type ShaderStage = 'vertex' | 'fragment';
export type ShaderPatchMode = 'before' | 'after' | 'replace';

export interface ShaderPatch {
  stage: ShaderStage;
  hook: string;
  mode: ShaderPatchMode;
  code: string;
  /** 为 true 时，模板里找不到该 hook 属于预期行为（例如 lambert 模板没有 metalnessmap_fragment） */
  optional?: boolean;
}

export interface ShaderHookSpec {
  stage: ShaderStage;
  hook: string;
  /** lambert 模板里不存在此 include（standard 必须存在） */
  optionalInLambert?: boolean;
}

export interface ApplyShaderPatchesResult {
  applied: number;
  /** 非 optional 但未在模板中命中的 patch */
  missing: ShaderPatch[];
}

/** 主材质 `onBeforeCompile` 依赖的全部 three chunk 锚点（单一事实来源） */
export const STYLED_SHADER_HOOKS: readonly ShaderHookSpec[] = [
  { stage: 'vertex', hook: '#include <common>' },
  { stage: 'vertex', hook: '#include <beginnormal_vertex>' },
  { stage: 'vertex', hook: '#include <begin_vertex>' },
  { stage: 'vertex', hook: '#include <worldpos_vertex>' },
  { stage: 'fragment', hook: '#include <common>' },
  { stage: 'fragment', hook: '#include <map_fragment>' },
  { stage: 'fragment', hook: '#include <color_fragment>' },
  { stage: 'fragment', hook: '#include <normal_fragment_begin>' },
  { stage: 'fragment', hook: '#include <metalnessmap_fragment>', optionalInLambert: true },
  { stage: 'fragment', hook: '#include <emissivemap_fragment>' },
  { stage: 'fragment', hook: '#include <opaque_fragment>' },
];

/** 按声明顺序将补丁应用到 vertexShader / fragmentShader（原地修改） */
export function applyShaderPatches(
  shader: { vertexShader: string; fragmentShader: string },
  patches: readonly ShaderPatch[]
): ApplyShaderPatchesResult {
  let applied = 0;
  const missing: ShaderPatch[] = [];

  for (const patch of patches) {
    const key = patch.stage === 'vertex' ? 'vertexShader' : 'fragmentShader';
    const src = shader[key];
    if (!src.includes(patch.hook)) {
      if (!patch.optional) missing.push(patch);
      continue;
    }

    const replacement =
      patch.mode === 'before'
        ? `${patch.code}\n${patch.hook}`
        : patch.mode === 'after'
          ? `${patch.hook}\n${patch.code}`
          : patch.code;

    shader[key] = src.replace(patch.hook, replacement);
    applied++;
  }

  return { applied, missing };
}
