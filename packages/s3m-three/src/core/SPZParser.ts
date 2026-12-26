/**
 * Niantic SPZ（Spatial Splat Zip，.spz）3D 高斯泼溅独立容器解析器
 *
 * 规范依据：nianticlabs/spz（v1 / v2 / v3）：
 *   外层通常为 gzip 压缩（也兼容已解压的裸 NGSP 流）。
 *   解压后 16 字节头：
 *     u32 magic = 0x5053474e ("NGSP")
 *     u32 version (1 | 2 | 3)
 *     u32 numPoints
 *     u8  shDegree (0..3)
 *     u8  fractionalBits (v2+ 24-bit 定点小数位，典型 12)
 *     u8  flags
 *     u8  reserved
 *   紧随 6 个紧凑属性段：
 *     positions → alphas → colors(DC) → scales → rotations → sh
 *
 * 输出标准 `ParsedTile`（带 `gsScale` / `gsRotation` / 可选 `gsSh`），
 * 下游 `assembleTileGeometry` / `SplatBuilder` / `S3MViewer` 零改动直接渲染。
 */
import { defaultGunzip, isGzipBytes } from './Decompress.js';
import { decodeRotation, decodeRotationSmallestThree, decodeScale, shCoeffCountForDegree } from './GaussianSplat.js';
import type { GeoPackageEntry, IndexPackage, ParsedTile, VertexAttribute, VertexPackage } from './types.js';

const SPZ_MAGIC = 0x5053474e; // "NGSP" little-endian
const MAX_SPZ_POINTS = 16_000_000;
const SH_C0 = 0.28209479177387814;

/** 判断 ArrayBuffer 是否为 SPZ 文件（裸 NGSP 或 gzip 头部） */
export function isSPZBuffer(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 16) return false;
  const u8 = new Uint8Array(buffer, 0, Math.min(16, buffer.byteLength));
  const dv = new DataView(buffer, 0, 4);
  if (dv.getUint32(0, true) === SPZ_MAGIC) return true;
  // gzip 封装：仅用于区分 SPZ 与 S3MB（S3MB 开头是 float32 1.0/2.0/3.0，不可能是 1f 8b）
  return isGzipBytes(u8);
}

