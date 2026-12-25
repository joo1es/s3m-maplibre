/**
 * 单元测试：基于「动画十二法则」的三项增量能力
 *
 * 1. Arcs（弧线运动）       —— Path 向心 Catmull-Rom 样条平滑 + 切线采样 + CPU/GPU 路径透传
 * 2. Overlapping & Timing  —— Animator.timeline() 编排器 + MOTION_PRESETS 节奏预设
 * 3. Staging（舞台呈现）    —— SelectionDecorator 可选渐进与重叠选中过渡（selectTransition）
 *
 * 严格验证 AGENTS.md 三条不变式：默认关闭不改旧路径、边界值安全归一、零内存/Promise 泄漏。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { Animator, type Channel } from '../../packages/s3m-three/src/anim/Animator';
import { Path } from '../../packages/s3m-three/src/anim/Path';
import { MOTION_PRESETS } from '../../packages/s3m-three/src/anim/easing';
import { GPUPathManager } from '../../packages/s3m-three/src/render/GPUPathManager';
import { S3MViewer, type PickResult } from '../../packages/s3m-three/src/render/S3MViewer';
import { createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial';

/* ------------------------------------------------------------------ 辅助工具 */

function scalarChannel(init = 0): { get: () => number; set: (v: number) => void; channel: Channel } {
  const store = { v: init };
  return {
    get: () => store.v,
    set: (v: number) => {
      store.v = v;
    },
    channel: {
      dim: 1,
      read: (out) => {
        out[0] = store.v;
      },
      write: (v) => {
        store.v = v[0];
      },
    },
  };
}

function makeAnimator(): { anim: Animator; setNow: (t: number) => void } {
  let t = 0;
  const anim = new Animator(() => t);
  return { anim, setNow: (v) => (t = v) };
}

function makeViewer(opts?: Record<string, unknown>): {
  viewer: S3MViewer;
  stepTo: (t: number) => boolean;
  setNow: (t: number) => void;
} {
  let t = 0;
  const viewer = new S3MViewer(opts as never);
  (viewer.animator as unknown as { _now: () => number })._now = () => t;
  return {
    viewer,
    setNow: (n: number) => {
      t = n;
    },
    stepTo: (n: number) => {
      t = n;
      return viewer.animator.tick(n);
    },
  };
}

function registerMesh(viewer: S3MViewer, smid: number): THREE.Mesh {
  const group = new THREE.Group();
  const geo = new THREE.BoxGeometry(10, 10, 10);
  geo.setAttribute('aBatchId', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count), 1));
  const mesh = new THREE.Mesh(geo, createStyledMaterial({ uniforms: viewer.uniforms }));
  mesh.userData = { geoRef: { pickInfo: { [smid]: { batchId: 0 } } }, sphereTrusted: true };
  group.add(mesh);
  (viewer as unknown as { _registerTile: (n: unknown, e: unknown) => void })._registerTile(
    { group, tile: null },
    { id: 'd', root: new THREE.Group() }
  );
  return mesh;
}

function makePickResult(mesh: THREE.Mesh, smid: number, batchId = 0): PickResult {
  return {
    datasetId: 'd',
    datasetName: 'd',
    objectId: (mesh.userData.pickId as number) ?? 1,
    batchId,
    smid,
    skeletonName: '',
    centerLngLat: null,
    point: [0, 0, 5],
    lngLat: null,
    altitude: null,
    mesh,
  };
}

/* ================================================================== 1. Arcs: Path 平滑与切线 */

