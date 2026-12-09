/**
 * 瓦片与渲染空闲等待器（`S3MViewer.waitForIdle` / `S3MLayer.waitForIdle` 的内核实现）。
 *
 * 解决自动截图 / 智能体采集场景下「什么时候画面才真正画齐」的判定问题：
 * - 单看 MapLibre 的 `idle` 或 `stats.loading === 0` 都不够：S3M 是树状渐进 LOD，
 *   且还有交互期提交闸门（`heldCommits`）、退避重试队列（`pendingWork`）、
 *   图集分带 GPU 上传（`AtlasUpload`）和瓦片淡入动画（`tile.*.fade`）；
 * - 等待期间用户可能随时拖拽/缩放：
 *   - 默认 `onInteract: 'reset'` 会重置稳定计时、禁止在拖拽期（`calmWhileInteracting`
 *     暂停入队导致 `loading === 0`）误判空闲，等用户松手且新视口瓦片全部落地后再返回，
 *     并在结果里标记 `interacted: true`；
 *   - `onInteract: 'abort'` 会在用户介入的瞬间立刻返回 `{ status: 'interrupted' }`，
 *     适合智能体定点截图被人工接管时立刻放弃本次截屏。
 */
import type { Stats } from '../../core/types.js';

/** 等待期间发生用户手势交互（拖拽/缩放/旋转）时的处理策略 */
export type IdleInteractPolicy = 'reset' | 'abort';

/** `waitForIdle()` 的结束原因 */
export type WaitForIdleStatus = 'idle' | 'timeout' | 'interrupted' | 'aborted' | 'disposed';

export interface WaitForIdleOptions {
  /**
   * 连续满足空闲条件多长时间（毫秒）才判定真正稳定，覆盖子级 LOD 触发与帧间衔接。
   * 默认 `300`；`<= 0` 或非有限数归一为 `0`（首次观测到空闲即返回）。
   */
  settleMs?: number;
  /**
   * 兜底超时（毫秒），防止坏瓦片、慢网或持续拖拽导致永久挂起。
   * 默认 `15000`；传 `Infinity` 表示不设超时；`<= 0` 或 `NaN` 归一为 `0`。
   */
  timeout?: number;
  /**
   * 等待期间发生用户手势交互时的策略：
   * - `'reset'`（默认）：重置稳定计时，等用户松手且新视口瓦片全部加载稳定后再返回 `'idle'`；
   * - `'abort'`：用户一介入立刻返回 `{ status: 'interrupted' }`，不等超时也不等松手。
   */
  onInteract?: IdleInteractPolicy;
  /** 外部取消信号（例如切机位或组件卸载时主动中止），触发后返回 `{ status: 'aborted' }` */
  signal?: AbortSignal;
  /** 可选：宿主额外就绪判据（如 MapLibre 的 `map.loaded() && !map.isMoving()`） */
  hostReady?: () => boolean;
  /** 内部轮询间隔（毫秒），默认 `50` */
  pollIntervalMs?: number;
}

export interface WaitForIdleResult {
  status: WaitForIdleStatus;
  /** 从调用到结束经过的毫秒数 */
  elapsedMs: number;
  /**
   * 等待期间是否发生过用户手势交互。
   * 即使 `onInteract: 'reset'` 最终返回 `'idle'`，调用方也能据此判断画面是否曾被人工拖动。
   */
  interacted: boolean;
  /** 返回时的统计快照 */
  stats: Stats;
}

export interface IdleWaiterHost {
  isIdle: () => boolean;
  isInteracting: () => boolean;
  getStats: () => Stats;
  triggerRepaint: () => void;
}

interface ActiveWait {
  readonly onInteract: IdleInteractPolicy;
  readonly startedAt: number;
  interacted: boolean;
  stableSince: number | null;
  settle(status: WaitForIdleStatus): void;
}

function normalizeSettleMs(v: number | undefined): number {
  if (v === undefined) return 300;
  if (!Number.isFinite(v) || v <= 0) return 0;
  return v;
}

