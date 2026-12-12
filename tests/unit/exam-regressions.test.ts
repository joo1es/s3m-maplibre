import { describe, expect, test } from 'bun:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { MeshoptEncoder } from 'meshoptimizer';
import { BinaryReader } from '../../packages/s3m-three/src/core/BinaryReader';
import {
  MeshOptSemantic,
  parseMeshOptGeometry,
} from '../../packages/s3m-three/src/core/MeshOpt';
import { parseSkeletons } from '../../packages/s3m-three/src/core/S3MBParser';
import { parseS3M1 } from '../../packages/s3m-three/src/core/S3M1Parser';
import type { VertexPackage } from '../../packages/s3m-three/src/core/types';
import {
  S3MTileset,
  classifyDatasetKind,
  parseConfigText,
} from '../../packages/s3m-three/src/tileset/S3MTileset';
import { resolveAnchor } from '../../packages/s3m-three/src/tileset/config';

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return b;
}

function f32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, v, true);
  return b;
}

function f64(v: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, v, true);
  return b;
}

function u16Arr(vals: number[]): Uint8Array {
  const b = new Uint8Array(vals.length * 2);
  const dv = new DataView(b.buffer);
  vals.forEach((v, i) => dv.setUint16(i * 2, v, true));
  return b;
}

function pad4(buf: Uint8Array): Uint8Array {
  const rem = buf.byteLength % 4;
  return rem === 0 ? buf : concatBytes(buf, new Uint8Array(4 - rem));
}

function s3mString(str: string): Uint8Array {
  const bytes = new TextEncoder().encode(str);
  return concatBytes(u32(bytes.byteLength), bytes);
}