describe('1. Path 样条弧线平滑与切线采样 (Arcs)', () => {
  const cornerPts: Array<[number, number, number]> = [
    [0, 0, 0],
    [100, 0, 0],
    [100, 100, 0],
    [200, 100, 0],
  ];

  test('默认不启用 smooth 时保持原始折线行为逐字一致', () => {
    const pDefault = new Path(cornerPts);
    const pFalse = new Path(cornerPts, { smooth: false });
    expect(pDefault.length).toBeCloseTo(300, 5);
    expect(pFalse.length).toBeCloseTo(300, 5);

    const out = [0, 0, 0];
    // 折线 1/3 处恰好落在尖角 (100, 0, 0)
    pDefault.sampleAt(1 / 3, out);
    expect(out[0]).toBeCloseTo(100, 4);
    expect(out[1]).toBeCloseTo(0, 4);
  });

  test('smooth: true 生成向心 Catmull-Rom 弧线，经过控制点且拐角平滑过渡', () => {
    const smoothPath = new Path(cornerPts, { smooth: true });
    const start = [0, 0, 0];
    const end = [0, 0, 0];
    smoothPath.sampleAt(0, start);
    smoothPath.sampleAt(1, end);

    expect(start[0]).toBeCloseTo(0, 4);
    expect(start[1]).toBeCloseTo(0, 4);
    expect(end[0]).toBeCloseTo(200, 4);
    expect(end[1]).toBeCloseTo(100, 4);

    // 曲线路径在弧长上必然与纯折线不同（圆弧经过所有控制点且略微外展），且总长有限
    expect(Number.isFinite(smoothPath.length)).toBe(true);
    expect(smoothPath.length).toBeGreaterThan(250);

    // 沿弧线采样，相邻切线夹角连续平滑（没有 90° 瞬跳）
    const tanPrev = [0, 0, 0];
    const tanCur = [0, 0, 0];
    let maxStepAngle = 0;
    const steps = 64;
    smoothPath.tangentAt(0, tanPrev);
    expect(Math.hypot(tanPrev[0], tanPrev[1], tanPrev[2])).toBeCloseTo(1, 5);

    for (let i = 1; i <= steps; i++) {
      smoothPath.tangentAt(i / steps, tanCur);
      const mag = Math.hypot(tanCur[0], tanCur[1], tanCur[2]);
      expect(mag).toBeCloseTo(1, 5);
      const dot = Math.max(-1, Math.min(1, tanPrev[0] * tanCur[0] + tanPrev[1] * tanCur[1] + tanPrev[2] * tanCur[2]));
      const angle = Math.acos(dot);
      if (angle > maxStepAngle) maxStepAngle = angle;
      tanPrev[0] = tanCur[0];
      tanPrev[1] = tanCur[1];
      tanPrev[2] = tanCur[2];
    }
    // 64 等分下平滑曲线每步转角远小于折线的 90° (π/2 ≈ 1.57)
    expect(maxStepAngle).toBeLessThan(0.35);
  });

  test('闭合平滑路径首尾无缝闭合且切线连续（含重复尾点去重）', () => {
    const square: Array<[number, number, number]> = [
      [0, 0, 0],
      [100, 0, 0],
      [100, 100, 0],
      [0, 100, 0],
    ];
    const pClosed = new Path(square, { closed: true, smooth: true });
    // 传入首尾重复点的闭合数组应与不重复的等价
    const pDupEnd = new Path([...square, [0, 0, 0]], { closed: true, smooth: true });
    expect(pDupEnd.length).toBeCloseTo(pClosed.length, 3);

    const p0 = [0, 0, 0];
    const p1 = [0, 0, 0];
    pClosed.sampleAt(0, p0);
    pClosed.sampleAt(1, p1);
    expect(p0[0]).toBeCloseTo(p1[0], 4);
    expect(p0[1]).toBeCloseTo(p1[1], 4);

    // 接缝处切线方向连续（dot > 0.95）
    const t0 = [0, 0, 0];
    const t1 = [0, 0, 0];
    pClosed.tangentAt(0, t0);
    pClosed.tangentAt(1, t1);
    const dot = t0[0] * t1[0] + t0[1] * t1[1] + t0[2] * t1[2];
    expect(dot).toBeGreaterThan(0.95);
  });

  test('边界归一：0/1/2 点、重复邻点、非法 segments/alpha 绝不产出 NaN', () => {
    const out = [0, 0, 0];
    const tan = [0, 0, 0];

    // 空路径与单点路径
    for (const pts of [[], [[5, 6, 7]]] as Array<Array<[number, number, number]>>) {
      const p = new Path(pts, { smooth: true });
      expect(p.length).toBe(0);
      p.sampleAt(0.5, out);
      p.tangentAt(0.5, tan);
      expect(out.every(Number.isFinite)).toBe(true);
      expect(tan).toEqual([0, 0, 0]);
    }

    // 两点直线
    const p2 = new Path([[0, 0, 0], [10, 0, 0]], { smooth: { segments: -5, alpha: NaN } });
    expect(p2.length).toBeCloseTo(10, 5);
    p2.tangentAt(0.5, tan);
    expect(tan[0]).toBeCloseTo(1, 5);
    expect(tan[1]).toBeCloseTo(0, 5);

    // 连续重复点 + 极端配置
    const pDup = new Path(
      [[0, 0, 0], [0, 0, 0], [50, 0, 0], [50, 0, 0], [50, 50, 0]],
      { smooth: { segments: 9999, alpha: 10 } }
    );
    expect(Number.isFinite(pDup.length)).toBe(true);
    expect(pDup.length).toBeGreaterThan(70);
    pDup.sampleAt(0.5, out);
    pDup.tangentAt(0.5, tan);
    expect(out.every(Number.isFinite)).toBe(true);
    expect(tan.every(Number.isFinite)).toBe(true);
  });

  test('GPUPathManager 支持 smooth 选项且烘焙航向角平滑无跳变', () => {
    const mgr = new GPUPathManager();
    const sharpId = mgr.registerPath(cornerPts);
    const smoothId = mgr.registerPath(cornerPts, { smooth: true });

    // 统计烘焙纹理中相邻采样点的最大 yaw 跳变
    const maxYawJump = (id: number): number => {
      let maxJump = 0;
      let prev = mgr.sampleBaked(id, 0).yaw;
      for (let i = 1; i <= 128; i++) {
        const cur = mgr.sampleBaked(id, i / 128).yaw;
        maxJump = Math.max(maxJump, Math.abs(cur - prev));
        prev = cur;
      }
      return maxJump;
    };

    // 折线在直角处航向瞬跳 ~π/2 (1.57 rad)，平滑样条在相同步长下最大转角压低到 1/3 以下
    const sharpMax = maxYawJump(sharpId);
    const smoothMax = maxYawJump(smoothId);
    expect(sharpMax).toBeGreaterThan(1.0);
    expect(smoothMax).toBeLessThan(0.35);
    expect(smoothMax).toBeLessThan(sharpMax / 3);
  });

  test('S3MViewer.followPath 透传 smooth 选项并沿曲线推进单体位移', () => {
    const { viewer, stepTo } = makeViewer();
    registerMesh(viewer, 42);

    viewer.followPath(42, cornerPts, { duration: 1000, smooth: true });
    stepTo(500);
    const t500 = viewer.getFeatureStyle(42)?.translation;
    expect(t500).toBeDefined();
    expect(t500!.every(Number.isFinite)).toBe(true);
    // 终点到达最后一个控制点 (200, 100, 0)
    stepTo(1000);
    const tEnd = viewer.getFeatureStyle(42)?.translation;
    expect(tEnd![0]).toBeCloseTo(200, 3);
    expect(tEnd![1]).toBeCloseTo(100, 3);
  });
});

