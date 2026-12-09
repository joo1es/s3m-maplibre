import { describe, expect, it } from 'bun:test';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer.js';
import { S3MLayer } from '../../packages/s3m-maplibre/src/S3MLayer.js';
import type { Stats } from '../../packages/s3m-three/src/core/types.js';

function makeViewerWithFakeTileset(initial: {
  loading?: number;
  ready?: number;
  required?: number;
  pendingWork?: number;
  visible?: boolean;
  anchor?: unknown;
  error?: unknown;
} = {}) {
  const viewer = new S3MViewer();
  let repaints = 0;
  viewer.triggerRepaint = () => {
    repaints++;
  };

  const state = {
    loading: initial.loading ?? 0,
    ready: initial.ready ?? 1,
    required: initial.required ?? 1,
    pendingWork: initial.pendingWork ?? 0,
  };

  const fakeTileset: any = {
    get pendingWork() {
      return state.pendingWork;
    },
    get stats() {
      return {
        tiles: state.ready,
        loading: state.loading,
        failed: 0,
        ready: state.ready,
        required: state.required,
        meshes: state.ready,
        vertices: 0,
        triangles: 0,
      };
    },
    setLoadSliceBudget() {},
    dispose() {},
  };

  const entry: any = {
    id: 'ds1',
    visible: initial.visible ?? true,
    tileset: fakeTileset,
    anchor: 'anchor' in initial ? initial.anchor : { x: 0, y: 0, z: 0 },
    error: initial.error,
    root: { parent: null, traverse() {} },
  };

  // 直接注入数据集表，避免测试走网络拉 .scp
  (viewer.datasets as Map<string, any>).set('ds1', entry);
  // 标记已挂载 scene，避免被视为未 mount 的排队状态
  (viewer as any).scene = { clear() {}, remove() {} };

  return { viewer, state, entry, getRepaints: () => repaints };
}

