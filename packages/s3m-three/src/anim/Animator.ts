/**
 * 动画调度器
 *
 * 设计要点（详见 docs/ANIMATION.md）：
 *
 *   1. **单一写者**：一帧内同一通道只由 tick() 写一次。公开 API 只写目标值，
 *      渲染器永远不去猜「现在该显示什么」。
 *   2. **同键合并**：Map<channelKey, Track>，重复调用只换目标、不叠队列。
 *   3. **从当前值续走**：打断时起点取通道的**实际显示值**，不取逻辑终值，
 *      所以连续调用不会跳回起点。
 *   4. **空闲零成本**：没有 track 时 tick() 第一行就返回 false。
 *   5. **预算可中断**：单帧写入超时就把剩下的留到下一帧——因为推进是按绝对
 *      时间算的，跳一帧不丢状态，只是晚一帧显示。
 *
 * 不依赖 three / DOM：通道的读写由调用方注入，所以可以直接在 Node 里跑单测。
 */
import { easing, type EasingFn, type EasingName } from './easing.js';

/** 通道：把「某个属性」抽象成一段可读可写的浮点向量 */
export interface Channel {
  /** 维度：1 = 标量（透明度 / 强度），3 = 向量（颜色 / 平移） */
  readonly dim: 1 | 3;
  /** 读当前显示值，写进 out[0..dim-1]。用于打断时取起点 */
  read(out: Float32Array): void;
  /** 写一帧的值。实现必须是 O(1) 且不分配——它会在每帧被调用 */
  write(v: Float32Array): void;
}

export interface SpringSpec {
  /** 刚度，越大越快（典型 80~300） */
  stiffness: number;
  /** 阻尼，越小越弹（典型 10~30；= 2√stiffness 为临界阻尼） */
  damping: number;
  /** 收敛阈值，位移与速度同时小于该值即判定结束 */
  epsilon?: number;
}

export interface TransitionOptions {
  /** 时长（毫秒）。0 / 不传 = 立即生效 */
  duration?: number;
  /** 延迟（毫秒） */
  delay?: number;
  /** 缓动曲线：内置名或自定义函数 */
  easing?: EasingName | EasingFn;
  /**
   * 打断策略：
   * - 'proportional'（默认）按剩余距离等比缩短时长，表现为恒速跟随
   * - 'fixed' 每次都用完整时长
   */
  retarget?: 'proportional' | 'fixed';
  /** 改用弹簧：有它就忽略 duration / easing */
  spring?: SpringSpec;
  /**
   * 批量错峰间隔（毫秒）。只有 `animateFeatures` 这类批量接口会消费它：
   * 一万个单体错峰 8ms，总时长不变，但每帧只动一小批，峰值天然摊平。
   */
  stagger?: number;
  /** 本次动画结束（或被 finish）时回调 */
  onComplete?: () => void;
}

/** 时间线步骤公共定位参数（支持串联、并行与重叠节奏） */
export interface TimelineStepBase {
  /**
   * 相对前一步的启动时机：
   * - 省略（默认）：紧接前一步结束后启动（纯串联）
   * - `'<'`：与前一步同时启动（并行，可配合 `offset` 错峰）
   * - `number`：相对前一步结束的偏移毫秒数（负数 = 提前重叠介入，正数 = 额外停顿）
   */
  at?: number | '<';
  /** 与 `at: '<'` 联用时的正延迟毫秒数（例：`at: '<', offset: 40` 表示比前一步晚 40ms 启动） */
  offset?: number;
}

/** 时间线补间步骤：驱动一条已注册通道 */
export interface TimelineTweenStep extends TimelineStepBase {
  key: string;
  to: number | ArrayLike<number>;
  transition?: TransitionOptions;
}

/** 时间线回调步骤：在到达该时间点时同步执行（同帧生效，零空白帧） */
export interface TimelineCallStep extends TimelineStepBase {
  call: () => void;
}

