/**
 * 交互静默、瓦片提交闸门与异步着色器预编译调度器。
 *
 * 从 `S3MViewer` 拆出的帧预算状态机（遵守 `AGENTS.md` §1.1 两条铁律：
 * 重绘一律走注入的 `host.requestRepaint()` 触发 `triggerRepaint`，且只 `import type`）：
 *   1. 手势期间静默（`calmWhileInteracting`）：暂停新细化入队 + 跳过新瓦淡入；
 *   2. 相机运动切片降级：手势或程序飞行（`easeTo` / `flyTo`）期间把加载切片压到 `movingSliceBudget`；
 *   3. 提交闸门放闸：相机运动中暂缓瓦片进场景，停稳 80ms 后且上帧渲染耗时 `<= 16ms` 时每帧放行 1 块；
 *   4. 异步着色器预编译（`compileAsync`）：新瓦片落地后以 400ms 节流调用驱动侧并行编译，避免首画卡顿。
 */
import type * as THREE from 'three';
import type { S3MDatasetEntry } from '../DatasetManager.js';
import type {
  AdaptiveInteractionOptions,
  CpuGuardDiagnostics,
  InteractionKind,
} from './types.js';
import { perf } from '../../core/perf.js';

export interface CommitSchedulerHost {
  readonly datasets: Map<string, S3MDatasetEntry>;
  renderer(): THREE.WebGLRenderer | null;
  scene(): THREE.Scene | null;
  camera(): THREE.Camera | null;
  meshCount(): number;
  notifyInteraction(): void;
  requestRepaint(): void;
  /** 可选：是否存在未完成分带上传的 RGBA 大图集（避免运动软提交触发同步 texImage2D 阻塞） */
  hasPendingBandedUploads?: () => boolean;
}

export interface CommitSchedulerOptions {
  calmWhileInteracting?: boolean;
  sliceBudget?: number;
  movingSliceBudget?: number;
  adaptiveInteraction?: boolean | AdaptiveInteractionOptions;
}

interface ResolvedAdaptiveConfig {
  enabled: boolean;
  zoomFoveatedMinWeight: number;
  panFoveatedMinWeight: number;
  zoomMaxEnqueuePerFrame: number;
  panMaxEnqueuePerFrame: number;
  targetFrameBudgetMs: number;
  maxFrameBudgetMs: number;
  maxFrameIntervalMs: number;
  softCommitBudgetMs: number;
  recoveryFrames: number;
  stopSettleMs: number;
  postStopMaxCommits: number;
}

export interface RefinePolicy {
  pauseRefine: boolean;
  foveatedCenterMinWeight: number | undefined;
  maxEnqueuePerFrame: number;
}

const COST_RING_SIZE = 60;

function finitePos(v: unknown, fallback: number, min = 0): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min ? v : fallback;
}

