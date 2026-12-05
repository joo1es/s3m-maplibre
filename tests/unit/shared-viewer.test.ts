import { describe, expect, test } from 'bun:test';
import { S3MLayer } from '../../packages/s3m-maplibre/src/S3MLayer';

/**
 * 共享内核（issue #51）。
 *
 * 背景：`S3MLayer` 每实例独占一个 `S3MViewer`，而 `S3MViewer` 在 `mount()` 里
 * 会 `new THREE.WebGLRenderer({ context: gl })`。多个图层共用同一个宿主 GL 上下文时，
 * 就等于在一个上下文上叠了 N 个 renderer：
 *
 *   - three 的 programCache 挂在 renderer 上，同一套 PBR 材质要编译 N 次；
 *   - N 个 renderer 交替 render 会互相打脸 GL 状态缓存，**每帧**重复重设；
 *   - 每帧 N 次 renderFrame、N 套光照。
 *
 * 而 `S3MViewer` 本来就支持多数据集（`addDataset`），所以正确的用法是
 * **一个内核挂多个数据集**，而不是一个数据集一个新内核。
 */
const fakeGl = {} as WebGLRenderingContext;

/** 桩 viewer：记录 mount / restoreContext / unmount 调用 */
function makeStubViewer() {
  const v: any = {
    renderer: null as unknown,
    geo: null,
    mountCalls: 0,
    restoreCalls: 0,
    unmountCalls: 0,
    /** 手势链会周期性写这两处状态；测试用它判断链有没有断 */
    setInteractingCalls: 0,
    setInteracting() {
      v.setInteractingCalls++;
    },
    setCameraMoving() {},
    mount() {
      v.mountCalls++;
      v.renderer = {};
    },
    restoreContext() {
      v.restoreCalls++;
    },
    unmount() {
      v.unmountCalls++;
      v.renderer = null;
    },
    recomputeAnchors() {},
  };
  return v;
}

