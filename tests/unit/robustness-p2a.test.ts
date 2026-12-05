/**
 * P2-A 回归：瓦片调度 / Worker / 配置 / MapLibre 适配层。
 *
 * 每条都对应审计报告里一条「静默出错」的缺陷 —— 共同特征是**不报错、不抛异常**，
 * 只是画面或行为悄悄变错（全层同显、缓存永不淘汰、配置读成 0、fov 恒为 60°…）。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import { BlockAtlas } from '../../packages/s3m-three/src/tileset/BlockAtlas';
import { pickAtlasCandidate } from '../../packages/s3m-three/src/core/AtlasUpgrade';
import { parseConfigText, resolveAnchor } from '../../packages/s3m-three/src/tileset/config';
import { mergeTransfer } from '../../packages/s3m-three/src/worker/transferables';
import { resolveCameraEnu } from '../../packages/s3m-maplibre/src/cameraEnu';
import { enableMapLibreOrtho } from '../../packages/s3m-maplibre/src/maplibreOrtho';

/* ------------------------------------------------------------------ 瓦片树桩 */

function mockNode(url: string, rangeValue: number, childUrls: string[], parentUrl: string | null = null) {
  const group = new THREE.Group();
  group.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()));
  return {
    url,
    tile: { geoPackage: {} },
    group,
    sphere: { center: { x: 0, y: 0, z: 0 }, radius: 100 },
    rangeValue,
    rangeMode: 1,
    childUrls,
    childUrl: childUrls[0] ?? null,
    parentUrl,
    state: 'ready',
    needRefine: false,
    distance: 100,
    stats: { meshes: 1, vertices: 3, triangles: 1 },
  };
}

function makeTileset(): any {
  const ts = new S3MTileset({ configUrl: 'https://example.com/ds/config' } as any) as any;
  ts._load = () => Promise.resolve();
  return ts;
}

/* ------------------------------------------------ 1. 兜底不能把全层 LOD 同时点亮 */

describe('TileVisibility 兜底：每个位置只留一层', () => {
  /**
   * 父引用子、子又引用父（淘汰重挂父级 / 交叉引用造出来的环）。两个节点都不是
   * 「无父」，于是 `_roots` 为空、什么都没被遍历到 —— 正是「一块都不显示」的那种
   * 残缺图，兜底逻辑必须接管。
   *
   * 旧实现按 Map 插入序（父在前）点亮：父亮 → 子的覆盖判定只看**子自己的子瓦**，
   * 所以子也亮 → 所有 LOD 层级同时可见（严重 Z-fighting）。
   * 新实现按深度从深到浅：先亮叶子，父级看到「已有可见子瓦接管」就停手。
   */
  test('父与子互指时只点亮一层', () => {
    const ts = makeTileset();
    const p = mockNode('p', 50, ['c'], 'c');
    const c = mockNode('c', 10, [], 'p');
    ts.nodes.set('p', p);
    ts.nodes.set('c', c);
    // 不设 rootUrls：两个节点互为父级，都不是根

    ts.update([0, 0, 5], Math.PI / 4, 1000);

    // 环里没有真正的「深度」，谁赢不重要 —— 重要的是**只有一个**赢。
    // 旧实现两个都会点亮（父先亮，子的覆盖判定只看自己的子瓦 → 子也亮）。
    const visible = [p, c].filter((n) => n.group.visible);
    expect(visible.length).toBe(1);
  });
});

/* ------------------------------ 2. 游离瓦片的 polygonOffset 必须还原（不查旧表） */

