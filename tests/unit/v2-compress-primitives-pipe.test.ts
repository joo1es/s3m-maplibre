/**
 * 单元测试：
 *   1. S3MB v2 旧式量化压缩骨架（VertexTag=2, version < 3: VERTEX / NORMAL / TEXCOORD / TEXCOORD_IS_W）
 *   2. 非三角形图元展开（TRIANGLE_STRIP=5, TRIANGLE_FAN=6, QUAD_STRIP=8, QUAD_LIST=9, POLYGON=10）
 *   3. 管线双矩阵实例化（instanceMode=29, InstancePipe）
 */
import { describe, expect, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import * as THREE from 'three';
import { parseS3MB } from '../../packages/s3m-three/src/core/S3MBParser';
import { assembleTileGeometry } from '../../packages/s3m-three/src/core/TileGeometry';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder';
import type { ParsedTile } from '../../packages/s3m-three/src/core/types';

/* ---------------------------------------------------------- 二进制写入辅助 */

class BinWriter {
  private chunks: Uint8Array[] = [];
  private len = 0;

  get offset(): number {
    return this.len;
  }

  private push(b: Uint8Array): void {
    this.chunks.push(b);
    this.len += b.byteLength;
  }

  u8(v: number): void {
    this.push(new Uint8Array([v & 0xff]));
  }

  u16(v: number): void {
    const b = new ArrayBuffer(2);
    new DataView(b).setUint16(0, v, true);
    this.push(new Uint8Array(b));
  }

  i16(v: number): void {
    const b = new ArrayBuffer(2);
    new DataView(b).setInt16(0, v, true);
    this.push(new Uint8Array(b));
  }

  u32(v: number): void {
    const b = new ArrayBuffer(4);
    new DataView(b).setUint32(0, v >>> 0, true);
    this.push(new Uint8Array(b));
  }

  f32(v: number): void {
    const b = new ArrayBuffer(4);
    new DataView(b).setFloat32(0, v, true);
    this.push(new Uint8Array(b));
  }

  f64(v: number): void {
    const b = new ArrayBuffer(8);
    new DataView(b).setFloat64(0, v, true);
    this.push(new Uint8Array(b));
  }

  bytes(b: Uint8Array): void {
    this.push(b);
  }

  str(s: string): void {
    const enc = new TextEncoder().encode(s);
    this.u32(enc.byteLength);
    this.push(enc);
  }

  align4(): void {
    const m = this.len % 4;
    if (m !== 0) this.push(new Uint8Array(4 - m));
  }

  toUint8Array(): Uint8Array {
    const out = new Uint8Array(this.len);
    let o = 0;
    for (const c of this.chunks) {
      out.set(c, o);
      o += c.byteLength;
    }
    return out;
  }
}

/** 八面体编码：单位向量 → 两个 int16（与 S3M / meshopt octDecode 互逆） */
function octEncodeI16(nx: number, ny: number, nz: number): [number, number] {
  const sum = Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1;
  let x = nx / sum;
  let y = ny / sum;
  if (nz < 0) {
    const ox = x;
    x = (1 - Math.abs(y)) * (ox >= 0 ? 1 : -1);
    y = (1 - Math.abs(ox)) * (y >= 0 ? 1 : -1);
  }
  return [Math.round(x * 32767), Math.round(y * 32767)];
}

/** 构造一份完整的 S3MB v2.0 压缩骨架缓冲（VertexTag = 2） */
function buildV2CompressedS3MB(opts: {
  compressFlags: number;
  withTexCoordZ?: boolean;
  uvDim?: number;
}): ArrayBuffer {
  const body = new BinWriter();
  body.u32(0); // fileOptions

  // 1) GroupNode
  const gn = new BinWriter();
  gn.u32(1); // 1 pageLod
  gn.f32(100); // rangeValue
  gn.u16(1); // rangeMode
  gn.f64(0); gn.f64(0); gn.f64(0); gn.f64(10); // sphere
  gn.str(''); // childTile
  gn.u32(1); // geodeCount
  const id = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const v of id) gn.f64(v);
  gn.u32(1);
  gn.str('skel_v2_comp');
  gn.align4();
  const gnBytes = gn.toUint8Array();
  body.u32(gnBytes.byteLength);
  body.bytes(gnBytes);

  // 2) Skeletons
  const sk = new BinWriter();
  sk.u32(1); // count
  sk.str('skel_v2_comp');
  sk.align4();
  sk.u32(2); // VertexTag.COMPRESSED
  sk.u32(opts.compressFlags);

  // 3 vertices: (10, 20, 30), (14, 20, 30), (10, 26, 30)
  const verts = [
    [10, 20, 30],
    [14, 20, 30],
    [10, 26, 30],
  ];
  if (opts.compressFlags & 1) {
    // parseCompressVertex
    sk.u32(3); // count
    sk.u16(3); // dim
    sk.u16(6); // stride
    const scale = 0.01;
    sk.f32(scale);
    sk.f32(10); sk.f32(20); sk.f32(30); sk.f32(0); // minVerticesValue xyzw
    for (const [x, y, z] of verts) {
      sk.i16(Math.round((x - 10) / scale));
      sk.i16(Math.round((y - 20) / scale));
      sk.i16(Math.round((z - 30) / scale));
    }
  } else {
    sk.u32(3); sk.u16(3); sk.u16(12);
    for (const [x, y, z] of verts) { sk.f32(x); sk.f32(y); sk.f32(z); }
  }

  // Normals: all (0, 0, 1)
  if (opts.compressFlags & 2) {
    sk.u32(3); // count
    sk.u16(3); // dim
    sk.u16(4); // stride
    const [ox, oy] = octEncodeI16(0, 0, 1);
    for (let i = 0; i < 3; i++) { sk.i16(ox); sk.i16(oy); }
  } else {
    sk.u32(0);
  }

  // VertexColor & SecondColor (none)
  sk.u32(0);
  sk.u32(0);

  // TexCoord
  const uvDim = opts.uvDim ?? 2;
  const uvs = [
    [0.25, 0.5, 256],
    [0.75, 0.5, 256],
    [0.25, 1.0, 256],
  ];
  if (opts.compressFlags & 16) {
    sk.u16(1); sk.u16(0); // count=1, pad
    sk.u8(opts.withTexCoordZ ? 1 : 0);
    sk.u8(0); sk.u8(0); sk.u8(0);
    sk.u32(3); // texCoordCount
    sk.u16(uvDim);
    sk.u16(uvDim * 2);
    const uvScale = 0.001;
    sk.f32(uvScale);
    sk.f32(0.25); sk.f32(0.5); sk.f32(0); sk.f32(0);
    for (const uv of uvs) {
      sk.i16(Math.round((uv[0]! - 0.25) / uvScale));
      sk.i16(Math.round((uv[1]! - 0.5) / uvScale));
      if (uvDim >= 3) sk.i16(Math.round(uv[2]! / uvScale));
    }
    sk.align4();
    if (opts.withTexCoordZ) {
      sk.f32(65536); sk.f32(65536); sk.f32(65536);
    }
  } else {
    sk.u16(1); sk.u16(0);
    sk.u32(3); sk.u16(uvDim); sk.u16(uvDim * 4);
    for (const uv of uvs) {
      sk.f32(uv[0]!); sk.f32(uv[1]!);
      if (uvDim >= 3) sk.f32(uv[2]!);
    }
  }

  // InstanceInfo (0)
  sk.u16(0); sk.u16(0);

  // IndexPackages (1 triangle)
  sk.u32(1);
  sk.u32(3); // indexCount
  sk.u8(0); // u16
  sk.u8(1); // useIndex
  sk.u8(4); // TRIANGLES
  sk.u8(0);
  sk.u16(0); sk.u16(1); sk.u16(2);
  sk.u16(0); // odd u16 pad
  sk.u32(1); sk.str('mat0');
  sk.align4();

  const skBytes = sk.toUint8Array();
  body.u32(skBytes.byteLength);
  body.bytes(skBytes);
  body.u32(0); // v2 extra secColor stream size = 0

  // 3) Textures (0)
  body.u32(4);
  body.u32(0);

  // 4) Materials
  const matJson = JSON.stringify({ material: [{ material: { id: 'mat0', diffuse: { r: 1, g: 1, b: 1, a: 1 } } }] });
  body.str(matJson);

  const raw = body.toUint8Array();
  const zipped = new Uint8Array(deflateSync(raw));

  const file = new BinWriter();
  file.f32(2.0);
  file.u32(raw.byteLength);
  file.u32(zipped.byteLength);
  file.bytes(zipped);
  const out = file.toUint8Array();
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
}

