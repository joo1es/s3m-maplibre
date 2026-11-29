/**
 * 内核内存优化回归测试（由 smart-city 3.83 GB 实测基线驱动）：
 *
 * 1. GeometryBuilder 拼图缓存去重：同张拼图（相同 packKey）的 N 个成员必须共享 1 份
 *    THREE.Texture，不再按 `${code}#${packKey}` 重复解码和上传 N 次；
 * 2. atlasDecodeCache 消费后释放：fillExternalAtlases 结束后按引用计数释放 WeakMap 里的
 *    解码后 RGBA，避免被 leafRequestCache / groupCache 里的压缩键永久钉住；
 * 3. S3MTileset 建完几何后释放原始缓冲：TileNode.tile 剥离原始纹理与几何字节，
 *    S3MBLOCK 同步把 _groupCache 里的拼图退回紧凑 origin，且从 _groupCache 重载时能无缝重建。
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder';
import {
  predecodeAtlases,
  releasePredecodedAtlases,
  resetAtlasDecodeCache,
  setAtlasOffThreadDecode,
  takePredecodedAtlas,
} from '../../packages/s3m-three/src/core/atlasDecodeCache';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import type { ParsedTile } from '../../packages/s3m-three/src/core/types';
import type { S3MBlockGroupSet, S3MBlockTile } from '../../packages/s3m-three/src/core/S3MBlockParser';

const f32 = (a: number[]) => new Uint8Array(new Float32Array(a).buffer);

/** 构造一块包含 4 个拼图成员、2 个材质（分别引用 A 和 B）的瓦片 */
function packedAtlasTile(packKey = '16x16#A,B,C,D'): ParsedTile {
  const sharedRgba = new Uint8Array(16 * 16 * 4).fill(200);
  const mkTex = (code: string) => ({
    code,
    level: 0,
    width: 16,
    height: 16,
    compressType: 0,
    pixelFormat: 28,
    packed: true,
    flipY: false,
    packKey,
    data: sharedRgba,
  });
  return {
    version: 3,
    compressedType: 0,
    options: 0,
    groupNode: {
      pageLods: [{ geodes: [{ matrix: null, skeletonNames: ['skelA', 'skelB'] }] }],
    },
    geoPackage: {
      skelA: {
        vertexPackage: {
          verticesCount: 3,
          instanceIndex: -1,
          vertexAttributes: [
            { semantic: 'position', comp: 3, dtype: 'f32', data: f32([0, 0, 0, 1, 0, 0, 0, 1, 0]) },
            { semantic: 'uv', comp: 2, dtype: 'f32', data: f32([0, 0, 1, 0, 0, 1]) },
          ],
        },
        indexPackages: [{ primitiveType: 4, indexCount: 3, indices: new Uint16Array([0, 1, 2]), passNames: ['MA'] }],
      },
      skelB: {
        vertexPackage: {
          verticesCount: 3,
          instanceIndex: -1,
          vertexAttributes: [
            { semantic: 'position', comp: 3, dtype: 'f32', data: f32([2, 0, 0, 3, 0, 0, 2, 1, 0]) },
            { semantic: 'uv', comp: 2, dtype: 'f32', data: f32([0, 0, 1, 0, 0, 1]) },
          ],
        },
        indexPackages: [{ primitiveType: 4, indexCount: 3, indices: new Uint16Array([0, 1, 2]), passNames: ['MB'] }],
      },
    },
    textures: {
      A: mkTex('A'),
      B: mkTex('B'),
      C: mkTex('C'),
      D: mkTex('D'),
    },
    materials: {
      materials: [
        { material: { id: 'MA', textureStates: [{ textureunitstate: { name: 'A' } }] } },
        { material: { id: 'MB', textureStates: [{ textureunitstate: { name: 'B' } }] } },
      ],
    },
    pickInfo: { skelA: { 101: { batchId: 0, vertexCount: 3 } } },
    bytesRead: 0,
    bytesTotal: 0,
  } as unknown as ParsedTile;
}