/* ================================================================== 2. Timeline & Presets */

describe('2. Animator.timeline 编排器与 MOTION_PRESETS (Overlapping & Timing)', () => {
  test('MOTION_PRESETS 提供冻结的 GIS 节奏预设并可直接驱动 Animator', () => {
    expect(Object.isFrozen(MOTION_PRESETS)).toBe(true);
    for (const key of ['micro', 'feature', 'scene', 'dramatic', 'pop'] as const) {
      expect(MOTION_PRESETS[key]).toBeDefined();
      expect(Object.isFrozen(MOTION_PRESETS[key])).toBe(true);
    }

    const { anim, setNow } = makeAnimator();
    const a = scalarChannel(0);
    anim.register('a', a.channel);
    setNow(0);
    anim.to('a', 1, MOTION_PRESETS.micro);
    anim.tick(80);
    expect(a.get()).toBeGreaterThan(0.5);
    anim.tick(200);
    expect(a.get()).toBeCloseTo(1, 5);
  });

  test('串联步骤 + 同帧 call 回调（零空帧，适用 fade-through）', async () => {
    const { anim, setNow } = makeAnimator();
    const fade = scalarChannel(1);
    anim.register('fade', fade.channel);

    const log: string[] = [];
    setNow(0);
    const tl = anim.timeline([
      { key: 'fade', to: 0.3, transition: { duration: 100 } },
      { call: () => log.push(`switch@${fade.get().toFixed(2)}`) },
      { key: 'fade', to: 1, transition: { duration: 100 } },
    ]);

    expect(tl.active).toBe(true);
    anim.tick(50);
    expect(fade.get()).toBeCloseTo(0.65, 5);
    expect(log).toEqual([]);

    // t=100：第一段结束的同一帧立即触发 call 并启动第三段（无空白帧）
    anim.tick(100);
    expect(log).toEqual(['switch@0.30']);
    expect(anim.isActive('fade')).toBe(true);

    anim.tick(150);
    expect(fade.get()).toBeCloseTo(0.65, 5);

    anim.tick(200);
    expect(fade.get()).toBeCloseTo(1, 5);
    expect(tl.active).toBe(false);
    await tl.finished;
  });

  test('并行 (at: "<") 与错峰重叠 (offset / 负 at) 精确按时钟调度', async () => {
    const { anim, setNow } = makeAnimator();
    const a = scalarChannel(0);
    const b = scalarChannel(0);
    const c = scalarChannel(0);
    anim.register('a', a.channel);
    anim.register('b', b.channel);
    anim.register('c', c.channel);

    setNow(0);
    const tl = anim.timeline([
      { key: 'a', to: 1, transition: { duration: 100 } }, // 0 → 100
      { key: 'b', to: 1, at: '<', offset: 40, transition: { duration: 100 } }, // 40 → 140
      { key: 'c', to: 1, at: -40, transition: { duration: 100 } }, // 100 → 200 (相对 b 结束提前 40ms)
    ]);

    anim.tick(20);
    expect(a.get()).toBeCloseTo(0.2, 5);
    expect(b.get()).toBe(0); // 还没到 40ms
    expect(c.get()).toBe(0);

    anim.tick(90);
    expect(a.get()).toBeCloseTo(0.9, 5);
    expect(b.get()).toBeCloseTo(0.5, 5); // (90-40)/100
    expect(c.get()).toBe(0); // 还没到 100ms

    anim.tick(150);
    expect(a.get()).toBeCloseTo(1, 5);
    expect(b.get()).toBeCloseTo(1, 5);
    expect(c.get()).toBeCloseTo(0.5, 5); // (150-100)/100

    anim.tick(200);
    expect(c.get()).toBeCloseTo(1, 5);
    expect(tl.active).toBe(false);
    await tl.finished;
  });

  test('弹簧步骤后接串联步骤：等待物理收敛后再启动后续', async () => {
    const { anim, setNow } = makeAnimator();
    const a = scalarChannel(0);
    const b = scalarChannel(0);
    anim.register('a', a.channel);
    anim.register('b', b.channel);

    setNow(0);
    const tl = anim.timeline([
      { key: 'a', to: 1, transition: { spring: { stiffness: 300, damping: 35 } } },
      { key: 'b', to: 1, transition: { duration: 100 } },
    ]);

    anim.tick(50);
    expect(a.get()).toBeGreaterThan(0);
    expect(a.get()).toBeLessThan(1);
    expect(b.get()).toBe(0);

    // 推进到弹簧充分收敛
    let t = 50;
    while (anim.isActive('a') && t < 3000) {
      t += 50;
      anim.tick(t);
    }
    expect(a.get()).toBeCloseTo(1, 4);
    // 弹簧结束瞬间 b 启动
    expect(anim.isActive('b')).toBe(true);

    anim.tick(t + 100);
    expect(b.get()).toBeCloseTo(1, 5);
    expect(tl.active).toBe(false);
    await tl.finished;
  });

  test('cancel 只取消时间线自身轨道、不误伤外部已覆盖通道且 resolve finished', async () => {
    const { anim, setNow } = makeAnimator();
    const a = scalarChannel(0);
    const b = scalarChannel(0);
    const other = scalarChannel(0);
    anim.register('a', a.channel);
    anim.register('b', b.channel);
    anim.register('other', other.channel);

    let called = false;
    setNow(0);
    anim.to('other', 10, { duration: 200 });
    const tl = anim.timeline([
      { key: 'a', to: 1, transition: { duration: 100 } },
      { call: () => { called = true; } },
      { key: 'b', to: 1, transition: { duration: 100 } },
    ]);

    anim.tick(50);
    const aMid = a.get();
    tl.cancel();

    expect(tl.active).toBe(false);
    expect(anim.isActive('a')).toBe(false);
    expect(anim.isActive('other')).toBe(true); // 外部通道不受影响
    anim.tick(300);
    expect(a.get()).toBeCloseTo(aMid, 5);
    expect(b.get()).toBe(0);
    expect(called).toBe(false);
    expect(other.get()).toBeCloseTo(10, 5);
    await tl.finished;
  });

  test('finish 顺序执行剩余回调、将剩余通道直达终值并 resolve finished', async () => {
    const { anim, setNow } = makeAnimator();
    const a = scalarChannel(0);
    const b = scalarChannel(0);
    anim.register('a', a.channel);
    anim.register('b', b.channel);

    const log: string[] = [];
    setNow(0);
    const tl = anim.timeline([
      { key: 'a', to: 5, transition: { duration: 100 } },
      { call: () => log.push(`afterA=${a.get()}`) },
      { key: 'b', to: 9, transition: { duration: 100 } },
      { call: () => log.push(`afterB=${b.get()}`) },
    ]);

    anim.tick(20);
    tl.finish();

    expect(tl.active).toBe(false);
    expect(a.get()).toBeCloseTo(5, 5);
    expect(b.get()).toBeCloseTo(9, 5);
    expect(log).toEqual(['afterA=5', 'afterB=9']);
    await tl.finished;
  });

  test('animator.clear() 自动作废活跃时间线并结清 Promise（不永久挂起）', async () => {
    const { anim, setNow } = makeAnimator();
    const a = scalarChannel(0);
    anim.register('a', a.channel);

    setNow(0);
    const tl = anim.timeline([
      { key: 'a', to: 1, transition: { duration: 500 } },
      { key: 'a', to: 0, transition: { duration: 500 } },
    ]);

    anim.clear();
    expect(tl.active).toBe(false);
    expect(anim.tick(100)).toBe(false);
    await tl.finished;
  });

  test('空时间线立即完成且不触发空转', async () => {
    const { anim } = makeAnimator();
    const tl = anim.timeline([]);
    expect(tl.active).toBe(false);
    expect(anim.tick(0)).toBe(false);
    await tl.finished;
  });
});