/** 构造一份包含 instanceMode = 29（管线双矩阵实例化）的 S3MB v3.0 缓冲 */
function buildPipeInstance29S3MB(): ArrayBuffer {
  const body = new BinWriter();
  body.u32(1); // fileOptions: has pickInfo

  // GroupNode
  const gn = new BinWriter();
  gn.u32(1);
  gn.f32(100); gn.u16(1);
  gn.f64(0); gn.f64(0); gn.f64(0); gn.f64(50);
  // v3 OBB
  for (let i = 0; i < 12; i++) gn.f64(i >= 3 ? 1 : 0);
  gn.str('');
  gn.u32(1);
  const id = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const v of id) gn.f64(v);
  gn.u32(1); gn.str('pipe_skel');
  gn.str(''); // animations
  gn.align4();
  const gnBytes = gn.toUint8Array();
  body.u32(gnBytes.byteLength);
  body.bytes(gnBytes);

  // Skeleton (v3 standard + instanceMode 29)
  const skEntry = new BinWriter();
  skEntry.str('pipe_skel');
  skEntry.align4();
  skEntry.u32(0); // VertexTagV3.STANDARD

  const vp = new BinWriter();
  // 4-vertex quad template: v0,v1 at uv.y=0 (start end), v2,v3 at uv.y=1 (finish end)
  vp.u32(4); vp.u16(3); vp.u16(12);
  const tplVerts = [
    [1, 0, 0],
    [-1, 0, 0],
    [1, 0, 0],
    [-1, 0, 0],
  ];
  for (const [x, y, z] of tplVerts) { vp.f32(x); vp.f32(y); vp.f32(z); }
  // normals
  vp.u32(4); vp.u16(3); vp.u16(12);
  for (let i = 0; i < 4; i++) { vp.f32(0); vp.f32(0); vp.f32(1); }
  // colors (none)
  vp.u32(0);
  // texcoords: uv0 with y=0 for start, y=1 for end
  vp.u16(1); vp.u16(0);
  vp.u32(4); vp.u16(2); vp.u16(8);
  vp.f32(0); vp.f32(0);
  vp.f32(1); vp.f32(0);
  vp.f32(0); vp.f32(1);
  vp.f32(1); vp.f32(1);

  // InstanceInfo: 2 pipe segments with dim = 29
  vp.u16(1); vp.u16(0);
  vp.u32(2); // instanceCount = 2
  vp.u16(29); // dim = 29
  vp.u16(29 * 4); // stride

  const writePipe = (
    tx0: number, ty0: number, tz0: number,
    tx1: number, ty1: number, tz1: number,
    u0: number, u1: number, radiusScale: number,
    rgba: [number, number, number, number],
    pickId: number
  ) => {
    // worldMatrix0 (3x4 row-major): identity rotation + translation (tx0, ty0, tz0)
    const m0 = [1, 0, 0, tx0, 0, 1, 0, ty0, 0, 0, 1, tz0];
    // worldMatrix1 (3x4 row-major): identity rotation + translation (tx1, ty1, tz1)
    const m1 = [1, 0, 0, tx1, 0, 1, 0, ty1, 0, 0, 1, tz1];
    for (const v of m0) vp.f32(v);
    for (const v of m1) vp.f32(v);
    vp.f32(u0); vp.f32(u1); vp.f32(radiusScale);
    // slot 27: secondary_colour (4 u8)
    vp.u8(rgba[0]); vp.u8(rgba[1]); vp.u8(rgba[2]); vp.u8(rgba[3]);
    // slot 28: uv9 pickId (r, g, b, a)
    vp.u8(pickId & 0xff); vp.u8((pickId >> 8) & 0xff); vp.u8((pickId >> 16) & 0xff); vp.u8(255);
  };

  // Segment 0: from x=0..10, radiusScale=2, red, smid=1001
  writePipe(0, 0, 0, 10, 0, 0, 0, 1, 2, [255, 0, 0, 255], 1001);
  // Segment 1: from y=20..30, radiusScale=3, blue, smid=1002
  writePipe(0, 20, 5, 0, 30, 5, 0, 2, 3, [0, 0, 255, 255], 1002);

  // v3 vertex attr extension + descript + tangent
  vp.u32(0); // ext count
  vp.str('');
  vp.align4();
  vp.u32(0); // tangent count

  const vpBytes = vp.toUint8Array();
  skEntry.u32(vpBytes.byteLength);
  skEntry.bytes(vpBytes);

  // IndexPackage: 2 triangles (0,1,2) (1,3,2)
  skEntry.u32(1);
  const ip = new BinWriter();
  ip.u32(6); ip.u8(0); ip.u8(1); ip.u8(4); ip.u8(0);
  for (const idx of [0, 1, 2, 1, 3, 2]) ip.u16(idx);
  ip.u32(1); ip.str('pipeMat');
  ip.align4();
  const ipBytes = ip.toUint8Array();
  skEntry.u32(ipBytes.byteLength);
  skEntry.bytes(ipBytes);

  // v3 OBB (96B)
  for (let i = 0; i < 12; i++) skEntry.f64(i >= 3 ? 10 : 0);

  const skEntryBytes = skEntry.toUint8Array();
  const skSec = new BinWriter();
  skSec.u32(1);
  skSec.u32(skEntryBytes.byteLength);
  skSec.bytes(skEntryBytes);
  const skSecBytes = skSec.toUint8Array();
  body.u32(skSecBytes.byteLength);
  body.bytes(skSecBytes);

  // Textures (0)
  body.u32(4); body.u32(0);
  // Materials
  body.str(JSON.stringify({ materials: [{ material: { id: 'pipeMat', diffuse: { r: 1, g: 1, b: 1, a: 1 } } }] }));

  // PickInfo (v3)
  body.u32(1); // flags
  const pk = new BinWriter();
  pk.u32(1); // 1 geo
  pk.str('pipe_skel');
  pk.u32(2); // 2 features
  pk.u32(1001); pk.u32(1); pk.u32(0); pk.u32(0);
  pk.u32(1002); pk.u32(1); pk.u32(1); pk.u32(0);
  const pkBytes = pk.toUint8Array();
  body.u32(pkBytes.byteLength);
  body.bytes(pkBytes);

  // Extensions
  body.str('');

  const raw = body.toUint8Array();
  const file = new BinWriter();
  file.f32(3.0);
  file.u32(0); // uncompressed
  file.u32(raw.byteLength);
  file.u32(raw.byteLength);
  file.bytes(raw);
  const out = file.toUint8Array();
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
}