function makeFakeMap() {
  const listeners: Record<string, Array<(...a: any[]) => void>> = {};
  const layers: Record<string, unknown> = {};
  const map: any = {
    getCanvas: () => ({ getContext: () => fakeGl }),
    triggerRepaint: () => {},
    on(type: string, fn: (...a: any[]) => void) {
      (listeners[type] ||= []).push(fn);
    },
    off(type: string, fn: (...a: any[]) => void) {
      if (listeners[type]) listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    getLayer: (id: string) => layers[id],
    addLayer: (layer: any) => {
      layers[layer.id] = layer;
      if (typeof layer.onAdd === 'function') layer.onAdd(map, fakeGl);
    },
    listeners,
    layers,
  };
  return map;
}

describe('共享内核：viewer 注入', () => {
  test('1. 默认行为不变：不传 viewer 时每个图层各有自己的内核', () => {
    const a = new S3MLayer({ id: 'a' });
    const b = new S3MLayer({ id: 'b' });

    expect(a.viewer).toBeDefined();
    expect(b.viewer).toBeDefined();
    expect(a.viewer).not.toBe(b.viewer);
  });

  test('2. 传入同一个 viewer 时，两个图层用的是同一个内核实例', () => {
    const shared = makeStubViewer();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    const b = new S3MLayer({ id: 'b', viewer: shared });

    expect(a.viewer).toBe(shared);
    expect(b.viewer).toBe(shared);
  });

  test('3. 共享内核时只 mount 一次：第二个图层既不重复 mount，也不误走上下文恢复', () => {
    const shared = makeStubViewer();
    const map = makeFakeMap();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    const b = new S3MLayer({ id: 'b', viewer: shared });

    a.onAdd(map, fakeGl);
    b.onAdd(map, fakeGl);

    expect(shared.mountCalls).toBe(1);
    expect(shared.restoreCalls).toBe(0);
  });

  test('4. 共享内核时，非创建者卸载不会卸掉内核（其他图层还在用）', () => {
    const shared = makeStubViewer();
    const map = makeFakeMap();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    const b = new S3MLayer({ id: 'b', viewer: shared });
    a.onAdd(map, fakeGl);
    b.onAdd(map, fakeGl);

    b.onRemove();

    expect(shared.unmountCalls).toBe(0);
    expect(shared.renderer).toBeTruthy();
  });

  test('5. 创建者卸载时才真正卸掉内核', () => {
    const shared = makeStubViewer();
    const map = makeFakeMap();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    a.onAdd(map, fakeGl);

    a.onRemove();

    expect(shared.unmountCalls).toBe(1);
  });

  test('6. 同一图层重复 onAdd（上下文恢复）仍然走 restoreContext，不受共享逻辑影响', () => {
    const shared = makeStubViewer();
    const map = makeFakeMap();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    a.onAdd(map, fakeGl);
    a.onAdd(map, fakeGl);

    expect(shared.mountCalls).toBe(1);
    expect(shared.restoreCalls).toBe(1);
  });

  test('7. 卸载顺序无关：先卸创建者，内核也不会被拆（还有人在用）', () => {
    const shared = makeStubViewer();
    const map = makeFakeMap();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    const b = new S3MLayer({ id: 'b', viewer: shared });
    a.onAdd(map, fakeGl);
    b.onAdd(map, fakeGl);

    // 宿主先摘创建者 —— 只认 owner 的实现会在这一步把 b 的画面一起拆掉
    a.onRemove();
    expect(shared.unmountCalls).toBe(0);

    b.onRemove();
    expect(shared.unmountCalls).toBe(1);
  });

  test('8. 同一个图层重复 onRemove 不会把引用数减穿', () => {
    const shared = makeStubViewer();
    const map = makeFakeMap();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    const b = new S3MLayer({ id: 'b', viewer: shared });
    a.onAdd(map, fakeGl);
    b.onAdd(map, fakeGl);

    b.onRemove();
    b.onRemove();

    expect(shared.unmountCalls).toBe(0);
    a.onRemove();
    expect(shared.unmountCalls).toBe(1);
  });
});

/* ==================================================================
 * 9~12：共享内核的生命周期残留（外部审计 P1-30）
 * ================================================================== */

/**
 * 审计指出的四件事，都发生在「一个内核挂多个图层」时：
 *   - 创建者卸载后，登记表里的 `owner` 变成死指针 → 剩下的图层上下文恢复不了；
 *   - 创建者**再次** onAdd 时不补登记 → 同伴卸载时把内核提前拆掉；
 *   - 重绘钩子是创建者构造期绑死的闭包 → 创建者一走就再没人能要下一帧；
 *   - 手势收尾是自续的 setTimeout 链，onRemove 不清就一直跑。
 */
describe('共享内核：卸载与重挂载', () => {
  test('9. 创建者卸载后，剩下的图层仍能恢复自己的上下文', () => {
    const shared = makeStubViewer();
    const map = makeFakeMap();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    const b = new S3MLayer({ id: 'b', viewer: shared });
    a.onAdd(map, fakeGl);
    b.onAdd(map, fakeGl);
    a.onRemove(); // 宿主先摘创建者

    // b 遇到上下文丢失，MapLibre 重新 addLayer → onAdd
    b.onAdd(map, fakeGl);

    // 只认 owner 的实现会认为「不是创建者 → 直接复用」，永远不给 b 恢复
    expect(shared.restoreCalls).toBe(1);
    expect(shared.unmountCalls).toBe(0);
  });

  test('10. 创建者重挂载要补登记，同伴卸载时不能把内核提前拆掉', () => {
    const shared = makeStubViewer();
    const map = makeFakeMap();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    const b = new S3MLayer({ id: 'b', viewer: shared });
    a.onAdd(map, fakeGl);
    b.onAdd(map, fakeGl);
    a.onRemove();
    a.onAdd(map, fakeGl); // 宿主把创建者加回来

    b.onRemove();
    // a 还在用：引用数应当是 1 而不是 0
    expect(shared.unmountCalls).toBe(0);

    a.onRemove();
    expect(shared.unmountCalls).toBe(1);
  });

  test('11. 创建者卸载后，内核的重绘请求要落到还活着的图层', () => {
    // 这条需要真内核（钩子是 S3MViewer 构造期装的），把 mount / unmount 换成不碰 GL 的桩
    const a = new S3MLayer({ id: 'a' });
    const b = new S3MLayer({ id: 'b', viewer: a.viewer });
    const fakeGeo = { worldFromLngLat: () => [0, 0, 0], lngLatToWorld: () => [0, 0] } as never;
    (a as unknown as { _userGeo: unknown })._userGeo = fakeGeo;
    (b as unknown as { _userGeo: unknown })._userGeo = fakeGeo;

    const viewer = a.viewer as unknown as { renderer: unknown; mount: () => void; unmount: () => void };
    viewer.mount = () => {
      viewer.renderer = {};
    };
    viewer.unmount = () => {
      viewer.renderer = null;
    };

    const m1 = makeFakeMap();
    const m2 = makeFakeMap();
    const repaints: string[] = [];
    m1.triggerRepaint = () => repaints.push('a');
    m2.triggerRepaint = () => repaints.push('b');

    a.onAdd(m1, fakeGl);
    b.onAdd(m2, fakeGl);
    repaints.length = 0;

    a.onRemove(); // 创建者先走，内核由 b 接着用
    a.viewer.triggerRepaint();

    // 旧实现：闭包指向 a → a.map 已经是 null → 什么都不发生（b 永远不出新瓦片）
    expect(repaints).toEqual(['b']);
  });

  test('12. onRemove 清掉手势收尾定时器（否则每 120ms 醒一次，永不停止）', async () => {
    const shared = makeStubViewer();
    const map = makeFakeMap();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    a.onAdd(map, fakeGl);

    // 起一条手势链（真实入口是 wheel / pointerdown，这里直接驱动内部计时）
    (a as unknown as { _gestureUntil: number })._gestureUntil = performance.now() + 5000;
    (a as unknown as { _releaseWhenIdle: () => void })._releaseWhenIdle();
    expect((a as unknown as { _gestureTimer: unknown })._gestureTimer).not.toBeNull();

    a.onRemove();
    const afterRemove = shared.setInteractingCalls;
    await new Promise((r) => setTimeout(r, 180)); // 第一拍（120ms）早该到了

    expect(shared.setInteractingCalls).toBe(afterRemove);
    expect((a as unknown as { _gestureTimer: unknown })._gestureTimer).toBeNull();
  });

  test('13. 没走 onRemove 就挂到另一张地图：旧 map 的监听器要摘掉', () => {
    const shared = makeStubViewer();
    const m1 = makeFakeMap();
    const m2 = makeFakeMap();

    const a = new S3MLayer({ id: 'a', viewer: shared });
    a.onAdd(m1, fakeGl);
    expect((m1.listeners.click ?? []).length).toBe(1);

    a.onAdd(m2, fakeGl); // 宿主复用图层对象，换了地图

    expect((m1.listeners.click ?? []).length).toBe(0);
    expect((m2.listeners.click ?? []).length).toBe(1);
  });
});
