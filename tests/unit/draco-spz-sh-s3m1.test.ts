/**
 * 单元测试：
 *   1. Draco 三角网格 UV / 材质名绑定 / 有符号整型属性（INT8/INT16/INT32）
 *   2. 3DGS SPZ v1.1 smallest-three 四元数自动切换 + 高阶球谐（SH 1..3）评估与纹理打包
 *   3. 独立 .spz（Niantic NGSP v2/v3）容器解析与 parseS3MB 自动分流
 *   4. S3M 1.x 版本 1 布局属性块提取单位法线与顶点色
 */
import { describe, expect, test } from 'bun:test';
import { deflateSync, gzipSync } from 'node:zlib';
import * as THREE from 'three';
import { parseS3MB } from '../../packages/s3m-three/src/core/S3MBParser';
import { parseSPZ, isSPZBuffer } from '../../packages/s3m-three/src/core/SPZParser';
import { evaluateSHColor } from '../../packages/s3m-three/src/core/GaussianSplat';
import { buildSplatMesh } from '../../packages/s3m-three/src/render/SplatBuilder';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder';
import { assembleTileGeometry } from '../../packages/s3m-three/src/core/TileGeometry';
import { parseS3M1 } from '../../packages/s3m-three/src/core/S3M1Parser';
import type { VertexPackage } from '../../packages/s3m-three/src/core/types';

class Bin {
  private chunks: Uint8Array[] = [];
  private len = 0;
  get offset() { return this.len; }
  private push(b: Uint8Array) { this.chunks.push(b); this.len += b.byteLength; }
  u8(v: number) { this.push(new Uint8Array([v & 0xff])); }
  u16(v: number) { const b = new ArrayBuffer(2); new DataView(b).setUint16(0, v, true); this.push(new Uint8Array(b)); }
  u32(v: number) { const b = new ArrayBuffer(4); new DataView(b).setUint32(0, v >>> 0, true); this.push(new Uint8Array(b)); }
  i32(v: number) { const b = new ArrayBuffer(4); new DataView(b).setInt32(0, v | 0, true); this.push(new Uint8Array(b)); }
  f32(v: number) { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, v, true); this.push(new Uint8Array(b)); }
  f64(v: number) { const b = new ArrayBuffer(8); new DataView(b).setFloat64(0, v, true); this.push(new Uint8Array(b)); }
  bytes(b: Uint8Array) { this.push(b); }
  str(s: string) { const e = new TextEncoder().encode(s); this.u32(e.byteLength); this.push(e); }
  align4() { const m = this.len % 4; if (m !== 0) this.push(new Uint8Array(4 - m)); }
  toUint8Array(): Uint8Array {
    const out = new Uint8Array(this.len);
    let o = 0;
    for (const c of this.chunks) { out.set(c, o); o += c.byteLength; }
    return out;
  }
}