function normalizeAdaptiveConfig(opt?: boolean | AdaptiveInteractionOptions): ResolvedAdaptiveConfig {
  const defaults: ResolvedAdaptiveConfig = {
    enabled: false,
    zoomFoveatedMinWeight: 0.42,
    panFoveatedMinWeight: 0.72,
    zoomMaxEnqueuePerFrame: 2,
    panMaxEnqueuePerFrame: 1,
    targetFrameBudgetMs: 10,
    maxFrameBudgetMs: 13,
    maxFrameIntervalMs: 34,
    softCommitBudgetMs: 8,
    recoveryFrames: 4,
    stopSettleMs: 24,
    postStopMaxCommits: 3,
  };
  if (!opt) return defaults;
  if (opt === true) return { ...defaults, enabled: true };
  const target = finitePos(opt.targetFrameBudgetMs, defaults.targetFrameBudgetMs, 2);
  const maxBudget = Math.max(target, finitePos(opt.maxFrameBudgetMs, defaults.maxFrameBudgetMs, 3));
  return {
    enabled: opt.enabled !== false,
    zoomFoveatedMinWeight: finitePos(opt.zoomFoveatedMinWeight, defaults.zoomFoveatedMinWeight, 0),
    panFoveatedMinWeight: finitePos(opt.panFoveatedMinWeight, defaults.panFoveatedMinWeight, 0),
    zoomMaxEnqueuePerFrame: Math.max(0, Math.floor(finitePos(opt.zoomMaxEnqueuePerFrame, defaults.zoomMaxEnqueuePerFrame, 0))),
    panMaxEnqueuePerFrame: Math.max(0, Math.floor(finitePos(opt.panMaxEnqueuePerFrame, defaults.panMaxEnqueuePerFrame, 0))),
    targetFrameBudgetMs: target,
    maxFrameBudgetMs: maxBudget,
    maxFrameIntervalMs: finitePos(opt.maxFrameIntervalMs, defaults.maxFrameIntervalMs, 16),
    softCommitBudgetMs: finitePos(opt.softCommitBudgetMs, defaults.softCommitBudgetMs, 1),
    recoveryFrames: Math.max(1, Math.floor(finitePos(opt.recoveryFrames, defaults.recoveryFrames, 1))),
    stopSettleMs: finitePos(opt.stopSettleMs, defaults.stopSettleMs, 0),
    postStopMaxCommits: Math.max(1, Math.floor(finitePos(opt.postStopMaxCommits, defaults.postStopMaxCommits, 1))),
  };
}

export class CommitScheduler {
  calmWhileInteracting: boolean;
  interacting = false;
  interactionKind: InteractionKind = 'idle';
  cameraMoving = false;
  readonly sliceBudget: number;
  readonly movingSliceBudget: number;

  /** 相邻两帧起点的墙钟间隔（毫秒），用于自适应分带纹理上传预算 */
  lastFrameMs = 16;
  /** 上一帧 `renderFrame()` 自身的执行耗时（毫秒），用于判断主线程是否仍有余量放闸 */
  frameCostMs = 0;
  frameStartedAt = 0;
  lastMovingAt = 0;
  private _lastFlushAt = 0;

  /** 自适应交互配置与零分配 CPU 帧预算守卫状态 */
  private _adaptive: ResolvedAdaptiveConfig;
  private readonly _costRing = new Float32Array(COST_RING_SIZE);
  private _costRingIdx = 0;
  private _costRingCount = 0;
  private _emaFrameCostMs = 0;
  private _slowFrames = 0;
  private _cpuBackoffActive = false;
  private _cpuBackoffCount = 0;
  private _goodRecoveryFrames = 0;
  private _slowIntervalStreak = 0;
  private _softCommits = 0;
  private _deferredByBudget = 0;
  private readonly _policyOut: RefinePolicy = {
    pauseRefine: false,
    foveatedCenterMinWeight: undefined,
    maxEnqueuePerFrame: Infinity,
  };

  compilePending = false;
  private _lastSeenMeshes = -1;
  private _lastCompileAt = -Infinity;
  private _frameCount = 0;
  private readonly _gateBound = new WeakSet<object>();
  /** 仅编译新落地的瓦片子树（避免每次新瓦片落地都全场景遍历 compileAsync） */
  private readonly _pendingCompileGroups = new Set<THREE.Object3D>();
  private _compileWholeScene = false;

  /** 卸载/重置场景时复位交互与编译调度态，避免重挂载后提交闸门或 isIdle 永久卡死 */
  reset(): void {
    this.interacting = false;
    this.interactionKind = 'idle';
    this.cameraMoving = false;
    this.compilePending = false;
    this._pendingCompileGroups.clear();
    this._compileWholeScene = false;
    this._lastSeenMeshes = -1;
    this._lastCompileAt = -Infinity;
    this.lastMovingAt = 0;
    this._lastFlushAt = 0;
    this._cpuBackoffActive = false;
    this._goodRecoveryFrames = 0;
    this._slowIntervalStreak = 0;
  }