describe('P0-1: 过滤 rootTiles 中的退化目录占位条目', () => {
  test('XML parseConfigText 过滤 ../../../../ 退化路径，保留有效瓦片', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<SuperMapCache>
  <sml:FileType>OSGBCacheFile</sml:FileType>
  <sml:Position><sml:X>116.4</sml:X><sml:Y>39.9</sml:Y><sml:Z>0</sml:Z></sml:Position>
  <sml:Files><sml:FileName>../../../../../../../../</sml:FileName></sml:Files>
  <sml:Files><sml:FileName>./Tile_0/Tile_0.s3m</sml:FileName></sml:Files>
</SuperMapCache>`;
    const cfg = parseConfigText(xml);
    const roots = cfg.rootTiles as Array<{ url: string }>;
    expect(roots.map((r) => r.url)).toEqual(['./Tile_0/Tile_0.s3m']);
  });

  test('S3MTileset.init 跳过 JSON tiles 中以 / 结尾的退化占位 URL，不请求站点首页', async () => {
    const requested: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith('/config')) {
        return new Response(
          JSON.stringify({
            version: 3.0,
            dataType: 'ArtificialModel',
            position: { x: 116.4, y: 39.9, z: 0, units: 'Degree' },
            tiles: [
              {
                boundingbox: {
                  center: { x: 0, y: 0, z: 0 },
                  xExtent: { x: 0, y: 0, z: 0 },
                  yExtent: { x: 0, y: 0, z: 0 },
                  zExtent: { x: 0, y: 0, z: 0 },
                },
                url: '../../../../',
              },
              { url: './Tile_0/Tile_0.s3mb' },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(new Uint8Array(0), { status: 404 });
    }) as typeof fetch;

    try {
      const ts = new S3MTileset({
        configUrl: 'https://example.com/realspace/services/3D-Pipe/rest/realspace/datas/pipe/config',
        buildTile: async () => ({ group: {} as any, stats: {} }),
        onError: () => {},
      });
      await ts.init();
      expect(ts.rootUrls).toEqual([
        'https://example.com/realspace/services/3D-Pipe/rest/realspace/datas/pipe/Tile_0/Tile_0.s3mb',
      ]);
      expect(requested.some((u) => u === 'https://example.com/realspace/services/3D-Pipe/')).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('P0-2: MeshOpt 支持 S3M 3.01 点云 0x10000 语义', () => {
  test('MeshOptSemantic 包含 POINT_CLASSIFICATION = 0x10000 且能无损解码 float32 分类码', async () => {
    expect((MeshOptSemantic as Record<string, number>).POINT_CLASSIFICATION).toBe(0x10000);
    await MeshoptEncoder.ready;

    const src = new Float32Array([2.0, 5.0]); // LAS: Ground(2), High Vegetation(5)
    const encoded = MeshoptEncoder.encodeVertexBuffer(
      new Uint8Array(src.buffer, src.byteOffset, src.byteLength),
      src.length,
      4
    );

    const block = concatBytes(
      u32(0), // compressOptions
      u32(1), // blockCount
      u32(src.length),
      f32(1),
      f64(0), f64(0), f64(0),
      ...Array.from({ length: 8 }, () => f64(0)),
      u32(1), // attrCount
      u32(0x10000), // semantic = POINT_CLASSIFICATION
      u32(1), // customId = 1 (1 × float32)
      u32(encoded.byteLength),
      pad4(encoded),
      u32(0), // descript string len = 0
      u32(0) // indexPackages count = 0
    );

    const vp: VertexPackage = {
      verticesCount: 0,
      vertexAttributes: [],
      attrLocation: {},
      instanceCount: 0,
      instanceMode: 0,
      instanceIndex: -1,
    };
    const br = new BinaryReader(block.buffer.slice(block.byteOffset, block.byteOffset + block.byteLength));
    const res = await parseMeshOptGeometry(br, vp);
    expect(res.info.streams.some((s) => s.semantic === 'classification')).toBe(true);
    const attr = vp.vertexAttributes.find((a) => a.semantic === 'classification');
    expect(attr).toBeDefined();
    const decoded = new Float32Array(attr!.data.buffer, attr!.data.byteOffset, 2);
    expect([...decoded]).toEqual([2, 5]);
  });
});

describe('P0-3: S3MB v2 骨架段遵守 streamSize 边界，不越界读取', () => {
  test('骨架末尾存在未声明长度的 AABB（首 dword=0xFB220000）时不抛 RangeError 并精准对齐到 secColor', async () => {
    // 构造一个最简 v2 标准骨架：1 骨架，name="g0"，0 顶点，0 索引包
    // 再紧跟 50 字节未声明长度的尾部数据（前 4 字节为 0xFB220000），streamSize 为精确骨架段长，
    // 骨架段之后再跟 secColor (size=4 + 4 字节负载) 与 trailingSentinel
    const body = concatBytes(
      u32(1), // count = 1
      pad4(s3mString('g0')),
      u32(1), // tag = VertexTag.STANDARD (1)
      u32(0), // vertexOptions
      u32(0), // verticesCount = 0
      u32(0), // vertexDimension = 0
      u32(0), // vertexStride = 0
      u32(0), // normalsCount = 0
      u32(0), // colorsCount = 0
      u32(0), // secondColorsCount = 0
      u32(0), // texCoordCount = 0
      u32(0), // instanceCount = 0
      u32(0), // indexPackageCount = 0
      // 模拟 3D-XinBaiMo/一般家屋 尾部 2 字节 + 48 字节 AABB，其中前 4 字节为 0xFB220000
      u32(0xfb220000),
      new Uint8Array(46)
    );
    const secColor = concatBytes(u32(4), u32(0xdeadbeef));
    const trailingSentinel = u32(0x12345678);
    const full = concatBytes(u32(body.byteLength), body, secColor, trailingSentinel);
    const r = new BinaryReader(full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength));

    const geo = await parseSkeletons(r, 2);
    expect(Object.keys(geo)).toEqual(['g0']);
    // 读完骨架段 + secColor 后，指针必须精确停在 trailingSentinel 处
    expect(r.u32()).toBe(0x12345678);
  });
});

describe('P0-4: S3M 1.x 支持同一网格多个索引包（如三角形 + 线框）', () => {
  test('pkgCount = 2（TRIANGLES + LINE_STRIP）能够定位索引头并解析出全部索引包', async () => {
    const xml = '<SuperMapCache><sml:GeoName>100</sml:GeoName></SuperMapCache>';
    const xmlBytes = new TextEncoder().encode(xml);

    // 1 个网格：3 个顶点 (vec3, stride=12) + 2 个索引包（TRIANGLES=4, LINE_STRIP=3）
    const V = 3;
    const verts = concatBytes(
      f32(0), f32(0), f32(0),
      f32(1), f32(0), f32(0),
      f32(0), f32(1), f32(0)
    );
    // 索引包 1: TRIANGLES (mark = 0x00040100), 3 个 u16 索引 -> 6 字节 -> align4 补 2 字节 -> [1, matId=11]
    const pkg1 = concatBytes(
      u32(3),
      u32(0x00040100),
      pad4(u16Arr([0, 1, 2])),
      u32(1),
      u32(11)
    );
    // 索引包 2: LINE_STRIP (mark = 0x00030100), 2 个 u16 索引 -> 4 字节 -> [1, matId=22]
    const pkg2 = concatBytes(
      u32(2),
      u32(0x00030100),
      u16Arr([0, 1]),
      u32(1),
      u32(22)
    );
    const geoBody = concatBytes(
      u32(1), // meshCount = 1
      u32(100), // geoName
      u32(7),
      u32(772),
      u32(V),
      u32(0),
      verts,
      u32(2), // pkgCount = 2!
      pkg1,
      pkg2
    );

    const uncomp = concatBytes(
      u32(xmlBytes.byteLength),
      pad4(xmlBytes),
      u32(geoBody.byteLength),
      geoBody,
      u32(0), // smallSize
      u32(4), // texSize
      u32(0) // texCount = 0
    );
    const zipped = deflateSync(uncomp);
    const file = concatBytes(u32(0x00000001), zipped);

    const tile = await parseS3M1(
      file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength),
      { inflate: inflateSync }
    );
    const entry = tile.geoPackage['SuperMapCache#100'];
    expect(entry).toBeDefined();
    expect(entry.indexPackages.length).toBe(2);
    expect(entry.indexPackages[0].primitiveType).toBe(4);
    expect(entry.indexPackages[0].passNames).toEqual(['11']);
    expect(entry.indexPackages[1].primitiveType).toBe(3);
    expect(entry.indexPackages[1].passNames).toEqual(['22']);
  });
});

describe('P2: classifyDatasetKind 与 parseConfigText 容错增强', () => {
  test('classifyDatasetKind 识别 OSGBTerrainFile / DEM / Terrain 为 terrain', () => {
    expect(classifyDatasetKind({ fileType: 'OSGBTerrainFile' })).toBe('terrain');
    expect(classifyDatasetKind({ cacheType: 'DEM' })).toBe('terrain');
    expect(classifyDatasetKind({ fileExtentName: 'Terrain' })).toBe('terrain');
    expect(classifyDatasetKind({ fileExtentName: 'Terrainz' })).toBe('terrain');
    expect(classifyDatasetKind({ cacheType: 'Image' })).toBe('imagery');
    expect(classifyDatasetKind({ fileType: 'OSGBCacheFile' })).toBe('model');
  });

  test('parseConfigText 对空文本和 ZIP/KMZ 压缩包抛出明确语义错误', () => {
    expect(() => parseConfigText('')).toThrow(/为空/);
    expect(() => parseConfigText('   \n\t  ')).toThrow(/为空/);
    expect(() => parseConfigText('PK\x03\x04\x14\x00test.kml')).toThrow(/ZIP|KMZ/);
  });
});

describe('Q1/Q2 告警降噪：不伪造 (0,0) 与无纹理不误报 UV 跳过', () => {
  test('Q1: XML 缺少 <Position> 时不伪造 (0,0)，resolveAnchor 静默取 geoBounds 中心且不打警告', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<SuperMapCache>
  <sml:Bounds>
    <sml:Left>116.3</sml:Left>
    <sml:Right>116.5</sml:Right>
    <sml:Bottom>39.8</sml:Bottom>
    <sml:Top>40.0</sml:Top>
  </sml:Bounds>
</SuperMapCache>`;
    const warns: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warns.push(args);
    try {
      const cfg = parseConfigText(xml);
      expect(cfg.position).toBeUndefined();
      const anchor = resolveAnchor(cfg);
      expect(anchor.lon).toBeCloseTo(116.4, 5);
      expect(anchor.lat).toBeCloseTo(39.9, 5);
      expect(warns.some((w) => String(w[0]).includes('position 与 geoBounds 不一致'))).toBe(false);
    } finally {
      console.warn = origWarn;
    }
  });

  test('Q2: S3M 1.x 版本 1 布局在瓦片不含任何纹理时跳过属性块不打 UV 警告', async () => {
    const xml = '<SuperMapCache><sml:GeoName>200</sml:GeoName></SuperMapCache>';
    const xmlBytes = new TextEncoder().encode(xml);
    const V = 3;
    const verts = concatBytes(
      f32(0), f32(0), f32(0),
      f32(1), f32(0), f32(0),
      f32(0), f32(1), f32(0)
    );
    // 在顶点与索引头之间插一段非 UV 属性块（如 16 字节法线/颜色占位），触发 skippedAttrs
    const nonUvAttrs = new Uint8Array(16);
    const pkg1 = concatBytes(
      u32(3),
      u32(0x00040100),
      pad4(u16Arr([0, 1, 2])),
      u32(1),
      u32(11)
    );
    const geoBody = concatBytes(
      u32(1),
      u32(200),
      u32(7),
      u32(772),
      u32(V),
      u32(0),
      verts,
      nonUvAttrs,
      u32(1),
      pkg1
    );
    const uncomp = concatBytes(
      u32(xmlBytes.byteLength),
      pad4(xmlBytes),
      u32(geoBody.byteLength),
      geoBody,
      u32(0),
      u32(4),
      u32(0) // texCount = 0（无纹理）
    );
    const file = concatBytes(u32(0x00000001), deflateSync(uncomp));

    const warns: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warns.push(args);
    try {
      await parseS3M1(
        file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength),
        { inflate: inflateSync }
      );
      expect(warns.some((w) => String(w[0]).includes('UV/法线/颜色属性块已跳过'))).toBe(false);
    } finally {
      console.warn = origWarn;
    }
  });
});