/** 编码一个带 UV0、法线和有符号整型自定义属性的真实 Draco 网格 */
async function buildTexturedDracoMeshS3MB(): Promise<ArrayBuffer> {
  const createEncoder = (await import('../../node_modules/draco3d/draco_encoder_nodejs.js')).default;
  const draco = await createEncoder();

  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);

  const mb = new draco.MeshBuilder();
  const mesh = new draco.Mesh();
  mb.AddFloatAttributeToMesh(mesh, draco.POSITION, 4, 3, positions);
  mb.AddFloatAttributeToMesh(mesh, draco.NORMAL, 4, 3, normals);
  mb.AddFloatAttributeToMesh(mesh, draco.TEX_COORD, 4, 2, uvs);
  mb.AddInt16Attribute(mesh, draco.GENERIC, 4, 1, new Int16Array([-10, 20, -30, 40]));
  mb.AddFacesToMesh(mesh, 2, indices);

  const enc = new draco.Encoder();
  const encBuf = new draco.DracoInt8Array();
  const nBytes = enc.EncodeMeshToDracoBuffer(mesh, encBuf);
  const dracoBytes = new Uint8Array(nBytes);
  for (let i = 0; i < nBytes; i++) dracoBytes[i] = encBuf.GetValue(i);

  // 回查各属性 unique_id
  const createDecoder = (await import('../../packages/s3m-three/src/vendor/draco_decoder.module.js')).default;
  const decMod = await createDecoder();
  const dec = new decMod.Decoder();
  const dm = new decMod.Mesh();
  dec.DecodeArrayToMesh(dracoBytes, dracoBytes.length, dm);
  let posUid = -1, nrmUid = -1, uvUid = -1, genUid = -1;
  for (let i = 0; i < dm.num_attributes(); i++) {
    const a = dec.GetAttribute(dm, i);
    const t = a.attribute_type();
    if (t === 0) posUid = a.unique_id();
    else if (t === 1) nrmUid = a.unique_id();
    else if (t === 3) uvUid = a.unique_id();
    else if (t === 4) genUid = a.unique_id();
  }
  decMod.destroy(dm);
  decMod.destroy(dec);
  draco.destroy(encBuf);
  draco.destroy(mesh);
  draco.destroy(mb);
  draco.destroy(enc);

  // 组装含 materialCount=1 ("dracoMat") + texCoordUniqueIds=[uvUid] + vertexAttrUniqueIds=[genUid] 的 Draco 骨架
  const dracoBody = new Bin();
  dracoBody.u32(32); // unknown
  dracoBody.i32(posUid);
  dracoBody.i32(nrmUid);
  dracoBody.i32(-1); // color
  dracoBody.i32(-1); // secondColor
  dracoBody.u32(1); // texCoordCount = 1
  dracoBody.i32(uvUid);
  dracoBody.u32(1); // vertexAttrCount = 1
  dracoBody.i32(genUid);
  dracoBody.u32(1); // materialCount = 1 (官方 ParseDraco.js 规范字段)
  dracoBody.str('dracoMat');
  dracoBody.align4();
  dracoBody.u32(dracoBytes.byteLength);
  dracoBody.bytes(dracoBytes);
  dracoBody.align4();
  dracoBody.str(JSON.stringify({ CustomSigned: 0 }));
  dracoBody.align4();
  const dbBytes = dracoBody.toUint8Array();

  const skEntry = new Bin();
  skEntry.str('DracoTextured');
  skEntry.align4();
  skEntry.u32(1); // VertexTagV3.DRACO
  skEntry.u32(dbBytes.byteLength);
  skEntry.bytes(dbBytes);
  for (let i = 0; i < 12; i++) skEntry.f64(i >= 3 ? 1 : 0); // OBB
  const skEntryBytes = skEntry.toUint8Array();

  const body = new Bin();
  body.u32(0); // options
  // groupNode
  const gn = new Bin();
  gn.u32(1); gn.f32(100); gn.u16(1);
  gn.f64(0); gn.f64(0); gn.f64(0); gn.f64(10);
  for (let i = 0; i < 12; i++) gn.f64(i >= 3 ? 1 : 0);
  gn.str(''); gn.u32(1);
  for (const v of [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) gn.f64(v);
  gn.u32(1); gn.str('DracoTextured');
  gn.str(''); gn.align4();
  const gnBytes = gn.toUint8Array();
  body.u32(gnBytes.byteLength); body.bytes(gnBytes);
  // skeletons
  const skSec = new Bin();
  skSec.u32(1);
  skSec.u32(skEntryBytes.byteLength);
  skSec.bytes(skEntryBytes);
  const skSecBytes = skSec.toUint8Array();
  body.u32(skSecBytes.byteLength); body.bytes(skSecBytes);
  // textures / materials / extensions
  body.u32(4); body.u32(0);
  body.str(JSON.stringify({ materials: [{ material: { id: 'dracoMat', diffuse: { r: 0.2, g: 0.8, b: 0.4, a: 1 } } }] }));
  body.str('');
  const raw = body.toUint8Array();

  const file = new Bin();
  file.f32(3.01); file.u32(0); file.u32(raw.byteLength); file.u32(raw.byteLength);
  file.bytes(raw);
  const out = file.toUint8Array();
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
}