  /** 绑定到各 `S3MTileset.setCommitGate` 的稳定闭包 */
  readonly commitGateFn = (): boolean =>
    this.calmWhileInteracting && (this.interacting || this.cameraMoving);

  constructor(
    private readonly host: CommitSchedulerHost,
    options: CommitSchedulerOptions = {}
  ) {
    this.calmWhileInteracting = options.calmWhileInteracting !== false;
    this.sliceBudget = options.sliceBudget ?? 8;
    this.movingSliceBudget = options.movingSliceBudget ?? this.sliceBudget;
    this._adaptive = normalizeAdaptiveConfig(options.adaptiveInteraction);
  }

  get adaptiveInteraction(): boolean {
    return this._adaptive.enabled;
  }

  setAdaptiveInteraction(opt: boolean | AdaptiveInteractionOptions): void {
    const prev = this._adaptive.enabled;
    this._adaptive = normalizeAdaptiveConfig(opt);
    if (!this._adaptive.enabled) {
      this._cpuBackoffActive = false;
      this._goodRecoveryFrames = 0;
      this._slowIntervalStreak = 0;
    }
    if (prev !== this._adaptive.enabled) this.host.requestRepaint();
  }

  shouldHoldCommit(): boolean {
    return this.commitGateFn();
  }

  setCalmWhileInteracting(enabled: boolean): void {
    const val = !!enabled;
    if (this.calmWhileInteracting === val) return;
    this.calmWhileInteracting = val;
    this.host.requestRepaint();
  }

  setInteracting(on: boolean, kind?: InteractionKind): void {
    const val = !!on;
    const nextKind: InteractionKind = val ? (kind && kind !== 'idle' ? kind : 'pan') : 'idle';
    const changed = this.interacting !== val || this.interactionKind !== nextKind;
    if (!changed) return;
    const wasInteracting = this.interacting;
    this.interacting = val;
    this.interactionKind = nextKind;
    if (val && !wasInteracting) this.host.notifyInteraction();
    if (!val && this.calmWhileInteracting) this.host.requestRepaint();
  }

  /** 记录本帧 renderFrame 主线程 CPU 耗时，驱动零分配滑动窗口监控与熔断迟滞状态机 */
  recordFrameCost(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 10_000) return;
    this.frameCostMs = ms;
    perf.noteRenderCost(ms);

    this._emaFrameCostMs = this._costRingCount === 0 ? ms : this._emaFrameCostMs * 0.75 + ms * 0.25;
    this._costRing[this._costRingIdx] = ms;
    this._costRingIdx = (this._costRingIdx + 1) % COST_RING_SIZE;
    if (this._costRingCount < COST_RING_SIZE) this._costRingCount++;
    if (ms > 16.6) this._slowFrames++;

    if (!this._adaptive.enabled) return;