describe('3D-XinBaiMo 消失修复：rootVolumeOf 支持 AABB + 坏包围球纠偏', () => {
  test('S3MTileset.init 对 { boundingbox: { min, max } } AABB 根瓦片启用 lazyRoots 按需加载', async () => {
    const requested: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith('/config')) {
        return new Response(
          JSON.stringify({
            version: 2,
            dataType: 'BIM',
            position: { x: 139.59, y: 35.45, z: 0, units: 'Degree' },
            tiles: [
              {
                boundingbox: {
                  min: { x: 10000, y: 10000, z: -10 },
                  max: { x: 10200, y: 10200, z: 30 },
                },
                url: './far.s3mb',
              },
              {
                boundingbox: {
                  min: { x: -100, y: -100, z: -10 },
                  max: { x: 100, y: 100, z: 30 },
                },
                url: './near.s3mb',
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(new Uint8Array(0), { status: 404 });
    }) as typeof fetch;

    try {
      const ts = new S3MTileset({
        configUrl: 'https://example.com/datas/x/config',
        lazyRoots: true,
        buildTile: async () => ({ group: {} as any, stats: {} }),
        onError: () => {},
      });
      await ts.init();
      // lazyRoots 生效时只应立即请求离锚点最近的 near.s3mb，不应把 far.s3mb 也直接发出
      expect(requested.some((u) => u.endsWith('/near.s3mb'))).toBe(true);
      expect(requested.some((u) => u.endsWith('/far.s3mb'))).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('L0 叶子瓦片 boundingSphere.center 偏飞 2 倍（12km）时，按 geode.matrix 纠偏 node.sphere', async () => {
    const loadedNodes: Array<{ sphere: { center: { x: number; y: number; z: number }; radius: number } | null }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/config')) {
        return new Response(
          JSON.stringify({
            version: 2,
            dataType: 'BIM',
            position: { x: 139.59, y: 35.45, z: 0, units: 'Degree' },
            tiles: [{ url: './leaf.s3mb' }],
          }),
          { status: 200 }
        );
      }
      return new Response(new Uint8Array(16), { status: 200 });
    }) as typeof fetch;

    try {
      const ts = new S3MTileset({
        configUrl: 'https://example.com/datas/x/config',
        buildTile: async () => ({ group: {} as any, stats: {} }),
        onTile: (node) => loadedNodes.push(node),
        onError: () => {},
      });
      // 注入模拟解析器，返回与 3D-XinBaiMo L0 叶子瓦片完全一致的双倍坐标坏包围球
      (ts as any)._parseClassicTile = async () => ({
        tile: {
          version: 2,
          compressedType: 0,
          options: 0,
          groupNode: {
            pageLods: [
              {
                rangeValue: 0,
                rangeMode: 1,
                boundingSphere: {
                  center: { x: -6643, y: 23834, z: -30 }, // 坏：2 倍平移，偏飞 12km
                  radius: 395,
                },
                childTile: '',
                geodes: [
                  {
                    matrix: [
                      1, 0, 0, 0,
                      0, 1, 0, 0,
                      0, 0, 1, 0,
                      -3324, 11916, -12, 1,
                    ],
                    skeletonNames: ['g0'],
                  },
                ],
              },
            ],
          },
          geoPackage: {},
          textures: {},
          materials: { materials: [] },
          bytesRead: 16,
          bytesTotal: 16,
        },
      });
      await ts.init();
      expect(loadedNodes.length).toBe(1);
      const c = loadedNodes[0].sphere!.center;
      expect(c.x).toBeCloseTo(-3324, 0);
      expect(c.y).toBeCloseTo(11916, 0);
      expect(c.z).toBeCloseTo(-12, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('非阻塞首帧体验：S3MTilesetOptions.nonBlockingInit', () => {
  test('默认（不传）保持同步等待首块瓦片；传 nonBlockingInit: true 时不阻塞在首块瓦片下载', async () => {
    let releaseTile!: () => void;
    const tileGate = new Promise<void>((resolve) => {
      releaseTile = resolve;
    });
    const requested: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith('/config')) {
        return new Response(
          JSON.stringify({
            version: 3.0,
            dataType: 'ArtificialModel',
            position: { x: 106.52, y: 29.55, z: 0, units: 'Degree' },
            geoBounds: { left: 106.5, bottom: 29.5, right: 106.6, top: 29.6 },
            tiles: [{ url: './heavy_root.s3mb' }],
          }),
          { status: 200 }
        );
      }
      await tileGate;
      return new Response(new Uint8Array(0), { status: 404 });
    }) as typeof fetch;

    try {
      const ts = new S3MTileset({
        configUrl: 'https://example.com/datas/cq/config',
        nonBlockingInit: true,
        buildTile: async () => ({ group: {} as any, stats: {} }),
        onError: () => {},
      });

      // 首块瓦片尚未释放，nonBlockingInit: true 必须在 100ms 内完成 init() 并拿到锚点与根列表
      const winner = await Promise.race([
        ts.init().then(() => 'init-resolved'),
        new Promise<string>((r) => setTimeout(() => r('timed-out'), 100)),
      ]);
      expect(winner).toBe('init-resolved');
      expect(ts.anchor?.lon).toBeCloseTo(106.52, 2);
      expect(ts.rootUrls).toEqual(['https://example.com/datas/cq/heavy_root.s3mb']);
      expect(requested.some((u) => u.endsWith('/heavy_root.s3mb'))).toBe(true);
    } finally {
      releaseTile();
      globalThis.fetch = origFetch;
    }
  });
});
