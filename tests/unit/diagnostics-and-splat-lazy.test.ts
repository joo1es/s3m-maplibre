import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { S3MViewer } from '../../packages/s3m-three/src/index.js';
import { setSplatViewport } from '../../packages/s3m-three/src/render/GeometryBuilder.js';

describe('ViewerDiagnostics.s3tcSupported', () => {
  test('未 mount 时为 null，按 GL 扩展探测结果准确反映 true/false，unmount 后复位为 null', () => {
    const viewer = new S3MViewer();
    expect(viewer.getDiagnostics().s3tcSupported).toBeNull();

    // 直接通过内部 _syncTextureCapabilities 验证三种 GL 扩展组合（不依赖真实 WebGL 上下文）
    const sync = (viewer as unknown as { _syncTextureCapabilities(gl: unknown): void })._syncTextureCapabilities.bind(viewer);

    // 1. 两个扩展齐全（桌面 GPU）→ true
    sync({
      getExtension(name: string) {
        return name === 'WEBGL_compressed_texture_s3tc' || name === 'WEBGL_compressed_texture_s3tc_srgb' ? {} : null;
      },
    });
    expect(viewer.getDiagnostics().s3tcSupported).toBe(true);

    // 2. 缺 s3tc（iOS Safari / 大多数移动端）→ false（回退 4 B/px RGBA 软解）
    sync({
      getExtension() {
        return null;
      },
    });
    expect(viewer.getDiagnostics().s3tcSupported).toBe(false);

    // 3. 仅有 s3tc 缺 s3tc_srgb（颜色空间失配必须回退）→ false
    sync({
      getExtension(name: string) {
        return name === 'WEBGL_compressed_texture_s3tc' ? {} : null;
      },
    });
    expect(viewer.getDiagnostics().s3tcSupported).toBe(false);

    viewer.unmount();
    expect(viewer.getDiagnostics().s3tcSupported).toBeNull();
    viewer.dispose();
  });
});

describe('3DGS SplatBuilder 按需拆包守卫', () => {
  test('GeometryBuilder 不静态导入 SplatMaterial / GaussianSplat / SplatProjection，且 setSplatViewport 边界安全', () => {
    const src = readFileSync('packages/s3m-three/src/render/GeometryBuilder.ts', 'utf8');
    expect(src).not.toMatch(/^\s*import\s+(?!type\b).*['"]\.\/SplatMaterial\.js['"]/m);
    expect(src).not.toMatch(/^\s*import\s+(?!type\b).*['"]\.\.\/core\/GaussianSplat\.js['"]/m);
    expect(src).not.toMatch(/^\s*import\s+(?!type\b).*['"]\.\.\/core\/SplatProjection\.js['"]/m);

    expect(() => setSplatViewport(0, 0)).not.toThrow();
    expect(() => setSplatViewport(Number.NaN, Number.POSITIVE_INFINITY)).not.toThrow();
    expect(() => setSplatViewport(1280, 720)).not.toThrow();
  });
});