describe('TileVisibility 游离清理：polygonOffset 不残留', () => {
  /**
   * 上一帧是 fallback（材质被加了 polygonOffset），这一帧因为父级换了、整块游离
   * 在遍历之外。`fallbackNodes` 在 `updateIncremental` 末尾已经被**整批换成这一帧
   * 的结果**，所以「先查表再还原」永远查不到 —— 偏移就永久留在材质上。
   */
  test('未访问节点的偏移被还原、标记被清掉', () => {
    const ts = makeTileset();
    ts.lodTransition = 'incremental';
    const p = mockNode('p', 50, ['c'], 'c');
    const c = mockNode('c', 10, [], 'p');
    ts.nodes.set('p', p);
    ts.nodes.set('c', c);

    const mat = (p.group.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial;
    (mat as unknown as { polygonOffset: boolean }).polygonOffset = true;
    mat.polygonOffsetFactor = 4;
    mat.polygonOffsetUnits = 9;
    (mat.userData as Record<string, unknown>)._basePolygonOffset = {
      polygonOffset: false,
      factor: 0,
      units: 0,
    };
    (mat.userData as Record<string, unknown>)._fallbackOffsetKey = '1:2';

    ts.update([0, 0, 5], Math.PI / 4, 1000);

    expect(mat.polygonOffset).toBe(false);
    expect(mat.polygonOffsetFactor).toBe(0);
    expect((mat.userData as Record<string, unknown>)._fallbackOffsetKey).toBeUndefined();
  });
});

/* ------------------------------------------ 3. 入队配额只认真实入队的瓦片 */

describe('TileVisibility 入队配额', () => {
  /**
   * 已经排在 `_queue` 里、或正处于失败退避期的子瓦，`_enqueue` 会原样返回。
   * 旧实现把它当成「入队成功」：白吃一份配额（后面的瓦片被饿死），还把
   * `hasChanges` 钉成 true —— 宿主于是每帧都重绘，明明什么都没变。
   */
  test('宿主说没入队，就不算配额、也不算状态变化', () => {
    const ts = makeTileset();
    const root = mockNode('root', 400, ['a', 'b', 'c']);
    ts.nodes.set('root', root);
    ts.rootUrls.push('root');

    const seen: string[] = [];
    ts._enqueue = (url: string | null): boolean => {
      if (!url) return false;
      seen.push(url);
      return false; // 全部「已在队列 / 退避中」
    };

    const changed = ts.update([0, 0, 5], Math.PI / 4, 1000, undefined, { maxEnqueuePerFrame: 1 });

    expect(changed).toBe(false);
    // 配额没有被这些假入队吃掉：三个子瓦都被尝试过
    expect(seen).toEqual(['a', 'b', 'c']);
  });
});

/* ------------------------------------------------------ 4. 图集缓存真的是 LRU */

describe('BlockAtlas 缓存：会刷新热度、会一次追平容量', () => {
  function makeAtlas(limit: number) {
    const external = new Map<string, unknown>();
    const leaves = new Map<string, unknown>();
    const host = {
      externalAtlasCache: external,
      leafRequestCache: leaves,
      imageCacheLimit: () => limit,
    } as never;
    return { atlas: new BlockAtlas(host as never), external, leaves, host };
  }

  test('get 命中会把记录挪到队尾（FIFO → LRU）', () => {
    const { atlas, external } = makeAtlas(2);
    atlas.putExternalAtlas('a', { id: 'a' });
    atlas.putExternalAtlas('b', { id: 'b' });
    expect(atlas.getExternalAtlas('a')).toEqual({ id: 'a' }); // 刷新 a
    atlas.putExternalAtlas('c', { id: 'c' });

    // FIFO 会踢掉 a（最早写入）；LRU 踢掉的是真正最久没用的 b
    expect(external.has('a')).toBe(true);
    expect(external.has('b')).toBe(false);
    expect(external.has('c')).toBe(true);
  });

  test('上限被调小后一次追平（while 而不是 if）', () => {
    let limit = 5;
    const external = new Map<string, unknown>();
    const host = {
      externalAtlasCache: external,
      leafRequestCache: new Map<string, unknown>(),
      imageCacheLimit: () => limit,
    } as never;
    const atlas = new BlockAtlas(host as never);
    for (const id of ['a', 'b', 'c', 'd']) atlas.putExternalAtlas(id, { id });

    limit = 1;
    atlas.putExternalAtlas('e', { id: 'e' });
    expect(external.size).toBe(1);
    expect(external.has('e')).toBe(true);
  });

  test('上限是 NaN 时按默认 128 收口，不会退化成无上限', () => {
    const external = new Map<string, unknown>();
    const host = {
      externalAtlasCache: external,
      leafRequestCache: new Map<string, unknown>(),
      imageCacheLimit: () => NaN,
    } as never;
    const atlas = new BlockAtlas(host as never);
    for (let i = 0; i < 200; i++) atlas.putExternalAtlas(`k${i}`, { id: `k${i}` });
    expect(external.size).toBe(128);
  });
});

/* --------------------------------- 5. 图集候选挑选：id 兜底这条分支不再是死的 */

describe('pickAtlasCandidate 的兜底链', () => {
  const recs = [{ id: 'other' }, { id: 'Target.texblock' }];

  test('按 name 找不到时交给 id 再试一次', () => {
    expect(pickAtlasCandidate(recs, 'nope', false)).toBeNull();
    expect(pickAtlasCandidate(recs, 'nope', false) ?? pickAtlasCandidate(recs, 'target', false)).toBe(
      recs[1]!
    );
  });

  test('默认仍然退回第一条（兼容旧行为）', () => {
    expect(pickAtlasCandidate(recs, 'nope')).toBe(recs[0]!);
    expect(pickAtlasCandidate(undefined, 'x')).toBeNull();
  });
});

/* ------------------------------------------- 6. 配置项数值边界（死锁 / 失效） */

describe('S3MTileset 配置数值', () => {
  test('maxConcurrent = 0 / NaN 时按 1 处理（否则队列永不出队）', () => {
    for (const v of [0, -3, NaN, Infinity]) {
      const ts = makeTileset();
      ts.maxConcurrent = v;
      expect((ts as any)._concurrency()).toBe(1);
    }
    const ts = makeTileset();
    ts.maxConcurrent = 3.9;
    expect((ts as any)._concurrency()).toBe(3);
  });

  test('maxTiles 非法值退回 64，且硬上限按当前值现算', () => {
    const ts = makeTileset();
    ts.maxTiles = NaN;
    expect((ts as any)._tileCap()).toBe(64);

    ts.maxTiles = 100;
    expect((ts as any)._hardCap()).toBe(150);
    ts.maxTiles = 200; // 运行中再改，硬上限必须跟着走
    expect((ts as any)._hardCap()).toBe(300);
  });

  test('maxTriangles: 0 不能变成「一块瓦片都不留」', () => {
    const ts = new S3MTileset({ configUrl: 'https://example.com/c', maxTriangles: 0 } as never);
    expect(ts.maxTriangles).toBe(Infinity);
  });
});

/* ----------------------------------------- 7. XML 配置的三个静默读错点 */

describe('parseConfigText / resolveAnchor 的边角', () => {
  const XML = (inner: string) => `<SuperMapCache>${inner}</SuperMapCache>`;

  test('本初子午线 / 赤道上的原点（0,0）也要反算 geoBounds', () => {
    const cfg = parseConfigText(
      XML(
        `<Position><X>0</X><Y>0</Y><Z>0</Z></Position>` +
          `<BoundingBox><MinX>-50</MinX><MaxX>50</MaxX><MinY>-30</MinY><MaxY>30</MaxY></BoundingBox>`
      )
    );
    const b = cfg.geoBounds as { left: number; right: number; top: number; bottom: number };
    // 旧实现用 `posX && posY` 判存在性 → 0 被当成「没给」→ 框留全 0
    expect(b.right - b.left).toBeGreaterThan(0);
    expect(b.top - b.bottom).toBeGreaterThan(0);
  });

  test('单边 heightRange 不能把 NaN 传下去', () => {
    const cfg = parseConfigText(XML(`<MinHeight>120</MinHeight>`));
    const hr = cfg.heightRange as { min: number; max: number };
    expect(Number.isFinite(hr.min)).toBe(true);
    expect(Number.isFinite(hr.max)).toBe(true);
    expect(hr.min).toBe(120);
  });

  test('unit 大小写不敏感（Degree / degree / DEGREE 都是经纬度）', () => {
    for (const u of ['Degree', 'degree', 'DEGREE']) {
      const a = resolveAnchor({
        position: { x: 116.39, y: 39.91, z: 5, units: u },
        geoBounds: { left: 116, bottom: 39, right: 117, top: 40 },
      });
      expect(a.lon).toBeCloseTo(116.39, 6);
      expect(a.lat).toBeCloseTo(39.91, 6);
    }
  });

  test('Position 作用域：块内的 X/Y 优先于文档里别处的同名标签', () => {
    const cfg = parseConfigText(
      XML(
        `<Position><X>120</X><Y>30</Y><Z>0</Z></Position>` +
          `<BoundingBox><MinX>-10</MinX><MaxX>10</MaxX><MinY>-10</MinY><MaxY>10</MaxY></BoundingBox>` +
          `<Dummy><X>0</X><Y>0</Y></Dummy>`
      )
    );
    const pos = cfg.position as { x: number; y: number };
    expect(pos.x).toBe(120);
    expect(pos.y).toBe(30);
  });
});

/* ----------------------------------------------- 8. Worker 传输清单去重 */

describe('mergeTransfer', () => {
  test('共享缓冲只出现一次（重复会让结构化克隆抛 DataCloneError）', () => {
    const shared = new ArrayBuffer(8);
    const a = new ArrayBuffer(4);
    const merged = mergeTransfer([shared, a], [shared]);
    expect(merged).toEqual([shared, a]);
  });
});

/* ------------------------------------------------- 9. cameraEnu 的三个极点 */

describe('resolveCameraEnu 边界', () => {
  const base = {
    anchor: { x: 0.5, y: 0.5, altitude: 0 },
    sEast: 1e-7,
    sNorth: 1e-7,
  };

  test('南极点（lat = -90）不能算出 Infinity', () => {
    const r = resolveCameraEnu({
      ...base,
      transform: { center: { lng: 0, lat: -90 }, cameraToCenterDistance: 1000, worldSize: 1e6, pitch: 0, bearing: 0 },
    });
    expect(r).not.toBeNull();
    expect(r!.every((v) => Number.isFinite(v))).toBe(true);
  });

  test('跨日界线要回绕，不能算成绕地球一圈', () => {
    const r = resolveCameraEnu({
      ...base,
      anchor: { x: 0.99995, y: 0.5, altitude: 0 }, // 东经 179.98°
      transform: { center: { lng: -179.98, lat: 0 }, cameraToCenterDistance: 1e-5, worldSize: 1e6, pitch: 0, bearing: 0 },
    });
    expect(r).not.toBeNull();
    // 回绕后 ≈ 1.06e-4 世界单位 ≈ 1.06 km；不回绕则 ≈ 1 世界单位 = 1e7 m（绕地球一圈）
    expect(r![0]).toBeCloseTo(1055.6, 0);
  });

  test('中心点高程计入 camEnu[2]（相对锚点）', () => {
    const r = resolveCameraEnu({
      anchor: { x: 0.5, y: 0.5, altitude: 100 },
      sEast: 1e-7,
      sNorth: 1e-7,
      transform: {
        center: { lng: 0, lat: 0 },
        cameraToCenterDistance: 0,
        worldSize: 1e6,
        pitch: 0,
        bearing: 0,
        elevation: 350,
      },
    });
    expect(r![2]).toBeCloseTo(250, 6);
  });
});

/* --------------------------------------------- 10. 正交：重装 / 卸载要重算 */

describe('enableMapLibreOrtho 矩阵重算', () => {
  function fakeMap() {
    const calls: number[] = [];
    const transform = {
      _calcMatrices() {
        calls.push(1);
      },
    } as unknown as { _calcMatrices: () => void };
    return { map: { transform }, calls };
  }

  test('reinstall 之后主动重算（否则静止画面卡在旧投影）', () => {
    const { map, calls } = fakeMap();
    const ctl = enableMapLibreOrtho(map as never, { debug: false });
    const before = calls.length;
    ctl.reinstall();
    expect(calls.length).toBeGreaterThan(before);
  });

  test('dispose 之后也重算一次（否则关了正交看起来仍是正交）', () => {
    const { map, calls } = fakeMap();
    const ctl = enableMapLibreOrtho(map as never, { debug: false });
    const before = calls.length;
    ctl.dispose();
    expect(calls.length).toBeGreaterThan(before);
  });

  test('globe 投影不接管（平铺正交叠在球面上比不接管更糟）', () => {
    const calls: number[] = [];
    const transform: Record<string, unknown> = {
      projection: { name: 'globe' },
      _calcMatrices() {
        calls.push(1);
      },
    };
    enableMapLibreOrtho({ transform } as never, { debug: false });
    expect((transform as { __s3mOrtho?: unknown }).__s3mOrtho).toBeUndefined();
  });
});
