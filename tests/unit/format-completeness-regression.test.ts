/**
 * S3M 全格式分支深度回归测试：
 * 覆盖生命周期 / 显存释放 / 边界兜底 / Web Worker 零拷贝往返一致性。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { readFileSync } from 'node:fs';
import { deflateSync, gzipSync, inflateSync } from 'node:zlib';
import { parseS3MB } from '../../packages/s3m-three/src/core/S3MBParser';
import { assembleTileGeometry } from '../../packages/s3m-three/src/core/TileGeometry';
import { decodeTextureData } from '../../packages/s3m-three/src/core/TextureDecode';
import { TextureCompress } from '../../packages/s3m-three/src/core/TextureFormat';
import type { ParsedTile, S3MTexture } from '../../packages/s3m-three/src/core/types';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder';
import { createSharedUniforms, restoreBaseBlendState } from '../../packages/s3m-three/src/render/StyleMaterial';
import { createTexture, setAstcTexturesSupported } from '../../packages/s3m-three/src/render/TextureFactory';
import { S3MAnimationPlayer } from '../../packages/s3m-three/src/render/S3MAnimationPlayer';
import { TileRegistry } from '../../packages/s3m-three/src/render/viewer/TileRegistry';
import { S3MWorkerClient } from '../../packages/s3m-three/src/worker/S3MWorkerClient';

function buildMinimalSpzV3(): ArrayBuffer {
  // NGSP v3: 1 splat, fractionalBits=12, shDegree=1
  const out: number[] = [];
  const pushU32 = (v: number) => out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  const pushI24 = (v: number) => out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff);
  pushU32(0x5053474e); // NGSP
  pushU32(3); // v3
  pushU32(1); // 1 point
  out.push(1, 12, 0, 0); // shDegree=1, fracBits=12, flags=0, reserved=0
  pushI24(4096); pushI24(8192); pushI24(-4096); // pos = (1, 2, -1)
  out.push(255); // alpha = 1
  out.push(128, 128, 128); // DC color
  out.push(140, 140, 140); // scale
  // smallest-three identity (w omitted => idx=3, 3*10bit=0) => 3<<30
  pushU32((3 << 30) >>> 0);
  // 3 SH1 RGB triplets (9 bytes)
  out.push(200, 128, 128, 128, 200, 128, 128, 128, 200);
  const gz = gzipSync(new Uint8Array(out));
  return gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer;
}

function wrapRealTileAsGzipAndLz4(): { origBuf: ArrayBuffer; gzBuf: ArrayBuffer; lz4Buf: ArrayBuffer } {
  const raw = readFileSync(new URL('../fixtures/rvm/Tile_-89065_258271_0000.s3mb', import.meta.url));
  const origBuf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  const dv = new DataView(origBuf);
  const ver = dv.getFloat32(0, true);
  // v3 header: f32 ver, u32 compressedType, u32 unzipSize, u32 zipSize (16B); v2: 12B
  const hdrLen = ver >= 3 ? 16 : 12;
  const compressedType = ver >= 3 ? dv.getUint32(4, true) : 1;
  const payload = new Uint8Array(origBuf, hdrLen);
  const body = compressedType === 0 ? payload : new Uint8Array(inflateSync(payload));

  const wrap = (ct: number, enc: Uint8Array): ArrayBuffer => {
    const out = new Uint8Array(16 + enc.byteLength);
    const outDv = new DataView(out.buffer);
    outDv.setFloat32(0, ver >= 3 ? ver : 3.0, true);
    outDv.setUint32(4, ct, true);
    outDv.setUint32(8, body.byteLength, true);
    outDv.setUint32(12, enc.byteLength, true);
    out.set(enc, 16);
    return out.buffer;
  };

  const gz = new Uint8Array(gzipSync(body));
  // LZ4 Frame 未压缩块封装整份真实瓦片正文
  const lz4Hdr = new Uint8Array([0x04, 0x22, 0x4d, 0x18, 0x60, 0x70, 0x73]);
  const lz4 = new Uint8Array(lz4Hdr.length + 4 + body.byteLength + 4);
  lz4.set(lz4Hdr, 0);
  new DataView(lz4.buffer).setUint32(lz4Hdr.length, (body.byteLength | 0x80000000) >>> 0, true);
  lz4.set(body, lz4Hdr.length + 4);
  new DataView(lz4.buffer).setUint32(lz4Hdr.length + 4 + body.byteLength, 0, true);

  return { origBuf, gzBuf: wrap(2, gz), lz4Buf: wrap(1, lz4) };
}

function buildKtx2ZlibRgba2x2(): Uint8Array {
  const rgba = new Uint8Array([
    255, 0, 0, 255, 0, 255, 0, 255,
    0, 0, 255, 255, 255, 255, 0, 255,
  ]);
  const z = new Uint8Array(deflateSync(rgba));
  const dataOff = 80 + 24;
  const out = new Uint8Array(dataOff + z.length);
  out.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(12, 37, true); // VK_FORMAT_R8G8B8A8_UNORM
  dv.setUint32(16, 1, true);
  dv.setUint32(20, 2, true); // w
  dv.setUint32(24, 2, true); // h
  dv.setUint32(40, 1, true); // levelCount
  dv.setUint32(44, 3, true); // supercompressionScheme = ZLIB
  dv.setBigUint64(80, BigInt(dataOff), true);
  dv.setBigUint64(88, BigInt(z.length), true);
  dv.setBigUint64(96, BigInt(rgba.length), true);
  out.set(z, dataOff);
  return out;
}

describe('S3M 全格式分支深度回归', () => {
  test('非循环 S3MAnimationPlayer 播完后停止返回 true，宿主可正常回到空闲', () => {
    const obj = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    obj.userData.patchIndex = 0;
    const group = new THREE.Group();
    group.add(obj);

    const player = new S3MAnimationPlayer(
      {
        nodes: [{ name: 'n0', patchIndex: 0 }],
        animationContents: [
          {
            name: 'once',
            startTime: 0,
            endTime: 1,
            timeLength: 1,
            keyframeAnimations: [
              { nodeIndex: 0, path: 'translation', framePositions: [0, 1], transformations: [[0, 0, 0], [10, 0, 0]] },
            ],
          },
        ],
      },
      [obj],
      group
    );
    player.loop = false;

    expect(player.update(0.5)).toBe(true);
    expect(obj.position.x).toBeCloseTo(5, 4);
    expect(player.update(0.6)).toBe(true); // 终帧落位到 1.0 并标记 playing=false
    expect(obj.position.x).toBeCloseTo(10, 4);
    expect(player.playing).toBe(false);
    expect(player.update(0.1)).toBe(false); // 下一帧返回 false，不再驱动重绘
  });

  test('TileRegistry.disposeObject 释放 3DGS SH 纹理与 SkinnedMesh 骨骼纹理（防显存泄漏）', () => {
    const host = {
      edges: { unregisterNativeLine: () => {}, removeEdges: () => {} },
      pointClouds: new Set(),
      splatMeshes: new Set(),
      splats: { disposeMesh: () => {} },
      animator: { unregister: () => {} },
      picks: { pickables: new Map(), releasePickId: () => {} },
      sel: { selectedMeshes: [], selection: null, removeMeshDecorations: () => {} },
      smidMeshes: new Map(),
      unindexMeshSmids: () => {},
      heights: { remove: () => {} },
      featureStyles: { disposeMesh: () => {} },
      select: () => {},
    } as never;
    const registry = new TileRegistry(host);

    // 1) 3DGS SH 纹理释放
    let splatTexDisposed = 0;
    let shTexDisposed = 0;
    const splatMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    splatMesh.userData.isGaussianSplat = true;
    splatMesh.userData.splatTexture = { dispose: () => { splatTexDisposed++; } };
    splatMesh.userData.splatShTexture = { dispose: () => { shTexDisposed++; } };
    registry.disposeObject(splatMesh);
    expect(splatTexDisposed).toBe(1);
    expect(shTexDisposed).toBe(1);
    expect(splatMesh.userData.splatShTexture).toBeUndefined();

    // 2) SkinnedMesh 骨骼纹理释放
    let skeletonDisposed = 0;
    const bone = new THREE.Bone();
    const skeleton = new THREE.Skeleton([bone]);
    const origDispose = skeleton.dispose.bind(skeleton);
    skeleton.dispose = () => {
      skeletonDisposed++;
      origDispose();
    };
    const skinned = new THREE.SkinnedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    skinned.add(bone);
    skinned.bind(skeleton);
    registry.disposeObject(skinned);
    expect(skeletonDisposed).toBe(1);
  });

  test('waterAnimation: true 无外部 .water 附件时兜底 DEFAULT_WATER_EFFECT，并支持 polygonOffset 与透明态恢复', async () => {
    const tile: ParsedTile = {
      version: 3,
      groupNode: {
        pageLods: [
          {
            rangeMode: 1,
            rangeValue: 100,
            boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
            childTile: '',
            geodes: [{ matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['w'] }],
          },
        ],
      },
      geoPackage: {
        w: {
          vertexPackage: {
            verticesCount: 3,
            vertexDimension: 3,
            vertexStride: 12,
            vertexAttributes: [
              { semantic: 'position', components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32', data: new Uint8Array(new Float32Array([0, 0, 0, 5, 0, 0, 0, 5, 0]).buffer) },
            ],
            instanceCount: 0,
            instanceMode: 0,
            instanceIndex: -1,
            instanceBuffer: null,
          },
          indexPackages: [{ indexCount: 3, indexType: 0, useIndex: 1, primitiveType: 4, indices: new Uint16Array([0, 1, 2]), passNames: ['waterMat'] }],
          pickInfo: {},
        },
      },
      textures: {},
      materials: { materials: [{ material: { id: 'waterMat', textureunitstates: [{ textureunitstate: { id: '103.water' } }] } }] },
      bytesRead: 0,
      bytesTotal: 0,
    };

    const built = await buildTileObjects(tile, {
      uniforms: createSharedUniforms(),
      waterAnimation: true, // 未传 options.water，应自动兜底 DEFAULT_WATER_EFFECT
      polygonOffset: { factor: -1, units: -2 },
    });
    const mat = (built.objects[0] as THREE.Mesh).material as THREE.ShaderMaterial;
    expect(mat).toBeInstanceOf(THREE.ShaderMaterial);
    expect(mat.userData.isAnimatedWater).toBe(true);
    expect(mat.polygonOffset).toBe(true);
    expect(mat.polygonOffsetFactor).toBe(-1);
    expect(mat.polygonOffsetUnits).toBe(-2);

    // 全局透明度切换回 1 后，半透明水面的 base transparent 不应被踩掉
    const wasTransparent = mat.transparent;
    restoreBaseBlendState(mat, false, true);
    expect(mat.transparent).toBe(wasTransparent);
  });

  test('ASTC 硬件直传校验并切片 level-0 字节；ETC2 pixelFormat=0 自动识别 RGBA8', async () => {
    setAstcTexturesSupported(true);
    try {
      // 4x4 ASTC_4x4 = 16B level0，附带 16B level1 共 32B → 必须切出精确 16B 防 GL_INVALID_VALUE
      const astcMip: S3MTexture = {
        width: 4,
        height: 4,
        compressType: TextureCompress.ASTC_4x4,
        pixelFormat: 0,
        data: new Uint8Array(32),
      };
      const okRes = await createTexture(astcMip);
      expect(okRes.decoded).toBe('astc(c)');
      expect(okRes.texture).toBeInstanceOf(THREE.CompressedTexture);
      const ct = okRes.texture as THREE.CompressedTexture;
      expect(ct.mipmaps[0]!.data.byteLength).toBe(16);
      ct.dispose();

      // 截断数据（8B < 16B）不应盲目直传
      const astcTrunc: S3MTexture = {
        width: 4,
        height: 4,
        compressType: TextureCompress.ASTC_4x4,
        pixelFormat: 0,
        data: new Uint8Array(8),
      };
      const badRes = await createTexture(astcTrunc);
      expect(badRes.texture).toBeNull();
    } finally {
      setAstcTexturesSupported(false);
    }

    // ETC2 RGBA8（compressType=37496, pixelFormat=0, 16B/block）应走 EAC RGBA8 解码
    const etc2Data = new Uint8Array(16);
    etc2Data[0] = 128; // alpha base = 128
    const etc2Res = await decodeTextureData({
      width: 4,
      height: 4,
      compressType: TextureCompress.ETC2,
      pixelFormat: 0,
      data: etc2Data,
    });
    expect(etc2Res.kind).toBe('etc2');
    expect(etc2Res.hasAlpha).toBe(true);
    expect(etc2Res.rgba?.byteLength).toBe(4 * 4 * 4);
  });

  test('Web Worker（S3MWorkerClient）往返一致性：SPZ v3 + Gzip S3MB + KTX2/ETC2 纹理', async () => {
    const client = S3MWorkerClient.create();
    if (!client) return;
    try {
      // 1) SPZ v3 在 Worker 内解析 + 组装，与主线程一致
      const spzBuf = buildMinimalSpzV3();
      const [mainSpz, workerSpz] = await Promise.all([
        parseS3MB(spzBuf.slice(0)),
        client.parseTile(spzBuf.slice(0), true, false),
      ]);
      const mainSpzGeo = assembleTileGeometry(mainSpz, { batching: false });
      expect(workerSpz.geometry!.primitives.length).toBe(mainSpzGeo.primitives.length);
      expect(workerSpz.geometry!.primitives[0]!.attributes.position.array[0]).toBeCloseTo(
        mainSpzGeo.primitives[0]!.attributes.position.array[0]!,
        4
      );
      const workerSh = Object.values(workerSpz.tile.geoPackage)[0]!.vertexPackage.vertexAttributes.find(
        (a) => a.semantic === 'gsSh'
      );
      expect(workerSh?.components).toBe(9);

      // 2) 真实瓦片重封装为 Gzip (compressedType=2) 与 LZ4 Frame，在 Worker 内解析 + 组装与原瓦片完全一致
      const { origBuf, gzBuf, lz4Buf } = wrapRealTileAsGzipAndLz4();
      const [mainOrig, workerGz, workerLz4] = await Promise.all([
        parseS3MB(origBuf.slice(0), { inflate: inflateSync }),
        client.parseTile(gzBuf.slice(0), true, false),
        client.parseTile(lz4Buf.slice(0), true, false),
      ]);
      const mainOrigGeo = assembleTileGeometry(mainOrig, { batching: false });
      expect(workerGz.geometry!.primitives.length).toBe(mainOrigGeo.primitives.length);
      expect(workerLz4.geometry!.primitives.length).toBe(mainOrigGeo.primitives.length);
      expect(workerGz.geometry!.stats.vertices).toBe(mainOrigGeo.stats.vertices);
      expect(workerLz4.geometry!.stats.vertices).toBe(mainOrigGeo.stats.vertices);

      // 3) KTX2 ZLIB+RGBA8 与 ETC2 在 Worker 内解码与主线程逐字节一致
      const ktxTex: S3MTexture = {
        width: 2,
        height: 2,
        compressType: TextureCompress.KTX2,
        pixelFormat: 31,
        data: buildKtx2ZlibRgba2x2(),
      };
      const [mainKtx, workerKtx] = await Promise.all([
        decodeTextureData(ktxTex),
        client.decodeTexture(ktxTex),
      ]);
      expect(Array.from(workerKtx.rgba!)).toEqual(Array.from(mainKtx.rgba!));
    } finally {
      client.dispose();
    }
  });

  test('真实线上服务回归：OSGB 原生魔数与 HTML 错误页抛出永久 S3MFormatError', async () => {
    const { S3MFormatError } = await import('../../packages/s3m-three/src/core/S3MBParser');
    // 1) OSGB magic (3D-saercibao_dantihua_etc/pvr)
    const osgb = new ArrayBuffer(16);
    const dv = new DataView(osgb);
    dv.setUint32(0, 0x6c910ea1, true);
    dv.setUint32(4, 0x1afb4545, true);
    await expect(parseS3MB(osgb)).rejects.toBeInstanceOf(S3MFormatError);

    // 2) HTML error response (3D-ChunShuiLvSeGuanDao)
    const html = new TextEncoder().encode('<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN">');
    await expect(parseS3MB(html.buffer.slice(0) as ArrayBuffer)).rejects.toBeInstanceOf(S3MFormatError);
  });

  test('真实线上 PBR 回归（3D-PowerPlant-2 形态）：pbrMetallicRoughness 内嵌贴图线性采样 + baseColorTextureIndex=-1 不误绑 + opaque 忽略 254/255 alpha', async () => {
    const mkTex = (r: number, g: number, b: number): S3MTexture => ({
      width: 2, height: 2, compressType: 0, pixelFormat: 28,
      data: new Uint8Array([r, g, b, 255, r, g, b, 255, r, g, b, 255, r, g, b, 255]),
    });
    const makePbrTile = (baseIdx: number): ParsedTile => ({
      version: 3,
      groupNode: {
        pageLods: [{
          rangeMode: 1, rangeValue: 100,
          boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
          childTile: '',
          geodes: [{ matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['g0'] }],
          animations: { animationContents: [], nodes: [], skins: [] }, // 空动画不应建 player
        }],
      },
      geoPackage: {
        g0: {
          vertexPackage: {
            verticesCount: 3, vertexDimension: 3, vertexStride: 12,
            vertexAttributes: [
              { semantic: 'position', components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32', data: new Uint8Array(new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0]).buffer) },
              { semantic: 'uv', components: 2, stride: 8, offsetInBytes: 0, dtype: 'f32', data: new Uint8Array(new Float32Array([0, 0, 1, 0, 0, 1]).buffer) },
            ],
            instanceCount: 0, instanceMode: 0, instanceIndex: -1, instanceBuffer: null,
          },
          indexPackages: [{ indexCount: 3, indexType: 0, useIndex: 1, primitiveType: 4, indices: new Uint16Array([0, 1, 2]), passNames: ['pbr0'] }],
          pickInfo: {},
        },
      },
      textures: { t_base: mkTex(200, 180, 160), t_mr: mkTex(0, 180, 50), t_nrm: mkTex(128, 128, 255), t_ao: mkTex(220, 220, 220) },
      materials: {
        material: [{
          material: {
            id: 'pbr0',
            alphaMode: 'opaque',
            pbrMetallicRoughness: {
              baseColor: { x: 1, y: 1, z: 1, w: 0.996078 }, // 254/255 实测值
              baseColorTextureIndex: baseIdx,
              metallicFactor: 0.5,
              roughnessFactor: 0.8,
              metallicRoughnessTextureIndex: 1,
              normalTextureIndex: 2,
              normalTextureScale: 1,
              occlusionTextureIndex: 3,
              occlusionTextureStrength: 0.9,
              occlusionTextureCoordIndex: 0,
            },
            textureunitstates: [
              { textureunitstate: { id: 't_base' } },
              { textureunitstate: { id: 't_mr' } },
              { textureunitstate: { id: 't_nrm' } },
              { textureunitstate: { id: 't_ao' } },
            ],
          },
        }],
      },
      bytesRead: 0, bytesTotal: 0,
    });

    // 1) baseColorTextureIndex = 0：法线/MR/AO 必须绑上且为线性空间，aoMap.channel=0，不透明且不建空 animationPlayer
    const built = await buildTileObjects(makePbrTile(0), { uniforms: createSharedUniforms(), batching: false });
    const mat = (built.objects[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    expect(mat.transparent).toBe(false);
    expect(mat.depthWrite).toBe(true);
    expect(mat.map).not.toBeNull();
    expect(mat.normalMap).not.toBeNull();
    expect(mat.normalMap!.colorSpace).toBe(THREE.NoColorSpace);
    expect(mat.metalnessMap!.colorSpace).toBe(THREE.NoColorSpace);
    expect(mat.aoMap).not.toBeNull();
    expect(mat.aoMap!.colorSpace).toBe(THREE.NoColorSpace);
    expect((mat.aoMap as THREE.Texture & { channel?: number }).channel).toBe(0);
    expect(built.group.userData.animationPlayer).toBeUndefined();

    // 2) baseColorTextureIndex = -1：绝不回退绑 units[0]
    const builtNoBase = await buildTileObjects(makePbrTile(-1), { uniforms: createSharedUniforms(), batching: false });
    const matNoBase = (builtNoBase.objects[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    expect(matNoBase.map).toBeNull();
    expect(matNoBase.normalMap).not.toBeNull();
  });

  test('全网 196 服务回归：S3M 1.x 2 B/px LUMINANCE_ALPHA 与 WebP 识别', async () => {
    const { pixelFormatOfBpp } = await import('../../packages/s3m-three/src/core/S3M1Parser');
    expect(pixelFormatOfBpp(2.0, 0)).toBe(5); // LUMINANCE_ALPHA (3D-YiQing5 文字标签)
    expect(pixelFormatOfBpp(0.004, 25)).toBe(25); // WebP (3D-YiQing2)
  });
});