/** 构造仅包含单骨架指定 primitiveType 的 ParsedTile */
function makePrimitiveTile(
  primitiveType: number,
  positions: number[],
  indices: number[] | null
): ParsedTile {
  const posF32 = new Float32Array(positions);
  const idxU16 = indices ? new Uint16Array(indices) : null;
  return {
    version: 3,
    compressedType: 0,
    options: 0,
    groupNode: {
      pageLods: [
        {
          rangeValue: 0,
          rangeMode: 1,
          boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
          childTile: '',
          geodes: [{ matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['g0'] }],
        },
      ],
    },
    geoPackage: {
      g0: {
        name: 'g0',
        vertexPackage: {
          verticesCount: positions.length / 3,
          vertexAttributes: [
            {
              semantic: 'position',
              data: new Uint8Array(posF32.buffer),
              components: 3,
              stride: 12,
              offsetInBytes: 0,
              dtype: 'f32',
            },
          ],
          attrLocation: { position: 0 },
          instanceCount: 0,
          instanceMode: 0,
          instanceIndex: -1,
        },
        indexPackages: [
          {
            indexCount: idxU16 ? idxU16.length : 0,
            indexType: 0,
            useIndex: idxU16 ? 1 : 0,
            primitiveType,
            indices: idxU16 ? new Uint8Array(idxU16.buffer) : null,
            passNames: ['m0'],
          },
        ],
      },
    },
    textures: {},
    materials: [{ id: 'm0', diffuse: { r: 1, g: 1, b: 1, a: 1 } }],
    pickInfo: null,
    bytesRead: 0,
    bytesTotal: 0,
  };
}

