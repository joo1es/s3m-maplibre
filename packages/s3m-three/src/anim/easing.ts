/**
 * 缓动曲线库
 *
 * 纯函数，不依赖 three / DOM，可以单独在 Worker 或 Node 里跑。
 *
 * 三类：
 *   1. 命名曲线 —— CSS 那套 easeIn/Out/InOut × Quad…Bounce，覆盖 90% 场景
 *   2. cubicBezier(x1,y1,x2,y2) —— 与 CSS `cubic-bezier()` 数值对齐，用来做产品级调校
 *   3. steps(n, position) —— 离散跳变，做逐帧动画或「咔哒」感
 *
 * spring 不在这里：它没有「时长」概念，靠物理收敛，所以实现为 Animator 里的一种
 * Track 类型，而不是 (t) => number 的曲线。
 */

export type EasingFn = (t: number) => number;

/* ------------------------------------------------------------------ 基础 */

const c1 = 1.70158;
const c2 = c1 * 1.525;
const c3 = c1 + 1;
const c4 = (2 * Math.PI) / 3;
const c5 = (2 * Math.PI) / 4.5;
const n1 = 7.5625;
const d1 = 2.75;

function outBounce(t: number): number {
  if (t < 1 / d1) return n1 * t * t;
  if (t < 2 / d1) {
    const x = t - 1.5 / d1;
    return n1 * x * x + 0.75;
  }
  if (t < 2.5 / d1) {
    const x = t - 2.25 / d1;
    return n1 * x * x + 0.9375;
  }
  const x = t - 2.625 / d1;
  return n1 * x * x + 0.984375;
}

function inBounce(t: number): number {
  return 1 - outBounce(1 - t);
}

/* ------------------------------------------------------------------ 曲线表 */

const poly = (p: number): EasingFn => (t) => Math.pow(t, p);
const outOf = (fn: EasingFn): EasingFn => (t) => 1 - fn(1 - t);
const inOutOf = (fn: EasingFn): EasingFn => (t) => (t < 0.5 ? fn(2 * t) / 2 : 1 - fn(2 - 2 * t) / 2);

const inQuad = poly(2);
const inCubic = poly(3);
const inQuart = poly(4);
const inQuint = poly(5);
const inSine: EasingFn = (t) => 1 - Math.cos((t * Math.PI) / 2);
const inExpo: EasingFn = (t) => (t === 0 ? 0 : Math.pow(2, 10 * t - 10));
// 越界时先夹到 [0,1]：1 - t² 会变负，sqrt 出 NaN 灌进通道后整段动画消失。
const inCirc: EasingFn = (t) => {
  const x = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return 1 - Math.sqrt(1 - x * x);
};

const CURVES = {
  linear: (t) => t,

  easeInQuad: inQuad,
  easeOutQuad: outOf(inQuad),
  easeInOutQuad: inOutOf(inQuad),

  easeInCubic: inCubic,
  easeOutCubic: outOf(inCubic),
  easeInOutCubic: inOutOf(inCubic),

  easeInQuart: inQuart,
  easeOutQuart: outOf(inQuart),
  easeInOutQuart: inOutOf(inQuart),

  easeInQuint: inQuint,
  easeOutQuint: outOf(inQuint),
  easeInOutQuint: inOutOf(inQuint),

  easeInSine: inSine,
  easeOutSine: outOf(inSine),
  easeInOutSine: inOutOf(inSine),

  easeInExpo: inExpo,
  easeOutExpo: outOf(inExpo),
  easeInOutExpo: inOutOf(inExpo),

  easeInCirc: inCirc,
  easeOutCirc: outOf(inCirc),
  easeInOutCirc: inOutOf(inCirc),

  easeInBack: (t) => c3 * t * t * t - c1 * t * t,
  easeOutBack: (t) => 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2),
  easeInOutBack: (t) =>
    t < 0.5
      ? (Math.pow(2 * t, 2) * ((c2 + 1) * 2 * t - c2)) / 2
      : (Math.pow(2 * t - 2, 2) * ((c2 + 1) * (t * 2 - 2) + c2) + 2) / 2,

  easeInElastic: (t) =>
    t === 0 ? 0 : t === 1 ? 1 : -Math.pow(2, 10 * t - 10) * Math.sin((t * 10 - 10.75) * c4),
  easeOutElastic: (t) =>
    t === 0 ? 0 : t === 1 ? 1 : Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * c4) + 1,
  easeInOutElastic: (t) =>
    t === 0 ? 0 : t === 1 ? 1 : t < 0.5
      ? -(Math.pow(2, 20 * t - 10) * Math.sin((20 * t - 11.125) * c5)) / 2
      : (Math.pow(2, -20 * t + 10) * Math.sin((20 * t - 11.125) * c5)) / 2 + 1,

  easeInBounce: inBounce,
  easeOutBounce: outBounce,
  easeInOutBounce: (t) => (t < 0.5 ? (1 - outBounce(1 - 2 * t)) / 2 : (1 + outBounce(2 * t - 1)) / 2),
} satisfies Record<string, EasingFn>;

