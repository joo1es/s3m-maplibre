import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { assembleTileGeometry } from '../../packages/s3m-three/src/core/TileGeometry';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import type { ParsedTile } from '../../packages/s3m-three/src/core/types';

function makeTriGeo(offsetX: number, passName: string, alpha = 1) {
  const pos = new Float32Array([
    offsetX, 0, 0,
    offsetX + 1, 0, 0,
    offsetX, 1, 0,
  ]);
  const col = new Uint8Array([
    255, 255, 255, Math.round(alpha * 255),
    255, 255, 255, Math.round(alpha * 255),
    255, 255, 255, Math.round(alpha * 255),
  ]);
  return {
    vertexPackage: {
      verticesCount: 3,
      instanceIndex: -1,
      instanceMode: 0,
      instanceCount: 0,
      vertexAttributes: [
        {
          semantic: 'position',
          components: 3,
          dtype: 'f32',
          stride: 12,
          offsetInBytes: 0,
          data: new Uint8Array(pos.buffer),
        },
        {
          semantic: 'color',
          components: 4,
          dtype: 'u8',
          stride: 4,
          offsetInBytes: 0,
          data: col,
        },
      ],
    },
    indexPackages: [
      {
        indexCount: 3,
        indexType: 0,
        useIndex: 1,
        primitiveType: 4,
        indices: new Uint16Array([0, 1, 2]),
        passNames: [passName],
      },
    ],
  };
}