export type TimelineStep = TimelineTweenStep | TimelineCallStep;

/** 时间线句柄：可等待完成、取消或直跳终态 */
export interface TimelineHandle {
  /** 整条时间线完成、cancel 或 finish 时均会 resolve（绝不永久挂起） */
  readonly finished: Promise<void>;
  /** 当前是否仍在运行 */
  readonly active: boolean;
  /** 取消时间线：停止尚未启动的步骤，并仅取消仍由本时间线持有的轨道（停在当前值） */
  cancel(): void;
  /** 立即完成时间线：按顺序执行剩余回调并将所有通道直达终值 */
  finish(): void;
}

interface TimelineEntry {
  step: TimelineStep;
  status: 'pending' | 'running' | 'done';
  startedAt: number;
  nominalEnd: number;
  finishedAt: number;
  scheduledAt: number;
  track: Track | null;
}

interface TimelineRunner {
  entries: TimelineEntry[];
  active: boolean;
  resolve: () => void;
}

const EPS = 1e-4;
const MIN_DURATION_RATIO = 0.15;
/**
 * 弹簧硬上限（秒）。
 *
 * `damping = 0` 的弹簧是**永不收敛**的（无阻尼振荡），`advance()` 永远判不出 done，
 * 宿主就会一直重绘。给个上限：到点直接落终值。正常弹簧（阻尼 10~30）远在此之前就收敛了。
 */
const MAX_SPRING_SECONDS = 10;

/**
 * 把时长 / 延迟规范成「有限且非负」。
 *
 * `Math.max(0, NaN)` 是 `NaN`，会一路渗进插值，把 `NaN` 写进通道（画面直接消失）。
 * 非有限值一律当 0 处理。
 */
function finiteNonNeg(v: number | undefined | null, fallback = 0): number {
  if (v === undefined || v === null) return fallback;
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** 两个向量的最大分量距离，用来算「剩余距离 / 总距离」 */
function maxDist(a: Float32Array, b: Float32Array, dim: number): number {
  let m = 0;
  for (let i = 0; i < dim; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > m) m = d;
  }
  return m;
}

/* ------------------------------------------------------------------ Track */

abstract class Track {
  readonly key: string;
  readonly channel: Channel;
  readonly dim: 1 | 3;
  readonly to = new Float32Array(3);
  protected readonly _cur = new Float32Array(3);
  done = false;
  onComplete?: () => void;

  constructor(key: string, channel: Channel) {
    this.key = key;
    this.channel = channel;
    this.dim = channel.dim;
  }

  /** 推进到 now 并写入通道 */
  abstract advance(now: number): void;
  abstract retarget(to: Float32Array, now: number, opts: TransitionOptions): void;
}

/** 时间驱动的补间：from → to，按缓动曲线映射进度 */
class TweenTrack extends Track {
  private readonly _from = new Float32Array(3);
  private _start = 0;
  private _duration = 0;
  private _delay = 0;
  private _ease: EasingFn = easing('linear');
  private _retarget: 'proportional' | 'fixed' = 'proportional';
  /** 本次补间的原始总距离，用来做等比缩时长 */
  private _span = 0;

  start(now: number, opts: TransitionOptions, from?: Float32Array): void {
    if (from) this._from.set(from.subarray(0, this.dim));
    else this.channel.read(this._from);
    this._start = now;
    this._delay = finiteNonNeg(opts.delay);
    this._duration = finiteNonNeg(opts.duration);
    this._ease = opts.easing ? easing(opts.easing) : easing('linear');
    this._retarget = opts.retarget ?? 'proportional';
    this._span = maxDist(this._from, this.to, this.dim);
    this.done = false;
  }