/** 构造一份标准 Niantic SPZ v3（gzip 封装，NGSP 魔数，smallest-three 四元数 + SH degree 1） */
function buildSPZv3Buffer(): ArrayBuffer {
  const b = new Bin();
  // Header 16 bytes
  b.u32(0x5053474e); // "NGSP"
  b.u32(3); // version 3 (smallest-three 4B rotation)
  b.u32(2); // numPoints = 2
  b.u8(1); // shDegree = 1 (3 coeffs × 3 rgb = 9 bytes/point)
  b.u8(12); // fractionalBits = 12 (scale = 1/4096)
  b.u8(0); // flags
  b.u8(0); // reserved

  // Positions: 2 points × 3 × 24-bit signed LE fixed-point
  const writeI24 = (v: number) => {
    const q = Math.round(v * 4096);
    b.u8(q & 0xff); b.u8((q >> 8) & 0xff); b.u8((q >> 16) & 0xff);
  };
  writeI24(1.5); writeI24(-2.0); writeI24(3.25);
  writeI24(-0.5); writeI24(4.0); writeI24(0.0);

  // Alphas: 2 × u8 (255 → opaque, 128 → ~0.5)
  b.u8(255); b.u8(128);

  // Colors (DC): 2 × 3 × u8
  b.u8(255); b.u8(128); b.u8(0);
  b.u8(0); b.u8(255); b.u8(128);

  // Scales: 2 × 3 × u8, formula exp(byte/16 - 10)
  // byte = 160 → exp(0) = 1.0
  b.u8(160); b.u8(160); b.u8(160);
  b.u8(144); b.u8(144); b.u8(144); // exp(-1) ≈ 0.3679

  // Rotations (v3 smallest-three 4B/point): identity quat (0,0,0,1) -> largest=3 (w), rest=0
  const packIdentity = (3 << 30) >>> 0;
  b.u32(packIdentity);
  b.u32(packIdentity);

  // SH degree 1: 2 points × 9 bytes (0..255 mapped to [-1, 1], 128 = 0)
  // point 0: first SH coeff (y-axis) = +1.0 for R (255), 0 for G/B (128)
  b.bytes(new Uint8Array([255, 128, 128, 128, 128, 128, 128, 128, 128]));
  b.bytes(new Uint8Array([128, 128, 128, 128, 128, 128, 128, 128, 128]));

  const gz = new Uint8Array(gzipSync(b.toUint8Array()));
  return gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength);
}

/** 构造 S3M 1.x 版本 1 瓦片，属性块包含单位法线与 RGBA8 顶点色 */
function buildS3M1V1WithNormalAndColor(): ArrayBuffer {
  const xml = `<?xml version="1.0"?><S3M><PageLods><PagedLOD><RangeMode>Pixel_Size_OnScreen</RangeMode><RangeList>100</RangeList><BoundingSphere><x>0</x><y>0</y><z>0</z><radius>5</radius></BoundingSphere><GeoName>101</GeoName></PagedLOD></PageLods><materials><material><name>0</name><Diffuse><r>1</r><g>1</g><b>1</b><a>1</a></Diffuse></material></materials></S3M>`;
  const xmlBytes = new TextEncoder().encode(xml);

  const geo = new Bin();
  geo.u32(1); // meshCount
  geo.u32(101); geo.u32(7); geo.u32(772); geo.u32(3); geo.u32(0); // V = 3
  // vec3 positions (12B/v)
  for (const v of [0, 0, 0, 2, 0, 0, 0, 2, 0]) geo.f32(v);
  // 属性块 1：单位法线 [V=3, dim=3] + 3×vec3 = (0, 1, 0)（注意刻意不用 +Z 以区分默认重算的 +Z 法线！）
  geo.u32(3); geo.u32(3);
  for (let i = 0; i < 3; i++) { geo.f32(0); geo.f32(1); geo.f32(0); }
  // 属性块 2：RGBA8 顶点色 [V=3, dim=4]（stride=4B/v）= (255, 128, 64, 255)
  geo.u32(3); geo.u32(4);
  for (let i = 0; i < 3; i++) { geo.u8(255); geo.u8(128); geo.u8(64); geo.u8(255); }
  // 索引头 [pkgCount=1, indexCount=3, mark=0x00040100]
  geo.u32(1); geo.u32(3); geo.u32(0x00040100);
  geo.u16(0); geo.u16(1); geo.u16(2); geo.u16(0);
  geo.u32(1); geo.u32(0); // matId=0
  const geoBytes = geo.toUint8Array();

  const body = new Bin();
  body.u32(xmlBytes.byteLength);
  body.bytes(xmlBytes);
  body.align4();
  body.u32(geoBytes.byteLength);
  body.bytes(geoBytes);
  body.u32(4); body.u32(0); // small
  body.u32(4); body.u32(0); // tex count = 0

  const zipped = new Uint8Array(deflateSync(body.toUint8Array()));
  const file = new Uint8Array(4 + zipped.byteLength);
  file[0] = 0x73; file[1] = 0x33; file[2] = 0x6d; file[3] = 0x01; // "s3m\x01"
  file.set(zipped, 4);
  return file.buffer;
}