function makeFakeMap(opts: { loaded?: boolean; moving?: boolean } = {}) {
  const listeners: Record<string, Array<(...a: any[]) => void>> = {};
  const canvasListeners: Record<string, Array<(...a: any[]) => void>> = {};
  const state = {
    loaded: opts.loaded ?? true,
    moving: opts.moving ?? false,
    repaints: 0,
  };
  const canvas: any = {
    width: 800,
    height: 600,
    clientWidth: 800,
    clientHeight: 600,
    addEventListener(type: string, fn: (...a: any[]) => void) {
      (canvasListeners[type] ||= []).push(fn);
    },
    removeEventListener(type: string, fn: (...a: any[]) => void) {
      if (canvasListeners[type]) canvasListeners[type] = canvasListeners[type].filter((f) => f !== fn);
    },
    emit(type: string, ev: any = {}) {
      for (const fn of canvasListeners[type] ?? []) fn(ev);
    },
  };
  const map: any = {
    getCanvas: () => canvas,
    getCanvasContainer: () => canvas,
    loaded: () => state.loaded,
    isMoving: () => state.moving,
    triggerRepaint: () => {
      state.repaints++;
    },
    on(type: string, fn: (...a: any[]) => void) {
      (listeners[type] ||= []).push(fn);
    },
    off(type: string, fn: (...a: any[]) => void) {
      if (listeners[type]) listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    emit(type: string, ev: any = {}) {
      for (const fn of listeners[type] ?? []) fn(ev);
    },
  };
  return { map, canvas, state };
}

describe('S3MViewer.isIdle() 与 waitForIdle()', () => {
  it('空闲时 isIdle() 为 true，waitForIdle 在 settleMs 后返回 idle 且触发过至少一次重绘', async () => {
    const { viewer, getRepaints } = makeViewerWithFakeTileset();

    expect(viewer.isIdle()).toBe(true);
    const res = await viewer.waitForIdle({ settleMs: 25, pollIntervalMs: 5, timeout: 1000 });
    expect(res.status).toBe('idle');
    expect(res.interacted).toBe(false);
    expect(res.elapsedMs).toBeGreaterThanOrEqual(20);
    expect(res.stats.ready).toBe(1);
    expect(getRepaints()).toBeGreaterThanOrEqual(1);
  });

  it('loading / pendingWork / ready!==required / 数据集未完成 init 均会阻塞空闲，隐藏数据集不阻塞', async () => {
    const { viewer, state, entry } = makeViewerWithFakeTileset({
      loading: 2,
      ready: 1,
      required: 3,
      pendingWork: 2,
    });

    expect(viewer.isIdle()).toBe(false);

    // 只清 loading 但还剩 pendingWork（如 heldCommits / 退避重试）→ 仍非空闲
    state.loading = 0;
    state.required = 1;
    expect(viewer.isIdle()).toBe(false);

    // 清 pendingWork 但 anchor 还没回来（.scp 初始化在途）→ 仍非空闲
    state.pendingWork = 0;
    entry.anchor = null;
    expect(viewer.isIdle()).toBe(false);

    // 隐藏数据集不阻塞空闲
    entry.visible = false;
    expect(viewer.isIdle()).toBe(true);

    // 恢复可见并补上 anchor → 空闲
    entry.visible = true;
    entry.anchor = { x: 0, y: 0, z: 0 };
    expect(viewer.isIdle()).toBe(true);
  });

  it('settleMs 期间又触发新子瓦片加载时重置稳定计时', async () => {
    const { viewer, state } = makeViewerWithFakeTileset();

    const p = viewer.waitForIdle({ settleMs: 60, pollIntervalMs: 10, timeout: 2000 });

    // 25ms 后（尚未满 60ms）新子瓦片开始加载，持续 50ms
    setTimeout(() => {
      state.loading = 1;
      state.required = 2;
      state.pendingWork = 1;
    }, 25);
    setTimeout(() => {
      state.loading = 0;
      state.ready = 2;
      state.required = 2;
      state.pendingWork = 0;
    }, 75);

    const res = await p;
    expect(res.status).toBe('idle');
    expect(res.interacted).toBe(false);
    expect(res.stats.ready).toBe(2);
    // 75ms 才加载完 + 60ms settleMs ≈ 135ms
    expect(res.elapsedMs).toBeGreaterThanOrEqual(120);
  });

  it('onInteract: reset（默认）—— 等待期间用户拖拽不会误判空闲，松手且新瓦片载完后返回 idle 并标记 interacted=true', async () => {
    const { viewer, state } = makeViewerWithFakeTileset();

    const p = viewer.waitForIdle({ settleMs: 50, pollIntervalMs: 10, timeout: 2000 });

    // 20ms 时用户开始拖拽（注意：calmWhileInteracting 下此时 loading/pendingWork 都是 0！）
    setTimeout(() => {
      viewer.setInteracting(true);
    }, 20);

    // 拖拽持续 90ms，期间一直为 0 请求，绝不能提前 resolve
    let resolvedEarly = false;
    void p.then(() => { resolvedEarly = true; });

    await new Promise((r) => setTimeout(r, 95));
    expect(resolvedEarly).toBe(false);
    expect(viewer.isIdle()).toBe(false);

    // 用户松手，新视口触发瓦片加载
    viewer.setInteracting(false);
    state.loading = 1;
    state.pendingWork = 1;
    state.required = 3;

    setTimeout(() => {
      state.loading = 0;
      state.pendingWork = 0;
      state.ready = 3;
    }, 40);

    const res = await p;
    expect(res.status).toBe('idle');
    expect(res.interacted).toBe(true);
    expect(res.stats.ready).toBe(3);
  });

  it('onInteract: abort —— 等待期间用户一拖拽立刻返回 interrupted，不等超时也不等松手', async () => {
    const { viewer } = makeViewerWithFakeTileset({ loading: 1, pendingWork: 1, required: 2 });

    const t0 = performance.now();
    const p = viewer.waitForIdle({
      onInteract: 'abort',
      settleMs: 100,
      pollIntervalMs: 50,
      timeout: 10000,
    });

    setTimeout(() => {
      viewer.setInteracting(true);
    }, 20);

    const res = await p;
    const dt = performance.now() - t0;
    expect(res.status).toBe('interrupted');
    expect(res.interacted).toBe(true);
    // 同步事件通知应立即响应，远小于 timeout
    expect(dt).toBeLessThan(200);
  });

  it('onInteract: abort —— 调用时用户已在拖拽中，立即返回 interrupted', async () => {
    const { viewer } = makeViewerWithFakeTileset();
    viewer.setInteracting(true);

    const res = await viewer.waitForIdle({ onInteract: 'abort', timeout: 5000 });
    expect(res.status).toBe('interrupted');
    expect(res.interacted).toBe(true);
  });

  it('瓦片淡入动画（tile.*.fade）会阻塞空闲，但非瓦片循环动画不阻塞', () => {
    const { viewer } = makeViewerWithFakeTileset();

    // 注册非瓦片动画（如业务路径动画）
    let carX = 0;
    viewer.animator.register('car.path', {
      dim: 1,
      read: (out) => { out[0] = carX; },
      write: (v) => { carX = v[0]; },
    });
    viewer.animator.to('car.path', 100, { duration: 5000, repeat: Infinity });
    expect(viewer.isIdle()).toBe(true);

    // 注册瓦片淡入动画
    let fade = 0;
    viewer.animator.register('tile.1.fade', {
      dim: 1,
      read: (out) => { out[0] = fade; },
      write: (v) => { fade = v[0]; },
    });
    viewer.animator.to('tile.1.fade', 1, { duration: 300 });
    expect(viewer.isIdle()).toBe(false);

    viewer.animator.unregister('tile.1.fade');
    expect(viewer.isIdle()).toBe(true);
  });

  it('超时返回 timeout（含持续拖拽超时）', async () => {
    const { viewer } = makeViewerWithFakeTileset({ loading: 1, pendingWork: 1, required: 2 });

    const res = await viewer.waitForIdle({ timeout: 50, pollIntervalMs: 10, settleMs: 20 });
    expect(res.status).toBe('timeout');
    expect(res.interacted).toBe(false);
    expect(res.elapsedMs).toBeGreaterThanOrEqual(45);
  });

  it('AbortSignal 提前中止与中途 abort 返回 aborted', async () => {
    const { viewer } = makeViewerWithFakeTileset({ loading: 1, pendingWork: 1, required: 2 });

    // 已中止的 signal
    const ac1 = new AbortController();
    ac1.abort();
    const res1 = await viewer.waitForIdle({ signal: ac1.signal });
    expect(res1.status).toBe('aborted');

    // 中途中止
    const ac2 = new AbortController();
    const p2 = viewer.waitForIdle({ signal: ac2.signal, timeout: 5000, pollIntervalMs: 20 });
    setTimeout(() => ac2.abort(), 20);
    const res2 = await p2;
    expect(res2.status).toBe('aborted');
  });

  it('unmount() / dispose() 立即结清在途 waitForIdle 返回 disposed，避免永久挂起', async () => {
    const { viewer } = makeViewerWithFakeTileset({ loading: 1, pendingWork: 1, required: 2 });

    const p = viewer.waitForIdle({ timeout: 10000, pollIntervalMs: 20 });
    setTimeout(() => viewer.dispose(), 20);

    const res = await p;
    expect(res.status).toBe('disposed');
  });

  it('边界参数：settleMs<=0/NaN 归一为 0，timeout<=0 立即判超时', async () => {
    const { viewer, state } = makeViewerWithFakeTileset();

    const r1 = await viewer.waitForIdle({ settleMs: -50 });
    expect(r1.status).toBe('idle');

    const r2 = await viewer.waitForIdle({ settleMs: Number.NaN });
    expect(r2.status).toBe('idle');

    state.loading = 1;
    state.pendingWork = 1;
    const r3 = await viewer.waitForIdle({ timeout: 0 });
    expect(r3.status).toBe('timeout');
  });
});

describe('S3MLayer.isIdle() 与 waitForIdle()（MapLibre 宿主集成）', () => {
  it('联合检查 MapLibre 的 loaded() / isMoving()，并透传用户指针拖拽到 onInteract', async () => {
    const layer = new S3MLayer({ id: 's3m-idle-test' });
    const { map, canvas, state } = makeFakeMap({ loaded: false, moving: false });

    // 轻量挂接 map + 注入 viewer 空闲态（跳过真实 WebGLRenderer 创建）
    (layer as any).map = map;
    (layer as any)._toggleListeners(map, true);
    (layer.viewer as any).scene = { clear() {}, remove() {} };

    // 底图未 loaded → isIdle 为 false
    expect(layer.isIdle()).toBe(false);

    // 底图加载完但相机还在移动 → isIdle 仍为 false
    state.loaded = true;
    state.moving = true;
    expect(layer.isIdle()).toBe(false);

    // 相机停下 → 空闲
    state.moving = false;
    expect(layer.isIdle()).toBe(true);

    // onInteract: 'abort' + 真实 DOM 拖拽事件（pointerdown）→ 立刻中断
    const p = layer.waitForIdle({ onInteract: 'abort', settleMs: 100, pollIntervalMs: 20, timeout: 5000 });
    setTimeout(() => {
      canvas.emit('pointerdown', { pointerType: 'mouse', buttons: 1 });
    }, 20);

    const res = await p;
    expect(res.status).toBe('interrupted');
    expect(res.interacted).toBe(true);

    // 清理定时器
    layer.onRemove();
  });

  it('S3MLayer.onRemove() 结清在途 waitForIdle 返回 disposed', async () => {
    const layer = new S3MLayer({ id: 's3m-idle-dispose' });
    const { map } = makeFakeMap({ loaded: false, moving: true });
    (layer as any).map = map;
    (layer as any)._toggleListeners(map, true);
    (layer.viewer as any).scene = { clear() {}, remove() {} };

    const p = layer.waitForIdle({ timeout: 10000, pollIntervalMs: 20 });
    setTimeout(() => layer.onRemove(), 20);

    const res = await p;
    expect(res.status).toBe('disposed');
  });
});