describe('1. GeometryBuilder 拼图纹理缓存去重', () => {
  test('同 packKey 的 N 个成员只建 1 份 THREE.Texture 且共用实例', async () => {
    const cache = new Map<string, THREE.Texture>();
    const res = await buildTileObjects(packedAtlasTile(), { textureCache: cache, mergeBatches: false });

    expect(cache.size).toBe(1);
    expect(res.stats.textures).toBe(1);
    expect(res.group.userData.textureKeys).toEqual(['pack#16x16#A,B,C,D']);

    const meshes = res.objects.filter((o) => (o as THREE.Mesh).isMesh) as THREE.Mesh[];
    expect(meshes.length).toBe(2);
    const map0 = (meshes[0]!.material as THREE.MeshStandardMaterial).map;
    const map1 = (meshes[1]!.material as THREE.MeshStandardMaterial).map;
    expect(map0).toBeTruthy();
    expect(map0).toBe(map1);
  });

  test('第二块瓦片命中同一 packKey 缓存：不重建纹理，且仍上报 textureKeys 供引用计数使用', async () => {
    const cache = new Map<string, THREE.Texture>();
    await buildTileObjects(packedAtlasTile(), { textureCache: cache });
    const firstTex = cache.get('pack#16x16#A,B,C,D');
    expect(firstTex).toBeTruthy();

    const res2 = await buildTileObjects(packedAtlasTile(), { textureCache: cache });
    expect(cache.size).toBe(1);
    expect(res2.stats.textures).toBe(0);
    expect(cache.get('pack#16x16#A,B,C,D')).toBe(firstTex);
    expect(res2.group.userData.textureKeys).toEqual(['pack#16x16#A,B,C,D']);
  });
});

describe('2. atlasDecodeCache 引用计数释放', () => {
  beforeEach(() => {
    setAtlasOffThreadDecode(null);
    resetAtlasDecodeCache();
  });

  test('releasePredecodedAtlases 消费后立即从 WeakMap 移除，并发 retain 不误删', async () => {
    const data = new Uint8Array(64);
    const item = { width: 8, height: 8, pixelFormat: 23, compressType: 14, data };
    let workerCalls = 0;
    setAtlasOffThreadDecode(async (items) => {
      workerCalls++;
      return items.map(() => ({ rgba: new Uint8Array(8 * 8 * 4).fill(9), topDown: false }));
    });

    // 第一次预解码：调一次 Worker
    expect(await predecodeAtlases([item])).toBe(1);
    expect(workerCalls).toBe(1);
    expect(takePredecodedAtlas(data)).toBeDefined();

    // 并发第二块瓦片也请求同一块 data：命中缓存不重调 Worker，引用计数涨到 2
    expect(await predecodeAtlases([item])).toBe(1);
    expect(workerCalls).toBe(1);

    // 第一块释放：计数 2 → 1，仍保留
    releasePredecodedAtlases([item]);
    expect(takePredecodedAtlas(data)).toBeDefined();

    // 第二块释放：计数 1 → 0，彻底删除
    releasePredecodedAtlases([item]);
    expect(takePredecodedAtlas(data)).toBeUndefined();
  });
});