  advance(now: number): void {
    const elapsed = now - this._start - this._delay;
    if (elapsed < 0) {
      // 延迟未到：停在起点。
      // ⚠️ 不能因为 `duration <= 0` 就直接判 t = 1 —— 那样 `delay` 被完全忽略，
      // 一调用就跳到终值（原先的 bug）。
      for (let i = 0; i < this.dim; i++) this._cur[i] = this._from[i];
      this.channel.write(this._cur);
      return;
    }
    const t = this._duration <= 0 ? 1 : clamp01(elapsed / this._duration);
    const k = this._ease(t);
    for (let i = 0; i < this.dim; i++) {
      this._cur[i] = this._from[i] + (this.to[i] - this._from[i]) * k;
    }
    this.channel.write(this._cur);
    if (t >= 1) this.done = true;
  }

  retarget(to: Float32Array, now: number, opts: TransitionOptions): void {
    // 起点取通道实际显示值——这是「不跳回起点」的关键
    this.channel.read(this._from);
    this.to.set(to.subarray(0, this.dim));

    const base = finiteNonNeg(opts.duration, this._duration);
    let duration = base;
    if ((opts.retarget ?? this._retarget) !== 'fixed' && this._span > EPS) {
      const remain = maxDist(this._from, this.to, this.dim);
      duration = Math.min(base, Math.max(base * MIN_DURATION_RATIO, base * (remain / this._span)));
    }

    this._start = now;
    this._delay = finiteNonNeg(opts.delay);
    this._duration = duration;
    this._ease = opts.easing ? easing(opts.easing) : this._ease;
    this._span = maxDist(this._from, this.to, this.dim);
    this.done = false;
  }
}

/**
 * 弹簧：没有时长概念，靠物理收敛。
 * 用解析解而非欧拉积分：帧率抖动、切标签页回来结果一致且不累积误差。
 */
class SpringTrack extends Track {
  private readonly _x0 = new Float32Array(3);
  private readonly _v0 = new Float32Array(3);
  private _start = 0;
  private _delay = 0;
  private _k = 120;
  private _c = 14;
  private _eps = 1e-3;

  start(now: number, opts: TransitionOptions, from?: Float32Array): void {
    const sp = opts.spring ?? { stiffness: 120, damping: 14 };
    this._applySpring(sp);

    if (from) this._x0.set(from.subarray(0, this.dim));
    else this.channel.read(this._x0);
    this._v0.fill(0);
    this._start = now;
    this._delay = typeof opts.delay === 'number' && Number.isFinite(opts.delay) && opts.delay > 0 ? opts.delay : 0;
    this.done = false;
  }

  /** 弹簧参数净化：NaN / 非正刚度 / 负阻尼都会让解析解失去意义 */
  private _applySpring(sp: SpringSpec): void {
    this._k = Number.isFinite(sp.stiffness) && sp.stiffness > 0 ? sp.stiffness : 120;
    this._c = Number.isFinite(sp.damping) && sp.damping >= 0 ? sp.damping : 14;
    const eps = sp.epsilon;
    this._eps = eps !== undefined && Number.isFinite(eps) && eps > 0 ? eps : 1e-3;
  }

  advance(now: number): void {
    const elapsedMs = now - this._start - this._delay;
    if (elapsedMs < 0) {
      for (let i = 0; i < this.dim; i++) this._cur[i] = this._x0[i];
      this.channel.write(this._cur);
      return;
    }
    const t = Math.max(0, elapsedMs / 1000);
    // damping = 0 永不收敛：到硬上限直接落终值，否则宿主会被拖着一直重绘
    const forceSettle = t >= MAX_SPRING_SECONDS;
    let settled = true;
    for (let i = 0; i < this.dim; i++) {
      if (forceSettle) {
        this._cur[i] = this.to[i];
        continue;
      }
      const { x, v } = springAt(this._x0[i] - this.to[i], this._v0[i], this._k, this._c, t);
      this._cur[i] = this.to[i] + x;
      if (Math.abs(x) > this._eps || Math.abs(v) > this._eps) settled = false;
    }
    this.channel.write(this._cur);
    if (settled) {
      for (let i = 0; i < this.dim; i++) this._cur[i] = this.to[i];
      this.channel.write(this._cur);
      this.done = true;
    }
  }