/* ================================================================== 3. Staging: 选中态过渡 */

describe('3. 选中态分阶段重叠过渡 (Staging & Overlapping)', () => {
  test('默认未配置 selectTransition 时，选中与取消选中仍为即时生效（默认行为不变）', () => {
    const { viewer } = makeViewer();
    const mesh = registerMesh(viewer, 101);

    viewer.select(makePickResult(mesh, 101));
    expect(viewer.uniforms.uSelMix.value).toBe(1);
    expect(viewer.uniforms.uDim.value).toBe(1);
    expect(viewer.animator.isActive('style.selectMix')).toBe(false);
    expect(viewer.animator.isActive('style.dim')).toBe(false);

    viewer.select(null);
    expect(viewer.uniforms.uSelMix.value).toBe(0);
    expect(viewer.uniforms.uDim.value).toBe(0);
    expect((mesh.material as THREE.Material).userData.uSelBatch.value).toBe(-1);
  });

  test('开启 selectTransition 后，先压暗背景再高亮主体（重叠节奏）', () => {
    const { viewer, setNow, stepTo } = makeViewer();
    const mesh = registerMesh(viewer, 101);
    viewer.setStyle({ selectTransition: 200 });

    setNow(0);
    viewer.select(makePickResult(mesh, 101));

    // 目标态立刻落位，显示态从 0 起步
    expect((viewer as unknown as { _selection: PickResult | null })._selection?.smid).toBe(101);
    expect(viewer.uniforms.uDim.value).toBe(0);
    expect(viewer.uniforms.uSelMix.value).toBe(0);

    // 早期（25ms）：背景压暗已启动推进，主体高亮仍在极短重叠延迟后起步
    stepTo(25);
    expect(viewer.uniforms.uDim.value).toBeGreaterThan(0);
    expect(viewer.uniforms.uDim.value).toBeGreaterThan(viewer.uniforms.uSelMix.value);

    // 中途（110ms）：两者均在平滑过渡中
    stepTo(110);
    expect(viewer.uniforms.uSelMix.value).toBeGreaterThan(0);
    expect(viewer.uniforms.uSelMix.value).toBeLessThan(1);

    // 结束（260ms）：两者到位并停帧
    stepTo(260);
    expect(viewer.uniforms.uDim.value).toBeCloseTo(1, 5);
    expect(viewer.uniforms.uSelMix.value).toBeCloseTo(1, 5);
    expect(stepTo(300)).toBe(false);
  });

  test('带过渡切换选中建筑时保持背景压暗不闪烁，仅平滑重播主体高亮', () => {
    const { viewer, setNow, stepTo } = makeViewer();
    const meshA = registerMesh(viewer, 101);
    const meshB = registerMesh(viewer, 102);
    viewer.setStyle({ selectTransition: 200 });

    setNow(0);
    viewer.select(makePickResult(meshA, 101));
    stepTo(300);
    expect(viewer.uniforms.uDim.value).toBeCloseTo(1, 5);
    expect(viewer.uniforms.uSelMix.value).toBeCloseTo(1, 5);

    // 直接切换到 B：uDim 不闪回 0，uSelMix 从 0 重新平滑亮起
    setNow(300);
    viewer.select(makePickResult(meshB, 102));
    expect(viewer.uniforms.uDim.value).toBeCloseTo(1, 5);
    expect(viewer.uniforms.uSelMix.value).toBe(0);
    expect((meshA.material as THREE.Material).userData.uSelBatch.value).toBe(-1);
    expect((meshB.material as THREE.Material).userData.uSelBatch.value).toBe(0);

    stepTo(400);
    expect(viewer.uniforms.uDim.value).toBeCloseTo(1, 5);
    expect(viewer.uniforms.uSelMix.value).toBeGreaterThan(0.3);

    stepTo(600);
    expect(viewer.uniforms.uSelMix.value).toBeCloseTo(1, 5);
  });

  test('带过渡取消选中：平滑淡出后再释放 uSelBatch，中途再次选中不被旧淡出误清', () => {
    const { viewer, setNow, stepTo } = makeViewer();
    const meshA = registerMesh(viewer, 101);
    const meshB = registerMesh(viewer, 102);
    viewer.setStyle({ selectTransition: 200 });

    setNow(0);
    viewer.select(makePickResult(meshA, 101));
    stepTo(300);

    // 取消选中：逻辑选中立即为 null，但网格高亮位保持到淡出完成
    setNow(300);
    viewer.select(null);
    expect((viewer as unknown as { _selection: PickResult | null })._selection).toBeNull();
    expect((meshA.material as THREE.Material).userData.uSelBatch.value).toBe(0);

    stepTo(400);
    expect(viewer.uniforms.uSelMix.value).toBeGreaterThan(0);
    expect(viewer.uniforms.uSelMix.value).toBeLessThan(1);

    // 淡出完成：uSelBatch 清理为 -1
    stepTo(600);
    expect(viewer.uniforms.uSelMix.value).toBeCloseTo(0, 5);
    expect(viewer.uniforms.uDim.value).toBeCloseTo(0, 5);
    expect((meshA.material as THREE.Material).userData.uSelBatch.value).toBe(-1);

    // 再测打断：淡出中途立刻选中 B，旧淡出回调作废，不得把 B 清掉
    setNow(700);
    viewer.select(makePickResult(meshA, 101));
    stepTo(1000);
    setNow(1000);
    viewer.select(null);
    stepTo(1050);

    setNow(1050);
    viewer.select(makePickResult(meshB, 102));
    stepTo(1400);
    expect((viewer as unknown as { _selection: PickResult | null })._selection?.smid).toBe(102);
    expect((meshB.material as THREE.Material).userData.uSelBatch.value).toBe(0);
    expect(viewer.uniforms.uSelMix.value).toBeCloseTo(1, 5);
  });

  test('边界值（0 / 负数 / NaN）归一为即时选中，LOD 重放不打断进行中的过渡', () => {
    const { viewer, setNow, stepTo } = makeViewer();
    const mesh = registerMesh(viewer, 101);

    for (const bad of [0, -50, NaN, Infinity]) {
      viewer.setStyle({ selectTransition: bad });
      viewer.select(makePickResult(mesh, 101));
      expect(viewer.uniforms.uSelMix.value).toBe(1);
      viewer.select(null);
      expect(viewer.uniforms.uSelMix.value).toBe(0);
    }

    // LOD 新瓦片在过渡中途注册，replayOnto 不应把 uSelMix 硬顶成 1
    viewer.setStyle({ selectTransition: 300 });
    setNow(0);
    viewer.select(makePickResult(mesh, 101));
    stepTo(80);
    const midMix = viewer.uniforms.uSelMix.value;
    expect(midMix).toBeLessThan(0.95);

    registerMesh(viewer, 101);
    expect(viewer.uniforms.uSelMix.value).toBeCloseTo(midMix, 5);
  });

  test('单次 select(hit, { transition }) 可在默认关闭时按需触发过渡', () => {
    const { viewer, setNow, stepTo } = makeViewer();
    const mesh = registerMesh(viewer, 101);

    setNow(0);
    viewer.select(makePickResult(mesh, 101), { transition: 200 });
    expect(viewer.uniforms.uSelMix.value).toBe(0);
    expect(viewer.animator.isActive('style.selectMix')).toBe(true);

    stepTo(300);
    expect(viewer.uniforms.uSelMix.value).toBeCloseTo(1, 5);
    expect(viewer.uniforms.uDim.value).toBeCloseTo(1, 5);
  });
});
