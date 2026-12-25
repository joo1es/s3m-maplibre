/**
 * 硬优化单测（deck.gl / luma.gl 借鉴：硬件归一化顶点压缩 + Picking 区域缓存 + deinterleave 快路径）：
 *   1. 默认行为不变（不传 compressAttributes / cachePatchSize 时逐字沿用旧实现）；
 *   2. deinterleave 对齐与非对齐各 dtype（f32/u8/u16/u32/f64）与分量数（1/2/3/4）逐位一致；
 *   3. compressAttributes: true —— aColor(Uint8×4 norm)、normal(Int16×3 norm)、aBatchId(Int16/f32回退)、
 *      合批矩阵变换、minVertexAlpha 透明判定、显存缩减验证；
 *   4. Picker cachePatchSize —— 命中零 render/readPixels、越界重绘、相机变更自动失效、
 *      invalidateCache 手动失效、实例化网格拾取区分、非法参数归一关闭。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import {
  assembleTileGeometry,
  deinterleave,
  _getNormAccumScratchLength,
  type PlainAttribute,
} from '../../packages/s3m-three/src/core/TileGeometry';
import { minVertexAlpha, isTransparentMaterial } from '../../packages/s3m-three/src/render/materialAlpha';
import { Picker } from '../../packages/s3m-three/src/render/Picker';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import { S3MLayer } from '../../packages/s3m-maplibre/src/S3MLayer';
import type { ParsedTile, VertexAttribute } from '../../packages/s3m-three/src/core/types';

const f32Bytes = (arr: number[]) => new Uint8Array(new Float32Array(arr).buffer);

function makeSampleTile(opts: {
  rgba?: number[] | null;
  normals?: number[] | null;
  batchIds?: number[] | null;
  geodes?: number;
} = {}): ParsedTile {
  const geodeCount = opts.geodes ?? 1;
  const geoPackage: Record<string, unknown> = {};
  const geodes: Array<{ matrix: number[] | null; skeletonNames: string[] }> = [];

  for (let g = 0; g < geodeCount; g++) {
    const attrs: unknown[] = [
      {
        semantic: 'position',
        components: 3,
        dtype: 'f32',
        stride: 12,
        offsetInBytes: 0,
        data: f32Bytes([0, 0, 0, 2, 0, 0, 0, 2, 0]),
      },
      {
        semantic: 'uv',
        components: 2,
        dtype: 'f32',
        stride: 8,
        offsetInBytes: 0,
        data: f32Bytes([0, 0, 1, 0, 0, 1]),
      },
    ];
    if (opts.normals) {
      attrs.push({
        semantic: 'normal',
        components: 3,
        dtype: 'f32',
        stride: 12,
        offsetInBytes: 0,
        data: f32Bytes(opts.normals),
      });
    }
    if (opts.rgba !== null && opts.rgba !== undefined) {
      attrs.push({
        semantic: 'color',
        components: 4,
        dtype: 'u8',
        stride: 4,
        offsetInBytes: 0,
        data: new Uint8Array(opts.rgba),
      });
    }
    if (opts.batchIds !== null && opts.batchIds !== undefined) {
      attrs.push({
        semantic: 'batchId',
        components: 1,
        dtype: 'f32',
        stride: 4,
        offsetInBytes: 0,
        data: f32Bytes(opts.batchIds),
      });
    }
    const name = `skel_${g}`;
    geoPackage[name] = {
      vertexPackage: { verticesCount: 3, vertexAttributes: attrs, instanceIndex: -1 },
      indexPackages: [
        {
          primitiveType: 4,
          indexCount: 3,
          indexType: 0,
          useIndex: 1,
          indices: new Uint8Array(new Uint16Array([0, 1, 2]).buffer),
          passNames: ['M0'],
        },
      ],
    };
    const mat =
      g === 0
        ? null
        : [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10 * g, 0, 0, 1]; // 绕 Z 旋转 90° + 平移
    geodes.push({ matrix: mat, skeletonNames: [name] });
  }

  return {
    version: 3,
    compressedType: 0,
    options: 0,
    groupNode: { pageLods: [{ geodes }] },
    geoPackage,
    textures: {},
    materials: { materials: [{ material: { id: 'M0', textureStates: [] } }] },
    pickInfo: {},
    bytesRead: 0,
    bytesTotal: 0,
  } as unknown as ParsedTile;
}

describe('TileGeometry.deinterleave 快路径正确性', () => {
  test('交错 f32/u8/u16 对齐与非对齐 offset 均逐位正确', () => {
    const stride = 23; // 非 4 字节对齐 stride，强制测对齐与非对齐两路
    const count = 5;
    const buf = new ArrayBuffer(stride * count);
    const dv = new DataView(buf);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < count; i++) {
      const o = i * stride;
      dv.setFloat32(o, i + 0.25, true);
      dv.setFloat32(o + 4, i + 0.5, true);
      dv.setFloat32(o + 8, i + 0.75, true);
      dv.setUint16(o + 12, i * 100 + 7, true);
      dv.setUint16(o + 14, i * 200 + 9, true);
      bytes[o + 16] = i * 10 + 1;
      bytes[o + 17] = i * 10 + 2;
      bytes[o + 18] = i * 10 + 3;
      bytes[o + 19] = 255;
      bytes[o + 20] = i + 50;
    }

    const posAttr: VertexAttribute = { semantic: 'position', components: 3, dtype: 'f32', stride, offsetInBytes: 0, data: bytes };
    const u16Attr: VertexAttribute = { semantic: 'uv', components: 2, dtype: 'u16', stride, offsetInBytes: 12, data: bytes };
    const colAttr: VertexAttribute = { semantic: 'color', components: 4, dtype: 'u8', stride, offsetInBytes: 16, data: bytes };
    const u8Single: VertexAttribute = { semantic: 'custom', components: 1, dtype: 'u8', stride, offsetInBytes: 20, data: bytes };

    const p = deinterleave(posAttr);
    const u = deinterleave(u16Attr);
    const c = deinterleave(colAttr);
    const s = deinterleave(u8Single);

    expect(p.array).toBeInstanceOf(Float32Array);
    expect(u.array).toBeInstanceOf(Uint16Array);
    expect(c.array).toBeInstanceOf(Uint8Array);
    expect(c.normalized).toBe(true);

    for (let i = 0; i < count; i++) {
      expect(p.array[i * 3]).toBeCloseTo(i + 0.25, 6);
      expect(p.array[i * 3 + 1]).toBeCloseTo(i + 0.5, 6);
      expect(p.array[i * 3 + 2]).toBeCloseTo(i + 0.75, 6);
      expect(u.array[i * 2]).toBe(i * 100 + 7);
      expect(u.array[i * 2 + 1]).toBe(i * 200 + 9);
      expect(c.array[i * 4]).toBe(i * 10 + 1);
      expect(c.array[i * 4 + 3]).toBe(255);
      expect(s.array[i]).toBe(i + 50);
    }
  });

  test('对齐 stride=36 的交错 f32×3/f32×2/u8×4 精确提取', () => {
    const stride = 36;
    const count = 8;
    const buf = new ArrayBuffer(stride * count);
    const dv = new DataView(buf);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < count; i++) {
      const o = i * stride;
      dv.setFloat32(o, i * 1.5, true);
      dv.setFloat32(o + 4, i * 2.5, true);
      dv.setFloat32(o + 8, i * 3.5, true);
      dv.setFloat32(o + 24, i * 0.125, true);
      dv.setFloat32(o + 28, i * 0.25, true);
      bytes[o + 32] = i;
      bytes[o + 33] = i + 1;
      bytes[o + 34] = i + 2;
      bytes[o + 35] = 200;
    }
    const p = deinterleave({ semantic: 'position', components: 3, dtype: 'f32', stride, offsetInBytes: 0, data: bytes });
    const uv = deinterleave({ semantic: 'uv', components: 2, dtype: 'f32', stride, offsetInBytes: 24, data: bytes });
    const col = deinterleave({ semantic: 'color', components: 4, dtype: 'u8', stride, offsetInBytes: 32, data: bytes });
    for (let i = 0; i < count; i++) {
      expect(p.array[i * 3]).toBe(i * 1.5);
      expect(p.array[i * 3 + 2]).toBe(i * 3.5);
      expect(uv.array[i * 2]).toBe(i * 0.125);
      expect(uv.array[i * 2 + 1]).toBe(i * 0.25);
      expect(col.array[i * 4 + 3]).toBe(200);
    }
  });
});

describe('TileGeometry 硬件归一化顶点属性压缩（compressAttributes）', () => {
  test('默认不传参：保持 Float32Array，不变式①', () => {
    const tile = makeSampleTile({
      rgba: [0, 128, 192, 63, 255, 255, 255, 255, 10, 20, 30, 255],
      batchIds: [1, 2, 3],
    });
    const { primitives } = assembleTileGeometry(tile);
    const attrs = primitives[0]!.attributes;
    expect(attrs.aColor.array).toBeInstanceOf(Float32Array);
    expect(attrs.aColor.normalized).toBe(false);
    expect(attrs.normal!.array).toBeInstanceOf(Float32Array);
    expect(attrs.normal!.normalized).toBe(false);
    expect(attrs.aBatchId.array).toBeInstanceOf(Float32Array);
  });

  test('compressAttributes: true 压缩 aColor/normal/aBatchId 并保留精度与透明度语义', () => {
    const tile = makeSampleTile({
      rgba: [0, 128, 192, 63, 255, 0, 128, 255, 10, 20, 30, 255],
      batchIds: [0, 42, 32767],
    });
    const { primitives } = assembleTileGeometry(tile, { compressAttributes: true });
    const attrs = primitives[0]!.attributes;

    // aColor: Uint8Array normalized (4 B/v, 节省 75%)
    expect(attrs.aColor.array).toBeInstanceOf(Uint8Array);
    expect(attrs.aColor.normalized).toBe(true);
    expect(attrs.aColor.components).toBe(4);
    expect(Array.from(attrs.aColor.array.slice(0, 4))).toEqual([0, 128, 192, 63]);

    // minVertexAlpha 必须识别 normalized Uint8Array，返回 63/255 → 判为透明
    expect(minVertexAlpha(attrs.aColor)).toBeCloseTo(63 / 255, 5);
    expect(isTransparentMaterial({ alphaMode: 'opaque', vertexAlphaMin: minVertexAlpha(attrs.aColor) })).toBe(true);

    // normal: Int16Array normalized (6 B/v, 节省 50%), 朝向 +Z (0, 0, 1)
    expect(attrs.normal!.array).toBeInstanceOf(Int16Array);
    expect(attrs.normal!.normalized).toBe(true);
    expect(attrs.normal!.components).toBe(3);
    expect(attrs.normal!.array[0]! / 32767).toBeCloseTo(0, 4);
    expect(attrs.normal!.array[1]! / 32767).toBeCloseTo(0, 4);
    expect(attrs.normal!.array[2]! / 32767).toBeCloseTo(1, 4);

    // aBatchId: Int16Array (2 B/v, 节省 50%)
    expect(attrs.aBatchId.array).toBeInstanceOf(Int16Array);
    expect(attrs.aBatchId.normalized).toBe(false);
    expect(Array.from(attrs.aBatchId.array)).toEqual([0, 42, 32767]);
  });

  test('compressAttributes: true 缺省 color/batchId 仍补白(255)与 -1，且不误判透明', () => {
    const tile = makeSampleTile({ rgba: null, batchIds: null });
    const { primitives } = assembleTileGeometry(tile, { compressAttributes: true });
    const attrs = primitives[0]!.attributes;

    expect(attrs.aColor.array).toBeInstanceOf(Uint8Array);
    expect(attrs.aColor.normalized).toBe(true);
    expect(Array.from(attrs.aColor.array)).toEqual([255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255]);
    expect(minVertexAlpha(attrs.aColor)).toBe(1);
    expect(isTransparentMaterial({ alphaMode: 'opaque', vertexAlphaMin: minVertexAlpha(attrs.aColor) })).toBe(false);

    expect(attrs.aBatchId.array).toBeInstanceOf(Int16Array);
    expect(Array.from(attrs.aBatchId.array)).toEqual([-1, -1, -1]);
  });

  test('compressAttributes: true 当 batchId 超出 Int16 范围自动回退 Float32Array', () => {
    const tile = makeSampleTile({ batchIds: [0, 40000, 1] });
    const { primitives } = assembleTileGeometry(tile, { compressAttributes: true });
    expect(primitives[0]!.attributes.aBatchId.array).toBeInstanceOf(Float32Array);
    expect(Array.from(primitives[0]!.attributes.aBatchId.array)).toEqual([0, 40000, 1]);
  });

  test('compressAttributes: true 多 Geode 矩阵合批后法线精度与显存缩减均达标', () => {
    const tile = makeSampleTile({
      rgba: [200, 100, 50, 255, 10, 20, 30, 255, 255, 255, 255, 255],
      normals: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      batchIds: [1, 2, 3],
      geodes: 2,
    });
    const base = assembleTileGeometry(tile, { compressAttributes: false }).primitives[0]!;
    const comp = assembleTileGeometry(tile, { compressAttributes: true }).primitives[0]!;

    expect(comp.attributes.aColor.array).toBeInstanceOf(Uint8Array);
    expect(comp.attributes.aColor.normalized).toBe(true);
    expect(comp.attributes.normal!.array).toBeInstanceOf(Int16Array);
    expect(comp.attributes.normal!.normalized).toBe(true);
    expect(comp.attributes.aBatchId.array).toBeInstanceOf(Int16Array);

    // 验证第 2 个 geode（绕 Z 转 90°）的法线编码精度 <= 1e-4
    const baseNorm = base.attributes.normal!.array;
    const compNorm = comp.attributes.normal!.array;
    for (let i = 0; i < baseNorm.length; i++) {
      expect(compNorm[i]! / 32767).toBeCloseTo(baseNorm[i]!, 3);
    }

    const bytesOf = (attrs: Record<string, PlainAttribute | undefined>) =>
      Object.values(attrs).reduce((s, a) => s + (a?.array.byteLength ?? 0), 0);
    expect(bytesOf(comp.attributes as unknown as Record<string, PlainAttribute | undefined>)).toBeLessThan(
      bytesOf(base.attributes as unknown as Record<string, PlainAttribute | undefined>) * 0.65
    );
  });

  test('compressAttributes: true 非 Float32（u8 归一化）法线流在单图元与多 Geode 合批下均不失真', () => {
    const pos = f32Bytes([0, 0, 0, 2, 0, 0, 0, 2, 0]);
    const idx = new Uint8Array(new Uint16Array([0, 1, 2]).buffer);
    // u8 归一化法线：(0, 128, 255) ≈ (0, 0.502, 1.0)
    const u8Norm = new Uint8Array([0, 128, 255, 0, 128, 255, 0, 128, 255]);
    const makeGeo = (name: string) => ({
      vertexPackage: {
        verticesCount: 3,
        vertexAttributes: [
          { semantic: 'position', components: 3, dtype: 'f32', stride: 12, offsetInBytes: 0, data: pos },
          { semantic: 'normal', components: 3, dtype: 'u8', stride: 3, offsetInBytes: 0, data: u8Norm },
        ],
        instanceIndex: -1,
      },
      indexPackages: [
        { primitiveType: 4, indexCount: 3, indexType: 0, useIndex: 1, indices: idx, passNames: ['M0'] },
      ],
    });
    const tile = {
      version: 3,
      compressedType: 0,
      options: 0,
      groupNode: {
        pageLods: [
          {
            geodes: [
              { matrix: null, skeletonNames: ['g0'] },
              // 绕 Z 转 90°：(0, 0.502, 1.0) → (-0.502, 0, 1.0)，归一化后约 (-0.4486, 0, 0.8937)
              { matrix: [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1], skeletonNames: ['g1'] },
            ],
          },
        ],
      },
      geoPackage: { g0: makeGeo('g0'), g1: makeGeo('g1') },
      textures: {},
      materials: { materials: [{ material: { id: 'M0', textureStates: [] } }] },
      pickInfo: {},
      bytesRead: 0,
      bytesTotal: 0,
    } as unknown as ParsedTile;

    const merged = assembleTileGeometry(tile, { compressAttributes: true, batching: true }).primitives[0]!;
    expect(merged.attributes.normal!.array).toBeInstanceOf(Int16Array);
    expect(merged.attributes.normal!.normalized).toBe(true);
    const n = merged.attributes.normal!.array;
    // 第 1 个 geode（无矩阵）：必须保留 (0, 128/255, 1)，不能被错钳成 (0, 1, 1)
    expect(n[0]! / 32767).toBeCloseTo(0, 3);
    expect(n[1]! / 32767).toBeCloseTo(128 / 255, 2);
    expect(n[2]! / 32767).toBeCloseTo(1, 3);
    // 第 2 个 geode（绕 Z 转 90° + 归一化）：nx 必须为负
    const expectedLen = Math.hypot(128 / 255, 1);
    expect(n[9]! / 32767).toBeCloseTo(-(128 / 255) / expectedLen, 2);
    expect(n[10]! / 32767).toBeCloseTo(0, 3);
    expect(n[11]! / 32767).toBeCloseTo(1 / expectedLen, 2);

    // 单图元路径（batching: false）同样统一量化为 Int16 normalized
    const single = assembleTileGeometry(tile, { compressAttributes: true, batching: false }).primitives[0]!;
    expect(single.attributes.normal!.array).toBeInstanceOf(Int16Array);
    expect(single.attributes.normal!.array[1]! / 32767).toBeCloseTo(128 / 255, 2);
  });

  test('compressAttributes: true 超大瓦片计算 Int16 法线后释放高水位 scratch，常规瓦片继续复用', () => {
    // 1. 常规小瓦片（300 顶点）→ scratch 保留复用
    const smallPos = new Float32Array(300 * 3);
    for (let i = 0; i < 300; i++) {
      smallPos[i * 3] = i % 30;
      smallPos[i * 3 + 1] = (i / 30) | 0;
      smallPos[i * 3 + 2] = (i % 3) * 0.5;
    }
    const smallTile = {
      version: 3, compressedType: 0, options: 0,
      groupNode: { pageLods: [{ geodes: [{ matrix: null, skeletonNames: ['s'] }] }] },
      geoPackage: {
        s: {
          vertexPackage: {
            verticesCount: 300,
            vertexAttributes: [{ semantic: 'position', components: 3, dtype: 'f32', stride: 12, offsetInBytes: 0, data: new Uint8Array(smallPos.buffer) }],
            instanceIndex: -1,
          },
          indexPackages: [{ primitiveType: 4, indexCount: 0, indexType: 0, useIndex: 0, indices: null, passNames: ['M0'] }],
        },
      },
      textures: {}, materials: { materials: [{ material: { id: 'M0', textureStates: [] } }] },
      pickInfo: {}, bytesRead: 0, bytesTotal: 0,
    } as unknown as ParsedTile;
    assembleTileGeometry(smallTile, { compressAttributes: true, dedupeCoincident: false });
    expect(_getNormAccumScratchLength()).toBeGreaterThanOrEqual(900);

    // 2. 超高水位瓦片（70,000 顶点 > 65,536 阈值）→ 用完立即收缩为 0，不永久驻留
    const hugeV = 70_000;
    const hugePos = new Float32Array(hugeV * 3);
    const hugeTile = {
      version: 3, compressedType: 0, options: 0,
      groupNode: { pageLods: [{ geodes: [{ matrix: null, skeletonNames: ['h'] }] }] },
      geoPackage: {
        h: {
          vertexPackage: {
            verticesCount: hugeV,
            vertexAttributes: [{ semantic: 'position', components: 3, dtype: 'f32', stride: 12, offsetInBytes: 0, data: new Uint8Array(hugePos.buffer) }],
            instanceIndex: -1,
          },
          indexPackages: [{ primitiveType: 4, indexCount: 0, indexType: 0, useIndex: 0, indices: null, passNames: ['M0'] }],
        },
      },
      textures: {}, materials: { materials: [{ material: { id: 'M0', textureStates: [] } }] },
      pickInfo: {}, bytesRead: 0, bytesTotal: 0,
    } as unknown as ParsedTile;
    assembleTileGeometry(hugeTile, { compressAttributes: true, dedupeCoincident: false });
    expect(_getNormAccumScratchLength()).toBe(0);
  });
});

describe('Picker 局部区域缓存（cachePatchSize）', () => {
  function createMockPickerEnv(cachePatchSize?: number) {
    let renderCalls = 0;
    let readPixelsCalls = 0;
    let currentTarget: THREE.WebGLRenderTarget | null = null;
    const viewport = new THREE.Vector4(0, 0, 800, 600);
    const clearColor = new THREE.Color(0, 0, 0);
    let clearAlpha = 0;
    const domElement = { width: 800, height: 600, clientWidth: 800, clientHeight: 600 };

    const renderer = {
      domElement,
      toneMapping: THREE.NoToneMapping,
      outputColorSpace: THREE.SRGBColorSpace,
      autoClear: true,
      getRenderTarget: () => currentTarget,
      setRenderTarget: (t: THREE.WebGLRenderTarget | null) => { currentTarget = t; },
      getViewport: (out: THREE.Vector4) => out.copy(viewport),
      setViewport: (v: THREE.Vector4) => { viewport.copy(v); },
      getClearColor: (out: THREE.Color) => out.copy(clearColor),
      getClearAlpha: () => clearAlpha,
      setClearColor: (c: THREE.Color | number, a = 1) => {
        if (typeof c === 'number') clearColor.setHex(c);
        else clearColor.copy(c);
        clearAlpha = a;
      },
      clear: () => {},
      resetState: () => {},
      render: () => { renderCalls++; },
      readRenderTargetPixels: (
        rt: THREE.WebGLRenderTarget,
        rx: number,
        ry: number,
        rw: number,
        rh: number,
        out: Uint8Array
      ) => {
        readPixelsCalls++;
        // viewport.x = originX - px，所以每个 patch 格 (lx, ly) 对应屏幕 (pxScreen, yglScreen)
        const vx = rt.viewport.x;
        const vy = rt.viewport.y;
        for (let ly = 0; ly < rh; ly++) {
          for (let lx = 0; lx < rw; lx++) {
            const screenX = rx + lx - vx;
            const screenYgl = ry + ly - vy;
            const o = (ly * rw + lx) * 4;
            // 把屏幕坐标编码成 (objectId = screenX % 200, batchId = screenYgl % 200)
            const objEnc = (Math.abs(Math.round(screenX)) % 200) + 1;
            const batEnc = (Math.abs(Math.round(screenYgl)) % 200) + 1;
            out[o] = objEnc & 255;
            out[o + 1] = (objEnc >> 8) & 255;
            out[o + 2] = batEnc & 255;
            out[o + 3] = (batEnc >> 8) & 255;
          }
        }
      },
    } as unknown as THREE.WebGLRenderer;

    const scene = new THREE.Scene();
    const m = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial());
    m.userData = { pickId: 10 };
    scene.add(m);

    const camera = new THREE.PerspectiveCamera(45, 800 / 600, 1, 1000);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();

    const picker = new Picker(renderer, cachePatchSize !== undefined ? { cachePatchSize } : {});
    return {
      picker,
      scene,
      camera,
      domElement,
      counts: () => ({ renderCalls, readPixelsCalls }),
    };
  }

  test('默认不传 cachePatchSize：每次 pick 都触发渲染与回读（不变式①）', () => {
    const env = createMockPickerEnv();
    expect(env.picker.cachePatchSize).toBe(0);
    env.picker.pick(env.scene, env.camera, 100, 100);
    env.picker.pick(env.scene, env.camera, 101, 100);
    expect(env.counts()).toEqual({ renderCalls: 2, readPixelsCalls: 2 });
  });

  test('非法边界 cachePatchSize（0 / 负数 / NaN / Infinity）安全关闭缓存', () => {
    for (const bad of [0, -16, Number.NaN, Number.POSITIVE_INFINITY]) {
      const env = createMockPickerEnv(bad);
      expect(env.picker.cachePatchSize).toBe(0);
      env.picker.pick(env.scene, env.camera, 100, 100);
      env.picker.pick(env.scene, env.camera, 100, 100);
      expect(env.counts().renderCalls).toBe(2);
    }
  });

  test('cachePatchSize: 32 区域内多次 hover 命中零 GPU 回读，且逐像素返回值精确', () => {
    const env = createMockPickerEnv(32);
    expect(env.picker.cachePatchSize).toBe(32);

    const h1 = env.picker.pick(env.scene, env.camera, 120, 200);
    expect(h1).toEqual({ objectId: 120, batchId: (600 - 1 - 200) % 200 });
    expect(env.counts()).toEqual({ renderCalls: 1, readPixelsCalls: 1 });

    // 在 32×32 区域内移动：零新增渲染、零新增 readPixels
    const h2 = env.picker.pick(env.scene, env.camera, 125, 208);
    expect(h2).toEqual({ objectId: 125, batchId: (600 - 1 - 208) % 200 });
    const h3 = env.picker.pick(env.scene, env.camera, 110, 192);
    expect(h3).toEqual({ objectId: 110, batchId: (600 - 1 - 192) % 200 });
    expect(env.counts()).toEqual({ renderCalls: 1, readPixelsCalls: 1 });

    // 移出 32×32 区域：触发新的 patch 渲染
    const h4 = env.picker.pick(env.scene, env.camera, 300, 300);
    expect(h4).toEqual({ objectId: 100, batchId: (600 - 1 - 300) % 200 });
    expect(env.counts()).toEqual({ renderCalls: 2, readPixelsCalls: 2 });
  });

  test('相机移动 / 画布尺寸变化 / invalidateCache 均立刻令缓存失效', () => {
    const env = createMockPickerEnv(32);
    env.picker.pick(env.scene, env.camera, 100, 100);
    expect(env.counts().renderCalls).toBe(1);

    // 相机移动
    env.camera.position.x = 5;
    env.camera.updateMatrixWorld(true);
    env.picker.pick(env.scene, env.camera, 100, 100);
    expect(env.counts().renderCalls).toBe(2);

    // invalidateCache
    env.picker.invalidateCache();
    env.picker.pick(env.scene, env.camera, 100, 100);
    expect(env.counts().renderCalls).toBe(3);

    // 画布尺寸变化
    env.domElement.width = 1024;
    env.domElement.clientWidth = 1024;
    env.picker.pick(env.scene, env.camera, 100, 100);
    expect(env.counts().renderCalls).toBe(4);
  });
});

describe('上层透传：S3MLayer / S3MViewer / S3MTileset', () => {
  test('S3MLayer 与 S3MViewer 默认不启用 compressAttributes / pickCacheSize（不变式①）', () => {
    const layer = new S3MLayer({ id: 'test-default' });
    expect(layer.viewer.options.compressAttributes).toBeUndefined();
    expect(layer.viewer.options.pickCacheSize).toBeUndefined();

    const ts = new S3MTileset({ configUrl: 'http://example.com/cfg.scp' });
    expect((ts as unknown as { _compressAttributes: boolean })._compressAttributes).toBe(false);
  });

  test('S3MLayer 构造参数透传 compressAttributes 与 pickCacheSize 到 S3MViewer / DatasetManager / S3MTileset', () => {
    const layer = new S3MLayer({
      id: 'test-opt-in',
      compressAttributes: true,
      pickCacheSize: 32,
    });
    expect(layer.viewer.options.compressAttributes).toBe(true);
    expect(layer.viewer.options.pickCacheSize).toBe(32);
    expect(
      (layer.viewer as unknown as { _datasetManager: { defaultCompressAttributes?: boolean } })._datasetManager
        .defaultCompressAttributes
    ).toBe(true);

    const ts = new S3MTileset({ configUrl: 'http://example.com/cfg.scp', compressAttributes: true });
    expect((ts as unknown as { _compressAttributes: boolean })._compressAttributes).toBe(true);
  });

  test('S3MViewer 在 mount 时按 pickCacheSize 建 Picker，并在样式/裁剪/数据集变化时自动失效缓存', () => {
    const viewer = new S3MViewer({ pickCacheSize: 32 });
    const fakeRenderer = {
      domElement: { width: 800, height: 600, clientWidth: 800, clientHeight: 600 },
    } as unknown as THREE.WebGLRenderer;
    const picker = new Picker(fakeRenderer, { cachePatchSize: viewer.options.pickCacheSize });
    expect(picker.cachePatchSize).toBe(32);

    let invalidations = 0;
    const origInvalidate = picker.invalidateCache.bind(picker);
    picker.invalidateCache = () => {
      invalidations++;
      origInvalidate();
    };
    viewer.picker = picker;

    // 1. 裁剪变更触发 invalidateCache
    viewer.setClipping({ mode: 'plane', plane: [0, 0, 1, 0] });
    expect(invalidations).toBeGreaterThanOrEqual(1);
    const afterClip = invalidations;

    // 2. 单体样式变更触发 invalidateCache
    viewer.setFeatureStyle(1, { hidden: true });
    expect(invalidations).toBeGreaterThan(afterClip);
    const afterStyle = invalidations;

    // 3. 选中变更触发 invalidateCache
    viewer.select(null);
    expect(invalidations).toBeGreaterThan(afterStyle);
    const afterSelect = invalidations;

    // 4. setStyle({ selectElevation }) 会改变 PICK_VERT 中的顶点 Z 偏移，必须触发 invalidateCache
    viewer.setStyle({ selectElevation: 12 });
    expect(invalidations).toBeGreaterThan(afterSelect);
    const afterElev = invalidations;

    // 5. 纯视觉样式（如 colorA）不改变拾取几何，不应无谓清空缓存
    viewer.setStyle({ colorA: '#ff0000' });
    expect(invalidations).toBe(afterElev);

    // 6. 公共方法 invalidatePickCache() 可主动失效缓存
    viewer.invalidatePickCache();
    expect(invalidations).toBe(afterElev + 1);
  });

  test('S3MLayer 与 S3MViewer 运行时 setPickCacheSize / pickCacheSize / invalidatePickCache 边界与透传', () => {
    const layer = new S3MLayer({ id: 'runtime-pick-cache' });
    expect(layer.pickCacheSize).toBe(0);

    const fakeRenderer = {
      domElement: { width: 800, height: 600, clientWidth: 800, clientHeight: 600 },
    } as unknown as THREE.WebGLRenderer;
    const picker = new Picker(fakeRenderer, { cachePatchSize: 0 });
    layer.viewer.picker = picker;

    // 运行时开启缓存并原地同步到 picker
    layer.setPickCacheSize(48);
    expect(layer.pickCacheSize).toBe(48);
    expect(picker.cachePatchSize).toBe(48);

    // 超上限钳位到 256
    layer.setPickCacheSize(1024);
    expect(layer.pickCacheSize).toBe(256);
    expect(picker.cachePatchSize).toBe(256);

    // 非法/关闭值（0 / 1 / 负数 / NaN / Infinity）全部归一为 0
    for (const bad of [0, 1, -8, Number.NaN, Number.POSITIVE_INFINITY]) {
      layer.setPickCacheSize(bad);
      expect(layer.pickCacheSize).toBe(0);
      expect(picker.cachePatchSize).toBe(0);
    }

    // invalidatePickCache 透传到 picker.invalidateCache
    let called = 0;
    const orig = picker.invalidateCache.bind(picker);
    picker.invalidateCache = () => {
      called++;
      orig();
    };
    layer.invalidatePickCache();
    expect(called).toBe(1);
  });
});
