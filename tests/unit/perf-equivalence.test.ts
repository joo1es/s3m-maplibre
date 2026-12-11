import { describe, expect, it } from 'bun:test';
import * as THREE from 'three';
import { dropCoincidentTriangles } from '../../packages/s3m-three/src/core/TileGeometry';
import DXTTextureDecode from '../../packages/s3m-three/src/core/DXTTextureDecode';
import { bakeMercatorOffsets, enuToLngLat } from '../../packages/s3m-three/src/core/BakeMercator';
import { mercatorFromLngLat } from '../../packages/s3m-three/src/render/GeoAdapter';
import { decodeScale, decodeRotation } from '../../packages/s3m-three/src/core/GaussianSplat';
import { mergeVerticesByPosition } from '../../packages/s3m-three/src/render/MergeVertices';
import { PickService } from '../../packages/s3m-three/src/render/viewer/PickService';
import { FeatureStyleManager } from '../../packages/s3m-three/src/render/FeatureStyleManager';
import { createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial';
import { TileVisibility } from '../../packages/s3m-three/src/tileset/TileVisibility';
import { TileBudget } from '../../packages/s3m-three/src/tileset/TileBudget';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types';

describe('性能优化等价性与边界约束', () => {
  describe('dropCoincidentTriangles', () => {
    it('同绕向循环移位判为重复，反绕向双面片保留，跨 batchId 保留', () => {
      // 3 个顶点：(0,0,0), (1,0,0), (0,1,0)
      const pos = new Float32Array([
        0, 0, 0,  1, 0, 0,  0, 1, 0, // tri 0: (0,1,2)
        1, 0, 0,  0, 1, 0,  0, 0, 0, // tri 1: cyclic shift of tri 0 -> drop
        0, 0, 0,  0, 1, 0,  1, 0, 0, // tri 2: opposite winding -> keep
        0, 0, 0,  1, 0, 0,  0, 1, 0, // tri 3: same winding, different batchId -> keep
        -1000.0001, 500.0002, 20.0004,  -1000.0001, 501, 20,  -999, 500, 20, // tri 4: negative coords
        -1000.0002, 500.0001, 20.0001,  -1000.0002, 501, 20,  -999, 500, 20, // tri 5: within 1e-3 -> drop
      ]);
      const index = new Uint16Array([
        0, 1, 2,
        3, 4, 5,
        6, 7, 8,
        9, 10, 11,
        12, 13, 14,
        15, 16, 17,
      ]);
      const batchIds = new Float32Array([
        1, 1, 1,
        1, 1, 1,
        1, 1, 1,
        2, 2, 2,
        3, 3, 3,
        3, 3, 3,
      ]);
      const res = dropCoincidentTriangles(index, pos, batchIds, 1e-3);
      expect(res.dropped).toBe(2);
      expect(Array.from(res.index)).toEqual([0, 1, 2, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    });

    it('超大坐标（超出 int32 量化范围）仍能安全回退并准确去重', () => {
      const big = 3e6; // 3e6 / 1e-3 = 3e9 > 2^31，且 float32 可精确区分 big 与 big + 1
      const pos = new Float32Array([
        big, 0, 0,  big + 1, 0, 0,  big, 1, 0,
        big + 1, 0, 0,  big, 1, 0,  big, 0, 0,
      ]);
      const index = new Uint32Array([0, 1, 2, 3, 4, 5]);
      const res = dropCoincidentTriangles(index, pos, null, 1e-3);
      expect(res.dropped).toBe(1);
      expect(Array.from(res.index)).toEqual([0, 1, 2]);
    });
  });

  describe('DXTTextureDecode 逐字节等价性（含非 4 倍数尺寸、DXT1/DXT3/DXT5）', () => {
    it('DXT1 (format 17) 含透明色分支 (a <= b) 与普通分支 (a > b) 解码准确', () => {
      // 8x4 = 2 blocks; block 0: c0=0x0000 <= c1=0xffff (透明分支); block 1: c0=0xf800 > c1=0x001f (不透明)
      const blocks = new Uint8Array([
        0x00, 0x00, 0xff, 0xff, 0xe4, 0xe4, 0xe4, 0xe4, // indices 0,1,2,3 per row
        0x00, 0xf8, 0x1f, 0x00, 0xe4, 0xe4, 0xe4, 0xe4,
      ]);
      const out = new Uint8Array(8 * 4 * 4);
      DXTTextureDecode.decode(out, 8, 4, blocks, 17);
      // flipY: py=0 -> sy=0 -> row = height - 1 = 3
      const row3 = 3 * 8 * 4;
      // block 0, px=0..3: idx=0(black,255), 1(white,255), 2(127,255), 3(0,0,0,0)
      expect(Array.from(out.slice(row3, row3 + 16))).toEqual([
        0, 0, 0, 255,
        255, 255, 255, 255,
        127, 127, 127, 255,
        0, 0, 0, 0,
      ]);
      // block 1, px=0..3: idx=0(red), 1(blue), 2(2/3 red + 1/3 blue), 3(1/3 red + 2/3 blue)
      expect(Array.from(out.slice(row3 + 16, row3 + 32))).toEqual([
        255, 0, 0, 255,
        0, 0, 255, 255,
        170, 0, 85, 255,
        85, 0, 170, 255,
      ]);
    });

    it('DXT5 (format 21) 与 DXT3 (format 19) 在非 4 倍数尺寸 (6x6) 下不越界且正确写入', () => {
      // 6x6 => 2x2 blocks
      const blocks = new Uint8Array(4 * 16);
      for (let i = 0; i < blocks.length; i++) blocks[i] = (i * 53 + 11) & 0xff;
      // block 0 alpha0 <= alpha1 (5-alpha), block 1 alpha0 > alpha1 (7-alpha)
      blocks[0] = 40; blocks[1] = 200;
      blocks[16] = 220; blocks[17] = 30;
      const out5 = new Uint8Array(6 * 6 * 4);
      DXTTextureDecode.decode(out5, 6, 6, blocks, 21);
      // 至少部分非零像素，且不抛错
      let sum = 0;
      for (let i = 0; i < out5.length; i++) sum += out5[i]!;
      expect(sum).toBeGreaterThan(0);

      const out3 = new Uint8Array(6 * 6 * 4);
      DXTTextureDecode.decode(out3, 6, 6, blocks, 19);
      // block 0, byte 0 = blocks[0] = 40 = 0x28 -> lo=8->0x88(136), hi=0x20->0x22(34)
      const row5 = 5 * 6 * 4;
      expect(out3[row5 + 3]).toBe(0x88);
      expect(out3[row5 + 7]).toBe(0x22);
    });
  });

  describe('bakeMercatorOffsets 精度对齐', () => {
    it('与直接调用 enuToLngLat + mercatorFromLngLat 逐顶点误差 < 1e-7', () => {
      const anchor = { lon: 116.3912, lat: 39.9067, height: 42.5 };
      const center = { x: 1200, y: -800, z: 15 };
      const positions = new Float32Array([
        0, 0, 0,
        25000, 18000, 120,
        -30000, -22000, -10,
        100000, 90000, 500,
      ]);
      const out = bakeMercatorOffsets(positions, 4, anchor, center, 3);
      const [cLon, cLat] = enuToLngLat(anchor, center.x, center.y);
      const cMerc = mercatorFromLngLat(cLon, cLat, anchor.height + center.z);
      for (let i = 0; i < 4; i++) {
        const [vLon, vLat] = enuToLngLat(anchor, positions[i * 3]!, positions[i * 3 + 1]!);
        const vMerc = mercatorFromLngLat(vLon, vLat, anchor.height + positions[i * 3 + 2]!);
        expect(Math.abs(out[i * 3]! - (vMerc.x - cMerc.x))).toBeLessThan(1e-7);
        expect(Math.abs(out[i * 3 + 1]! - (vMerc.y - cMerc.y))).toBeLessThan(1e-7);
        expect(Math.abs(out[i * 3 + 2]! - (vMerc.z - cMerc.z))).toBeLessThan(1e-7);
      }
    });
  });

  describe('GaussianSplat decodeScale / decodeRotation 逐值对齐', () => {
    it('覆盖全部 0..255 字节值与公式完全一致', () => {
      const bytes = new Uint8Array(256 * 4);
      for (let i = 0; i < 256; i++) {
        bytes[i * 4] = i;
        bytes[i * 4 + 1] = 255 - i;
        bytes[i * 4 + 2] = (i * 7) & 0xff;
      }
      const scales = decodeScale(bytes, 4, 0, 256);
      for (let i = 0; i < 256; i++) {
        expect(scales[i * 3]).toBe(Math.fround(Math.exp(i / 16 - 10)));
        expect(scales[i * 3 + 1]).toBe(Math.fround(Math.exp((255 - i) / 16 - 10)));
      }
      const rots = decodeRotation(bytes, 4, 0, 256);
      for (let i = 0; i < 256; i++) {
        const len2 =
          rots[i * 4]! ** 2 + rots[i * 4 + 1]! ** 2 + rots[i * 4 + 2]! ** 2 + rots[i * 4 + 3]! ** 2;
        expect(len2).toBeCloseTo(1, 5);
      }
    });
  });

  describe('mergeVerticesByPosition 拓扑与首次代表点保序', () => {
    it('重合顶点归并到首次出现的顶点并正确重映射索引', () => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute(
        'position',
        new THREE.Float32BufferAttribute([
          0, 0, 0,
          1, 0, 0,
          0.00001, 0, 0, // 与 v0 合并
          1, 1, 0,
        ], 3)
      );
      geo.setIndex([0, 1, 2, 2, 1, 3]);
      const welded = mergeVerticesByPosition(geo, 1e-3);
      expect(welded.getAttribute('position').count).toBe(3);
      expect(Array.from(welded.getIndex()!.array)).toEqual([0, 1, 0, 0, 1, 2]);
    });
  });

  describe('PickService.getFeatureBounds 与 smidMeshes 索引路径一致', () => {
    it('命中 smidMeshes 时结果与全表扫描一致，未建索引时自动回退', () => {
      const smidMeshes = new Map<number, Set<THREE.Mesh>>();
      const fsm = new FeatureStyleManager(() => 3.2, () => {}, () => {});
      const picks = new PickService({
        picker: null,
        camera: null,
        scene: null,
        canvas: null,
        style: { floorHeight: 3.2 },
        sceneAnchor: {
          x: 0.5,
          y: 0.5,
          altitude: 0,
          meterInMercator: 1e-7,
          meterInMercatorEast: 1e-7,
          meterInMercatorNorth: 1e-7,
        },
        datasets: new Map(),
        featureStyleManager: fsm,
        smidMeshes,
        lngLatFromWorld: (x, y) => [x * 360 - 180, 90 - y * 180],
        toCanonicalScene: (p) => p,
        gpuPathPoseAt: () => null,
        isFeatureHidden: () => false,
      });

      const m = new THREE.Mesh(new THREE.BoxGeometry(10, 20, 30), new THREE.MeshBasicMaterial());
      m.position.set(100, 50, 0);
      m.updateMatrixWorld();
      m.userData = {
        pickId: 1,
        geoRef: { pickInfo: { 42: { batchId: 0, segments: [{ vertexOffset: 0, vertexCount: 24 }] } } },
      };
      picks.pickables.set(1, { datasetId: 'd', mesh: m, tile: 't', skeletonName: 's' });

      // 未填 smidMeshes（回退路径）
      const fallbackBounds = picks.getFeatureBounds(42);
      expect(fallbackBounds).not.toBeNull();

      // 填入 smidMeshes（快速索引路径）
      smidMeshes.set(42, new Set([m]));
      const indexedBounds = picks.getFeatureBounds(42);
      expect(indexedBounds).toEqual(fallbackBounds);
      expect(picks.getFeatureBounds(999)).toBeNull();
    });
  });

  describe('FeatureStyleManager filter.predicate / include / exclude 与 commitCrossFade', () => {
    it('predicate 与 include/exclude 组合结果精确一致', () => {
      const pos = new Float32Array([
        // smid 1 (height 10)
        0, 0, 0,  1, 0, 0,  0, 1, 10,
        // smid 2 (height 30)
        2, 0, 0,  3, 0, 0,  2, 1, 30,
        // smid 3 (height 40)
        4, 0, 0,  5, 0, 0,  4, 1, 40,
      ]);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8]);
      const mat = createStyledMaterial({});
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData.geoRef = {
        pickInfo: {
          1: { batchId: 0, segments: [{ vertexOffset: 0, vertexCount: 3 }] },
          2: { batchId: 1, segments: [{ vertexOffset: 3, vertexCount: 3 }] },
          3: { batchId: 2, segments: [{ vertexOffset: 6, vertexCount: 3 }] },
        },
      };

      const fsm = new FeatureStyleManager(() => 3.2, () => {}, () => {});
      fsm.filter = {
        include: [1, 2],
        predicate: (a) => ((a.height as number) ?? 0) > 20,
      };
      fsm.applyOverridesToMesh(mesh);

      const tex = mat.userData.uBatchTex.value as THREE.DataTexture;
      const data = tex.image.data as Float32Array;
      // smid 1 (batch 0): height=10 <= 20 -> hidden (-1e6)
      expect(data[0 * 4 + 3]).toBeLessThan(-1e5);
      // smid 2 (batch 1): in include & height=30 > 20 -> visible (0)
      expect(data[1 * 4 + 3]).toBe(0);
      // smid 3 (batch 2): not in include -> hidden
      expect(data[2 * 4 + 3]).toBeLessThan(-1e5);
    });
  });

  describe('TileBudget.trimBudget 淘汰顺序等价性', () => {
    it('按 先父后叶 → 不可见优先 → lastSeen 最旧 → distance 最远 淘汰', () => {
      const nodes = new Map<string, TileNode>();
      const evicted: string[] = [];
      const mk = (url: string, visible: boolean, lastSeen: number, distance: number): TileNode => {
        const g = new THREE.Group();
        g.visible = visible;
        return {
          url,
          group: g,
          sphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
          rangeMode: 1,
          rangeValue: 16,
          childUrl: null,
          childUrls: [],
          needRefine: false,
          lastSeen,
          distance,
          stats: { meshes: 1, vertices: 10, triangles: 5, memory: 100 },
        };
      };
      nodes.set('a', mk('a', false, 10, 50));
      nodes.set('b', mk('b', false, 5, 10));
      nodes.set('c', mk('c', false, 5, 200));
      nodes.set('d', mk('d', true, 1, 999));

      const budget = new TileBudget({
        nodes,
        pending: new Set(),
        textureCache: new Map(),
        stats: { tiles: 4, meshes: 4, vertices: 40, triangles: 20, loading: 0, memory: 0, degradations: [] },
        parentOf: new Map(),
        onTileRemoved: (n) => evicted.push(n.url),
        maxTiles: () => 2,
        maxTriangles: () => Infinity,
        maxMemory: () => Infinity,
        hardCap: () => 10,
        lodTransition: () => 'binary',
      });
      budget.trimBudget();
      // 不可见里 lastSeen=5 优先，同 lastSeen 下 distance=200 ('c') 先于 10 ('b')
      expect(evicted).toEqual(['c', 'b']);
      expect(nodes.has('a')).toBe(true);
      expect(nodes.has('d')).toBe(true);
    });
  });

  describe('TileVisibility 稳态更新正确性', () => {
    it('无淡入子瓦时父瓦隐藏、子瓦显示', () => {
      const nodes = new Map<string, TileNode>();
      const parentOf = new Map<string, string>();
      const mkGroup = (fade: number) => {
        const g = new THREE.Group();
        const m = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
        m.material.userData = { uTileFade: { value: fade } };
        g.add(m);
        return g;
      };
      nodes.set('root', {
        url: 'root',
        group: mkGroup(1),
        sphere: { center: { x: 0, y: 0, z: 0 }, radius: 50 },
        rangeMode: 1,
        rangeValue: 10,
        childUrl: 'child',
        childUrls: ['child'],
        needRefine: true,
        lastSeen: 0,
        distance: 10,
      });
      nodes.set('child', {
        url: 'child',
        group: mkGroup(1),
        sphere: { center: { x: 0, y: 0, z: 0 }, radius: 25 },
        rangeMode: 1,
        rangeValue: 10,
        childUrl: null,
        childUrls: [],
        parentUrl: 'root',
        needRefine: false,
        lastSeen: 0,
        distance: 10,
      });
      parentOf.set('child', 'root');

      let frame = 0;
      const vis = new TileVisibility({
        nodes,
        failed: new Set(),
        pending: new Set(),
        rootUrls: ['root'],
        parentOf,
        primaryNodes: new Set(),
        fallbackNodes: new Set(),
        fallbackOffset: { factor: 1, units: 1 },
        lodRangeScale: () => 1,
        lodTransition: () => 'binary',
        renderOrder: () => 0,
        beginFrame: () => ++frame,
        frame: () => frame,
        enqueue: () => false,
        trimBudget: () => false,
      });
      vis.update([0, 0, 50], Math.PI / 4, 800, () => true, { visibleCull: true });
      expect(nodes.get('root')!.group.visible).toBe(false);
      expect(nodes.get('child')!.group.visible).toBe(true);
    });
  });
});
