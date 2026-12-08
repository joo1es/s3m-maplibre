import { describe, test, expect } from 'bun:test';
import * as THREE from 'three';
import {
  applyShaderPatches,
  STYLED_SHADER_HOOKS,
  type ShaderPatch,
} from '../../packages/s3m-three/src/render/material/shaderPatch.js';
import {
  buildStyledShaderPatches,
  createStyledMaterial,
} from '../../packages/s3m-three/src/render/material/styledMaterial.js';
import {
  createSharedUniforms,
  createOutlineMaterial,
  STYLE,
  DEFAULT_STYLE,
  resolveEdgeModes,
  restoreBaseBlendState,
} from '../../packages/s3m-three/src/render/StyleMaterial.js';

describe('shaderPatch 声明式注入器 (#62)', () => {
  test('before / after / replace 三种模式按约定拼接并保留或替换 hook', () => {
    const shader = {
      vertexShader: '#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}',
      fragmentShader: '#include <common>\nvoid main() {\n#include <map_fragment>\n}',
    };
    const patches: ShaderPatch[] = [
      { stage: 'vertex', hook: '#include <common>', mode: 'after', code: 'uniform float uA;' },
      { stage: 'vertex', hook: '#include <worldpos_vertex>', mode: 'before', code: 'vWorldZ = 1.0;' },
      { stage: 'fragment', hook: '#include <map_fragment>', mode: 'replace', code: 'diffuseColor *= vec4(1.0);' },
    ];

    const res = applyShaderPatches(shader, patches);
    expect(res.applied).toBe(3);
    expect(res.missing).toEqual([]);
    expect(shader.vertexShader).toContain('#include <common>\nuniform float uA;');
    expect(shader.vertexShader).toContain('vWorldZ = 1.0;\n#include <worldpos_vertex>');
    expect(shader.fragmentShader).toContain('diffuseColor *= vec4(1.0);');
    expect(shader.fragmentShader).not.toContain('#include <map_fragment>');
  });

  test('缺失 hook：optional 静默跳过，非 optional 记入 missing 列表', () => {
    const shader = {
      vertexShader: 'void main() {}',
      fragmentShader: 'void main() {}',
    };
    const patches: ShaderPatch[] = [
      { stage: 'fragment', hook: '#include <metalnessmap_fragment>', mode: 'after', code: 'x = 1;', optional: true },
      { stage: 'vertex', hook: '#include <nonexistent_chunk>', mode: 'after', code: 'y = 1;' },
    ];

    const res = applyShaderPatches(shader, patches);
    expect(res.applied).toBe(0);
    expect(res.missing).toHaveLength(1);
    expect(res.missing[0].hook).toBe('#include <nonexistent_chunk>');
  });

  test('STYLED_SHADER_HOOKS 中所有锚点都存在于 three 的 ShaderLib.standard 模板', () => {
    const std = THREE.ShaderLib.standard;
    for (const spec of STYLED_SHADER_HOOKS) {
      const tpl = spec.stage === 'vertex' ? std.vertexShader : std.fragmentShader;
      expect(tpl.includes(spec.hook)).toBe(true);
    }
  });

  test('STYLED_SHADER_HOOKS 中非 optionalInLambert 的锚点都存在于 ShaderLib.lambert 模板', () => {
    const lambert = THREE.ShaderLib.lambert;
    for (const spec of STYLED_SHADER_HOOKS) {
      const tpl = spec.stage === 'vertex' ? lambert.vertexShader : lambert.fragmentShader;
      if (spec.optionalInLambert) {
        expect(tpl.includes(spec.hook)).toBe(false);
      } else {
        expect(tpl.includes(spec.hook)).toBe(true);
      }
    }
  });

  test('buildStyledShaderPatches 产出全部命中 standard / lambert，且保留 worldpos_vertex', () => {
    const cases = [
      { atlas: false, texCoordZ: false, secMap: false, direct: false },
      { atlas: true, texCoordZ: false, secMap: true, direct: false },
      { atlas: false, texCoordZ: true, secMap: false, direct: true },
      { atlas: false, texCoordZ: false, secMap: true, direct: true },
    ];

    for (const opts of cases) {
      const patches = buildStyledShaderPatches(opts);

      const stdShader = {
        vertexShader: THREE.ShaderLib.standard.vertexShader,
        fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      };
      const stdRes = applyShaderPatches(stdShader, patches);
      expect(stdRes.missing).toEqual([]);
      expect(stdShader.vertexShader).toContain('#include <worldpos_vertex>');

      const lambertShader = {
        vertexShader: THREE.ShaderLib.lambert.vertexShader,
        fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
      };
      const lambertRes = applyShaderPatches(lambertShader, patches);
      expect(lambertRes.missing).toEqual([]);
      expect(lambertShader.vertexShader).toContain('#include <worldpos_vertex>');
    }
  });

  test('StyleMaterial barrel re-export 保持原有公开接口兼容', () => {
    const shared = createSharedUniforms();
    const mat = createStyledMaterial({ uniforms: shared });
    const outline = createOutlineMaterial(shared);
    expect(mat.userData.isStyled).toBe(true);
    expect(outline.userData.isOutline).toBe(true);
    expect(STYLE.TEXTURE).toBe(1);
    expect(DEFAULT_STYLE.mode).toBe(STYLE.TEXTURE);
    expect(resolveEdgeModes('line').line).toBe(true);
    expect(typeof restoreBaseBlendState).toBe('function');
  });
});