    const { targetFrameBudgetMs, maxFrameBudgetMs, recoveryFrames } = this._adaptive;
    if (ms > maxFrameBudgetMs || this._emaFrameCostMs > targetFrameBudgetMs) {
      if (!this._cpuBackoffActive) {
        this._cpuBackoffActive = true;
        this._cpuBackoffCount++;
        perf.noteCpuBackoff();
      }
      this._goodRecoveryFrames = 0;
    } else if (this._cpuBackoffActive) {
      const intervalOk = this.lastFrameMs <= this._adaptive.maxFrameIntervalMs * 0.75 || this.lastFrameMs > 250;
      if (ms <= targetFrameBudgetMs * 0.8 && this._emaFrameCostMs <= targetFrameBudgetMs * 0.85 && intervalOk) {
        this._goodRecoveryFrames++;
        if (this._goodRecoveryFrames >= recoveryFrames) {
          this._cpuBackoffActive = false;
          this._goodRecoveryFrames = 0;
          this.host.requestRepaint();
        }
      } else {
        this._goodRecoveryFrames = 0;
      }
    }
  }

  /** 计算本帧 TileVisibility 的入队与中心凹预取策略（零对象分配，复用内部对象） */
  resolveRefinePolicy(baseMaxEnqueue: number): RefinePolicy {
    const out = this._policyOut;
    if (!this.calmWhileInteracting || !this.interacting) {
      out.pauseRefine = false;
      out.foveatedCenterMinWeight = undefined;
      out.maxEnqueuePerFrame = baseMaxEnqueue;
      return out;
    }
    if (!this._adaptive.enabled || this._cpuBackoffActive) {
      out.pauseRefine = true;
      out.foveatedCenterMinWeight = undefined;
      out.maxEnqueuePerFrame = baseMaxEnqueue;
      return out;
    }
    if (this.interactionKind === 'zoom') {
      const cap = Math.min(baseMaxEnqueue, this._adaptive.zoomMaxEnqueuePerFrame);
      if (cap <= 0 || this._adaptive.zoomFoveatedMinWeight > 1) {
        out.pauseRefine = true;
        out.foveatedCenterMinWeight = undefined;
        out.maxEnqueuePerFrame = baseMaxEnqueue;
      } else {
        out.pauseRefine = false;
        out.foveatedCenterMinWeight = this._adaptive.zoomFoveatedMinWeight;
        out.maxEnqueuePerFrame = cap;
      }
      return out;
    }
    const panCap = Math.min(baseMaxEnqueue, this._adaptive.panMaxEnqueuePerFrame);
    if (panCap <= 0 || this._adaptive.panFoveatedMinWeight > 1) {
      out.pauseRefine = true;
      out.foveatedCenterMinWeight = undefined;
      out.maxEnqueuePerFrame = baseMaxEnqueue;
    } else {
      out.pauseRefine = false;
      out.foveatedCenterMinWeight = this._adaptive.panFoveatedMinWeight;
      out.maxEnqueuePerFrame = panCap;
    }
    return out;
  }

  /** 读取 CPU 帧预算守卫遥测快照（P95 仅在读取诊断时按需排序，零热路径开销） */
  getCpuGuardDiagnostics(): CpuGuardDiagnostics {
    const n = this._costRingCount;
    let p95 = 0;
    let max = 0;
    if (n > 0) {
      const sorted = Array.from(this._costRing.subarray(0, n));
      sorted.sort((a, b) => a - b);
      max = sorted[n - 1] ?? 0;
      p95 = sorted[Math.min(n - 1, Math.floor((n - 1) * 0.95))] ?? 0;
    }
    return {
      emaFrameCostMs: this._emaFrameCostMs,
      p95FrameCostMs: p95,
      maxFrameCostMs: max,
      slowFrames: this._slowFrames,
      backoffActive: this._cpuBackoffActive,
      backoffCount: this._cpuBackoffCount,
      softCommits: this._softCommits,
      deferredByBudget: this._deferredByBudget,
    };
  }

  setCameraMoving(on: boolean): void {
    const val = !!on;
    if (this.cameraMoving === val) return;
    this.cameraMoving = val;
    const budget = val ? this.movingSliceBudget : this.sliceBudget;
    let hasHeld = false;
    for (const entry of this.host.datasets.values()) {
      entry.tileset?.setLoadSliceBudget(budget);
      if (!val && (entry.tileset?.heldCommits ?? 0) > 0) hasHeld = true;
    }
    if (!val && hasHeld) this.host.requestRepaint();
  }

  /** 给新加进来的数据集补装提交闸门（幂等） */
  syncCommitGates(): void {
    for (const entry of this.host.datasets.values()) {
      const ts = entry.tileset as
        | (typeof entry.tileset & { setCommitGate?: (fn: (() => boolean) | null) => void })
        | undefined;
      if (!ts || this._gateBound.has(ts) || typeof ts.setCommitGate !== 'function') continue;
      this._gateBound.add(ts);
      ts.setCommitGate(this.commitGateFn);
    }
  }

  /** 记录新帧起点并刷新相邻帧墙钟间隔（含低配核显/少核机连续慢帧间隔熔断） */
  beginFrame(frameNow: number): void {
    if (this.frameStartedAt > 0) {
      const dt = frameNow - this.frameStartedAt;
      this.lastFrameMs = dt;
      perf.noteFrame(dt);
      if (this._adaptive.enabled) {
        // 过滤按需渲染空闲唤醒产生的大间隔（>250ms），仅对连续真实低帧率触发熔断
        if (dt > this._adaptive.maxFrameIntervalMs && dt <= 250) {
          this._slowIntervalStreak++;
          if (this._slowIntervalStreak >= 2) {
            if (!this._cpuBackoffActive) {
              this._cpuBackoffActive = true;
              this._cpuBackoffCount++;
              perf.noteCpuBackoff();
            }
            this._goodRecoveryFrames = 0;
          }
        } else {
          this._slowIntervalStreak = 0;
        }
      }
    }
    this.frameStartedAt = frameNow;
    if (this.cameraMoving) this.lastMovingAt = frameNow;
    this.syncCommitGates();
  }

  /** 标记新瓦片已落地，下一帧可安排异步着色器预编译；传入子树时按子树增量编译 */
  markCompilePending(group?: THREE.Object3D): void {
    this.compilePending = true;
    if (group && !this._compileWholeScene) {
      if (this._pendingCompileGroups.size < 32) {
        this._pendingCompileGroups.add(group);
      } else {
        this._pendingCompileGroups.clear();
        this._compileWholeScene = true;
      }
    } else {
      this._pendingCompileGroups.clear();
      this._compileWholeScene = true;
    }
  }

  /** 每帧放闸：默认停稳 80ms 后逐帧放 1 块；开启 adaptiveInteraction 时按帧预算运动软提交 + 停稳加速清队列 */
  flushHeldCommits(): void {
    const now = performance.now();
    const inMotion = this.cameraMoving || (this.calmWhileInteracting && this.interacting);

    if (!this._adaptive.enabled) {
      if (inMotion) {
        this.lastMovingAt = now;
        return;
      }
      if (!this._hasHeldCommits()) return;
      if (now - this.lastMovingAt < 80) {
        this.host.requestRepaint();
        return;
      }
      // 防止高负载帧（frameCostMs > 16ms）永久饿死 _heldCommits：
      // 若距离上次放闸已超过 100ms，强制放行 1 块，保证暂缓队列始终能收敛清空。
      const starved = this._lastFlushAt > 0 && now - this._lastFlushAt >= 100;
      if (this.frameCostMs > 16 && !starved) {
        if (this._lastFlushAt === 0) this._lastFlushAt = now;
        this.host.requestRepaint();
        return;
      }
      this._lastFlushAt = now;
      this._drainHeldCommits(1);
      if (this._hasHeldCommits()) this.host.requestRepaint();
      return;
    }

    if (!this._hasHeldCommits()) {
      if (inMotion) this.lastMovingAt = now;
      return;
    }

    if (inMotion) {
      this.lastMovingAt = now;
      if (this._cpuBackoffActive || this.host.hasPendingBandedUploads?.()) {
        this._deferredByBudget++;
        return;
      }
      const isPan = this.interacting && this.interactionKind === 'pan';
      const costLimit = isPan ? this._adaptive.softCommitBudgetMs * 0.75 : this._adaptive.softCommitBudgetMs;
      const emaLimit = isPan ? this._adaptive.targetFrameBudgetMs * 0.85 : this._adaptive.targetFrameBudgetMs;
      if (this.frameCostMs > costLimit || this._emaFrameCostMs > emaLimit) {
        this._deferredByBudget++;
        return;
      }
      this._lastFlushAt = now;
      const flushed = this._drainHeldCommits(1);
      if (flushed > 0) {
        this._softCommits += flushed;
        perf.noteSoftCommit(flushed);
      }
      if (this._hasHeldCommits()) this.host.requestRepaint();
      return;
    }

    if (now - this.lastMovingAt < this._adaptive.stopSettleMs) {
      this.host.requestRepaint();
      return;
    }
    const starved = this._lastFlushAt > 0 && now - this._lastFlushAt >= 100;
    if (this.frameCostMs > 16 && !starved) {
      if (this._lastFlushAt === 0) this._lastFlushAt = now;
      this._deferredByBudget++;
      this.host.requestRepaint();
      return;
    }

    let budget = 1;
    if (!this._cpuBackoffActive) {
      if (this.frameCostMs <= 6) {
        budget = this._adaptive.postStopMaxCommits;
      } else if (this.frameCostMs <= 12) {
        budget = Math.min(2, this._adaptive.postStopMaxCommits);
      }
    }
    this._lastFlushAt = now;
    this._drainHeldCommits(budget);
    if (this._hasHeldCommits()) this.host.requestRepaint();
  }

  private _hasHeldCommits(): boolean {
    for (const entry of this.host.datasets.values()) {
      if ((entry.tileset?.heldCommits ?? 0) > 0) return true;
    }
    return false;
  }

  private _drainHeldCommits(max: number): number {
    let remaining = max;
    let flushed = 0;
    while (remaining > 0) {
      let bestTs:
        | { heldCommits?: number; flushHeldCommits?: (max?: number) => number }
        | null = null;
      let bestPriority = -Infinity;
      for (const entry of this.host.datasets.values()) {
        const ts = entry.tileset as
          | (typeof entry.tileset & {
              heldCommits?: number;
              flushHeldCommits?: (max?: number) => number;
            })
          | undefined;
        if (!ts || typeof ts.flushHeldCommits !== 'function' || (ts.heldCommits ?? 0) === 0) continue;
        const rawPrio = entry.options?.loadPriority;
        const prio = typeof rawPrio === 'number' && Number.isFinite(rawPrio) ? rawPrio : 0;
        if (bestTs === null || prio > bestPriority) {
          bestTs = ts;
          bestPriority = prio;
        }
      }
      if (!bestTs) break;
      const n = bestTs.flushHeldCommits!(remaining);
      if (n <= 0) break;
      remaining -= n;
      flushed += n;
    }
    return flushed;
  }

  /** 节流触发驱动侧并行着色器预编译（`KHR_parallel_shader_compile`） */
  pumpPrecompile(frameNow: number): void {
    if ((this._frameCount++ % 15) === 0) {
      const meshes = this.host.meshCount();
      if (meshes !== this._lastSeenMeshes) {
        this._lastSeenMeshes = meshes;
        if (!this.compilePending) {
          this.compilePending = true;
          this._compileWholeScene = true;
        }
      }
    }
    if (this.compilePending && frameNow - this._lastCompileAt > 400) {
      this.compilePending = false;
      this._lastCompileAt = frameNow;
      const whole = this._compileWholeScene;
      this._compileWholeScene = false;
      const r = this.host.renderer() as unknown as {
        compileAsync?: (s: THREE.Object3D, c: THREE.Camera, targetScene?: THREE.Scene) => Promise<unknown>;
      } | null;
      const scene = this.host.scene();
      const camera = this.host.camera();
      if (r && scene && camera && typeof r.compileAsync === 'function') {
        if (!whole && this._pendingCompileGroups.size > 0 && r.compileAsync.length >= 3) {
          for (const g of this._pendingCompileGroups) {
            if (g.parent) void r.compileAsync(g, camera, scene).catch(() => {});
          }
          this._pendingCompileGroups.clear();
        } else {
          this._pendingCompileGroups.clear();
          void r.compileAsync(scene, camera).catch(() => {});
        }
      } else {
        this._pendingCompileGroups.clear();
      }
    }
  }
}
