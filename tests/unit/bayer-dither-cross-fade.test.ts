/**
 * Bayer 4×4 屏幕空间抖动交叉过渡（Dithered Cross-Fade）单测。
 *
 * 解决旧版 Alpha 淡入（`mat.transparent = true` + 父瓦瞬间隐藏）的两个缺陷：
 *   1. 父瓦立刻消失、子瓦从 `uTileFade = 0` 开始透明 → 露底图变白；
 *   2. 淡入期强行切透明队列 + 保持 depthWrite → 自遮挡与结束瞬间切回不透明队列闪烁。
 *
 * 新机制：
 *   - 片元着色器用 4×4 Bayer 阈值按屏幕坐标 `discard`，全程留在不透明通道，不碰 `mat.transparent` / `mat.depthWrite`；
 *   - 子瓦 `uTileFade ∈ [0, 1)` 时 `bayer > uTileFade` 丢弃；
 *   - 父瓦被正在淡入的子瓦替代时暂不隐藏，写入互补编码 `uTileFade = -(1 + childFade)`，
 *     片元按 `bayer <= childFade` 丢弃 —— 同一像素同一帧父子严格二选一，零露白、零 Z-fighting。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { createStyledMaterial, createSharedUniforms } from '../../packages/s3m-three/src/render/StyleMaterial';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import { TileRegistry } from '../../packages/s3m-three/src/render/viewer/TileRegistry';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types';

function captureFragmentShader(mat: THREE.MeshStandardMaterial): string {
  const shader = {
    uniforms: {} as Record<string, { value: unknown }>,
    vertexShader: THREE.ShaderLib.standard.vertexShader,
    fragmentShader: THREE.ShaderLib.standard.fragmentShader,
  };
  mat.onBeforeCompile(shader as never, {} as never);
  return shader.fragmentShader;
}

function makeTileWithFade(url: string, fade: number, childUrls: string[] = [], parentUrl?: string): TileNode {
  const uniforms = createSharedUniforms();
  const mat = createStyledMaterial({ uniforms, map: null });
  mat.userData.uTileFade.value = fade;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
  const group = new THREE.Group();
  group.add(mesh);
  return {
    url,
    tile: {} as never,
    group,
    sphere: { center: { x: 0, y: 0, z: 0 }, radius: 100 },
    rangeMode: 1,
    rangeValue: 50,
    childUrl: childUrls[0] ?? null,
    childUrls,
    parentUrl,
    state: 'ready',
    stats: { meshes: 1, vertices: 8, triangles: 12, memory: 100 },
  };
}

describe('Bayer 4×4 Dither Cross-Fade', () => {
  test('1. 片元着色器注入 s3mBayer4 抖动函数且不再把 uTileFade 乘进 diffuseColor.a', () => {
    const uniforms = createSharedUniforms();
    const mat = createStyledMaterial({ uniforms, map: null });
    const frag = captureFragmentShader(mat);

    expect(frag).toContain('float s3mBayer4(');
    expect(frag).toContain('gl_FragCoord.xy');
    expect(frag).toContain('uTileFade < 0.999');
    expect(frag).toContain('uTileFade < 0.0');
    // 不再走透明混合：diffuseColor.a 只乘 uOpacity，不乘 uTileFade
    expect(frag).not.toContain('uOpacity * uTileFade');
    expect(frag).toContain('diffuseColor.a *= uOpacity;');
  });

  test('2. startTileFade 不修改不透明材质的 transparent 与 depthWrite（全程不透明通道）', () => {
    const uniforms = createSharedUniforms();
    const mat = createStyledMaterial({ uniforms, map: null });
    mat.transparent = false;
    mat.depthWrite = false; // 显式设 false 验证也不被覆盖成 true
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);

    let onComplete: (() => void) | undefined;
    const host = {
      style: { fadeIn: 200, depthWrite: false },
      animator: {
        register: () => {},
        unregister: () => {},
        to: (_k: string, _to: number, opts?: { onComplete?: () => void }) => {
          onComplete = opts?.onComplete;
        },
      },
      opacityTransparent: () => false,
      requestRepaint: () => {},
      featureStyles: { applyOverridesToMesh: () => {} },
      interacting: () => false,
      calmWhileInteracting: () => true,
    };

    new TileRegistry(host as never).startTileFade(mesh, mat);
    expect(mat.userData.uTileFade.value).toBe(0);
    // Bayer 抖动全程不切透明队列、不篡改 depthWrite
    expect(mat.transparent).toBe(false);
    expect(mat.depthWrite).toBe(false);

    onComplete?.();
    expect(mat.userData.uTileFade.value).toBe(1);
    expect(mat.transparent).toBe(false);
    expect(mat.depthWrite).toBe(false);
  });

  test('3. binary 模式：子瓦淡入中（uTileFade=0.35），父瓦保持可见并写入互补值 -1.35，子瓦到 1 后父瓦隐藏并还原为 1', () => {
    const parent = makeTileWithFade('root', 1, ['c1']);
    const child = makeTileWithFade('c1', 0.35, [], 'root');
    const ts = new S3MTileset({ configUrl: 'http://example.com/config', maxTiles: 50, lodTransition: 'binary' });
    ts.nodes.set('root', parent);
    ts.nodes.set('c1', child);
    ts.rootUrls = ['root'];

    const parentMat = (parent.group.children[0] as THREE.Mesh).material as any;
    const childMat = (child.group.children[0] as THREE.Mesh).material as any;

    // 贴近相机触发细化：child 正在淡入 (0.35)
    ts.update([0, 0, 10], Math.PI / 4, 1080);
    expect(child.group.visible).toBe(true);
    expect(parent.group.visible).toBe(true);
    expect(parentMat.userData.uTileFade.value).toBeCloseTo(-1.35, 5);
    // 退场中的父瓦必须受保护（在 fallbackNodes 中），防止预算淘汰中途把父瓦踢出洞
    expect(ts.fallbackNodes.has('root')).toBe(true);

    // 子瓦淡入完成 (1.0)
    childMat.userData.uTileFade.value = 1;
    ts.update([0, 0, 10], Math.PI / 4, 1080);
    expect(child.group.visible).toBe(true);
    expect(parent.group.visible).toBe(false);
    // 隐藏后还原为 1，避免之后拉远切回父瓦时卡在负值
    expect(parentMat.userData.uTileFade.value).toBe(1);
  });

  test('4. incremental 模式：全部子瓦就绪但仍在淡入时，父瓦保持可见并互补退场；拉远切回父瓦时立刻还原为 1', () => {
    const parent = makeTileWithFade('root', 1, ['c1', 'c2']);
    const c1 = makeTileWithFade('c1', 0.8, [], 'root');
    const c2 = makeTileWithFade('c2', 0.25, [], 'root');
    const ts = new S3MTileset({ configUrl: 'http://example.com/config', maxTiles: 50, lodTransition: 'incremental' });
    ts.nodes.set('root', parent);
    ts.nodes.set('c1', c1);
    ts.nodes.set('c2', c2);
    ts.rootUrls = ['root'];

    const parentMat = (parent.group.children[0] as THREE.Mesh).material as any;

    // 贴近相机：两块子瓦都就绪，取最小进度 0.25 作为互补基准
    ts.update([0, 0, 10], Math.PI / 4, 1080);
    expect(c1.group.visible).toBe(true);
    expect(c2.group.visible).toBe(true);
    expect(parent.group.visible).toBe(true);
    expect(parentMat.userData.uTileFade.value).toBeCloseTo(-1.25, 5);
    expect(ts.fallbackNodes.has('root')).toBe(true);

    // 中途拉远相机切回父瓦：父瓦立刻恢复实心 1.0
    ts.update([0, 0, 100000], Math.PI / 4, 1080);
    expect(parent.group.visible).toBe(true);
    expect(parentMat.userData.uTileFade.value).toBe(1);
  });

  test('5. 默认路径（子瓦 uTileFade === 1）：父瓦立刻隐藏，无额外退场开销', () => {
    const parent = makeTileWithFade('root', 1, ['c1']);
    const child = makeTileWithFade('c1', 1, [], 'root');
    const ts = new S3MTileset({ configUrl: 'http://example.com/config', maxTiles: 50, lodTransition: 'incremental' });
    ts.nodes.set('root', parent);
    ts.nodes.set('c1', child);
    ts.rootUrls = ['root'];

    ts.update([0, 0, 10], Math.PI / 4, 1080);
    expect(child.group.visible).toBe(true);
    expect(parent.group.visible).toBe(false);
    expect(ts.fallbackNodes.has('root')).toBe(false);
  });
});
