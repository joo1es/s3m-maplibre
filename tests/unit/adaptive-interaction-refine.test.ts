/**
 * 自适应交互细化（中心凹预取 + 帧预算软提交）与 CPU 性能保护单测。
 *
 * 覆盖：
 * 1. 默认行为不变（不变式①）：不传 adaptiveInteraction 时严格保持原有硬闸门与入队行为
 * 2. 中心凹预取（foveatedCenterMinWeight）：交互期只放行画面中心高优瓦片、跳过边缘瓦片，且已落地瓦片不开洞
 * 3. 手势类型区分（zoom / pan / idle）与 S3MLayer DOM 输入映射
 * 4. CPU 帧预算监控、尖峰熔断退避（含迟滞恢复）、分带上传期间避让同步阻塞、停稳后自适应加速放闸
 * 5. 边界值归一（NaN / 负数 / 0 / Infinity）与诊断/perfSnapshot 遥测输出
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import { CommitScheduler } from '../../packages/s3m-three/src/render/viewer/CommitScheduler';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer';
import { perfSnapshot, resetPerf } from '../../packages/s3m-three/src/core/perf';
import { S3MLayer } from '../../packages/s3m-maplibre/src/S3MLayer';

function mockNode(
  url: string,
  center: { x: number; y: number; z: number },
  rangeValue: number,
  childUrls: string[],
  parentUrl: string | null = null
) {
  const group = new THREE.Group();
  group.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()));
  return {
    url,
    tile: { geoPackage: {} },
    group,
    sphere: { center, radius: 100 },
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

function spyEnqueue(ts: any): string[] {
  const calls: string[] = [];
  ts._enqueue = (url: string | null): boolean => {
    if (!url) return false;
    calls.push(url);
    ts.pending.add(url);
    return true;
  };
  return calls;
}

function makeScheduler(opts: {
  adaptiveInteraction?: any;
  calmWhileInteracting?: boolean;
  held?: number;
  bandedPending?: () => boolean;
} = {}) {
  let held = opts.held ?? 4;
  let flushedTotal = 0;
  let repaints = 0;
  const fakeTileset = {
    get heldCommits() {
      return held;
    },
    setCommitGate: () => {},
    setLoadSliceBudget: () => {},
    flushHeldCommits: (max = 1) => {
      const n = Math.min(max, held);
      held -= n;
      flushedTotal += n;
      return n;
    },
  };
  const datasets = new Map<string, any>([['ds1', { tileset: fakeTileset }]]);
  const sched = new CommitScheduler(
    {
      datasets,
      renderer: () => null,
      scene: () => null,
      camera: () => null,
      meshCount: () => 0,
      notifyInteraction: () => {},
      requestRepaint: () => {
        repaints++;
      },
      hasPendingBandedUploads: opts.bandedPending,
    } as any,
    {
      calmWhileInteracting: opts.calmWhileInteracting ?? true,
      sliceBudget: 8,
      movingSliceBudget: 2,
      adaptiveInteraction: opts.adaptiveInteraction,
    } as any
  );
  return {
    sched,
    getHeld: () => held,
    setHeld: (n: number) => {
      held = n;
    },
    getFlushed: () => flushedTotal,
    getRepaints: () => repaints,
  };
}

describe('1. TileVisibility — 中心凹预取 (foveatedCenterMinWeight)', () => {
  test('默认不传 foveatedCenterMinWeight 时全部需要细化的瓦片都入队（不变式①）', () => {
    const ts = makeTileset();
    const centerNode = mockNode('center', { x: 0, y: 0, z: 0 }, 50, ['c_center']);
    const edgeNode = mockNode('edge', { x: 500, y: 0, z: 0 }, 50, ['c_edge']);
    ts.nodes.set('center', centerNode);
    ts.nodes.set('edge', edgeNode);
    ts.rootUrls.push('center', 'edge');
    const calls = spyEnqueue(ts);

    const centerWeight = (c: { x: number }) => (c.x === 0 ? 0.95 : 0.2);
    ts.update([0, 0, 5], Math.PI / 4, 1080, undefined, { screenCenterWeight: centerWeight });
    expect(calls).toEqual(['c_center', 'c_edge']);
  });

  test('设置 foveatedCenterMinWeight 时跳过边缘瓦片，只放行中心瓦片，且边缘已落地瓦片仍保持可见', () => {
    resetPerf();
    const ts = makeTileset();
    const centerNode = mockNode('center', { x: 0, y: 0, z: 0 }, 50, ['c_center']);
    const edgeNode = mockNode('edge', { x: 500, y: 0, z: 0 }, 50, ['c_edge']);
    ts.nodes.set('center', centerNode);
    ts.nodes.set('edge', edgeNode);
    ts.rootUrls.push('center', 'edge');
    const calls = spyEnqueue(ts);

    const centerWeight = (c: { x: number }) => (c.x === 0 ? 0.9 : 0.25);
    ts.update([0, 0, 5], Math.PI / 4, 1080, undefined, {
      screenCenterWeight: centerWeight,
      foveatedCenterMinWeight: 0.45,
    });

    expect(calls).toEqual(['c_center']);
    expect(edgeNode.group.visible).toBe(true);
    expect(perfSnapshot().foveatedSkipped).toBeGreaterThanOrEqual(1);
  });

  test('边界归一：0 / 负数 / NaN 等价于关闭中心凹过滤；pauseRefine=true 仍优先拦截全部', () => {
    const centerWeight = (c: { x: number }) => (c.x === 0 ? 0.9 : 0.15);
    for (const bad of [0, -0.5, Number.NaN]) {
      const ts = makeTileset();
      ts.nodes.set('edge', mockNode('edge', { x: 500, y: 0, z: 0 }, 50, ['c_edge']));
      ts.rootUrls.push('edge');
      const calls = spyEnqueue(ts);
      ts.update([0, 0, 5], Math.PI / 4, 1080, undefined, {
        screenCenterWeight: centerWeight,
        foveatedCenterMinWeight: bad,
      });
      expect(calls).toEqual(['c_edge']);
    }

    const ts2 = makeTileset();
    ts2.nodes.set('center', mockNode('center', { x: 0, y: 0, z: 0 }, 50, ['c_center']));
    ts2.rootUrls.push('center');
    const calls2 = spyEnqueue(ts2);
    ts2.update([0, 0, 5], Math.PI / 4, 1080, undefined, {
      pauseRefine: true,
      screenCenterWeight: centerWeight,
      foveatedCenterMinWeight: 0.45,
    });
    expect(calls2).toEqual([]);
  });
});

describe('2. CommitScheduler — 自适应软提交、手势语义与 CPU 熔断保护', () => {
  test('默认 adaptiveInteraction 为 false，保持原有硬闸门语义（不变式①）', () => {
    const { sched, getFlushed } = makeScheduler({ held: 3 });
    expect((sched as any).adaptiveInteraction).toBe(false);
    sched.setInteracting(true, 'zoom' as any);
    sched.setCameraMoving(true);
    (sched as any).recordFrameCost(3);
    sched.flushHeldCommits();
    expect(getFlushed()).toBe(0);

    const policy = (sched as any).resolveRefinePolicy(4);
    expect(policy.pauseRefine).toBe(true);
  });

  test('adaptiveInteraction=true：滚轮缩放且主线程充裕时放行中心预取并每帧软提交 1 块', () => {
    resetPerf();
    const { sched, getFlushed, getHeld } = makeScheduler({ adaptiveInteraction: true, held: 3 });
    expect((sched as any).adaptiveInteraction).toBe(true);

    sched.setInteracting(true, 'zoom' as any);
    sched.setCameraMoving(true);
    (sched as any).recordFrameCost(4.5);

    const policy = (sched as any).resolveRefinePolicy(6);
    expect(policy.pauseRefine).toBe(false);
    expect(policy.foveatedCenterMinWeight).toBeGreaterThan(0.3);
    expect(policy.maxEnqueuePerFrame).toBeLessThanOrEqual(2);

    // 缩放期间主线程仅 4.5ms → 软提交 1 块，更新高清材质
    sched.flushHeldCommits();
    expect(getFlushed()).toBe(1);
    expect(getHeld()).toBe(2);

    const guard = (sched as any).getCpuGuardDiagnostics();
    expect(guard.softCommits).toBe(1);
    expect(guard.backoffActive).toBe(false);
    expect(perfSnapshot().softMotionCommits).toBe(1);
  });

  test('待上传 RGBA 分带纹理尚未搬完时，运动期暂缓软提交以避免同步 texImage2D 卡顿', () => {
    let banded = true;
    const { sched, getFlushed } = makeScheduler({
      adaptiveInteraction: true,
      held: 2,
      bandedPending: () => banded,
    });
    sched.setInteracting(true, 'zoom' as any);
    sched.setCameraMoving(true);
    (sched as any).recordFrameCost(4);

    sched.flushHeldCommits();
    expect(getFlushed()).toBe(0);
    expect((sched as any).getCpuGuardDiagnostics().deferredByBudget).toBe(1);

    banded = false;
    sched.flushHeldCommits();
    expect(getFlushed()).toBe(1);
  });

  test('CPU 尖峰立刻触发熔断退避：暂停预取与运动软提交，需连续 N 帧低负载才迟滞恢复', () => {
    resetPerf();
    const { sched, getFlushed } = makeScheduler({
      adaptiveInteraction: {
        targetFrameBudgetMs: 10,
        maxFrameBudgetMs: 13,
        recoveryFrames: 3,
      },
      held: 5,
    });
    sched.setInteracting(true, 'zoom' as any);
    sched.setCameraMoving(true);

    // 模拟一次 CPU 尖峰 17.5ms
    (sched as any).recordFrameCost(17.5);
    const guard1 = (sched as any).getCpuGuardDiagnostics();
    expect(guard1.backoffActive).toBe(true);
    expect(guard1.backoffCount).toBe(1);
    expect(guard1.slowFrames).toBe(1);
    expect(perfSnapshot().cpuBackoffCount).toBe(1);
    expect(perfSnapshot().slowFrames).toBe(1);

    // 熔断期间：立刻退回严格静默，零预取、零软提交
    expect((sched as any).resolveRefinePolicy(4).pauseRefine).toBe(true);
    sched.flushHeldCommits();
    expect(getFlushed()).toBe(0);

    // 1~2 帧低负载不足以恢复（防震荡迟滞）
    (sched as any).recordFrameCost(5);
    (sched as any).recordFrameCost(5);
    expect((sched as any).getCpuGuardDiagnostics().backoffActive).toBe(true);

    // 连续足够多帧回落到安全区后自动恢复
    for (let i = 0; i < 6; i++) (sched as any).recordFrameCost(4);
    expect((sched as any).getCpuGuardDiagnostics().backoffActive).toBe(false);
    expect((sched as any).resolveRefinePolicy(4).pauseRefine).toBe(false);
    sched.flushHeldCommits();
    expect(getFlushed()).toBe(1);
  });

  test('停稳后加速清空 _heldCommits：24ms 即放闸，帧耗 <=6ms 时每帧放行最多 3 块', () => {
    const { sched, getFlushed, getHeld } = makeScheduler({
      adaptiveInteraction: true,
      held: 5,
    });
    sched.setInteracting(false);
    sched.setCameraMoving(false);
    sched.lastMovingAt = performance.now() - 30;
    (sched as any).recordFrameCost(4);

    sched.flushHeldCommits();
    expect(getFlushed()).toBe(3);
    expect(getHeld()).toBe(2);
  });

  test('异常参数与非法帧耗时（NaN / 负值 / 切后台超大值）安全归一，不污染监控指标', () => {
    const { sched } = makeScheduler({
      adaptiveInteraction: {
        zoomFoveatedMinWeight: Number.NaN,
        targetFrameBudgetMs: -10,
        maxFrameBudgetMs: Infinity,
        postStopMaxCommits: 0,
      },
    });
    (sched as any).recordFrameCost(Number.NaN);
    (sched as any).recordFrameCost(-5);
    (sched as any).recordFrameCost(99999);
    (sched as any).recordFrameCost(6);
    (sched as any).recordFrameCost(8);

    const g = (sched as any).getCpuGuardDiagnostics();
    expect(Number.isFinite(g.emaFrameCostMs)).toBe(true);
    expect(Number.isFinite(g.p95FrameCostMs)).toBe(true);
    expect(g.maxFrameCostMs).toBe(8);
    expect(g.slowFrames).toBe(0);
  });
});

describe('3. S3MViewer & S3MLayer — 公开开关、手势区分与诊断快照', () => {
  test('S3MViewer 默认 adaptiveInteraction=false，支持构造与运行时切换，并暴露 cpuGuard 诊断', () => {
    const v = new S3MViewer();
    expect((v as any).adaptiveInteraction).toBe(false);
    const d0 = v.getDiagnostics() as any;
    expect(d0.adaptiveInteraction).toBe(false);
    expect(d0.interactionKind).toBe('idle');
    expect(d0.cpuGuard.backoffActive).toBe(false);

    (v as any).setAdaptiveInteraction(true);
    expect((v as any).adaptiveInteraction).toBe(true);
    (v as any).setInteracting(true, 'zoom');
    const d1 = v.getDiagnostics() as any;
    expect(d1.interactionKind).toBe('zoom');

    v.unmount();
    expect((v.getDiagnostics() as any).interactionKind).toBe('idle');
    v.dispose();
  });

  test('S3MLayer 区分 wheel（zoom）与 pointerdown（pan）手势并透传 adaptiveInteraction', () => {
    const layer = new S3MLayer({ adaptiveInteraction: true } as any);
    expect((layer as any).adaptiveInteraction).toBe(true);

    const listeners = new Map<string, EventListener>();
    const container = {
      addEventListener: (ev: string, fn: EventListener) => listeners.set(ev, fn),
      removeEventListener: (ev: string) => listeners.delete(ev),
    };
    const fakeMap = {
      on: () => {},
      off: () => {},
      getCanvas: () => ({ width: 800, height: 600, clientWidth: 800, clientHeight: 600 }),
      getCanvasContainer: () => container,
      triggerRepaint: () => {},
      isMoving: () => false,
    };

    (layer as any)._toggleListeners(fakeMap, true);
    listeners.get('wheel')?.({} as Event);
    expect((layer.getDiagnostics() as any).interactionKind).toBe('zoom');

    listeners.get('pointerdown')?.({} as Event);
    expect((layer.getDiagnostics() as any).interactionKind).toBe('pan');

    listeners.get('pointerup')?.({} as Event);
    expect((layer.getDiagnostics() as any).interactionKind).toBe('idle');

    (layer as any)._toggleListeners(fakeMap, false);
    layer.dispose();
  });
});

describe('4. 大瓦片包围球中心凹权重、数据集 loadPriority 与低配机帧间隔双保险', () => {
  test('大建筑瓦片包围球覆盖镜头（球心偏出中心或落到相机背后）时，screenCenterWeight 必须为 1.0 绝不被中心凹误杀', () => {
    const v = new S3MViewer({ adaptiveInteraction: true }) as any;
    v.camera = new THREE.PerspectiveCamera(45, 16 / 9, 1, 5000);
    v.camera.position.set(0, 0, 50);
    v._cullTestVec = new THREE.Vector3();
    v._activeEntryOffset = [0, 0, 0];
    // 构造一个把 z 映射到正前方的简单投影矩阵（朝 +z 看，相机在 z=50）
    const view = new THREE.Matrix4().lookAt(
      new THREE.Vector3(0, 0, 50),
      new THREE.Vector3(0, 0, 200),
      new THREE.Vector3(0, 1, 0)
    ).invert();
    const proj = new THREE.Matrix4().makePerspective(-1, 1, 1, -1, 1, 5000);
    const mvp = new THREE.Matrix4().multiplyMatrices(proj, view);
    v._activeMvpElems = mvp.elements;

    // 场景 A：超大建筑瓦片（半径 220m），球心偏在相机侧后方 z=20（cw < 0），但相机就在包围球内部（dist=30 <= 220）
    const wInside = v._screenCenterWeight({ x: 20, y: 0, z: 20 }, undefined, 220);
    expect(wInside).toBeGreaterThanOrEqual(0.95);

    // 场景 B：大建筑瓦片（半径 150m）在前方 z=250、球心偏移 x=140，但包围球投影覆盖画面中心
    const wCover = v._screenCenterWeight({ x: 140, y: 0, z: 250 }, undefined, 150);
    expect(wCover).toBeGreaterThanOrEqual(0.8);

    // 场景 C：屏幕角落的小树瓦片（半径 15m，x=400, z=250）不覆盖中心，仍被中心凹降权
    const wEdge = v._screenCenterWeight({ x: 400, y: 0, z: 250 }, undefined, 15);
    expect(wEdge).toBeLessThan(0.35);

    v.dispose();
  });

  test('loadPriority 决定多数据集并发槽位与 CommitScheduler 软提交顺序（建筑优先于树木，无视 Map 插入顺序）', () => {
    const flushedOrder: string[] = [];
    const makeDs = (id: string, loadPriority: number, heldInit: number) => {
      let held = heldInit;
      return {
        id,
        options: { id, configUrl: `https://example.com/${id}`, loadPriority },
        tileset: {
          get heldCommits() {
            return held;
          },
          setCommitGate: () => {},
          setLoadSliceBudget: () => {},
          flushHeldCommits: (max = 1) => {
            const n = Math.min(max, held);
            for (let i = 0; i < n; i++) flushedOrder.push(id);
            held -= n;
            return n;
          },
        },
      };
    };

    // 故意把 Tree@CBD 排在 Map 第一个、Building@CBD 排在后面（模拟 Promise.all 乱序）
    const datasets = new Map<string, any>([
      ['Tree@CBD', makeDs('Tree@CBD', 10, 2)],
      ['Building@CBD', makeDs('Building@CBD', 100, 2)],
    ]);
    const sched = new CommitScheduler(
      {
        datasets,
        renderer: () => null,
        scene: () => null,
        camera: () => null,
        meshCount: () => 0,
        notifyInteraction: () => {},
        requestRepaint: () => {},
      },
      { calmWhileInteracting: true, adaptiveInteraction: true }
    );
    sched.setInteracting(true, 'zoom');
    sched.setCameraMoving(true);
    sched.recordFrameCost(4);

    // 连续两帧软提交都必须优先给 Building@CBD，第三帧才轮到 Tree@CBD
    sched.flushHeldCommits();
    sched.flushHeldCommits();
    sched.flushHeldCommits();
    expect(flushedOrder).toEqual(['Building@CBD', 'Building@CBD', 'Tree@CBD']);

    // 同时验证 S3MTileset._peekTopPriority 融入 loadPriority（建筑在全局并发池优先抢槽）
    const tsTree = new S3MTileset({ configUrl: 'https://example.com/tree/config', loadPriority: 10 } as any) as any;
    const tsBld = new S3MTileset({ configUrl: 'https://example.com/bld/config', loadPriority: 100 } as any) as any;
    tsTree._queue.push('t1');
    tsTree._queuePriority.set('t1', 50000);
    tsBld._queue.push('b1');
    tsBld._queuePriority.set('b1', 10000);
    expect(tsBld._peekTopPriority()).toBeGreaterThan(tsTree._peekTopPriority());
  });

  test('低配核显/少核机双保险：JS 耗时低但连续帧间隔 > 34ms（<30FPS）同样触发熔断退避；空闲唤醒长间隔不误触发', () => {
    const { sched, getFlushed } = makeScheduler({
      adaptiveInteraction: { maxFrameIntervalMs: 34, recoveryFrames: 3 },
      held: 3,
    });
    sched.setInteracting(true, 'zoom');
    sched.setCameraMoving(true);

    // 1) 按需渲染静止 800ms 后的首帧唤醒不应误触发熔断
    sched.beginFrame(1000);
    sched.beginFrame(1800);
    sched.recordFrameCost(4);
    expect(sched.getCpuGuardDiagnostics().backoffActive).toBe(false);

    // 2) 连续两帧真实间隔 42ms（约 24 FPS，典型弱核显卡顿），尽管 JS 耗时只有 4ms → 触发熔断！
    sched.beginFrame(1842);
    sched.recordFrameCost(4);
    sched.beginFrame(1884);
    sched.recordFrameCost(4);
    expect(sched.getCpuGuardDiagnostics().backoffActive).toBe(true);
    expect(sched.resolveRefinePolicy(4).pauseRefine).toBe(true);
    sched.flushHeldCommits();
    expect(getFlushed()).toBe(0);

    // 3) 帧率恢复至 60 FPS（16ms 间隔）连续多帧后自动解除退避
    let t = 1884;
    for (let i = 0; i < 4; i++) {
      t += 16;
      sched.beginFrame(t);
      sched.recordFrameCost(4);
    }
    expect(sched.getCpuGuardDiagnostics().backoffActive).toBe(false);
    sched.flushHeldCommits();
    expect(getFlushed()).toBe(1);
  });
});