describe('Draco 三角网格 UV、材质绑定与有符号整型属性', () => {
  test('解出 UV、材质名 passNames 与 INT16 自定义属性', async () => {
    const buf = await buildTexturedDracoMeshS3MB();
    const tile = await parseS3MB(buf);
    expect(tile.bytesRead).toBe(tile.bytesTotal);

    const geo = tile.geoPackage['DracoTextured']!;
    expect(geo.indexPackages[0]!.passNames).toEqual(['dracoMat']);
    const uv = geo.vertexPackage.vertexAttributes.find((a) => a.semantic === 'uv');
    expect(uv).toBeDefined();
    expect(uv!.components).toBe(2);

    const custom = geo.vertexPackage.vertexAttributes.find((a) => a.semantic === 'CustomSigned');
    expect(custom).toBeDefined();
    const built = await buildTileObjects(tile, { batching: false });
    const mesh = built.objects[0] as THREE.Mesh;
    expect(mesh.geometry.getAttribute('uv')).toBeDefined();
    const mat = mesh.material as THREE.MeshStandardMaterial;
    expect(mat.color.g).toBeCloseTo(0.8, 2);
  });
});

describe('3DGS 进阶：独立 SPZ 容器、smallest-three 自动分流与高阶球谐（SH）', () => {
  test('parseSPZ 与 parseS3MB 自动分流解析 SPZ v3（position / scale / smallest-three rotation / SH1）', async () => {
    const buf = buildSPZv3Buffer();
    expect(isSPZBuffer(buf)).toBe(true);

    const tile = await parseS3MB(buf);
    const sk = Object.values(tile.geoPackage)[0]!;
    expect(sk.vertexPackage.verticesCount).toBe(2);
    expect(sk.vertexPackage.vertexAttributes.some((a) => a.semantic === 'gsScale')).toBe(true);
    expect(sk.vertexPackage.vertexAttributes.some((a) => a.semantic === 'gsRotation')).toBe(true);
    expect(sk.vertexPackage.vertexAttributes.some((a) => a.semantic === 'gsSh')).toBe(true);

    const asm = assembleTileGeometry(tile);
    const pos = asm.primitives[0]!.attributes.position.array;
    expect(pos[0]).toBeCloseTo(1.5, 3);
    expect(pos[1]).toBeCloseTo(-2.0, 3);
    expect(pos[2]).toBeCloseTo(3.25, 3);

    const built = await buildTileObjects(tile);
    expect(built.stats.splatCount).toBe(2);
    const splatMesh = built.objects[0] as THREE.Mesh;
    const mat = splatMesh.material as THREE.ShaderMaterial;
    expect(mat.defines?.USE_SPLAT_SH).toBeDefined();
  });

  test('SplatBuilder 针对 SPZ v1.1 smallest-three 四元数自动切换解码分支', () => {
    // 编码 90° 绕 X 轴的四元数 (x=sin45, y=0, z=0, w=cos45) 为 smallest-three 32-bit
    // decodeRotationSmallestThree 按 axis=3→0 读取低位：largest=3(w)，axis=2(z)在低10位、axis=1(y)在中10位、axis=0(x)在高10位(<<20)
    const packed = ((3 << 30) | (511 << 20) | (0 << 10) | 0) >>> 0;
    const rotBytes = new Uint8Array(4);
    new DataView(rotBytes.buffer).setUint32(0, packed, true);
    const scaleBytes = new Uint8Array([160, 160, 160, 0]);
    const pos = new Float32Array([0, 0, 0]);

    const vp: VertexPackage = {
      verticesCount: 1,
      vertexAttributes: [
        { semantic: 'position', data: new Uint8Array(pos.buffer), components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32' },
        { semantic: 'gsScale', data: scaleBytes, components: 4, stride: 4, offsetInBytes: 0, dtype: 'u8' },
        { semantic: 'gsRotation', data: rotBytes, components: 4, stride: 4, offsetInBytes: 0, dtype: 'u8' },
      ],
      attrLocation: { position: 0, gsScale: 1, gsRotation: 2 },
      instanceCount: 0,
      instanceMode: 0,
      instanceIndex: -1,
    };
    const prim = {
      skeletonName: 's',
      geoNames: ['s'],
      primitiveType: 1,
      passNames: [],
      matrix: null,
      vertexCount: 1,
      indexCount: 0,
      attributes: {
        position: { array: pos, components: 3, normalized: false },
        aColor: { array: new Float32Array([1, 1, 1, 1]), components: 4, normalized: false },
        aBatchId: { array: new Float32Array([-1]), components: 1, normalized: false },
      },
      index: null,
      bounds: { boxMin: [0, 0, 0] as [number, number, number], boxMax: [0, 0, 0] as [number, number, number], sphereCenter: [0, 0, 0] as [number, number, number], sphereRadius: 1 },
    };

    const res = buildSplatMesh(prim, vp, undefined, 1001, { isSPZCompress: true, spzVersion: 1.1 });
    expect(res).not.toBeNull();
    const qAttr = res!.mesh.geometry.getAttribute('iQuat') as THREE.BufferAttribute;
    // x ≈ √0.5, w ≈ √0.5
    expect(Math.abs(qAttr.getX(0))).toBeCloseTo(Math.SQRT1_2, 2);
    expect(Math.abs(qAttr.getW(0))).toBeCloseTo(Math.SQRT1_2, 2);
  });

  test('evaluateSHColor 正确评估 1 阶球谐视角相关颜色变化', () => {
    const dc: [number, number, number] = [0.5, 0.5, 0.5];
    const sh1 = new Float32Array([1, 0, 0, 0, 0, 0, 0, 0, 0]); // c0 = (1,0,0) 对应 -SH_C1 * y
    const cPosY = evaluateSHColor(dc, sh1, 1, 0, 1, 0);
    const cNegY = evaluateSHColor(dc, sh1, 1, 0, -1, 0);
    expect(cNegY[0]).toBeGreaterThan(cPosY[0]); // 沿 -Y 更红，沿 +Y 更暗
  });
});

describe('S3M 1.x 版本 1 布局属性块增强', () => {
  test('启发式提取版本 1 里的单位法线块与 RGBA8 顶点色块', async () => {
    const buf = buildS3M1V1WithNormalAndColor();
    const tile = await parseS3M1(buf);
    const vp = Object.values(tile.geoPackage)[0]!.vertexPackage;

    const nrm = vp.vertexAttributes.find((a) => a.semantic === 'normal');
    expect(nrm).toBeDefined();
    const nrmF32 = new Float32Array(nrm!.data.buffer, nrm!.data.byteOffset, 9);
    // 确认取到的是文件里的 (0, 1, 0) 而不是默认计算出的 (0, 0, 1)
    expect(nrmF32[1]).toBeCloseTo(1, 3);
    expect(nrmF32[2]).toBeCloseTo(0, 3);

    const col = vp.vertexAttributes.find((a) => a.semantic === 'color');
    expect(col).toBeDefined();
    expect(col!.data[0]).toBe(255);
    expect(col!.data[1]).toBe(128);
    expect(col!.data[2]).toBe(64);
  });
});
