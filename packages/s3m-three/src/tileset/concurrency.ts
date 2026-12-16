/**
 * 跨数据集全局共享并发调度池。
 *
 * 真实项目往往同时挂 6~12 个 S3M 服务，各数据集各自 `maxConcurrent = 4` 会瞬时发出
 * 24~48 个并发下载，打满浏览器 HTTP/1.1 同域连接上限并拖垮底图与业务接口。
 *
 * 本模块提供轻量零依赖的全局槽位池（默认 `maxConcurrent = Infinity` = 不限制，保持旧行为不变）：
 * - 任意时刻全局在途数不超过 `maxConcurrent`；
 * - 槽位释放时按各等待数据集的队首最高优先级唤醒，保证画面中心高优瓦片跨图层抢先出队；
 * - 数据集 `dispose()` 时通过 `unregister()` 解绑，不留悬挂回调。
 */

export interface ConcurrencyPool {
  /** 当前全局并发上限（<= 0 / 非有限值统一归一为 Infinity = 不限制） */
  maxConcurrent: number;
  /** 当前全局在途任务数 */
  readonly active: number;
  /**
   * 尝试占用一个全局槽位：
   * - 成功返回 `true`（调用方必须在任务结束时成对调用 `release()`）；
   * - 满载返回 `false`，并登记 `waiter` + `peekPriority` 待槽位空闲时唤醒。
   */
  tryAcquire(waiter: () => void, peekPriority?: () => number): boolean;
  /** 释放一个全局槽位，并唤醒队首优先级最高的等待数据集 */
  release(): void;
  /** 移除已注册的等待者（数据集销毁时调用） */
  unregister(waiter: () => void): void;
}

export function normalizeGlobalConcurrency(limit: unknown): number {
  return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Infinity;
}

export class GlobalConcurrencyPool implements ConcurrencyPool {
  private _maxConcurrent: number;
  private _active = 0;
  private readonly _waiters = new Map<() => void, () => number>();

  constructor(maxConcurrent: number = Infinity) {
    this._maxConcurrent = normalizeGlobalConcurrency(maxConcurrent);
  }

  get maxConcurrent(): number {
    return this._maxConcurrent;
  }

  set maxConcurrent(limit: number) {
    const prev = this._maxConcurrent;
    this._maxConcurrent = normalizeGlobalConcurrency(limit);
    if (this._maxConcurrent > prev) {
      this._wakeWaiters();
    }
  }

  get active(): number {
    return this._active;
  }

  tryAcquire(waiter: () => void, peekPriority: () => number = () => 0): boolean {
    if (this._active < this._maxConcurrent) {
      this._active++;
      this._waiters.delete(waiter);
      return true;
    }
    this._waiters.set(waiter, peekPriority);
    return false;
  }

  release(): void {
    if (this._active > 0) this._active--;
    this._wakeWaiters();
  }

  unregister(waiter: () => void): void {
    this._waiters.delete(waiter);
  }

  private _wakeWaiters(): void {
    while (this._active < this._maxConcurrent && this._waiters.size > 0) {
      let bestWaiter: (() => void) | null = null;
      let bestScore = -Infinity;
      for (const [w, peek] of this._waiters) {
        const s = peek();
        if (s > bestScore || bestWaiter === null) {
          bestScore = s;
          bestWaiter = w;
        }
      }
      if (!bestWaiter) break;
      this._waiters.delete(bestWaiter);
      bestWaiter();
    }
  }
}