  retarget(to: Float32Array, now: number, opts: TransitionOptions): void {
    // 顺序很关键：必须先用「**旧**目标 + **旧**刚度阻尼」把当前速度算出来，
    // 再换参数、换目标。反过来的话继承速度完全算错（审计 #7）。
    this.channel.read(this._cur);
    const t = Math.max(0, (now - this._start - this._delay) / 1000);
    for (let i = 0; i < this.dim; i++) {
      this._v0[i] = springAt(this._x0[i] - this.to[i], this._v0[i], this._k, this._c, t).v;
    }

    if (opts.spring) this._applySpring(opts.spring);

    // `_x0` 存的是**绝对位置**（advance 里才减 `to`）。这里若写成相对位移，
    // 下一帧会算成 `_cur - to - to`，动画值凭空瞬移一个 `-to`（审计 #7）。
    for (let i = 0; i < this.dim; i++) this._x0[i] = this._cur[i];
    this.to.set(to.subarray(0, this.dim));
    this._start = now;
    this._delay = typeof opts.delay === 'number' && Number.isFinite(opts.delay) && opts.delay > 0 ? opts.delay : 0;
    this.done = false;
  }
}

/**
 * 阻尼弹簧解析解（质量 = 1）。
 * @param x0 初始位移（相对目标）
 * @param v0 初始速度
 */
function springAt(x0: number, v0: number, k: number, c: number, t: number): { x: number; v: number } {
  const w0 = Math.sqrt(k);
  const zeta = c / (2 * w0);
  if (zeta < 1) {
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    const decay = Math.exp(-zeta * w0 * t);
    const cos = Math.cos(wd * t);
    const sin = Math.sin(wd * t);
    const A = x0;
    const B = (v0 + zeta * w0 * x0) / wd;
    return {
      x: decay * (A * cos + B * sin),
      v: decay * ((B * wd - zeta * w0 * A) * cos + (-A * wd - zeta * w0 * B) * sin),
    };
  }
  // 临界 / 过阻尼：用临界解近似（过阻尼不会振荡，视觉差异可忽略）
  const decay = Math.exp(-w0 * t);
  const C = v0 + w0 * x0;
  return {
    x: (x0 + C * t) * decay,
    v: (v0 - w0 * C * t) * decay,
  };
}

/* ------------------------------------------------------------------ Animator */

export class Animator {
  private readonly _channels = new Map<string, Channel>();
  private readonly _tracks = new Map<string, Track>();
  private readonly _timelines = new Set<TimelineRunner>();
  private readonly _buf = new Float32Array(3);
  private readonly _finished: Track[] = [];
  private _now: () => number;
  private _budgetMs = 2.5;
  /** 最近一次 tick 用的时间戳：新建 / 打断 track 时以它为下限，避免混用时钟导致起点落在过去 */
  private _lastTick = -Infinity;
  /** 上一帧因超预算被跳过的通道数（调试 / 降级判断用） */
  private _skipped = 0;
  /**
   * 轮转调度用的稳定顺序表 + 游标。
   *
   * 预算超限时不能每帧都从 Map 头部重新遍历：那样排在队尾的轨道永远轮不到
   * （推进按绝对时间算，但一次都没被 advance 就永远不 done，动画卡在半路）。
   * 记下「上次停在哪」下一帧接着走，才不会饿死。
   */
  private readonly _order: Track[] = [];
  private _orderDirty = true;
  private _cursor = 0;
  /**
   * 有动画启动时的回调。
   *
   * 宿主渲染是**按需驱动**的：MapLibre 空闲时不渲染，只有 triggerRepaint 才画，
   * 而 tick() 只在渲染帧里被调用——如果启动动画时不去踢一下帧循环，第一帧永远
   * 等不来，动画就「卡住不动」，直到别的什么碰巧触发了重绘。
   */
  onActive?: () => void;

  constructor(now: () => number = () => performance.now()) {
    this._now = now;
  }

