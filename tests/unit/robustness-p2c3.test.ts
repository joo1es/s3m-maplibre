/**
 * P2-C3 回归：动画调度器 / 路径 / 路径跟随的边界加固。
 *
 * 1. `Animator` —— `duration: 0 + delay` 必须真的等 delay；`duration: NaN` 不得把 NaN
 *    写进通道；`damping = 0` 的弹簧必须在硬上限内收敛；`tick(NaN)` 不得永久污染
 *    `_lastTick`；预算超限时队尾轨道不能饿死。
 * 2. `SpringTrack.retarget()`（审计 #7）—— `_x0` 是绝对位置、继承速度必须用旧目标与
 *    旧弹簧参数算出来。
 * 3. `Path` —— `length` 与 `_cum` 精度一致，`sampleAt(1)` 不外推；NaN 参数按起点处理；
 *    非有限坐标构造期就抛。
 * 4. `PathFollow` —— `duration: 0 + loop` 不得同步递归爆栈；路径上的网格必须清掉
 *    `sphereTrusted`。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { Animator, type Channel } from '../../packages/s3m-three/src/anim/Animator';
import { Path } from '../../packages/s3m-three/src/anim/Path';

/** 一个记下全部写入值的标量通道 */
function scalarChannel(initial = 0): Channel & { value: number; writes: number[] } {
  const ch = {
    dim: 1 as const,
    value: initial,
    writes: [] as number[],
    read(out: Float32Array) {
      out[0] = ch.value;
    },
    write(v: Float32Array) {
      ch.value = v[0];
      ch.writes.push(v[0]);
    },
  };
  return ch;
}

function makeAnimator(): { a: Animator; setNow: (t: number) => void } {
  let now = 0;
  const a = new Animator(() => now);
  return { a, setNow: (t) => (now = t) };
}

/* ------------------------------------------------------------------ 1. Animator 边界 */

describe('Animator：duration / delay / NaN 边界', () => {
  test('duration = 0 + delay > 0：延迟期间停在起点，到点才跳终值', () => {
    const { a, setNow } = makeAnimator();
    const ch = scalarChannel(0);
    a.register('k', ch);
    setNow(1000);
    a.to('k', 100, { duration: 0, delay: 500 });

    // 延迟未到：不能已经跳到 100（原先 `duration <= 0 → t = 1` 把 delay 整个忽略了）
    setNow(1200);
    a.tick(1200);
    expect(ch.value).toBe(0);
    expect(a.isActive('k')).toBe(true);

    setNow(1500);
    a.tick(1500);
    expect(ch.value).toBe(100);
    expect(a.isActive('k')).toBe(false);
  });

  test('duration = NaN：不得把 NaN 写进通道（按立即生效处理）', () => {
    const { a, setNow } = makeAnimator();
    const ch = scalarChannel(0);
    a.register('k', ch);
    setNow(0);
    a.to('k', 42, { duration: Number.NaN });
    a.tick(16);
    expect(Number.isFinite(ch.value)).toBe(true);
    expect(ch.value).toBe(42);
    expect(ch.writes.every((v) => Number.isFinite(v))).toBe(true);
  });

  test('delay = NaN：不得把 NaN 写进通道', () => {
    const { a, setNow } = makeAnimator();
    const ch = scalarChannel(0);
    a.register('k', ch);
    setNow(0);
    a.to('k', 10, { duration: 100, delay: Number.NaN });
    a.tick(50);
    expect(Number.isFinite(ch.value)).toBe(true);
  });

  test('duration = Infinity：不得死循环写 NaN', () => {
    const { a, setNow } = makeAnimator();
    const ch = scalarChannel(0);
    a.register('k', ch);
    setNow(0);
    a.to('k', 10, { duration: Number.POSITIVE_INFINITY });
    a.tick(1000);
    expect(Number.isFinite(ch.value)).toBe(true);
  });

  test('tick(NaN) 不会永久污染时间基准', () => {
    const { a, setNow } = makeAnimator();
    const ch = scalarChannel(0);
    a.register('k', ch);

    setNow(1000);
    a.tick(Number.NaN);

    // 污染的话，之后新建动画的起点是 NaN，插值全 NaN
    setNow(2000);
    a.to('k', 100, { duration: 100 });
    a.tick(2050);
    expect(Number.isFinite(ch.value)).toBe(true);
    expect(ch.value).toBeCloseTo(50, 5);
  });

  test('damping = 0 的弹簧在硬上限内收敛（不会永远拖着重绘）', () => {
    const { a, setNow } = makeAnimator();
    const ch = scalarChannel(0);
    a.register('k', ch);
    setNow(0);
    a.to('k', 10, { spring: { stiffness: 120, damping: 0 } });

    // 无阻尼振荡：短时间内确实不收敛
    setNow(100);
    a.tick(100);
    expect(a.isActive('k')).toBe(true);

    // 但到硬上限必须落终值
    setNow(11_000);
    a.tick(11_000);
    expect(ch.value).toBe(10);
    expect(a.isActive('k')).toBe(false);
  });

  test('弹簧参数为 NaN / 非正时回落到默认值，不写 NaN', () => {
    const { a, setNow } = makeAnimator();
    const ch = scalarChannel(0);
    a.register('k', ch);
    setNow(0);
    a.to('k', 10, { spring: { stiffness: Number.NaN, damping: Number.NaN, epsilon: Number.NaN } });
    a.tick(500);
    expect(Number.isFinite(ch.value)).toBe(true);
  });

  test('预算超限时队尾轨道不会饿死（轮转调度）', () => {
    const { a, setNow } = makeAnimator();
    // 造一批写起来很慢的通道，逼每帧都超预算
    const chans: ReturnType<typeof scalarChannel>[] = [];
    const keys: string[] = [];
    for (let i = 0; i < 8; i++) {
      const ch = scalarChannel(0);
      chans.push(ch);
      const slow: Channel = {
        dim: 1,
        read: (out) => ch.read(out),
        write: (v) => {
          const end = performance.now() + 1.5;
          while (performance.now() < end) {
            /* 假装很贵 */
          }
          ch.write(v);
        },
      };
      a.register(`k${i}`, slow);
      keys.push(`k${i}`);
    }
    a.budgetMs = 0; // 第一条写完就超预算
    setNow(0);
    // 时长故意放很长：这样**没有**轨道会提前 done，
    // 「队尾饿死」才不会被「头部轨道完成后被删掉、顺序表自然前移」掩盖掉
    for (const k of keys) a.to(k, 1, { duration: 100_000 });

    for (let frame = 1; frame <= 16; frame++) {
      setNow(frame * 10);
      a.tick(frame * 10);
    }
    // 每帧只能推进一两条，但 16 帧之后**每条**轨道都必须至少被推进过一次
    for (const ch of chans) {
      expect(ch.writes.length).toBeGreaterThan(0);
    }
  });
});