describe('3. S3MTileset 建完几何后释放原始缓冲', () => {
  test('经典瓦片加载后 TileNode.tile 不再滞留原始纹理和几何字节，元数据保留', async () => {
    const rawTile = packedAtlasTile();
    const tileset = new S3MTileset({
      configUrl: 'https://example.com/test/config',
      useWorker: false,
      buildTile: buildTileObjects as never,
    });
    // stub 掉 fetch + parseClassicTile
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(new Uint8Array(4), { status: 200 })) as unknown as typeof fetch;
    (tileset as unknown as { _parseClassicTile: () => Promise<{ tile: ParsedTile }> })._parseClassicTile = async () => ({
      tile: rawTile,
    });

    try {
      await (tileset as unknown as { _load: (u: string) => Promise<void> })._load('https://example.com/test/a.s3mb');
      const node = tileset.nodes.get('https://example.com/test/a.s3mb');
      expect(node).toBeDefined();
      expect(Object.keys(node!.tile.textures ?? {}).length).toBe(0);
      expect(Object.keys(node!.tile.geoPackage ?? {}).length).toBe(0);
      expect(node!.tile.pickInfo).toEqual(rawTile.pickInfo);
      expect(node!.tile.groupNode).toBe(rawTile.groupNode);
    } finally {
      globalThis.fetch = origFetch;
      tileset.dispose();
    }
  });

  test('S3MBLOCK 加载后 _groupCache 自动解包回紧凑 origin，淘汰后从缓存重载仍能正常贴图', async () => {
    const originA = new Uint8Array(4 * 4 * 4).fill(10);
    const originB = new Uint8Array(4 * 4 * 4).fill(20);
    const packedBuf = new Uint8Array(8 * 8 * 4).fill(99);
    const blockTile = {
      version: 3,
      compressedType: 0,
      options: 0,
      groupNode: { pageLods: [{ geodes: [{ matrix: null, skeletonNames: ['s0'] }] }] },
      geoPackage: {
        s0: {
          vertexPackage: {
            verticesCount: 3,
            instanceIndex: -1,
            vertexAttributes: [
              { semantic: 'position', comp: 3, dtype: 'f32', data: f32([0, 0, 0, 1, 0, 0, 0, 1, 0]) },
              { semantic: 'uv', comp: 2, dtype: 'f32', data: f32([0, 0, 1, 0, 0, 1]) },
            ],
          },
          indexPackages: [{ primitiveType: 4, indexCount: 3, indices: new Uint16Array([0, 1, 2]), passNames: ['M0'] }],
        },
      },
      texturePackage: {
        'A.texblock': {
          id: 'A.texblock',
          level: 0,
          width: 8,
          height: 8,
          compressType: 0,
          pixelFormat: 28,
          data: packedBuf,
          packed: true,
          composed: true,
          packKey: '8x8#A.texblock,B.texblock',
          origin: { width: 4, height: 4, compressType: 0, pixelFormat: 28, dataLength: originA.length, data: originA },
          subTexInfos: [],
        },
        'B.texblock': {
          id: 'B.texblock',
          level: 0,
          width: 8,
          height: 8,
          compressType: 0,
          pixelFormat: 28,
          data: packedBuf,
          packed: true,
          composed: true,
          packKey: '8x8#A.texblock,B.texblock',
          origin: { width: 4, height: 4, compressType: 0, pixelFormat: 28, dataLength: originB.length, data: originB },
          subTexInfos: [],
        },
      },
      textures: {
        'A.texblock': {
          code: 'A.texblock',
          level: 0,
          width: 8,
          height: 8,
          compressType: 0,
          pixelFormat: 28,
          packed: true,
          flipY: false,
          packKey: '8x8#A.texblock,B.texblock',
          data: packedBuf,
        },
        'B.texblock': {
          code: 'B.texblock',
          level: 0,
          width: 8,
          height: 8,
          compressType: 0,
          pixelFormat: 28,
          packed: true,
          flipY: false,
          packKey: '8x8#A.texblock,B.texblock',
          data: packedBuf,
        },
      },
      materials: {
        materials: [{ material: { id: 'M0', textureStates: [{ textureunitstate: { name: 'A.texblock' } }] } }],
      },
      pickInfo: {},
      bytesRead: 0,
      bytesTotal: 0,
    } as unknown as S3MBlockTile;

    const groupSet: S3MBlockGroupSet = {
      names: ['root'],
      tiles: [blockTile],
    };

    const tileset = new S3MTileset({
      configUrl: 'https://example.com/test/config',
      useWorker: false,
      buildTile: buildTileObjects as never,
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(new Uint8Array(4), { status: 200 })) as unknown as typeof fetch;
    (tileset as unknown as { _parseBlockGroups: () => Promise<S3MBlockGroupSet> })._parseBlockGroups = async () => groupSet;

    try {
      const url = 'https://example.com/test/0.s3mblock';
      await (tileset as unknown as { _load: (u: string) => Promise<void> })._load(url);

      // 1) 加载后 _groupCache 里的拼图已退回紧凑 origin，不再攥着大块 packedBuf
      const tp = blockTile.texturePackage!;
      expect(tp['A.texblock']!.packed).toBe(false);
      expect(tp['A.texblock']!.data).toBe(originA);
      expect(Object.keys(blockTile.textures ?? {}).length).toBe(0);

      // 2) node.tile 同样不滞留原始纹理/几何
      const node1 = tileset.nodes.get(url)!;
      expect(Object.keys(node1.tile.textures ?? {}).length).toBe(0);

      // 3) 模拟淘汰后再次从 _groupCache 重载：必须能重新建出带纹理的网格
      tileset.nodes.delete(url);
      tileset.textureCache.clear();
      await (tileset as unknown as { _load: (u: string) => Promise<void> })._load(url);
      const node2 = tileset.nodes.get(url)!;
      expect(node2).toBeDefined();
      expect(tileset.textureCache.size).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
      tileset.dispose();
    }
  });
});