/* ---------------------------------------------------------- 测试 */

describe('S3MB v2 量化压缩骨架（VertexTag = 2）', () => {
  test('完整解码 VERTEX | NORMAL | TEXCOORD 及 bNeedTexCoordZ', async () => {
    const buf = buildV2CompressedS3MB({ compressFlags: 1 | 2 | 16, withTexCoordZ: true });
    const tile = await parseS3MB(buf);
    expect(tile.bytesRead).toBe(tile.bytesTotal);

    const geo = tile.geoPackage['skel_v2_comp']!;
    expect(geo).toBeDefined();
    const asm = assembleTileGeometry(tile);
    expect(asm.primitives.length).toBe(1);
    const prim = asm.primitives[0]!;

    // 位置还原精度
    const pos = prim.attributes.position.array;
    expect(pos[0]).toBeCloseTo(10, 3);
    expect(pos[1]).toBeCloseTo(20, 3);
    expect(pos[2]).toBeCloseTo(30, 3);
    expect(pos[3]).toBeCloseTo(14, 3);
    expect(pos[7]).toBeCloseTo(26, 3);

    // 法线还原为单位向量 (0, 0, 1)
    const nrm = prim.attributes.normal!.array;
    expect(nrm[0]).toBeCloseTo(0, 3);
    expect(nrm[1]).toBeCloseTo(0, 3);
    expect(nrm[2]).toBeCloseTo(1, 3);

    // UV 还原
    const uv = prim.attributes.uv!.array;
    expect(uv[0]).toBeCloseTo(0.25, 3);
    expect(uv[1]).toBeCloseTo(0.5, 3);
    expect(uv[2]).toBeCloseTo(0.75, 3);
    expect(uv[5]).toBeCloseTo(1.0, 3);

    // bNeedTexCoordZ → aTexCoordZ
    expect(prim.attributes.aTexCoordZ).toBeDefined();
    expect(prim.attributes.aTexCoordZ!.array[0]).toBeCloseTo(65536, 1);
  });

  test('TEXCOORD_IS_W (32) 从 3 分量 UV 提取第 3 分量到 aTexCoordZ', async () => {
    const buf = buildV2CompressedS3MB({ compressFlags: 1 | 32, uvDim: 3 });
    const tile = await parseS3MB(buf);
    expect(tile.geoPackage['skel_v2_comp']!.vertexPackage.textureCoordIsW).toBe(true);
    const asm = assembleTileGeometry(tile);
    const prim = asm.primitives[0]!;
    expect(prim.attributes.aTexCoordZ).toBeDefined();
    expect(prim.attributes.aTexCoordZ!.array[0]).toBeCloseTo(256, 1);
  });
});