  /** 单帧写入预算（毫秒）。超了就推到下一帧，保证不掉帧 */
  set budgetMs(ms: number) {
    this._budgetMs = Math.max(0, ms);
  }

  get budgetMs(): number {
    return this._budgetMs;
  }

  /** 上一帧因超预算未写入的通道数 */
  get skippedLastTick(): number {
    return this._skipped;
  }

  get activeCount(): number {
    return this._tracks.size;
  }

  get active(): boolean {
    return this._tracks.size > 0 || this._timelines.size > 0;
  }

  register(key: string, channel: Channel): void {
    this._channels.set(key, channel);
  }

  unregister(key: string): void {
    this._channels.delete(key);
    this._tracks.delete(key);
    this._orderDirty = true;
  }

  /** 按前缀批量注销通道（场景清空时回收瓦片淡入这类「用完即弃」的通道） */
  unregisterPrefix(prefix: string): void {
    for (const key of [...this._channels.keys()]) {
      if (key.startsWith(prefix)) {
        this._channels.delete(key);
        this._tracks.delete(key);
        this._orderDirty = true;
      }
    }
  }

  has(key: string): boolean {
    return this._channels.has(key);
  }

  isActive(key: string): boolean {
    return this._tracks.has(key);
  }

  /** 是否存在任意键以给定前缀开头的进行中动画（如 `'tile.'` 瓦片淡入） */
  hasActivePrefix(prefix: string): boolean {
    for (const key of this._tracks.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * 把通道推向目标值。
   *
   * @param target 标量（dim=1）或三元数组（dim=3）
   */
  to(key: string, target: number | ArrayLike<number>, opts: TransitionOptions = {}): void {
    this._toAt(key, target, opts, this._resolveNow());
  }

  /** 带显式起点时间戳的内部入队：供 `timeline` 精确对齐计划启动时刻，消除帧间隔漂移 */
  private _toAt(
    key: string,
    target: number | ArrayLike<number>,
    opts: TransitionOptions,
    startNow: number
  ): Track | null {
    const channel = this._channels.get(key);
    if (!channel) throw new Error(`[s3m] 未注册的动画通道: ${key}`);

    const to = this._buf;
    if (channel.dim === 1) {
      to[0] = typeof target === 'number' ? target : Number(target[0]);
      to[1] = 0;
      to[2] = 0;
    } else {
      if (typeof target === 'number') throw new Error(`[s3m] 通道 ${key} 需要三元数组目标值`);
      for (let i = 0; i < 3; i++) to[i] = Number(target[i] ?? 0);
    }

    const isSpring = !!opts.spring;
    const duration = finiteNonNeg(opts.duration);
    const delay = finiteNonNeg(opts.delay);

    // 无时长、无弹簧、无延迟 → 立即写，不建 track（保持旧行为）
    if (!isSpring && duration <= 0 && delay <= 0) {
      this._tracks.delete(key);
      this._orderDirty = true;
      channel.write(to);
      // 值变了就得重画，否则按需驱动的宿主看不到
      this.onActive?.();
      opts.onComplete?.();
      return null;
    }

    let track = this._tracks.get(key);
    if (track && (track instanceof SpringTrack) !== isSpring) {
      this._tracks.delete(key);
      this._orderDirty = true;
      track = undefined;
    }

    if (!track) {
      // 先从共享 _buf 拷贝目标值，再触发 onActive()：防止 onActive 回调同步重入 animator.to() 覆写 _buf
      const created = isSpring ? new SpringTrack(key, channel) : new TweenTrack(key, channel);
      created.to.set(to.subarray(0, channel.dim));
      created.onComplete = opts.onComplete;
      created.start(startNow, opts);
      this._tracks.set(key, created);
      this._orderDirty = true;
      // 新建 track = 动画真正启动，必须把空闲的帧循环踢起来，否则第一帧等不来
      this.onActive?.();
      return created;
    }

    // ⚠️ 不要在这里提前写 `track.to`：retarget 要拿**旧目标**算继承速度 / 剩余距离，
    // 提前覆写会让弹簧重定向瞬间跳变（审计 #7）。两种 track 都在 retarget 内部自己写 `to`。
    track.onComplete = opts.onComplete;
    track.retarget(to, startNow, opts);
    return track;
  }

  /**
   * 编排多阶段时间线（串联 / 并行 / 错峰重叠 / 同步回调）。
   *
   * 完全由 `Animator.tick()` 单时钟驱动，不依赖 `setTimeout`：标签页切后台自动暂停，
   * 单元测试可确定性推进，`animator.clear()` 时自动作废并结清 `finished` Promise。
   */
  timeline(steps: readonly TimelineStep[]): TimelineHandle {
    if (!steps.length) {
      return {
        finished: Promise.resolve(),
        active: false,
        cancel() {},
        finish() {},
      };
    }

    let resolveFn!: () => void;
    const finished = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });

    const startNow = this._resolveNow();
    const runner: TimelineRunner = {
      entries: steps.map((step) => ({
        step,
        status: 'pending',
        startedAt: NaN,
        nominalEnd: NaN,
        finishedAt: NaN,
        scheduledAt: NaN,
        track: null,
      })),
      active: true,
      resolve: resolveFn,
    };

    this._timelines.add(runner);
    this._pumpTimeline(runner, startNow);
    // 若第一步带有延迟（尚无轨道但时间线活跃），仍需踢起按需渲染循环
    if (runner.active && this._tracks.size === 0) {
      this.onActive?.();
    }

    return {
      finished,
      get active(): boolean {
        return runner.active;
      },
      cancel: () => {
        this._cancelTimeline(runner);
      },
      finish: () => {
        this._finishTimeline(runner);
      },
    };
  }

