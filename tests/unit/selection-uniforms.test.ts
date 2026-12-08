import { describe, test, expect } from 'bun:test';
import * as THREE from 'three';
import {
  createSelectionUniforms,
  createSharedUniforms,
  createStyledMaterial,
  createOutlineMaterial,
  GLSL_SELECTION_UNIFORMS,
  glslSelectionUniforms,
  glslSelectionFactor,
} from '../../packages/s3m-three/src/render/StyleMaterial.js';
import { createPickMaterial, PICK_VERT } from '../../packages/s3m-three/src/render/Picker.js';

describe('选中状态 uniform 与 GLSL 收口 (#63)', () => {
  test('createSelectionUniforms 默认值与透传共享引用', () => {
    const def = createSelectionUniforms();
    expect(def.uSelBatch.value).toBe(-1);
    expect(def.uSelWhole.value).toBe(0);

    // 每次调用返回独立对象，避免不同 mesh 互相污染
    const other = createSelectionUniforms();
    def.uSelBatch.value = 42;
    expect(other.uSelBatch.value).toBe(-1);

    // 传入已有引用时直接复用
    const sharedBatch = { value: 7 };
    const sharedWhole = { value: 1 };
    const reused = createSelectionUniforms({ uSelBatch: sharedBatch, uSelWhole: sharedWhole });
    expect(reused.uSelBatch).toBe(sharedBatch);
    expect(reused.uSelWhole).toBe(sharedWhole);
  });

  test('glslSelectionUniforms 与 glslSelectionFactor 输出与既有 GLSL 口径完全一致', () => {
    expect(GLSL_SELECTION_UNIFORMS).toContain('uniform float uSelBatch;');
    expect(GLSL_SELECTION_UNIFORMS).toContain('uniform float uSelWhole;');

    const withSelElev = glslSelectionUniforms('uSelElevation');
    expect(withSelElev).toContain('uniform float uSelBatch;');
    expect(withSelElev).toContain('uniform float uSelWhole;');
    expect(withSelElev).toContain('uniform float uSelElevation;');

    const withOutlineElev = glslSelectionUniforms('uElevation');
    expect(withOutlineElev).toContain('uniform float uElevation;');

    expect(glslSelectionFactor('s3mBid')).toBe(
      'max( step( 0.0, uSelBatch ) * step( abs( s3mBid - uSelBatch ), 0.5 ), uSelWhole )'
    );
  });

  test('主材质 / 轮廓材质 / 拾取材质保持一致的选中默认值与 GLSL 判定表达式', () => {
    const shared = createSharedUniforms();
    const styled = createStyledMaterial({ uniforms: shared });
    const outline = createOutlineMaterial(shared);
    const pick = createPickMaterial(3);

    expect(styled.userData.uSelBatch.value).toBe(-1);
    expect(styled.userData.uSelWhole.value).toBe(0);
    expect(outline.uniforms.uSelBatch.value).toBe(-1);
    expect(outline.uniforms.uSelWhole.value).toBe(0);
    expect(outline.uniforms.uElevation.value).toBe(0);
    expect(pick.uniforms.uSelBatch.value).toBe(-1);
    expect(pick.uniforms.uSelWhole.value).toBe(0);
    expect(pick.uniforms.uSelElevation.value).toBe(0);

    // 三类材质的着色器都包含统一的选中判定表达式
    expect(PICK_VERT).toContain(glslSelectionFactor('s3mBatch'));
    expect(outline.vertexShader).toContain(glslSelectionFactor('aBatchId'));

    const fakeShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    };
    styled.onBeforeCompile(fakeShader as never, {} as never);
    expect(fakeShader.vertexShader).toContain(glslSelectionFactor('s3mBatchElev'));
    expect(fakeShader.fragmentShader).toContain(glslSelectionFactor('s3mBid'));
    expect(fakeShader.fragmentShader).toContain(glslSelectionFactor('s3mBatchId()'));
  });
});