/* ------------------------------------------------------------------ 2. SpringTrack.retarget */

describe('SpringTrack.retarget（审计 #7）', () => {
  test('中途改目标不会凭空瞬移一个 -to', () => {
    const { a, setNow } = makeAnimator();
    const ch = scalarChannel(0);
    a.register('k', ch);
    setNow(0);
    a.to('k', 100, { spring: { stiffness: 120, damping: 20 } });
    setNow(200);
    a.tick(200);
    const before = ch.value;
    expect(before).toBeGreaterThan(0);

    // 重定向到 50：`_x0` 是绝对位置，下一帧的值必须连续
    setNow(200);
    a.to('k', 50, { spring: { stiffness: 120, damping: 20 } });
    setNow(210);
    a.tick(210);
    expect(Number.isFinite(ch.value)).toBe(true);
    // 10ms 内弹簧走不了多远，值必须贴着重定向前的位置
    expect(Math.abs(ch.value - before)).toBeLessThan(20);
  });

  test('重定向到远大于旧值的目标也不会瞬移', () => {
    const { a, setNow } = makeAnimator();
    const ch = scalarChannel(0);
    a.register('k', ch);
    setNow(0);
    a.to('k', 1000, { spring: { stiffness: 120, damping: 20 } });
    setNow(100);
    a.tick(100);
    const before = ch.value;

    setNow(100);
    a.to('k', 2000, { spring: { stiffness: 120, damping: 20 } });
    setNow(110);
    a.tick(110);
    expect(Math.abs(ch.value - before)).toBeLessThan(60);
  });

  test('重定向时换了弹簧参数，速度仍连续（不发生跳变）', () => {
    const { a, setNow } = makeAnimator();
    const ch = scalarChannel(0);
    a.register('k', ch);
    setNow(0);
    a.to('k', 100, { spring: { stiffness: 200, damping: 10 } });
    setNow(150);
    a.tick(150);
    const before = ch.value;

    setNow(150);
    a.to('k', 120, { spring: { stiffness: 400, damping: 40 } });
    setNow(151);
    a.tick(151);
    expect(Math.abs(ch.value - before)).toBeLessThan(15);
  });
});

/* ------------------------------------------------------------------ 3. Path */