  private _pumpTimeline(runner: TimelineRunner, now: number): void {
    if (!runner.active) return;

    // 多轮循环：同一帧内立即完成的回调或 0 时长步骤可无缝触发下一步（零空帧）
    let progressed = true;
    while (progressed && runner.active) {
      progressed = false;
      let allDone = true;

      for (let i = 0; i < runner.entries.length; i++) {
        const entry = runner.entries[i]!;

        // 运行中的轨道若被外部 cancel / 覆写 / 注销，则视为该步结束，防止整条时间线死锁
        if (entry.status === 'running') {
          const step = entry.step as TimelineTweenStep;
          if (!entry.track || this._tracks.get(step.key) !== entry.track) {
            entry.status = 'done';
            entry.finishedAt = now;
            entry.track = null;
            progressed = true;
          }
        }

        if (entry.status === 'done') continue;
        allDone = false;
        if (entry.status === 'running') continue;

        // 计算 pending 步骤的计划启动时刻
        if (!Number.isFinite(entry.scheduledAt)) {
          const { at, offset } = entry.step;
          if (i === 0) {
            const delayAt = typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : 0;
            const delayOff = Number.isFinite(offset) && offset! > 0 ? offset! : 0;
            entry.scheduledAt = now + delayAt + delayOff;
          } else {
            const prev = runner.entries[i - 1]!;
            if (at === '<') {
              if (prev.status === 'pending') continue;
              const delayOff = Number.isFinite(offset) && offset! > 0 ? offset! : 0;
              entry.scheduledAt = prev.startedAt + delayOff;
            } else if (typeof at === 'number' && Number.isFinite(at) && at < 0) {
              if (prev.status === 'pending') continue;
              if (Number.isFinite(prev.nominalEnd)) {
                entry.scheduledAt = Math.max(prev.startedAt, prev.nominalEnd + at);
              } else if (prev.status === 'done') {
                // 上一步是弹簧（无固定时长）：收敛后立即衔接
                entry.scheduledAt = prev.finishedAt;
              } else {
                continue;
              }
            } else {
              if (prev.status !== 'done') continue;
              const pause = typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : 0;
              entry.scheduledAt = prev.finishedAt + pause;
            }
          }
        }

        if (now < entry.scheduledAt) continue;

        // 启动该步（使用 scheduledAt 对齐时钟，避免帧率抖动累积时间偏差）
        const launchAt = entry.scheduledAt;
        entry.startedAt = launchAt;
        progressed = true;

        if ('call' in entry.step) {
          entry.status = 'done';
          entry.nominalEnd = launchAt;
          entry.finishedAt = launchAt;
          entry.step.call();
          if (!runner.active) return;
          continue;
        }

        const step = entry.step;
        if (!this._channels.has(step.key)) {
          // 通道已被注销（如瓦片淘汰）：静默跳过，不抛错也不卡死时间线
          entry.status = 'done';
          entry.nominalEnd = launchAt;
          entry.finishedAt = launchAt;
          continue;
        }

        const opts = step.transition ?? {};
        const userOnComplete = opts.onComplete;
        const isSpring = !!opts.spring;
        const dur = finiteNonNeg(opts.duration);
        const del = finiteNonNeg(opts.delay);
        entry.nominalEnd = isSpring ? NaN : launchAt + del + dur;
        entry.status = 'running';

        const track = this._toAt(
          step.key,
          step.to,
          {
            ...opts,
            onComplete: () => {
              if (entry.status === 'running') {
                entry.status = 'done';
                entry.finishedAt = Number.isFinite(entry.nominalEnd)
                  ? Math.min(this._lastTick > -Infinity ? this._lastTick : launchAt, entry.nominalEnd)
                  : (this._lastTick > -Infinity ? this._lastTick : launchAt);
                entry.track = null;
              }
              userOnComplete?.();
            },
          },
          launchAt
        );

        if (!track) {
          // 立即写值已同步完成
          entry.status = 'done';
          entry.finishedAt = launchAt;
          entry.track = null;
        } else {
          entry.track = track;
        }

        if (!runner.active) return;
      }

      if (allDone && runner.active) {
        runner.active = false;
        this._timelines.delete(runner);
        runner.resolve();
        return;
      }
    }
  }

