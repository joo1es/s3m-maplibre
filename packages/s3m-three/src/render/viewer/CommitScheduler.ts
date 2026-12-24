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
import { perf } from '../../core/perf.js';

export interface CommitSchedulerHost {
  readonly datasets: Map<string, S3MDatasetEntry>;
  renderer(): THREE.WebGLRenderer | null;
  scene(): THREE.Scene | null;
  camera(): THREE.Camera | null;
  meshCount(): number;
  notifyInteraction(): void;
  requestRepaint(): void;
}

export interface CommitSchedulerOptions {
  calmWhileInteracting?: boolean;
  sliceBudget?: number;
  movingSliceBudget?: number;
}

export class CommitScheduler {
  calmWhileInteracting: boolean;
  interacting = false;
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
    this.cameraMoving = false;
    this.compilePending = false;
    this._pendingCompileGroups.clear();
    this._compileWholeScene = false;
    this._lastSeenMeshes = -1;
    this._lastCompileAt = -Infinity;
    this.lastMovingAt = 0;
    this._lastFlushAt = 0;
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

  setInteracting(on: boolean): void {
    const val = !!on;
    if (this.interacting === val) return;
    this.interacting = val;
    if (val) this.host.notifyInteraction();
    if (!val && this.calmWhileInteracting) this.host.requestRepaint();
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

  /** 记录新帧起点并刷新相邻帧墙钟间隔 */
  beginFrame(frameNow: number): void {
    if (this.frameStartedAt > 0) {
      this.lastFrameMs = frameNow - this.frameStartedAt;
      perf.noteFrame(this.lastFrameMs);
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

  /** 每帧放闸：停稳 80ms 且上一帧自身耗时 <= 16ms 时放行 1 块暂缓瓦片 */
  flushHeldCommits(): void {
    const now = performance.now();
    if (this.cameraMoving || (this.calmWhileInteracting && this.interacting)) {
      this.lastMovingAt = now;
      return;
    }
    let pending = false;
    for (const entry of this.host.datasets.values()) {
      if ((entry.tileset?.heldCommits ?? 0) > 0) {
        pending = true;
        break;
      }
    }
    if (!pending) return;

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
    let budget = 1;
    this._lastFlushAt = now;
    for (const entry of this.host.datasets.values()) {
      if (budget <= 0) break;
      const ts = entry.tileset as
        | (typeof entry.tileset & {
            heldCommits?: number;
            flushHeldCommits?: (max?: number) => number;
          })
        | undefined;
      if (!ts || typeof ts.flushHeldCommits !== 'function' || (ts.heldCommits ?? 0) === 0) continue;
      budget -= ts.flushHeldCommits(budget);
    }
    for (const entry of this.host.datasets.values()) {
      const ts = entry.tileset as { heldCommits?: number } | undefined;
      if ((ts?.heldCommits ?? 0) > 0) {
        this.host.requestRepaint();
        break;
      }
    }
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