describe('Path：精度与 NaN', () => {
  test('总量很大 + 末段极短：sampleAt(1) 仍落在最后一个顶点（末段不被 Float32 吞掉）', () => {
    // 累计弧长到 1e5 米量级，末段只有 3 毫米 —— Float32 累计表在那个量级的间隔是
    // 0.0078 米，末段会被整个吞掉（segLen 算成 0 → 停在倒数第二个点）。
    // 末段走 y 方向：x 在 1e5 量级根本存不下 3 毫米的偏移。
    const pts: number[] = [0, 0, 0];
    for (let i = 1; i <= 100; i++) pts.push(i * 1000, 0, 0);
    pts.push(100_000, 0.003, 0);
    const p = new Path(pts);

    const out = [0, 0, 0];
    p.sampleAt(1, out);
    expect(out[1]).toBeCloseTo(Math.fround(0.003), 6);
    // 绝不能退回倒数第二个点（y = 0）
    expect(out[1]).toBeGreaterThan(0.001);
    expect(out[0]).toBe(100_000);
  });

  test('sampleAt(1) 不会越过终点外推', () => {
    const pts: number[] = [];
    for (let i = 0; i < 40; i++) pts.push(i * 0.1, 0, 0);
    const p = new Path(pts);
    const out = [0, 0, 0];
    p.sampleAt(1, out);
    // 顶点存进 Float32Array 后已被舍入，期望值要按存储后的值比
    const last = Math.fround(pts[pts.length - 3]);
    expect(out[0]).toBe(last);
  });

  test('length 与内部累计弧长一致（sample(length) 不外推）', () => {
    const pts: number[] = [];
    for (let i = 0; i < 25; i++) pts.push(i * 0.37, i * 0.11, 0);
    const p = new Path(pts);
    const out = [0, 0, 0];
    p.sample(p.length, out);
    expect(out[0]).toBeCloseTo(pts[pts.length - 3], 6);
    expect(out[1]).toBeCloseTo(pts[pts.length - 2], 6);
  });

  test('sample(NaN) / sampleAt(NaN) 按起点处理，不产出 NaN', () => {
    const p = new Path([0, 0, 0, 10, 0, 0]);
    const out = [9, 9, 9];
    p.sample(Number.NaN, out);
    expect(out).toEqual([0, 0, 0]);
    p.sampleAt(Number.NaN, out);
    expect(out).toEqual([0, 0, 0]);
  });

  test('非有限坐标构造期就抛错', () => {
    expect(() => new Path([0, 0, 0, Number.NaN, 0, 0])).toThrow();
    expect(() => new Path([0, 0, Number.POSITIVE_INFINITY])).toThrow();
  });

  test('闭合路径 sampleAt(1) 回到起点', () => {
    const p = new Path([0, 0, 0, 10, 0, 0, 10, 10, 0], { closed: true });
    const out = [0, 0, 0];
    p.sampleAt(1, out);
    expect(out[0]).toBeCloseTo(0, 5);
    expect(out[1]).toBeCloseTo(0, 5);
  });
});

/* ------------------------------------------------------------------ 4. PathFollow */

describe('PathFollow：duration = 0 + loop 不得同步递归爆栈', () => {
  /** 最小宿主：只需要 animator / styles / meshesOf / pathSpecs */
  function makeHost() {
    let now = 0;
    const animator = new Animator(() => now);
    const pathSpecs = new Map<string, { path: Path; offset: [number, number, number] }>();
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    mesh.userData = { sphereTrusted: true };
    const styles = {
      getFeatureStyle: () => ({}),
      setFeatureStyle: () => {},
    };
    return {
      now: (t: number) => (now = t),
      mesh,
      pathSpecs,
      animator,
      host: {
        animator,
        gpuPathManager: {} as never,
        uniforms: {} as never,
        styles: styles as never,
        pathSpecs,
        meshesOf: () => new Set([mesh]),
        setCustomPathTime: () => {},
      },
    };
  }

  test('duration = 0 + loop: true 不爆栈，按单次完成处理', async () => {
    const { PathFollow } = await import(
      '../../packages/s3m-three/src/render/viewer/PathFollow'
    );
    const h = makeHost();
    const follow = new PathFollow(h.host as never);
    let completed = 0;

    expect(() =>
      follow.followPath(1, [0, 0, 0, 10, 0, 0], {
        duration: 0,
        loop: true,
        onComplete: () => completed++,
      })
    ).not.toThrow();
    expect(completed).toBe(1);
  });

  test('duration = NaN + loop: true 不爆栈', async () => {
    const { PathFollow } = await import(
      '../../packages/s3m-three/src/render/viewer/PathFollow'
    );
    const h = makeHost();
    const follow = new PathFollow(h.host as never);
    expect(() =>
      follow.followPath(1, [0, 0, 0, 10, 0, 0], { duration: Number.NaN, loop: true })
    ).not.toThrow();
  });

  test('路径上的网格清掉 sphereTrusted（否则拾取点不中）', async () => {
    const { PathFollow } = await import(
      '../../packages/s3m-three/src/render/viewer/PathFollow'
    );
    const h = makeHost();
    const follow = new PathFollow(h.host as never);
    follow.followPath(1, [0, 0, 0, 10, 0, 0], { duration: 100 });
    h.now(50);
    h.animator.tick(50);
    expect(h.mesh.userData.sphereTrusted).toBe(false);
    expect(h.mesh.frustumCulled).toBe(false);
  });
});