  private _cancelTimeline(runner: TimelineRunner): void {
    if (!runner.active) return;
    runner.active = false;
    this._timelines.delete(runner);
    for (const entry of runner.entries) {
      if (entry.status === 'running' && entry.track && !('call' in entry.step)) {
        if (this._tracks.get(entry.step.key) === entry.track) {
          this.cancel(entry.step.key);
        }
        entry.track = null;
      }
    }
    runner.resolve();
  }

  private _finishTimeline(runner: TimelineRunner): void {
    if (!runner.active) return;
    runner.active = false;
    this._timelines.delete(runner);
    let wrote = false;
    for (const entry of runner.entries) {
      if (entry.status === 'done') continue;
      if ('call' in entry.step) {
        entry.status = 'done';
        entry.step.call();
        continue;
      }
      const step = entry.step;
      if (entry.status === 'running' && entry.track && this._tracks.get(step.key) === entry.track) {
        const track = entry.track;
        this._tracks.delete(step.key);
        this._orderDirty = true;
        entry.status = 'done';
        entry.track = null;
        track.channel.write(track.to);
        wrote = true;
        step.transition?.onComplete?.();
      } else if (this._channels.has(step.key)) {
        entry.status = 'done';
        entry.track = null;
        this._toAt(
          step.key,
          step.to,
          { duration: 0, onComplete: step.transition?.onComplete },
          this._resolveNow()
        );
        wrote = true;
      } else {
        entry.status = 'done';
        entry.track = null;
      }
    }
    if (wrote) this.onActive?.();
    runner.resolve();
  }

  /** 停下当前值：不写终值、不回弹 */
  cancel(key: string): void {
    if (this._tracks.delete(key)) this._orderDirty = true;
  }