describe('4. _heldCommits 淘汰与销毁清理', () => {
  test('瓦片在 _heldCommits 排队期间被淘汰时立即摘除，不再滞留死节点', async () => {
    const tileset = new S3MTileset({
      configUrl: 'https://example.com/test/config',
      useWorker: false,
      buildTile: buildTileObjects as never,
    });
    // 闸门常开：新加载的瓦片全部进 _heldCommits
    tileset.setCommitGate(() => true);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(new Uint8Array(4), { status: 200 })) as unknown as typeof fetch;
    (tileset as unknown as { _parseClassicTile: () => Promise<{ tile: ParsedTile }> })._parseClassicTile = async () => ({
      tile: packedAtlasTile(),
    });

    try {
      const url = 'https://example.com/test/held.s3mb';
      await (tileset as unknown as { _load: (u: string) => Promise<void> })._load(url);
      expect(tileset.heldCommits).toBe(1);

      const node = tileset.nodes.get(url)!;
      (tileset as unknown as { _budget: { evictTileNode(n: unknown): void } })._budget.evictTileNode(node);
      expect(tileset.heldCommits).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      tileset.dispose();
    }
  });

  test('dispose 清空 _heldCommits 与块/外部图集缓存', () => {
    const tileset = new S3MTileset({ configUrl: 'https://example.com/test/config', useWorker: false });
    (tileset as unknown as { _heldCommits: unknown[] })._heldCommits.push({ url: 'x' });
    tileset.externalAtlasCache.set('a', null);
    tileset.leafRequestCache.set('b', null);
    (tileset as unknown as { _groupCache: Map<string, unknown> })._groupCache.set('c', { names: [], tiles: [] });

    tileset.dispose();
    expect(tileset.heldCommits).toBe(0);
    expect(tileset.externalAtlasCache.size).toBe(0);
    expect(tileset.leafRequestCache.size).toBe(0);
    expect((tileset as unknown as { _groupCache: Map<string, unknown> })._groupCache.size).toBe(0);
  });
});

