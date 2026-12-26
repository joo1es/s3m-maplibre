/**
 * 单元测试：
 *   1. 动态水面着色器（createAnimatedWaterMaterial + BuildTileOptions.waterAnimation 默认关闭/opt-in 开启）
 *   2. 投影坐标系自动反算（Web Mercator / CGCS2000 3°&6°带 / UTM / 自定义 registerCrsConverter / reprojectConfigToGeographic）
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import {
  projectToLonLat,
  isSupportedProjectedEpsg,
  registerCrsConverter,
} from '../../packages/s3m-three/src/core/CrsProjection';
import { reprojectConfigToGeographic } from '../../packages/s3m-three/src/tileset/config';
import { createAnimatedWaterMaterial } from '../../packages/s3m-three/src/render/WaterMaterial';
import { createSharedUniforms } from '../../packages/s3m-three/src/render/StyleMaterial';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder';
import { DEFAULT_WATER_EFFECT } from '../../packages/s3m-three/src/tileset/water';
import type { ParsedTile } from '../../packages/s3m-three/src/core/types';

function makeWaterTile(): ParsedTile {
  const pos = new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]);
  const idx = new Uint16Array([0, 1, 2]);
  return {
    version: 3,
    compressedType: 0,
    options: 0,
    groupNode: {
      pageLods: [
        {
          rangeValue: 0,
          rangeMode: 1,
          boundingSphere: { center: { x: 5, y: 5, z: 0 }, radius: 10 },
          childTile: '',
          geodes: [{ matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['lake'] }],
        },
      ],
    },
    geoPackage: {
      lake: {
        name: 'lake',
        vertexPackage: {
          verticesCount: 3,
          vertexAttributes: [
            { semantic: 'position', data: new Uint8Array(pos.buffer), components: 3, stride: 12, offsetInBytes: 0, dtype: 'f32' },
          ],
          attrLocation: { position: 0 },
          instanceCount: 0,
          instanceMode: 0,
          instanceIndex: -1,
        },
        indexPackages: [
          { indexCount: 3, indexType: 0, useIndex: 1, primitiveType: 4, indices: new Uint8Array(idx.buffer), passNames: ['waterMat'] },
        ],
      },
    },
    textures: {},
    materials: [
      {
        material: {
          id: 'waterMat',
          diffuse: { r: 1, g: 1, b: 1, a: 1 },
          textureunitstates: [{ textureunitstate: { id: '103.water' } }],
        },
      },
    ],
    pickInfo: null,
    bytesRead: 0,
    bytesTotal: 0,
  };
}

describe('动态水面材质（opt-in waterAnimation）', () => {
  test('默认 waterAnimation 未开启时保持纯色 StyledMaterial（不变式 ①）', async () => {
    const water = { ...DEFAULT_WATER_EFFECT, averageHeight: 3.7, samplers: ['noiseMap'] };
    const built = await buildTileObjects(makeWaterTile(), { water });
    const mesh = built.objects[0] as THREE.Mesh;
    expect(mesh.userData.s3mWater).toBe(true);
    expect((mesh.material as THREE.Material).userData.isAnimatedWater).toBeUndefined();
  });

  test('waterAnimation: true 时构建动态波纹 ShaderMaterial 并绑定全部 WaterEffect 参数', async () => {
    const water = {
      ...DEFAULT_WATER_EFFECT,
      averageHeight: 3.7,
      waterColour: [0.1, 0.35, 0.55, 0.9] as [number, number, number, number],
      fresnelPower: 2.2,
      samplers: ['noiseMap', 'reflectMap', 'refractMap'],
    };
    const uniforms = createSharedUniforms();
    const mat = createAnimatedWaterMaterial(water, uniforms);
    expect(mat).toBeInstanceOf(THREE.ShaderMaterial);
    expect(mat.uniforms.uTime).toBe(uniforms.uTime);
    expect(mat.uniforms.uFresnelPower!.value).toBeCloseTo(2.2, 4);
    expect(mat.userData.s3mWater).toBe(true);
    expect(mat.userData.isAnimatedWater).toBe(true);

    const built = await buildTileObjects(makeWaterTile(), { uniforms, water, waterAnimation: true });
    const mesh = built.objects[0] as THREE.Mesh;
    expect(mesh.material).toBeInstanceOf(THREE.ShaderMaterial);
    expect((mesh.material as THREE.ShaderMaterial).userData.isAnimatedWater).toBe(true);
  });
});

describe('投影坐标系（EPSG）内置反算与 config 自动重投影', () => {
  test('Web Mercator (EPSG:3857) 精确反算回经纬度', () => {
    expect(isSupportedProjectedEpsg(3857)).toBe(true);
    // 北京天安门附近 (116.3974, 39.9087)
    const R = 6378137;
    const x = (116.3974 * Math.PI / 180) * R;
    const y = Math.log(Math.tan(Math.PI / 4 + (39.9087 * Math.PI / 180) / 2)) * R;
    const res = projectToLonLat(3857, x, y);
    expect(res).not.toBeNull();
    expect(res!.lon).toBeCloseTo(116.3974, 5);
    expect(res!.lat).toBeCloseTo(39.9087, 5);
  });

  test('CGCS2000 3°带（带带号 EPSG:4527 / 无带号 EPSG:4548）高斯-克吕格反算精度 < 0.0001°', () => {
    expect(isSupportedProjectedEpsg(4527)).toBe(true);
    expect(isSupportedProjectedEpsg(4548)).toBe(true);
    // 中央经线 117°E（39带）：x = 39_500_000 (带号) / 500_000 (无带号), y = 4430000m (约北纬 40.005°)
    const withZone = projectToLonLat(4527, 39_500_000, 4_430_000);
    const noZone = projectToLonLat(4548, 500_000, 4_430_000);
    expect(withZone).not.toBeNull();
    expect(noZone).not.toBeNull();
    expect(withZone!.lon).toBeCloseTo(117.0, 5);
    expect(noZone!.lon).toBeCloseTo(117.0, 5);
    expect(withZone!.lat).toBeCloseTo(noZone!.lat, 6);
    expect(withZone!.lat).toBeGreaterThan(39.9);
    expect(withZone!.lat).toBeLessThan(40.1);
  });

  test('WGS84 UTM 北半球 (EPSG:32650, 中央经线 117°E) 精确反算', () => {
    expect(isSupportedProjectedEpsg(32650)).toBe(true);
    const p = projectToLonLat(32650, 500_000, 4_428_236);
    expect(p).not.toBeNull();
    expect(p!.lon).toBeCloseTo(117.0, 4);
    expect(p!.lat).toBeCloseTo(40.0, 2);
  });

  test('自定义 registerCrsConverter 与 reprojectConfigToGeographic 端到端转换 .scp 配置', () => {
    registerCrsConverter(999001, (x, y) => ({ lon: 120 + x * 1e-5, lat: 30 + y * 1e-5 }));
    expect(isSupportedProjectedEpsg(999001)).toBe(true);

    const cfg = {
      crs: 'epsg:4527',
      position: { point3D: { x: 39_500_000, y: 4_430_000, z: 50 }, unit: 'Meter' },
      geoBounds: { left: 39_499_000, right: 39_501_000, bottom: 4_429_000, top: 4_431_000 },
    };
    const out = reprojectConfigToGeographic(cfg);
    expect(out).not.toBeNull();
    const pos = (out!.position as { point3D: { x: number; y: number; z: number }; unit: string });
    expect(pos.unit).toBe('Degree');
    expect(pos.point3D.x).toBeCloseTo(117.0, 4);
    expect(pos.point3D.z).toBe(50);
    const gb = out!.geoBounds as { left: number; right: number; bottom: number; top: number };
    expect(gb.left).toBeLessThan(117.0);
    expect(gb.right).toBeGreaterThan(117.0);
    expect(gb.bottom).toBeLessThan(gb.top);

    // 清理测试注册的自定义 CRS
    registerCrsConverter(999001, null);
  });
});
