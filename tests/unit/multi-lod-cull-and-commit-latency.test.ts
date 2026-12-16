/**
 * 1. 多 pageLod 瓦片的联合剔除包围球（suofeiya_church S3M 1.x L18-L21 斜视缺块）：
 *    一块四叉树瓦片里有 4 个象限 pageLod，旧实现只拿 lods[0] 的包围球做视锥剔除。
 *    倾角增大时只要西南象限刚滚出底边，整块瓦片连同其余 3 个仍在视野内的象限和
 *    整棵子树都被一锅端。用所有 pageLod 的联合包围球 `cullSphere` 做剔除即可消除。
 *
 * 2. 镜头停止后材质/高清瓦片迟滞（CBD 等多级 LOD 数据集）：
 *    - `pointerup` / `touchend` / `moveend` 应立刻结束手势等待与空闲轮询，
 *      不再硬等 260ms 手势窗 + 120ms 轮询；
 *    - `setCameraMoving(false)` 在仍有暂缓提交瓦片时应主动触发重绘；
 *    - 停稳后的提交冷却窗从 250ms 收短到 80ms，避免停住后半秒才冒出高清贴图。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import { unionPageLodSpheres } from '../../packages/s3m-three/src/tileset/TileVisibility';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer';
import { S3MLayer } from '../../packages/s3m-maplibre/src/S3MLayer';
import type { PageLOD, ParsedTile } from '../../packages/s3m-three/src/core/types';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types';

function makeLod(x: number, y: number, z: number, radius: number, childTile: string): PageLOD {
  return {
    rangeMode: 1,
    rangeValue: 300,
    boundingSphere: { center: { x, y, z }, radius },
    childTile,
    geodes: [],
  };
}

describe('1. 多 pageLod 瓦片的联合剔除包围球（cullSphere）', () => {
  test('单 pageLod 返回 null（默认路径不变）', () => {
    const lods = [makeLod(-21, 22, 144, 74.8, 'child_0')];
    expect(unionPageLodSpheres(lods)).toBeNull();
  });

  test('四象限 pageLod（模拟索菲亚教堂 L18）的联合球完全包住 4 个子球', () => {
    const lods = [
      makeLod(-45.9, -2.9, 140.6, 40.3, 'L19_0'),
      makeLod(3.9, -2.9, 144.8, 42.8, 'L19_1'),
      makeLod(-45.9, 46.9, 126.7, 36.1, 'L19_2'),
      makeLod(3.9, 46.9, 136.0, 38.8, 'L19_3'),
    ];
    const u = unionPageLodSpheres(lods);
    expect(u).not.toBeNull();
    // 每个子球上的最远点都必须落在联合球内
    for (const l of lods) {
      const c = l.boundingSphere.center;
      const dx = c.x - u!.center.x;
      const dy = c.y - u!.center.y;
      const dz = c.z - u!.center.z;
      const dist = Math.hypot(dx, dy, dz);
      expect(dist + l.boundingSphere.radius).toBeLessThanOrEqual(u!.radius + 1e-6);
    }
  });

  test('TileVisibility.update 用 cullSphere 判定剔除：SW 象限出底边时整块与 NE 子瓦不被误裁', () => {
    const groupParent = new THREE.Group();
    const groupNE = new THREE.Group();
    const lods = [
      makeLod(-45.9, -2.9, 140.6, 40.3, 'L19_0'),
      makeLod(3.9, -2.9, 144.8, 42.8, 'L19_1'),
      makeLod(-45.9, 46.9, 126.7, 36.1, 'L19_2'),
      makeLod(3.9, 46.9, 136.0, 38.8, 'L19_3'),
    ];
    const cullSphere = unionPageLodSpheres(lods);
    expect(cullSphere).not.toBeNull();

    const parent: TileNode = {
      url: 'L18',
      tile: {} as ParsedTile,
      group: groupParent,
      // 主 LOD 球仍是 lods[0]（西南象限，y = -2.9）
      sphere: lods[0]!.boundingSphere,
      cullSphere,
      rangeMode: 1,
      rangeValue: 322,
      childUrl: 'L19_3',
      childUrls: ['L19_3'],
      state: 'ready',
    };
    const childNE: TileNode = {
      url: 'L19_3',
      tile: {} as ParsedTile,
      group: groupNE,
      sphere: lods[3]!.boundingSphere,
      rangeMode: 1,
      rangeValue: 310,
      childUrl: null,
      childUrls: [],
      parentUrl: 'L18',
      state: 'ready',
    };

    const ts = new S3MTileset({ configUrl: 'http://example.com/config', maxTiles: 50 });
    ts.nodes.set('L18', parent);
    ts.nodes.set('L19_3', childNE);
    ts.rootUrls = ['L18'];

    // 模拟倾角下底边裁剪面在 y = 45：
    //   - SW 象限 (y=-2.9, r=40.3) 最大 y = 37.4 < 45 → 完全在底边外
    //   - 联合球 cullSphere (y≈22, r≈80) 最大 y ≈ 102 > 45 → 仍在视野内
    //   - NE 子瓦 (y=46.9, r=38.8) 中心就在视野内
    const visibleAboveY45 = (center: { y: number }, radius: number) => center.y + radius >= 45;

    ts.update([0, 20, 200], Math.PI / 4, 800, visibleAboveY45 as never, { visibleCull: true });

    // NE 子瓦必须保留可见，不能因为父瓦的 lods[0] 出底边就被连坐隐藏
    expect(childNE.group.visible).toBe(true);
  });

  test('S3MTileset._load 为多 pageLod 瓦片自动挂载 cullSphere，单 pageLod 不挂载', async () => {
    const multiTile: ParsedTile = {
      version: 1,
      compressedType: 1,
      options: 0,
      groupNode: {
        pageLods: [
          makeLod(-45.9, -2.9, 140.6, 40.3, 'L19_0.s3m'),
          makeLod(3.9, 46.9, 136.0, 38.8, 'L19_3.s3m'),
        ],
      },
      geoPackage: {},
      textures: {},
      materials: { materials: [] },
      pickInfo: null,
      bytesRead: 0,
      bytesTotal: 0,
    };

    const ts = new S3MTileset({
      configUrl: 'http://example.com/config',
      buildTile: async () => ({ group: new THREE.Group(), stats: {} }),
      onError: () => {},
    }) as any;
    ts._source = {
      load: async () => ({
        tile: multiTile,
        groupNames: [],
        baseUrl: 'http://example.com/L18.s3m',
        isBlock: false,
      }),
      builder: async () => async () => ({ group: new THREE.Group(), stats: {} }),
    };

    await ts._load('http://example.com/L18.s3m');
    const node = ts.nodes.get('http://example.com/L18.s3m') as TileNode;
    expect(node).toBeDefined();
    expect(node.sphere?.center.x).toBeCloseTo(-45.9, 3);
    expect(node.cullSphere).toBeDefined();
    expect(node.cullSphere!.radius).toBeGreaterThan(70);
  });
});

describe('2. 镜头停止后的手势释放与提交冷却优化', () => {
  test('S3MViewer._flushHeldCommits 在停稳 100ms 后即可放闸（不再硬等 250ms）', () => {
    const v = new S3MViewer({ canvas: null, container: null } as never);
    let flushed = 0;
    const tileset = {
      heldCommits: 1,
      flushHeldCommits: () => {
        flushed++;
        return 1;
      },
      dispose: () => {},
    };
    (v as any)._datasetManager.datasets.set('d', {
      id: 'd',
      root: new THREE.Group(),
      options: {},
      visible: true,
      error: null,
      tileset,
    });
    const internals = v as any;
    internals._onRequestRepaint = () => {};
    internals._frameCostMs = 4;
    // 100ms 前刚停稳：旧逻辑 < 250ms 会拒收，优化后应放行
    internals._lastMovingAt = performance.now() - 100;
    internals._flushHeldCommits();
    expect(flushed).toBe(1);
    v.dispose();
  });

  test('S3MViewer.setCameraMoving(false) 在有暂缓提交瓦片时主动请求重绘', () => {
    const v = new S3MViewer({ canvas: null, container: null } as never);
    let repaints = 0;
    (v as any)._onRequestRepaint = () => { repaints++; };
    (v as any)._datasetManager.datasets.set('d', {
      id: 'd',
      root: new THREE.Group(),
      options: {},
      visible: true,
      error: null,
      tileset: { heldCommits: 2, setLoadSliceBudget: () => {}, dispose: () => {} },
    });
    v.setCameraMoving(true);
    repaints = 0;
    v.setCameraMoving(false);
    expect(repaints).toBeGreaterThan(0);
    v.dispose();
  });

  test('S3MLayer 在 pointerup 且地图静止时立刻释放 interacting，不再苦等 260ms', () => {
    const domListeners = new Map<string, Set<EventListener>>();
    const mapListeners = new Map<string, Set<() => void>>();
    const container = {
      addEventListener: (ev: string, fn: EventListener) => {
        (domListeners.get(ev) ?? domListeners.set(ev, new Set()).get(ev)!).add(fn);
      },
      removeEventListener: (ev: string, fn: EventListener) => {
        domListeners.get(ev)?.delete(fn);
      },
    };
    const fakeMap: any = {
      on: (ev: string, fn: () => void) => {
        (mapListeners.get(ev) ?? mapListeners.set(ev, new Set()).get(ev)!).add(fn);
      },
      off: (ev: string, fn: () => void) => {
        mapListeners.get(ev)?.delete(fn);
      },
      getCanvasContainer: () => container,
      getCanvas: () => ({ width: 800, height: 600, clientWidth: 800, clientHeight: 600 }),
      isMoving: () => false,
      triggerRepaint: () => {},
    };

    const layer = new S3MLayer({ id: 'test' });
    // 跳过 WebGLRenderer 初始化，直接测事件绑定
    (layer as any)._toggleListeners(fakeMap, true);
    (layer as any)._map = fakeMap;

    // 模拟按下拖拽
    for (const fn of domListeners.get('pointerdown') ?? []) fn({} as Event);
    expect(layer.viewer.interacting).toBe(true);

    // 模拟松手：地图未在惯性滑动，interacting 应立刻归 false
    for (const fn of domListeners.get('pointerup') ?? []) fn({} as Event);
    expect(layer.viewer.interacting).toBe(false);

    // 模拟程序相机飞行（movestart → moveend）：moveend 应立刻释放 cameraMoving，不再误置 true
    for (const fn of mapListeners.get('movestart') ?? []) fn();
    expect((layer.viewer as any)._cameraMoving).toBe(true);
    for (const fn of mapListeners.get('moveend') ?? []) fn();
    expect((layer.viewer as any)._cameraMoving).toBe(false);

    (layer as any)._toggleListeners(fakeMap, false);
    layer.dispose();
  });

  test('S3MLayer._getTransform 兼容 MapLibre 6.20 的 _camera.projectedCamera', () => {
    const layer = new S3MLayer({ id: 'test-ml620' });
    const projectedCamera = {
      center: { lng: 121.6, lat: 29.85 },
      worldSize: 16777216,
      cameraToCenterDistance: 900,
      pitch: 50,
      bearing: 0,
      fovInRadians: 0.64,
    };
    (layer as any)._map = { _camera: { projectedCamera } };
    expect((layer as any)._getTransform()).toBe(projectedCamera);
    layer.dispose();
  });

  test('S3MViewer._flushHeldCommits 在持续高负载帧（frameCostMs > 16ms）下触发防饿死兜底', () => {
    const v = new S3MViewer({ canvas: null, container: null } as never);
    let flushed = 0;
    const tileset = {
      heldCommits: 2,
      flushHeldCommits: () => {
        flushed++;
        return 1;
      },
      dispose: () => {},
    };
    (v as any)._datasetManager.datasets.set('d', {
      id: 'd',
      root: new THREE.Group(),
      options: {},
      visible: true,
      error: null,
      tileset,
    });
    const internals = v as any;
    internals._onRequestRepaint = () => {};
    internals._frameCostMs = 45;
    internals._lastMovingAt = performance.now() - 200;

    // 首次遇到高负载帧：记下 _lastFlushAt 并暂缓
    internals._flushHeldCommits();
    expect(flushed).toBe(0);

    // 模拟已超过 100ms 未放闸：即使 frameCostMs 仍 > 16ms，也必须强制放行 1 块，绝不永久饿死
    internals._commits._lastFlushAt = performance.now() - 120;
    internals._flushHeldCommits();
    expect(flushed).toBe(1);
    v.dispose();
  });

  test('S3MLayer._getTransform 在宿主字段未知/缺失时只告警一次，不静默失败', () => {
    const layer = new S3MLayer({ id: 'test-warn-once' });
    const origWarn = console.warn;
    let warns = 0;
    console.warn = () => { warns++; };
    try {
      (layer as any)._map = { _camera: { futureRenamedCamera: {} } };
      expect((layer as any)._getTransform()).toBeUndefined();
      expect((layer as any)._getTransform()).toBeUndefined();
      expect(warns).toBe(1);
    } finally {
      console.warn = origWarn;
      layer.dispose();
    }
  });
});