function halfToFloat(h: number): number {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  if (e === 31) return f ? NaN : (s ? -Infinity : Infinity);
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

/**
 * 解析 .spz 缓冲区为标准 ParsedTile。
 * 若外层为 gzip 则先自动解压，并校验 "NGSP" 魔数。
 */
export async function parseSPZ(arrayBuffer: ArrayBuffer): Promise<ParsedTile> {
  const input = new Uint8Array(arrayBuffer);
  const raw = isGzipBytes(input) ? await defaultGunzip(input) : input;

  if (raw.byteLength < 16) {
    throw new Error('[s3m] SPZ 文件头截断（不足 16 字节）');
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== SPZ_MAGIC) {
    throw new Error(`[s3m] 非合法 SPZ 文件：magic=0x${magic.toString(16)}`);
  }

  const version = dv.getUint32(4, true);
  if (version < 1 || version > 3) {
    throw new Error(`[s3m] 不支持的 SPZ 版本：${version}`);
  }
  const numPoints = dv.getUint32(8, true);
  if (numPoints > MAX_SPZ_POINTS) {
    throw new Error(`[s3m] SPZ 点数异常：${numPoints}`);
  }
  const shDegree = raw[12]!;
  const fractionalBits = raw[13]!;
  const flags = raw[14]!;

  let off = 16;

  // 1) Positions
  const positions = new Float32Array(numPoints * 3);
  if (version === 1) {
    const need = numPoints * 3 * 2;
    if (off + need > raw.byteLength) throw new Error('[s3m] SPZ v1 position 段截断');
    for (let i = 0; i < numPoints * 3; i++) {
      positions[i] = halfToFloat(dv.getUint16(off, true));
      off += 2;
    }
  } else {
    const need = numPoints * 3 * 3;
    if (off + need > raw.byteLength) throw new Error('[s3m] SPZ position 段截断');
    const scale = 1 / (1 << fractionalBits);
    for (let i = 0; i < numPoints * 3; i++) {
      let q = raw[off]! | (raw[off + 1]! << 8) | (raw[off + 2]! << 16);
      if (q & 0x800000) q |= ~0xffffff; // 24-bit 符号扩展
      positions[i] = q * scale;
      off += 3;
    }
  }

  // 2) Alphas (numPoints × u8)
  if (off + numPoints > raw.byteLength) throw new Error('[s3m] SPZ alpha 段截断');
  const alphas = raw.subarray(off, off + numPoints);
  off += numPoints;

  // 3) Colors DC (numPoints × 3 × u8)
  if (off + numPoints * 3 > raw.byteLength) throw new Error('[s3m] SPZ color 段截断');
  const rawColors = raw.subarray(off, off + numPoints * 3);
  off += numPoints * 3;

  // SPZ DC 颜色归一化：color_u8 存储按 SPZ 规范缩放后的 RGB（与 0.5 + SH_C0 * dc 对应）
  const colors = new Uint8Array(numPoints * 4);
  for (let i = 0; i < numPoints; i++) {
    colors[i * 4] = rawColors[i * 3]!;
    colors[i * 4 + 1] = rawColors[i * 3 + 1]!;
    colors[i * 4 + 2] = rawColors[i * 3 + 2]!;
    colors[i * 4 + 3] = alphas[i]!;
  }
  void SH_C0;

  // 4) Scales (numPoints × 3 × u8) → 统一解码成 f32 (3N)
  if (off + numPoints * 3 > raw.byteLength) throw new Error('[s3m] SPZ scale 段截断');
  const scalesF32 = decodeScale(raw, 3, off, numPoints);
  off += numPoints * 3;

  // 5) Rotations (v1/v2: 3B xyz; v3: 4B smallest-three) → 统一解码成 f32 (4N)
  const rotStride = version >= 3 ? 4 : 3;
  if (off + numPoints * rotStride > raw.byteLength) throw new Error('[s3m] SPZ rotation 段截断');
  const quatsF32 =
    version >= 3
      ? decodeRotationSmallestThree(raw, 4, off, numPoints)
      : decodeRotation(raw, 3, off, numPoints);
  off += numPoints * rotStride;

  // 6) Spherical Harmonics (shDegree 1..3)
  const shDim = shCoeffCountForDegree(shDegree);
  let shF32: Float32Array | null = null;
  if (shDim > 0) {
    const shFloats = shDim * 3;
    const need = numPoints * shFloats;
    if (off + need <= raw.byteLength) {
      shF32 = new Float32Array(need);
      for (let i = 0; i < need; i++) {
        // SPZ SH 量化：u8 ∈ [0,255] → [-1, 1]（128 对应 0）
        shF32[i] = (raw[off + i]! - 128) / 128;
      }
      off += need;
    }
  }

  // 计算包围球
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < numPoints; i++) {
    const x = positions[i * 3]!, y = positions[i * 3 + 1]!, z = positions[i * 3 + 2]!;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = numPoints > 0 ? (minX + maxX) * 0.5 : 0;
  const cy = numPoints > 0 ? (minY + maxY) * 0.5 : 0;
  const cz = numPoints > 0 ? (minZ + maxZ) * 0.5 : 0;
  const radius = numPoints > 0 ? Math.hypot(maxX - cx, maxY - cy, maxZ - cz) || 1 : 1;

  const vertexAttributes: VertexAttribute[] = [
    { semantic: 'position', data: new Uint8Array(positions.buffer), components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32' },
    { semantic: 'color', data: colors, components: 4, stride: 4, offsetInBytes: 0, dtype: 'u8' },
    { semantic: 'gsScale', data: new Uint8Array(scalesF32.buffer), components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32' },
    { semantic: 'gsRotation', data: new Uint8Array(quatsF32.buffer), components: 4, stride: 16, offsetInBytes: 0, dtype: 'f32' },
  ];
  const attrLocation: Record<string, number> = { position: 0, color: 1, gsScale: 2, gsRotation: 3 };
  if (shF32) {
    attrLocation.gsSh = vertexAttributes.length;
    vertexAttributes.push({
      semantic: 'gsSh',
      data: new Uint8Array(shF32.buffer),
      components: shDim * 3,
      stride: shDim * 3 * 4,
      offsetInBytes: 0,
      dtype: 'f32',
    });
  }

  const vp: VertexPackage = {
    verticesCount: numPoints,
    vertexAttributes,
    attrLocation,
    instanceCount: 0,
    instanceMode: 0,
    instanceIndex: -1,
    ...(shDim > 0 ? { customVertexAttribute: { shDegree } } : {}),
  };

  const indexPackages: IndexPackage[] = [
    { indexCount: 0, indexType: 0, useIndex: 0, primitiveType: 1, indices: null, passNames: [] },
  ];

  const geoPackage: Record<string, GeoPackageEntry> = {
    spz_splats: { name: 'spz_splats', vertexPackage: vp, indexPackages },
  };

  return {
    version: 3.01,
    compressedType: isGzipBytes(input) ? 2 : 0,
    options: flags,
    groupNode: {
      pageLods: [
        {
          rangeValue: 0,
          rangeMode: 2,
          boundingSphere: { center: { x: cx, y: cy, z: cz }, radius },
          childTile: '',
          geodes: [{ matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['spz_splats'] }],
        },
      ],
    },
    geoPackage,
    textures: {},
    materials: [],
    pickInfo: null,
    extensions: {
      GaussianSplatting: {
        isGaussianSplatting: true,
        isSPZCompress: true,
        spzVersion: version,
        shDegree,
      },
    },
    bytesRead: off,
    bytesTotal: raw.byteLength,
  };
}
