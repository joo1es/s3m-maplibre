import { describe, expect, it } from 'bun:test';
import { assembleTileGeometry } from '../../packages/s3m-three/src/core/TileGeometry.js';
import { decodeTextureData } from '../../packages/s3m-three/src/core/TextureDecode.js';
import { packAtlases } from '../../packages/s3m-three/src/core/AtlasPack.js';
import { resolveTextureKind } from '../../packages/s3m-three/src/core/TextureFormat.js';
import { texMipLevel } from '../../packages/s3m-three/src/core/TexCoordZ.js';
import { bakeMercatorOffsets } from '../../packages/s3m-three/src/core/BakeMercator.js';
import { BinaryReader } from '../../packages/s3m-three/src/core/BinaryReader.js';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder.js';

describe('Parser, Geometry & Texture implicit invariants (Batch 3)', () => {
  it('INV-B1: deinterleave slow path must not throw RangeError when actualStride < itemBytes', () => {
    const posBuf = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
    const weirdNorm = new Uint8Array(24);
    const tile: any = {
      version: 3, compressedType: 0, options: 0,
      groupNode: {
        pageLods: [{
          rangeValue: 100, rangeMode: 1, childTile: '',
          boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
          geodes: [{ matrix: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1], skeletonNames: ['s0'] }],
        }],
      },
      geoPackage: {
        s0: {
          vertexPackage: {
            verticesCount: 3,
            vertexAttributes: [
              { semantic: 'position', components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32', data: posBuf },
              { semantic: 'normal', components: 3, stride: 8, offsetInBytes: 0, dtype: 'f32', data: weirdNorm },
            ],
            instanceCount: 0, instanceBuffer: null,
          },
          indexPackages: [{
            indexCount: 3, indexType: 0, primitiveType: 4, passNames: ['m0'],
            indices: new Uint8Array(new Uint16Array([0, 1, 2]).buffer),
          }],
        },
      },
      textures: {}, materials: { materials: [] },
    };

    expect(() => assembleTileGeometry(tile)).not.toThrow();
  });

  it('INV-B5: mergeCandidates with mixed 3-comp and 4-comp positions (identity matrix) does not scramble vertices', () => {
    const pos3 = new Uint8Array(new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]).buffer);
    const pos4 = new Uint8Array(new Float32Array([10, 20, 30, 999, 40, 50, 60, 888, 70, 80, 90, 777]).buffer);
    const idMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const tile: any = {
      version: 3, compressedType: 0, options: 0,
      groupNode: {
        pageLods: [{
          rangeValue: 100, rangeMode: 1, childTile: '',
          boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 100 },
          geodes: [{ matrix: idMat, skeletonNames: ['g0', 'g1'] }],
        }],
      },
      geoPackage: {
        g0: {
          vertexPackage: {
            verticesCount: 3,
            vertexAttributes: [{ semantic: 'position', components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32', data: pos3 }],
            instanceCount: 0, instanceBuffer: null,
          },
          indexPackages: [{
            indexCount: 3, indexType: 0, primitiveType: 4, passNames: ['m0'],
            indices: new Uint8Array(new Uint16Array([0, 1, 2]).buffer),
          }],
        },
        g1: {
          vertexPackage: {
            verticesCount: 3,
            vertexAttributes: [{ semantic: 'position', components: 4, stride: 16, offsetInBytes: 0, dtype: 'f32', data: pos4 }],
            instanceCount: 0, instanceBuffer: null,
          },
          indexPackages: [{
            indexCount: 3, indexType: 0, primitiveType: 4, passNames: ['m0'],
            indices: new Uint8Array(new Uint16Array([0, 1, 2]).buffer),
          }],
        },
      },
      textures: {}, materials: { materials: [] },
    };

    const asm = assembleTileGeometry(tile);
    expect(asm.primitives.length).toBe(1);
    const arr = Array.from(asm.primitives[0]!.attributes.position.array);
    expect(arr.slice(9, 18)).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90]);
  });

  it('INV-B6: colorData decodes f32 vertexColor properly instead of reading raw bytes', () => {
    const pos3 = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
    const colF32 = new Uint8Array(new Float32Array([
      0.5, 0.25, 0.75, 1.0,
      0.5, 0.25, 0.75, 1.0,
      0.5, 0.25, 0.75, 1.0,
    ]).buffer);
    const tile: any = {
      version: 3, compressedType: 0, options: 0,
      groupNode: {
        pageLods: [{
          rangeValue: 100, rangeMode: 1, childTile: '',
          boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
          geodes: [{ matrix: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1], skeletonNames: ['g0'] }],
        }],
      },
      geoPackage: {
        g0: {
          vertexPackage: {
            verticesCount: 3,
            vertexAttributes: [
              { semantic: 'position', components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32', data: pos3 },
              { semantic: 'color', components: 4, stride: 16, offsetInBytes: 0, dtype: 'f32', data: colF32 },
            ],
            instanceCount: 0, instanceBuffer: null,
          },
          indexPackages: [{
            indexCount: 3, indexType: 0, primitiveType: 4, passNames: ['m0'],
            indices: new Uint8Array(new Uint16Array([0, 1, 2]).buffer),
          }],
        },
      },
      textures: {}, materials: { materials: [] },
    };

    const asm = assembleTileGeometry(tile);
    const c = asm.primitives[0]!.attributes.aColor!.array;
    expect(c[0]).toBeCloseTo(0.5, 5);
    expect(c[1]).toBeCloseTo(0.25, 5);
    expect(c[2]).toBeCloseTo(0.75, 5);
    expect(c[3]).toBeCloseTo(1.0, 5);
  });

  it('INV-B10: packAtlases preserves DXT1 format when compressType=0 and pixelFormat=17', () => {
    const t1 = { width: 4, height: 4, compressType: 0, pixelFormat: 17, data: new Uint8Array(8) };
    const t2 = { width: 4, height: 4, compressType: 0, pixelFormat: 17, data: new Uint8Array(8) };
    const packed = packAtlases({ a: t1, b: t2 });
    expect(packed).not.toBeNull();
    expect(resolveTextureKind(packed!.compressType, packed!.pixelFormat)).toBe('dxt1');
  });

  it('INV-B11: halveRgba / decodeTextureData preserves white pixels on W x 1 thin textures', async () => {
    const white4x1 = new Uint8Array(4 * 1 * 4).fill(255);
    const decoded = await decodeTextureData(
      { code: 'thin', level: 0, width: 4, height: 1, compressType: 0, pixelFormat: 28, data: white4x1 },
      { maxSize: 2 }
    );
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(1);
    expect(Array.from(decoded.rgba!)).toEqual([255, 255, 255, 255, 255, 255, 255, 255]);
  });

  it('INV-B13: texMipLevel never returns negative, bakeMercatorOffsets rejects stride < 3, align4 handles rel > offset', () => {
    expect(texMipLevel(0.1, 0, 0, 0.1, 2, 1)).toBeGreaterThanOrEqual(0);
    expect(() =>
      bakeMercatorOffsets(new Float32Array(9), 3, { lon: 116, lat: 39, height: 0 }, { x: 0, y: 0, z: 0 }, -1)
    ).toThrow();
    const r = new BinaryReader(new ArrayBuffer(16));
    r.offset = 1;
    r.align4(2);
    expect(r.offset).toBe(2);
  });

  it('INV-B3: Worker assembled path bakeMercator matches main-thread assembleTileGeometry for 4-comp & non-identity matrix', async () => {
    const pos4 = new Uint8Array(new Float32Array([0, 0, 0, 1, 100, 0, 0, 1, 0, 100, 0, 1]).buffer);
    const transMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 500, 200, 0, 1];
    const tile: any = {
      version: 3, compressedType: 0, options: 0,
      groupNode: {
        pageLods: [{
          rangeValue: 100, rangeMode: 1, childTile: '',
          boundingSphere: { center: { x: 500, y: 200, z: 0 }, radius: 100 },
          geodes: [{ matrix: transMat, skeletonNames: ['g0'] }],
        }],
      },
      geoPackage: {
        g0: {
          vertexPackage: {
            verticesCount: 3,
            vertexAttributes: [{ semantic: 'position', components: 4, stride: 16, offsetInBytes: 0, dtype: 'f32', data: pos4 }],
            instanceCount: 0, instanceBuffer: null,
          },
          indexPackages: [{
            indexCount: 3, indexType: 0, primitiveType: 4, passNames: ['m0'],
            indices: new Uint8Array(new Uint16Array([0, 1, 2]).buffer),
          }],
        },
      },
      textures: {}, materials: { materials: [] },
    };
    const tileAnchor = { lon: 116.4, lat: 39.9, height: 0 };
    const tileCenter = { x: 500, y: 200, z: 0 };
    const mainAsm = assembleTileGeometry(tile, { bakeMercator: true, tileAnchor, tileCenter });
    const workerAsm = assembleTileGeometry(tile);
    const res = await buildTileObjects(tile, { assembled: workerAsm, bakeMercator: true, tileAnchor, tileCenter });
    const mesh = res.group.children[0] as any;
    const workerBaked = mesh.geometry.getAttribute('aMercatorOffset').array as Float32Array;
    const mainBaked = mainAsm.primitives[0]!.attributes.aMercatorOffset!.array as Float32Array;
    for (let i = 0; i < mainBaked.length; i++) {
      expect(workerBaked[i]).toBeCloseTo(mainBaked[i]!, 5);
    }
  });
});