function normalizeTimeout(v: number | undefined): number {
  if (v === undefined) return 15000;
  if (v === Infinity) return Infinity;
  if (!Number.isFinite(v) || v <= 0) return 0;
  return v;
}

function normalizePollMs(v: number | undefined): number {
  if (v === undefined || !Number.isFinite(v) || v < 1) return 50;
  return Math.floor(v);
}

export class IdleWaiter {
  private readonly host: IdleWaiterHost;
  private readonly _active = new Set<ActiveWait>();

  constructor(host: IdleWaiterHost) {
    this.host = host;
  }

  /**
   * 由 `S3MViewer.setInteracting(true)` 同步调用：
   * 第一时间重置全部在途等待的稳定计时，并让 `onInteract: 'abort'` 的等待零延迟返回。
   */
  notifyInteraction(): void {
    for (const w of [...this._active]) {
      w.interacted = true;
      w.stableSince = null;
      if (w.onInteract === 'abort') w.settle('interrupted');
    }
  }

  /** `unmount()` / `dispose()` 时结清全部在途等待，避免调用方 Promise 永久挂起 */
  disposeAll(): void {
    for (const w of [...this._active]) w.settle('disposed');
  }

  wait(options: WaitForIdleOptions = {}): Promise<WaitForIdleResult> {
    const settleMs = normalizeSettleMs(options.settleMs);
    const timeout = normalizeTimeout(options.timeout);
    const onInteract: IdleInteractPolicy = options.onInteract === 'abort' ? 'abort' : 'reset';
    const pollMs = normalizePollMs(options.pollIntervalMs);
    const hostReady = options.hostReady;
    const signal = options.signal;
    const startedAt = performance.now();

    const makeResult = (status: WaitForIdleStatus, interacted: boolean): WaitForIdleResult => ({
      status,
      elapsedMs: Math.max(0, performance.now() - startedAt),
      interacted,
      stats: this.host.getStats(),
    });

    if (signal?.aborted) {
      return Promise.resolve(makeResult('aborted', false));
    }

    const initiallyInteracting = this.host.isInteracting();
    if (initiallyInteracting && onInteract === 'abort') {
      return Promise.resolve(makeResult('interrupted', true));
    }

    // 主动触发一次重绘：如果调用方刚执行完 jumpTo()，确保宿主至少跑一帧 renderFrame，
    // 让新视口的 tileset.update() 有机会把新瓦片排进队列。
    this.host.triggerRepaint();

    return new Promise<WaitForIdleResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let done = false;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) signal.removeEventListener('abort', onAbort);
        this._active.delete(entry);
      };

      const entry: ActiveWait = {
        onInteract,
        startedAt,
        interacted: initiallyInteracting,
        stableSince: null,
        settle: (status) => {
          if (done) return;
          done = true;
          cleanup();
          resolve(makeResult(status, entry.interacted));
        },
      };

      const onAbort = () => entry.settle('aborted');
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this._active.add(entry);

      const check = () => {
        if (done) return;
        const now = performance.now();

        if (this.host.isInteracting()) {
          entry.interacted = true;
          entry.stableSince = null;
          if (onInteract === 'abort') {
            entry.settle('interrupted');
            return;
          }
        }

        const isReady = this.host.isIdle() && (hostReady ? hostReady() : true);
        if (isReady) {
          if (entry.stableSince === null) entry.stableSince = now;
          if (now - entry.stableSince >= settleMs) {
            entry.settle('idle');
            return;
          }
        } else {
          entry.stableSince = null;
          // 尚未空闲时持续轻推重绘，确保按需渲染宿主推进 heldCommits / 分带上传 / 瓦片淡入
          this.host.triggerRepaint();
        }

        if (timeout !== Infinity && now - startedAt >= timeout) {
          entry.settle('timeout');
          return;
        }

        const remainingTimeout = timeout === Infinity ? pollMs : Math.max(1, timeout - (now - startedAt));
        const nextDelay = Math.min(pollMs, remainingTimeout);
        timer = setTimeout(check, nextDelay);
      };

      // 立即做一次首检：settleMs=0 且已空闲、或 timeout=0 且未空闲时无需白等一个周期
      check();
    });
  }
}