  /** 直接跳到终值并结束 */
  finish(key: string): void {
    const track = this._tracks.get(key);
    if (!track) return;
    this._tracks.delete(key);
    this._orderDirty = true;
    track.channel.write(track.to);
    this.onActive?.();
    track.onComplete?.();
  }

  /** 取消全部通道与活跃时间线（切换数据集 / 卸载时用） */
  clear(): void {
    this._tracks.clear();
    this._orderDirty = true;
    this._cursor = 0;
    if (this._timelines.size > 0) {
      const list = [...this._timelines];
      this._timelines.clear();
      for (const runner of list) {
        if (!runner.active) continue;
        runner.active = false;
        runner.resolve();
      }
    }
  }

  /**
   * 取「本帧时间」：非有限值一律不采纳。
   *
   * `Math.max(a, NaN)` 是 `NaN` —— 一旦 `_lastTick` 被污染，之后所有新动画的起点
   * 都是 NaN，且永远恢复不了（`_lastTick` 只增不减）。
   */
  private _resolveNow(): number {
    const n = this._now();
    if (Number.isFinite(n)) return Math.max(n, this._lastTick);
    return Number.isFinite(this._lastTick) ? this._lastTick : 0;
  }

  /**
   * 推进一帧。
   *
   * @param now 当前时间（毫秒），不传则用构造时注入的时钟
   * @returns 是否还有活跃动画（宿主据此决定要不要继续重绘）
   */
  tick(now: number = this._now()): boolean {
    if (!Number.isFinite(now)) {
      // 传入 NaN（宿主时间戳异常 / 未初始化）不能写进 _lastTick，否则永久污染
      const fallback = this._now();
      if (!Number.isFinite(fallback)) return this._tracks.size > 0;
      now = fallback;
    }

    if (this._tracks.size === 0 && this._timelines.size === 0) {
      this._lastTick = Math.max(this._lastTick, now);
      return false;
    }

    this._lastTick = Math.max(this._lastTick, now);

    // 先推进到点的时间线步骤（让本帧刚启动的轨道在下方立刻拿到本帧插值）
    if (this._timelines.size > 0) {
      for (const runner of [...this._timelines]) {
        this._pumpTimeline(runner, now);
      }
    }

    const startedAt = performance.now();
    let advanced = 0;

    if (this._orderDirty) {
      this._order.length = 0;
      for (const tr of this._tracks.values()) this._order.push(tr);
      this._orderDirty = false;
      if (this._cursor >= this._order.length) this._cursor = 0;
    }

    const order = this._order;
    const total = order.length;
    for (let n = 0; n < total; n++) {
      const idx = (this._cursor + n) % total;
      const track = order[idx]!;
      // 顺序表可能滞后于 _tracks（回调里新增 / 移除）：以 _tracks 为准
      if (this._tracks.get(track.key) !== track) continue;
      track.advance(now);
      advanced++;
      if (track.done) this._finished.push(track);
      // 预算用完：剩下的留到下一帧（推进按绝对时间算，跳一帧不丢状态）
      if (performance.now() - startedAt >= this._budgetMs) {
        // 记住停在哪：下一帧接着往后走，队尾才不会被饿死
        this._cursor = (idx + 1) % total;
        break;
      }
    }

    if (this._finished.length > 0) {
      for (const track of this._finished) {
        if (this._tracks.get(track.key) === track) {
          this._tracks.delete(track.key);
          this._orderDirty = true;
        }
      }
      // 回调里可能再起新动画，所以先摘出来再执行
      const list = this._finished.splice(0, this._finished.length);
      for (const track of list) track.onComplete?.();
    }

    // 本帧若有轨道刚完成，立刻推进后续串联步骤与回调（同帧衔接，零空白帧）
    if (this._timelines.size > 0) {
      for (const runner of [...this._timelines]) {
        this._pumpTimeline(runner, now);
      }
    }

    this._skipped = Math.max(0, this._tracks.size - advanced);
    return this._tracks.size > 0 || this._timelines.size > 0;
  }
}