describe('5. AtlasPack DXT 块级直拼（零解压、显存 1/4~1/8、像素逐字节等价）', () => {
  /** 构造一张 8×8 DXT5（4 个 4×4 块，每块 16 字节，上下两行块颜色不同用于验证行序） */
  function makeDxt5_8x8(topRgb565: number, botRgb565: number): Uint8Array {
    const buf = new Uint8Array(4 * 16);
    const writeBlock = (blkIdx: number, rgb565: number) => {
      const off = blkIdx * 16;
      // alpha = 255（前 8 字节全 0xFF）
      buf[off] = 255;
      buf[off + 1] = 255;
      // color0 = color1 = rgb565，indices = 0 → 整块 4×4 都是该纯色
      buf[off + 8] = rgb565 & 0xff;
      buf[off + 9] = (rgb565 >> 8) & 0xff;
      buf[off + 10] = rgb565 & 0xff;
      buf[off + 11] = (rgb565 >> 8) & 0xff;
    };
    writeBlock(0, topRgb565);
    writeBlock(1, topRgb565);
    writeBlock(2, botRgb565);
    writeBlock(3, botRgb565);
    return buf;
  }

  test('纯 DXT5 拼图输出压缩块（体积 1/4），且解码后与 RGBA 逐像素一致', async () => {
    const { packAtlases } = await import('../../packages/s3m-three/src/core/AtlasPack');
    const { decodeTextureData } = await import('../../packages/s3m-three/src/core/TextureDecode');

    const dxtA = makeDxt5_8x8(0xf800, 0x07e0); // 块行0=红，块行1=绿
    const dxtB = makeDxt5_8x8(0x001f, 0xffe0); // 块行0=蓝，块行1=黄

    const packed = packAtlases({
      A: { width: 8, height: 8, compressType: 14, pixelFormat: 21, data: dxtA },
      B: { width: 8, height: 8, compressType: 14, pixelFormat: 21, data: dxtB },
    });
    expect(packed).not.toBeNull();
    expect(packed!.width).toBe(16);
    expect(packed!.height).toBe(8);
    // 保留压缩态：16×8 DXT5 = 8 个块 × 16 B = 128 B（RGBA 则是 512 B）
    expect(packed!.compressType).toBe(14);
    expect(packed!.pixelFormat).toBe(21);
    expect(packed!.data.byteLength).toBe(128);

    // 校验行序：用 flipY=true 解码后，顶部 4 行必须是红/蓝，底部 4 行必须是绿/黄
    const dec = await decodeTextureData(
      {
        code: 'packed',
        level: 0,
        width: packed!.width,
        height: packed!.height,
        compressType: packed!.compressType!,
        pixelFormat: packed!.pixelFormat!,
        flipY: true,
        data: packed!.data,
      },
      { compressed: false },
    );
    expect(dec.rgba).toBeDefined();
    const px = (x: number, y: number) => {
      const i = (y * 16 + x) * 4;
      return [dec.rgba![i], dec.rgba![i + 1], dec.rgba![i + 2]];
    };
    // A 在 x=0..7：顶部红、底部绿
    expect(px(0, 0)[0]).toBeGreaterThan(200);
    expect(px(0, 0)[1]).toBeLessThan(20);
    expect(px(0, 7)[1]).toBeGreaterThan(200);
    expect(px(0, 7)[0]).toBeLessThan(20);
    // B 在 x=8..15：顶部蓝、底部黄
    expect(px(8, 0)[2]).toBeGreaterThan(200);
    expect(px(8, 0)[0]).toBeLessThan(20);
    expect(px(8, 7)[0]).toBeGreaterThan(200);
    expect(px(8, 7)[1]).toBeGreaterThan(200);
  });

  test('混排（DXT5 + RGBA）自动回退 RGBA 拼图，不丢贴图', async () => {
    const { packAtlases } = await import('../../packages/s3m-three/src/core/AtlasPack');
    const packed = packAtlases({
      A: { width: 8, height: 8, compressType: 14, pixelFormat: 21, data: makeDxt5_8x8(0xf800, 0x07e0) },
      B: { width: 8, height: 8, compressType: 0, pixelFormat: 28, data: new Uint8Array(8 * 8 * 4).fill(128) },
    });
    expect(packed).not.toBeNull();
    expect(packed!.compressType ?? 0).toBe(0);
    expect(packed!.data.byteLength).toBe(16 * 8 * 4);
  });

  test('支持 S3TC 时，压缩拼图直接走 CompressedTexture 直传', async () => {
    const { createTexture, setCompressedTexturesSupported } = await import(
      '../../packages/s3m-three/src/render/TextureFactory'
    );
    setCompressedTexturesSupported(true);
    try {
      const { texture } = await createTexture({
        code: 'pack#test',
        level: 0,
        width: 16,
        height: 8,
        compressType: 14,
        pixelFormat: 21,
        packed: true,
        flipY: true,
        data: new Uint8Array(128),
      });
      expect(texture).toBeTruthy();
      expect((texture as THREE.CompressedTexture).isCompressedTexture).toBe(true);
    } finally {
      setCompressedTexturesSupported(false);
    }
  });
});

describe('6. maxGroupCache 可配置上限（不变式 ①：默认仍为 24）', () => {
  test('默认上限为 24；显式传 maxGroupCache: 2 时按 LRU 淘汰旧块', () => {
    const defTs = new S3MTileset({ configUrl: 'https://example.com/test/config', useWorker: false });
    expect((defTs as unknown as { _maxGroupCache: number })._maxGroupCache).toBe(24);
    defTs.dispose();

    const smallTs = new S3MTileset({
      configUrl: 'https://example.com/test/config',
      useWorker: false,
      maxGroupCache: 2,
    });
    const src = (smallTs as unknown as { _source: { rememberGroups(u: string, s: S3MBlockGroupSet): void } })._source;
    src.rememberGroups('u1', { names: [], tiles: [] });
    src.rememberGroups('u2', { names: [], tiles: [] });
    src.rememberGroups('u3', { names: [], tiles: [] });
    const cache = (smallTs as unknown as { _groupCache: Map<string, unknown> })._groupCache;
    expect(cache.size).toBe(2);
    expect(cache.has('u1')).toBe(false);
    expect(cache.has('u2')).toBe(true);
    expect(cache.has('u3')).toBe(true);
    smallTs.dispose();
  });
});