/** 全部内置曲线名（顺序稳定，方便做下拉框 / 遍历自检） */
export const EASING_NAMES = Object.keys(CURVES) as EasingName[];

export type EasingName = keyof typeof CURVES;

/** 按名字取曲线；名字不存在直接抛错，不做静默降级（拼错会变成「没动画」，很难查） */
export function easing(name: EasingName | EasingFn): EasingFn {
  if (typeof name === 'function') return name;
  // 只认自有键：'toString' / 'constructor' 会从原型链上摸到函数，
  // 当作缓动曲线调用就得到 Object/Function 而非数字，动画全乱。
  const fn = Object.prototype.hasOwnProperty.call(CURVES, name)
    ? (CURVES as Record<string, EasingFn>)[name]
    : undefined;
  if (!fn) throw new Error(`[s3m] 未知的缓动曲线: ${String(name)}`);
  return fn;
}

/* ------------------------------------------------------------------ 贝塞尔 */

const NEWTON_ITERATIONS = 8;
const NEWTON_MIN_SLOPE = 0.001;
const SUBDIVISION_PRECISION = 1e-7;
const SUBDIVISION_MAX_ITERATIONS = 12;

/**
 * CSS `cubic-bezier(x1, y1, x2, y2)` 的等价实现：
 * 牛顿迭代解 `x(t) = progress`，斜率过小时退化为二分，最后取 `y(t)`。
 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): EasingFn {
  if (x1 === y1 && x2 === y2) return (t) => (!Number.isFinite(t) || t <= 0 ? 0 : t >= 1 ? 1 : t);
  const ax = 1 - 3 * x2 + 3 * x1, bx = 3 * x2 - 6 * x1, cx = 3 * x1;
  const ay = 1 - 3 * y2 + 3 * y1, by = 3 * y2 - 6 * y1, cy = 3 * y1;
  const xAt = (t: number) => ((ax * t + bx) * t + cx) * t;
  const xSlope = (t: number) => 3 * ax * t * t + 2 * bx * t + cx;

  const solveT = (x: number): number => {
    let t = x;
    for (let i = 0; i < NEWTON_ITERATIONS; i++) {
      const slope = xSlope(t);
      if (Math.abs(slope) < NEWTON_MIN_SLOPE) break;
      const err = xAt(t) - x;
      if (Math.abs(err) < SUBDIVISION_PRECISION) return t;
      t -= err / slope;
    }
    let lo = 0, hi = 1;
    t = x;
    for (let i = 0; i < SUBDIVISION_MAX_ITERATIONS; i++) {
      const v = xAt(t);
      if (Math.abs(v - x) < SUBDIVISION_PRECISION) return t;
      if (v < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return t;
  };

  return (t: number): number => (!Number.isFinite(t) || t <= 0 ? 0 : t >= 1 ? 1 : ((ay * (t = solveT(t)) + by) * t + cy) * t);
}

/* ------------------------------------------------------------------ 离散 */

/** 阶梯曲线：`'end'` 走完一档才跳，`'start'` 一进档就跳 */
export function steps(count: number, position: 'start' | 'end' = 'end'): EasingFn {
  // Math.max(1, Math.floor(NaN)) = NaN，之后每次调用都返回 NaN。
  const n = Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 1;
  const bump = position === 'start' ? 1 : 0;
  return (t: number): number => {
    const clamped = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
    return Math.min(1, (Math.floor(clamped * n) + bump) / n);
  };
}

/* ------------------------------------------------------------------ GIS 节奏预设 */

/**
 * 面向三维 GIS 场景的节奏预设（对应动画十二法则「Timing / 重量感分级」）。
 *
 * 按对象体量与视觉重要性区分节奏，可直接作为 `setStyle` / `animateFeature` / `select` 的
 * `TransitionOptions` 传入；所有条目均为只读冻结对象，避免调用方误改共享状态：
 * - `micro`    微交互反馈（悬停、点选、提示线）：利落不拖沓
 * - `feature`  单体空间动作（建筑抬升、楼层拆解）：解析解弹簧，连续打断不断层
 * - `scene`    全局场景转场（透明度、棱线、配色、正交切换）：沉稳均衡
 * - `dramatic` 大尺度叙事转场（专题图大切换、昼夜光照）：大质量慢起慢落
 * - `pop`      数据可视化轻量强调入场（柱体生长、重点告警）：轻微过冲而不失工程感
 */
export const MOTION_PRESETS = Object.freeze({
  micro: Object.freeze({ duration: 160, easing: 'easeOutCubic' as EasingName }),
  feature: Object.freeze({ spring: Object.freeze({ stiffness: 220, damping: 24 }) }),
  scene: Object.freeze({ duration: 550, easing: 'easeInOutCubic' as EasingName }),
  dramatic: Object.freeze({ duration: 750, easing: 'easeInOutQuart' as EasingName }),
  pop: Object.freeze({ duration: 360, easing: 'easeOutBack' as EasingName }),
});

export type MotionPresetName = keyof typeof MOTION_PRESETS;
