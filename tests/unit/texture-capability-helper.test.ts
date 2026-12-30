/**
 * `syncRendererTextureCapabilities(renderer)` 便捷函数：
 *
 * 纯 Three.js 宿主自己持有 `WebGLRenderer` 时，`S3MTileset` 拿不到 GL 上下文，
 * 纹理能力（S3TC / ASTC 直传、各向异性）只能由宿主注入。这里钉住：
 *   1. 两个 S3TC 扩展同时存在才算支持（缺 srgb 会颜色失配），与 S3MViewer 同口径；
 *   2. 结果真的落到 `createTexture` 上（支持 → CompressedTexture，不支持 → DataTexture）；
 *   3. 各向异性取 GPU 最大值并能被 `anisotropyCap` 封顶；
 *   4. 边界输入（null / 无 getContext / getExtension 抛错 / 非法 anisotropy）不抛错且安全回退。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import {
  createTexture,
  setAstcTexturesSupported,
  setCompressedTexturesSupported,
  setMaxAnisotropy,
  syncRendererTextureCapabilities,
} from '../../packages/s3m-three/src/render/TextureFactory';
import { PixelFormat } from '../../packages/s3m-three/src/core/TextureFormat';
import { expectedDxtByteLength } from '../../packages/s3m-three/src/core/TextureDecode';
import type { S3MTexture } from '../../packages/s3m-three/src/core/types';

interface FakeRenderer {
  getContext?: () => unknown;
  capabilities?: { getMaxAnisotropy?: () => number };
  extensions?: { has?: (name: string) => boolean };
}

function makeRenderer(opts: {
  ext?: (name: string) => boolean;
  maxAnisotropy?: number;
  noGetContext?: boolean;
}) {
  const gl = {
    getExtension: (name: string) => (opts.ext?.(name) ? {} : null),
  };
  const renderer: FakeRenderer = {
    capabilities: { getMaxAnisotropy: () => opts.maxAnisotropy ?? 16 },
  };
  if (!opts.noGetContext) renderer.getContext = () => gl;
  return renderer;
}

function dxt5(): S3MTexture {
  return {
    code: 'm',
    level: 1,
    width: 16,
    height: 16,
    compressType: 33779,
    pixelFormat: PixelFormat.DXT5,
    data: new Uint8Array(expectedDxtByteLength(16, 16, 'dxt5')),
    flipY: true,
  };
}

function rawRgba(): S3MTexture {
  const data = new Uint8Array(4 * 4 * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return {
    code: 'r',
    level: 1,
    width: 4,
    height: 4,
    compressType: 0,
    pixelFormat: PixelFormat.RGBA,
    data,
    flipY: false,
  };
}

const ALL_S3TC_ASTC = (name: string) =>
  name === 'WEBGL_compressed_texture_s3tc' ||
  name === 'WEBGL_compressed_texture_s3tc_srgb' ||
  name === 'WEBGL_compressed_texture_astc';

afterEach(() => {
  setCompressedTexturesSupported(false);
  setAstcTexturesSupported(false);
  setMaxAnisotropy(1, Infinity);
});

describe('syncRendererTextureCapabilities', () => {
  test('两个 S3TC 扩展齐全 → 开启压缩直传，DXT 纹理走 CompressedTexture', async () => {
    const caps = syncRendererTextureCapabilities(
      makeRenderer({ ext: ALL_S3TC_ASTC }) as never,
    );
    expect(caps.s3tcSupported).toBe(true);
    expect(caps.astcSupported).toBe(true);

    const { texture } = await createTexture(dxt5());
    expect(texture).toBeInstanceOf(THREE.CompressedTexture);
  });

  test('缺 s3tc_srgb → 不开直传（避免颜色失配），DXT 回退 CPU 解码', async () => {
    const caps = syncRendererTextureCapabilities(
      makeRenderer({ ext: (n) => n === 'WEBGL_compressed_texture_s3tc' }) as never,
    );
    expect(caps.s3tcSupported).toBe(false);
    expect(caps.astcSupported).toBe(false);

    const { texture } = await createTexture(dxt5());
    expect(texture).toBeInstanceOf(THREE.DataTexture);
  });

  test('能从支持切回不支持：清掉上一次的全局状态', async () => {
    syncRendererTextureCapabilities(makeRenderer({ ext: ALL_S3TC_ASTC }) as never);
    expect((await createTexture(dxt5())).texture).toBeInstanceOf(THREE.CompressedTexture);

    const caps = syncRendererTextureCapabilities(makeRenderer({ ext: () => false }) as never);
    expect(caps.s3tcSupported).toBe(false);
    expect(caps.astcSupported).toBe(false);
    expect((await createTexture(dxt5())).texture).toBeInstanceOf(THREE.DataTexture);
  });

  test('各向异性取 GPU 最大值；anisotropyCap 可以封顶', async () => {
    const renderer = makeRenderer({ maxAnisotropy: 16 });
    expect(
      syncRendererTextureCapabilities(renderer as never).maxAnisotropy,
    ).toBe(16);
    expect((await createTexture(rawRgba())).texture!.anisotropy).toBe(16);

    syncRendererTextureCapabilities(renderer as never, { anisotropyCap: 4 });
    expect((await createTexture(rawRgba())).texture!.anisotropy).toBe(4);
  });

  test('缓存了 gl 的调用方可以直接传 gl，不用再走 getContext', () => {
    const gl = {
      getExtension: (n: string) => (n === 'WEBGL_compressed_texture_astc' ? {} : null),
    };
    const renderer: FakeRenderer = {
      capabilities: { getMaxAnisotropy: () => 8 },
    };
    const caps = syncRendererTextureCapabilities(renderer as never, { gl: gl as never });
    expect(caps.s3tcSupported).toBe(false);
    expect(caps.astcSupported).toBe(true);
    expect(caps.maxAnisotropy).toBe(8);
  });

  test('边界：null / undefined / 无 getContext / 返回 null → 全部安全回退', () => {
    for (const bad of [
      null,
      undefined,
      {},
      { getContext: () => null },
      { getContext: () => undefined },
      { capabilities: {} },
    ]) {
      const caps = syncRendererTextureCapabilities(bad as never);
      expect(caps).toEqual({
        s3tcSupported: false,
        astcSupported: false,
        maxAnisotropy: 1,
      });
    }
  });

  test('边界：getExtension / getMaxAnisotropy 抛错 → 按不支持处理，不向上抛', () => {
    const renderer = {
      getContext: () => ({
        getExtension: () => {
          throw new Error('context lost');
        },
      }),
      capabilities: {
        getMaxAnisotropy: () => {
          throw new Error('boom');
        },
      },
    };
    expect(() => syncRendererTextureCapabilities(renderer as never)).not.toThrow();
    const caps = syncRendererTextureCapabilities(renderer as never);
    expect(caps).toEqual({
      s3tcSupported: false,
      astcSupported: false,
      maxAnisotropy: 1,
    });
  });

  test('边界：非法各向异性值归一为 1', () => {
    for (const bad of [0, -4, NaN, Infinity, 0.5]) {
      const caps = syncRendererTextureCapabilities(
        makeRenderer({ maxAnisotropy: bad }) as never,
      );
      expect(caps.maxAnisotropy).toBe(1);
    }
  });

  test('renderer.extensions.has 可作 getContext 缺失时的兜底', () => {
    const renderer = makeRenderer({
      noGetContext: true,
      ext: ALL_S3TC_ASTC,
    });
    renderer.extensions = { has: (name) => name === 'WEBGL_compressed_texture_astc' };
    const caps = syncRendererTextureCapabilities(renderer as never);
    expect(caps.astcSupported).toBe(true);
    expect(caps.s3tcSupported).toBe(false);
  });
});