describe('等效无贴图不透明材质合批（白模多材质 Draw Call 合并）', () => {
  test('多个名称不同但渲染态完全一致的无贴图不透明白模材质自动合批为 1 个图元', async () => {
    const tile: ParsedTile = {
      version: 3,
      compressedType: 0,
      options: 0,
      groupNode: {
        pageLods: [
          {
            rangeMode: 2,
            rangeValue: 20,
            boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 10 },
            childTile: '',
            geodes: [
              { matrix: null, skeletonNames: ['g_wall1', 'g_wall2', 'g_top', 'g_empty'] },
            ],
          },
        ],
      },
      geoPackage: {
        g_wall1: makeTriGeo(0, 'CityBuiMat1'),
        g_wall2: makeTriGeo(2, 'CityBuiMat2'),
        g_top: makeTriGeo(4, 'TOPMat'),
        g_empty: makeTriGeo(6, 'OSGBEmpty'),
      } as any,
      textures: {},
      materials: {
        material: [
          {
            material: {
              id: 'CityBuiMat1',
              diffuse: { r: 1, g: 1, b: 1, a: 1 },
              specular: { r: 1, g: 1, b: 1, a: 1 },
              shininess: 0,
              alphaMode: 'opaque',
              cullMode: 'none',
              textureunitstates: [{ textureunitstate: { id: '', url: '' } }],
            },
          },
          {
            material: {
              id: 'CityBuiMat2',
              diffuse: { r: 1, g: 1, b: 1, a: 1 },
              specular: { r: 1, g: 1, b: 1, a: 1 },
              shininess: 0,
              alphaMode: 'opaque',
              cullMode: 'none',
              textureunitstates: [{ textureunitstate: { id: '', url: '' } }],
            },
          },
          {
            material: {
              id: 'TOPMat',
              diffuse: { r: 1, g: 1, b: 1, a: 1 },
              shininess: 0,
              alphaMode: 'opaque',
              cullMode: 'none',
              textureunitstates: [{ textureunitstate: { id: '', url: '' } }],
            },
          },
          {
            material: {
              id: 'OSGBEmpty',
              diffuse: { r: 1, g: 1, b: 1, a: 1 },
              specular: { r: 0, g: 0, b: 0, a: 0 },
              shininess: 0,
              alphaMode: 'opaque',
              cullMode: 'none',
              textureunitstates: [],
            },
          },
        ],
      } as any,
    };

    const asm = assembleTileGeometry(tile, { batching: true });
    expect(asm.primitives.length).toBe(1);
    expect(asm.primitives[0]!.vertexCount).toBe(12);
    expect(asm.primitives[0]!.batchedFrom).toBe(4);
    expect(asm.stats.originalMeshes).toBe(4);

    // 关闭合批仍保持 4 个独立图元
    const unbatched = assembleTileGeometry(tile, { batching: false });
    expect(unbatched.primitives.length).toBe(4);

    // 经 buildTileObjects 只生成 1 个 Mesh
    const built = await buildTileObjects(tile, { batching: true });
    expect(built.stats.meshes).toBe(1);
  });

  test('颜色 / 粗糙度 / 裁剪面 / 贴图 / PBR / 水面 / 透明 / 顶点半透明不同的材质绝不误合批', () => {
    const tile: ParsedTile = {
      version: 3,
      compressedType: 0,
      options: 0,
      groupNode: {
        pageLods: [
          {
            rangeMode: 1,
            rangeValue: 100,
            boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 50 },
            childTile: '',
            geodes: [
              {
                matrix: null,
                skeletonNames: [
                  'g_white',
                  'g_red',
                  'g_shiny',
                  'g_back',
                  'g_tex',
                  'g_pbr',
                  'g_water',
                  'g_blend',
                  'g_valpha',
                ],
              },
            ],
          },
        ],
      },
      geoPackage: {
        g_white: makeTriGeo(0, 'M_White'),
        g_red: makeTriGeo(2, 'M_Red'),
        g_shiny: makeTriGeo(4, 'M_Shiny'),
        g_back: makeTriGeo(6, 'M_Back'),
        g_tex: makeTriGeo(8, 'M_Tex'),
        g_pbr: makeTriGeo(10, 'M_Pbr'),
        g_water: makeTriGeo(12, 'M_Water'),
        g_blend: makeTriGeo(14, 'M_Blend'),
        g_valpha: makeTriGeo(16, 'M_White', 0.5),
      } as any,
      textures: {},
      materials: {
        material: [
          { material: { id: 'M_White', diffuse: { r: 1, g: 1, b: 1, a: 1 }, shininess: 0, alphaMode: 'opaque', cullMode: 'none' } },
          { material: { id: 'M_Red', diffuse: { r: 1, g: 0, b: 0, a: 1 }, shininess: 0, alphaMode: 'opaque', cullMode: 'none' } },
          { material: { id: 'M_Shiny', diffuse: { r: 1, g: 1, b: 1, a: 1 }, shininess: 64, alphaMode: 'opaque', cullMode: 'none' } },
          { material: { id: 'M_Back', diffuse: { r: 1, g: 1, b: 1, a: 1 }, shininess: 0, alphaMode: 'opaque', cullMode: 'CULL_BACK' } },
          { material: { id: 'M_Tex', diffuse: { r: 1, g: 1, b: 1, a: 1 }, textureunitstates: [{ textureunitstate: { id: 'tex0' } }] } },
          { material: { id: 'M_Pbr', type: 'PBR', metallicFactor: 0.8, roughnessFactor: 0.2 } },
          { material: { id: 'M_Water', diffuse: { r: 1, g: 1, b: 1, a: 1 }, textureunitstates: [{ textureunitstate: { id: '103.water' } }] } },
          { material: { id: 'M_Blend', diffuse: { r: 1, g: 1, b: 1, a: 0.5 }, alphaMode: 'blend' } },
        ],
      } as any,
    };

    const asm = assembleTileGeometry(tile, { batching: true });
    expect(asm.primitives.length).toBe(9);
  });
});