describe('非三角形图元类型展开（5 / 6 / 8 / 9 / 10）', () => {
  test('TRIANGLE_STRIP (5) 正确翻转奇数三角形绕向并剔除退化三角形', async () => {
    // 4-vertex quad strip in XY plane: (0,0)-(1,0)-(0,1)-(1,1)
    // tri0 = (0,1,2) -> +Z, tri1 = (2,1,3) -> +Z (reversed from (1,2,3))
    const tile = makePrimitiveTile(
      5,
      [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0],
      [0, 1, 2, 3]
    );
    const asm = assembleTileGeometry(tile, { batching: false });
    expect(asm.primitives.length).toBe(1);
    const p = asm.primitives[0]!;
    expect(p.primitiveType).toBe(4);
    expect(Array.from(p.index!)).toEqual([0, 1, 2, 2, 1, 3]);
    // 确认所有计算法线都朝 +Z（绕向一致）
    const nrm = p.attributes.normal!.array;
    for (let i = 0; i < 4; i++) expect(nrm[i * 3 + 2]).toBeGreaterThan(0.99);

    const built = await buildTileObjects(tile, { batching: false });
    expect(built.stats.meshes).toBe(1);
    expect(built.objects[0]).toBeInstanceOf(THREE.Mesh);
  });

  test('TRIANGLE_FAN (6) 支持无索引展开', () => {
    const tile = makePrimitiveTile(
      6,
      [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0],
      null
    );
    const asm = assembleTileGeometry(tile, { batching: false });
    const p = asm.primitives[0]!;
    expect(p.primitiveType).toBe(4);
    expect(Array.from(p.index!)).toEqual([0, 1, 2, 0, 2, 3]);
  });

  test('QUAD_LIST (9) / QUAD_STRIP (8) / POLYGON (10) 展开为 TRIANGLES', () => {
    const pts = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
    const qList = assembleTileGeometry(makePrimitiveTile(9, pts, [0, 1, 2, 3]), { batching: false });
    expect(qList.primitives[0]!.primitiveType).toBe(4);
    expect(Array.from(qList.primitives[0]!.index!)).toEqual([0, 1, 2, 0, 2, 3]);

    const qStrip = assembleTileGeometry(makePrimitiveTile(8, pts, [0, 1, 3, 2]), { batching: false });
    expect(qStrip.primitives[0]!.primitiveType).toBe(4);
    expect(qStrip.primitives[0]!.index!.length).toBe(6);

    const poly = assembleTileGeometry(makePrimitiveTile(10, [...pts, -1, 0.5, 0], [0, 1, 2, 3, 4]), { batching: false });
    expect(poly.primitives[0]!.primitiveType).toBe(4);
    expect(Array.from(poly.primitives[0]!.index!)).toEqual([0, 1, 2, 0, 2, 3, 0, 3, 4]);
  });
});