describe('多根大城市场景拉远与边界正确性', () => {
  test('rootVolumeOf 按 OBB 半轴长度算外接球半径，不再缩水一半或因旋转反向分量抵消', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/config')) {
        return new Response(
          JSON.stringify({
            version: 3.0,
            dataType: 'Vector',
            position: { x: 106.527, y: 29.556, z: 0, units: 'Degree' },
            rootTiles: [
              {
                // 离锚点近的块会在 init() 同步加载
                url: './near.s3mb',
                boundingbox: {
                  center: { x: 0, y: 0, z: 0 },
                  xExtent: { x: 100, y: 0, z: 0 },
                  yExtent: { x: 0, y: 100, z: 0 },
                  zExtent: { x: 0, y: 0, z: 10 },
                },
              },
              {
                // 旋转 OBB（带反向分量），真实外接球半径 = hypot(|xExtent|, |yExtent|, |zExtent|)
                url: './far.s3mb',
                boundingbox: {
                  center: { x: -14463, y: -15534, z: 10 },
                  xExtent: { x: 1866.7, y: -126.0, z: 1.0 },
                  yExtent: { x: 102.1, y: 1512.5, z: 1.5 },
                  zExtent: { x: 0, y: 0, z: 54.1 },
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(new Uint8Array(0), { status: 200 });
    }) as typeof fetch;

    try {
      const ts = new S3MTileset({
        configUrl: 'https://example.com/cq/config',
        lazyRoots: true,
        nonBlockingInit: true,
        buildTile: async () => ({ group: new THREE.Group(), stats: {} as any, objects: [] }),
        onError: () => {},
      });
      await ts.init();
      const cands = (ts as any)._rootCandidates as Array<{ url: string; radius: number }>;
      const far = cands.find((c) => c.url.endsWith('/far.s3mb'));
      expect(far).toBeDefined();
      const expected = Math.hypot(
        Math.hypot(1866.7, -126.0, 1.0),
        Math.hypot(102.1, 1512.5, 1.5),
        Math.hypot(0, 0, 54.1)
      );
      expect(far!.radius).toBeCloseTo(expected, 1);
      ts.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('可见根瓦片数超过默认 maxTiles / hardCap 时绝不淘汰在显根（杜绝拉远后淘汰↔重下死循环）', () => {
    const ts = new S3MTileset({ configUrl: 'http://example.com/config.json', maxTiles: 4, lodRangeScale: 1 });
    // hardCap = 4 + 8 = 12；制造 15 个全在视锥内的可见根瓦片（模拟重庆 117 根 > 默认 64/96）
    const removed: string[] = [];
    (ts as any)._onTileRemoved = (n: { url: string }) => removed.push(n.url);

    for (let i = 0; i < 15; i++) {
      const url = `http://example.com/root_${i}.s3mb`;
      const g = new THREE.Group();
      g.visible = true;
      ts.rootUrls.push(url);
      (ts as any)._rootUrlSet.add(url);
      ts.nodes.set(url, {
        url,
        group: g,
        sphere: { center: { x: i * 1000, y: 0, z: 0 }, radius: 400 },
        rangeValue: 20,
        rangeMode: 2,
        childUrl: null,
        childUrls: [],
        state: 'ready',
        stats: { meshes: 1, vertices: 3, triangles: 1, memory: 64 },
      } as any);
    }

    ts.update([0, 0, 50000], Math.PI / 4, 800, () => true);

    expect(removed).toEqual([]);
    expect(ts.nodes.size).toBe(15);
    expect((ts as any)._rootCandidates.length).toBe(0);
  });

  test('拉远后 rangeValue=0 的不可见叶子子瓦片随父瓦片远端判据一起回收，不滞留显存', () => {
    const ts = new S3MTileset({ configUrl: 'http://example.com/config.json', lodRangeScale: 1 });
    const rootUrl = 'http://example.com/root.s3mb';
    const leafUrl = 'http://example.com/leaf.s3mb';

    const rootGroup = new THREE.Group();
    rootGroup.visible = true;
    const leafGroup = new THREE.Group();
    leafGroup.visible = false;

    ts.rootUrls.push(rootUrl);
    (ts as any)._rootUrlSet.add(rootUrl);
    ts.nodes.set(rootUrl, {
      url: rootUrl,
      group: rootGroup,
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 1500 },
      rangeMode: 2,
      rangeValue: 20,
      childUrl: leafUrl,
      childUrls: [leafUrl],
      declaredChildUrls: [leafUrl],
      state: 'ready',
      stats: { meshes: 1, vertices: 3, triangles: 1, memory: 64 },
    } as any);
    ts.nodes.set(leafUrl, {
      url: leafUrl,
      group: leafGroup,
      parentUrl: rootUrl,
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 1500 },
      rangeMode: 1,
      rangeValue: 0, // S3M 叶子瓦片标准形态：rangeValue = 0, childTile = ""
      childUrl: null,
      childUrls: [],
      state: 'ready',
      stats: { meshes: 1, vertices: 3, triangles: 1, memory: 64 },
    } as any);
    (ts as any)._parentOf.set(leafUrl, rootUrl);
    (ts as any)._enqueue = () => false;

    // 相机拉远到 40 km：root SSE 远小于 6*0.8=4.8px，root 保持显示，rangeValue=0 的不可见叶子必须被回收
    ts.update([0, 0, 40000], Math.PI / 4, 800, () => true);

    expect(ts.nodes.has(rootUrl)).toBe(true);
    expect(ts.nodes.has(leafUrl)).toBe(false);
  });
});

describe('点云分类码着色兜底（MeshOpt 全黑占位 color + classification）', () => {
  function makePointCloudTile(colors: number[], classCodes: number[]) {
    const n = classCodes.length;
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      pos[i * 3] = i;
      pos[i * 3 + 1] = 0;
      pos[i * 3 + 2] = i * 2;
    }
    const clsF32 = new Float32Array(classCodes);
    return {
      version: 3.01,
      compressedType: 1,
      options: 0,
      groupNode: {
        pageLods: [
          {
            rangeMode: 1,
            rangeValue: 100,
            boundingSphere: { center: { x: 0, y: 0, z: 0 }, radius: 50 },
            childTile: '',
            geodes: [{ matrix: null, skeletonNames: ['pc0'] }],
          },
        ],
      },
      geoPackage: {
        pc0: {
          vertexPackage: {
            verticesCount: n,
            instanceIndex: -1,
            instanceMode: 0,
            instanceCount: 0,
            vertexAttributes: [
              { semantic: 'position', components: 3, dtype: 'f32', stride: 12, offsetInBytes: 0, data: new Uint8Array(pos.buffer) },
              { semantic: 'color', components: 4, dtype: 'u8', stride: 4, offsetInBytes: 0, data: new Uint8Array(colors) },
              // 还原 MeshOpt POINT_CLASSIFICATION 真实形态：4 字节 IEEE-754 float 编码为 u8×4
              { semantic: 'classification', components: 4, dtype: 'u8', stride: 4, offsetInBytes: 0, data: new Uint8Array(clsF32.buffer) },
            ],
          },
          indexPackages: [],
        },
      },
      textures: {},
      materials: {},
    } as unknown as ParsedTile;
  }

  test('点云顶点色全黑 (0,0,0,255) 且带 float32 classification 时，自动按 ASPRS 分类色带着色', () => {
    const tile = makePointCloudTile(
      [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255],
      [2, 5, 18] // 2=地面棕, 5=高植被绿, 18=高噪声红
    );
    const asm = assembleTileGeometry(tile);
    const col = asm.primitives[0]!.attributes.aColor.array;
    // 点 0 (class 2 地面)：不再是全黑
    expect(col[0]! + col[1]! + col[2]!).toBeGreaterThan(0.5);
    // 点 1 (class 5 植被)：绿色通道主导
    expect(col[5]!).toBeGreaterThan(col[4]!);
    expect(col[5]!).toBeGreaterThan(col[6]!);
    // 点 2 (class 18 铁塔/高噪声)：红色通道主导
    expect(col[8]!).toBeGreaterThan(col[9]!);
    expect(col[8]!).toBeGreaterThan(col[10]!);
  });

  test('点云自带有效非黑 RGB 顶点色时保持原色不变，绝不被分类码覆盖', () => {
    const tile = makePointCloudTile(
      [10, 20, 200, 255, 0, 0, 0, 255],
      [2, 5]
    );
    const asm = assembleTileGeometry(tile);
    const col = asm.primitives[0]!.attributes.aColor.array;
    expect(col[0]!).toBeCloseTo(10 / 255, 3);
    expect(col[1]!).toBeCloseTo(20 / 255, 3);
    expect(col[2]!).toBeCloseTo(200 / 255, 3);
    expect(col[4]!).toBe(0);
    expect(col[5]!).toBe(0);
    expect(col[6]!).toBe(0);
  });
});

describe('大瓦片流式下载活跃保活（防 40MB 瓦片被固定总超时误杀导致画面缺块）', () => {
  test('持续收到分块数据的超大瓦片总耗时超过 tileTimeoutMs 仍完整成功，且本地解析不再被网络超时中止', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/config')) {
        return new Response(
          JSON.stringify({
            version: 3.01,
            position: { x: 118.14, y: 48.33, z: 0, units: 'Degree' },
            rootTiles: [{ url: './big.s3mb' }],
          }),
          { status: 200 }
        );
      }
      // 模拟 40MB 大瓦片：共 6 个分块，每 35ms 到一块（总计 ~210ms > tileTimeoutMs=90ms），但从未静默卡死
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let i = 0; i < 6; i++) {
            if (init?.signal?.aborted) {
              controller.error(new DOMException('Aborted', 'AbortError'));
              return;
            }
            await new Promise((r) => setTimeout(r, 35));
            if (init?.signal?.aborted) {
              controller.error(new DOMException('Aborted', 'AbortError'));
              return;
            }
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          }
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    try {
      const ts = new S3MTileset({
        configUrl: 'https://example.com/sng/config',
        tileTimeoutMs: 90,
        maxRetries: 0,
        useWorker: false,
        buildTile: async () => ({
          group: new THREE.Group(),
          stats: { meshes: 1, vertices: 3, triangles: 1, textures: 0, instanced: 0, edgeLines: 0, skipped: [] },
          objects: [],
        }),
        onError: () => {},
      });
      // 模拟大瓦片本地解析耗时 130ms（> tileTimeoutMs=90ms），此时字节早已下完，绝不该被网络超时打断
      (ts as any)._parseClassicTile = async (buf: ArrayBuffer) => {
        expect(buf.byteLength).toBe(24);
        await new Promise((r) => setTimeout(r, 130));
        return {
          tile: {
            version: 3.01,
            compressedType: 1,
            options: 0,
            groupNode: { pageLods: [] },
            geoPackage: {},
            textures: {},
            materials: {},
          },
        };
      };
      await ts.init();
      expect(ts.nodes.size).toBe(1);
      expect(ts.failed.size).toBe(0);
      ts.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('真正半开静默卡死的连接仍严格在 tileTimeoutMs 内超时中止', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/config')) {
        return new Response(
          JSON.stringify({
            version: 3.01,
            position: { x: 118.14, y: 48.33, z: 0, units: 'Degree' },
            rootTiles: [{ url: './stalled.s3mb' }],
          }),
          { status: 200 }
        );
      }
      // 模拟半开连接：永远不返回任何字节，仅在 signal abort 时退出
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    }) as typeof fetch;

    try {
      const ts = new S3MTileset({
        configUrl: 'https://example.com/sng/config',
        tileTimeoutMs: 70,
        maxRetries: 0,
        useWorker: false,
        buildTile: async () => ({
          group: new THREE.Group(),
          stats: { meshes: 1, vertices: 3, triangles: 1, textures: 0, instanced: 0, edgeLines: 0, skipped: [] },
          objects: [],
        }),
        onError: () => {},
      });
      await ts.init();
      expect(ts.nodes.size).toBe(0);
      expect(ts.failed.size).toBe(1);
      expect(ts._getDiagnostics().timedOut).toBeGreaterThanOrEqual(1);
      ts.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