describe('管线双矩阵实例化（instanceMode = 29 / InstancePipe）', () => {
  test('解析、展开双矩阵与半径缩放、保留逐实例颜色与单体 batchId', async () => {
    const buf = buildPipeInstance29S3MB();
    const tile = await parseS3MB(buf);
    expect(tile.bytesRead).toBe(tile.bytesTotal);

    const geo = tile.geoPackage['pipe_skel']!;
    expect(geo.vertexPackage.instanceMode).toBe(29);
    expect(geo.vertexPackage.instanceCount).toBe(2);

    const asm = assembleTileGeometry(tile);
    expect(asm.primitives.length).toBe(1);
    const prim = asm.primitives[0]!;
    // 2 segments × 4 template vertices = 8 vertices, 2 × 6 indices = 12 indices
    expect(prim.vertexCount).toBe(8);
    expect(prim.index!.length).toBe(12);

    // 段 0: x 放大 2 倍，起点 tx=0，终点 tx=10
    const pos = prim.attributes.position.array;
    expect(pos[0]).toBeCloseTo(2, 4); // v0: x=1*2 + 0
    expect(pos[3]).toBeCloseTo(-2, 4); // v1: x=-1*2 + 0
    expect(pos[6]).toBeCloseTo(12, 4); // v2: x=1*2 + 10
    expect(pos[9]).toBeCloseTo(8, 4); // v3: x=-1*2 + 10

    // 段 1: x 放大 3 倍，起点 (0,20,5)，终点 (0,30,5)
    expect(pos[12]).toBeCloseTo(3, 4);
    expect(pos[13]).toBeCloseTo(20, 4);
    expect(pos[14]).toBeCloseTo(5, 4);
    expect(pos[19]).toBeCloseTo(30, 4);

    // 逐实例颜色：段 0 红，段 1 蓝
    const col = prim.attributes.aColor.array;
    expect(col[0]).toBeCloseTo(1, 2);
    expect(col[2]).toBeCloseTo(0, 2);
    expect(col[16]).toBeCloseTo(0, 2);
    expect(col[18]).toBeCloseTo(1, 2);

    // 逐实例 batchId 绑定到单体（0 和 1）
    const bid = prim.attributes.aBatchId.array;
    expect(bid[0]).toBe(0);
    expect(bid[4]).toBe(1);

    // buildTileObjects 产出正常 Mesh 且包围盒覆盖到 y=30
    const built = await buildTileObjects(tile);
    expect(built.stats.meshes).toBe(1);
    const mesh = built.objects[0] as THREE.Mesh;
    expect(mesh).toBeInstanceOf(THREE.Mesh);
    expect(mesh.geometry.boundingBox!.max.y).toBeCloseTo(30, 3);
  });
});
