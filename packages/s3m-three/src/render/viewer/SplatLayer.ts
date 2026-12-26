/**
 * 泼溅排序的调度：什么时候重排、什么时候整帧跳过。
 *
 * 排序算法本身在 `core/SplatSort.ts`，单瓦片的重写在 `render/SplatSorter.ts`。
 * 这里只管一件事：**相机没动且没有新瓦片时，一帧都不要排**。
 *
 * 跳过条件用的是「视图矩阵完全相等」。地图交互时相机每帧都在变，所以这个条件
 * 实际上只在静止时命中 —— 这是刻意的：移动中必须每帧重排，否则 alpha 混合顺序
 * 会错，画面是彩色噪点。真正把代价压下去的是排序算法本身（基数排序，见 SplatSort）。
 */
import * as THREE from 'three';
import { sortSplatMesh } from '../SplatSorter.js';
import {
  getSharedS3MWorkerPool,
  type S3MWorkerClient,
} from '../../worker/S3MWorkerClient.js';
import { DATASET_ORDER_STRIDE } from '../../tileset/TileVisibility.js';

const IDENTITY_MAT4 = new THREE.Matrix4();
const _localView = new THREE.Matrix4();

/** 相机旋转触发重排的余弦阈值（约 5.7°）：减少连续拖拽期间的大瓦片重复重排与 GPU 缓冲上传抖动 */
const ROTATE_COS_THRESHOLD = 0.995;
/** 新瓦片首次显露时允许在当前帧同步排好的总点数上限（2×16bit 基数排序约 2ms，保证首帧即无乱序闪烁） */
const FIRST_REVEAL_SYNC_SPLATS = 150_000;
/** 无 Worker 降级环境（如 file:// 直引 IIFE）下的单帧主线程排序时间预算（毫秒） */
const FALLBACK_FRAME_BUDGET_MS = 4;

function isAncestryVisible(obj: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    if (cur.visible === false) return false;
    cur = cur.parent;
  }
  return true;
}

/**
 * 从相机还原用于深度排序的等效视图矩阵（仅第 3 行参与 `splatDepthOrder` 点积）：
 * - 独立 three 场景（PerspectiveCamera / OrthographicCamera）：直接取 `matrixWorldInverse`；
 * - 宿主合成相机（`camera.projectionMatrix` 已是完整 `MVP · ENU`）：
 *   · 透视投影：`clip.w` 为真实视线正深度，取第 4 行负值 `-row3(MVP·ENU)` 即得远→近负视深；
 *   · 正交投影：`row3 = (0,0,0,1)`，取第 3 行负值 `-row2(MVP·ENU) = -clip.z`；
 * - 未初始化的裸 `THREE.Camera`（单测默认单位阵）：回退 `T(-camera.position)` 保持旧口径。
 */
function extractSortViewMatrix(camera: THREE.Camera, out: THREE.Matrix4): THREE.Matrix4 {
  const isNativeThreeCam =
    (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true ||
    (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
  if (isNativeThreeCam) {
    return out.copy(camera.matrixWorldInverse);
  }
  if (!camera.projectionMatrix.equals(IDENTITY_MAT4)) {
    const p = camera.projectionMatrix.elements;
    const wLen2 = p[3]! * p[3]! + p[7]! * p[7]! + p[11]! * p[11]!;
    out.identity();
    const e = out.elements;
    if (wLen2 > 1e-20) {
      e[2] = -p[3]!;
      e[6] = -p[7]!;
      e[10] = -p[11]!;
      e[14] = -p[15]!;
    } else {
      e[2] = -p[2]!;
      e[6] = -p[6]!;
      e[10] = -p[10]!;
      e[14] = -p[14]!;
    }
    return out;
  }
  return out.makeTranslation(-camera.position.x, -camera.position.y, -camera.position.z);
}

export class SplatLayer {
  private static _nextMeshId = 1;

  private readonly _lastView = new THREE.Matrix4();
  private readonly _view = new THREE.Matrix4();
  private _sorted = false;
  private readonly _requestRepaint?: () => void;
  /** 记录每个泼溅网格上次完成（或已派发）排序时的局部单位视线方向；注意新瓦片注册不得清空已有瓦片缓存 */
  private readonly _lastDirs = new WeakMap<THREE.Object3D, [number, number, number]>();
  /** 已经至少排过一次序的网格：首次显露走同步快排保首帧画质，后续相机旋转全部走后台 Worker 非阻塞重排 */
  private readonly _sortedOnce = new WeakSet<THREE.Object3D>();
  /** 当前正在后台 Worker 排序中的网格（在途合并：同一网格同时最多 1 个后台请求，不堆积鼠标帧） */
  private readonly _inFlight = new WeakSet<THREE.Object3D>();
  /** 已销毁的网格（丢弃迟到的后台排序回调） */
  private readonly _disposed = new WeakSet<THREE.Object3D>();
  private readonly _meshIds = new WeakMap<THREE.Object3D, number>();
  private readonly _workerCached = new WeakMap<THREE.Object3D, S3MWorkerClient>();
  /** 跨瓦片 back-to-front 绘制顺序复用缓冲，避免每帧分配 */
  private readonly _tileOrderScratch: Array<{
    mesh: THREE.Object3D;
    groupOrder: number;
    viewZ: number;
    baseOrder: number;
  }> = [];
  private _workerDisabled = false;

  constructor(requestRepaint?: () => void) {
    this._requestRepaint = requestRepaint;
  }

  private _getMeshId(obj: THREE.Object3D): number {
    let id = this._meshIds.get(obj);
    if (id === undefined) {
      id = SplatLayer._nextMeshId++;
      this._meshIds.set(obj, id);
    }
    return id;
  }

  /** 有新瓦片进来 / 瓦片被淘汰：标记需扫描新瓦片（绝不清空已排好瓦片的方向缓存，避免流式加载时全量重排卡顿） */
  markDirty(): void {
    this._sorted = false;
  }

  /** 瓦片淘汰 / 数据集卸载时清理后台 Worker 驻留的中心坐标缓存 */
  disposeMesh(mesh: THREE.Object3D): void {
    this._disposed.add(mesh);
    this._inFlight.delete(mesh);
    const id = this._meshIds.get(mesh);
    const worker = this._workerCached.get(mesh);
    if (id !== undefined && worker && !worker.dead) {
      void worker.unregisterSplats(id).catch(() => {});
    }
    this._workerCached.delete(mesh);
  }

  /** 原地更新方向元组，避免旋转/重排时重复分配 3 元数组 */
  private _setDir(pc: THREE.Object3D, ux: number, uy: number, uz: number): void {
    const prev = this._lastDirs.get(pc);
    if (prev) {
      prev[0] = ux;
      prev[1] = uy;
      prev[2] = uz;
    } else {
      this._lastDirs.set(pc, [ux, uy, uz]);
    }
  }

  /**
   * 按当前真实视线方向重排所有可见泼溅瓦片：
   * - 相机静止且无新瓦片注册时，入口直接 `view.equals(_lastView)` O(1) 短路零遍历；
   * - 纯平移 / 缩放（左键拖拽、滚轮缩放）局部视线方向不变，0 开销跳过；
   * - 右键旋转相机时，通过多核 Worker 池后台并行基数排序 + 单通道 `iOrder` 回写，主线程零阻塞。
   */
  sort(camera: THREE.Camera | null, collections: readonly Iterable<THREE.Object3D>[]): void {
    if (!camera) return;
    const view = extractSortViewMatrix(camera, this._view);
    if (this._sorted && view.equals(this._lastView)) return;
    const asyncEnabled = typeof this._requestRepaint === 'function';
    let firstRevealSplats = 0;
    let hasHidden = false;
    let deferred = false;
    const tileOrder = this._tileOrderScratch;
    tileOrder.length = 0;
    let fallbacks: Array<{
      mesh: THREE.Mesh;
      dot: number;
      ux: number;
      uy: number;
      uz: number;
    }> | null = null;

    for (const collection of collections) {
      for (const pc of collection) {
        if (!(pc.userData as { isGaussianSplat?: boolean }).isGaussianSplat) continue;
        if (!isAncestryVisible(pc)) {
          // 存在暂时隐藏的泼溅瓦片（例如 LOD 过渡中）：不能把 _sorted 钉成 true，
          // 否则它稍后翻回 visible = true 时若相机未动会错过补排
          hasHidden = true;
          continue;
        }

        _localView.multiplyMatrices(view, pc.matrixWorld);
        const e = _localView.elements;
        const r0 = e[2]!, r1 = e[6]!, r2 = e[10]!;

        // 跨瓦片 back-to-front 绘制序：Three.js 透明队列先比较父组 groupOrder，再比较 mesh.renderOrder。
        // 将同数据集内不同 LOD 深度的瓦片父组 renderOrder 归齐到数据集档位（1000 步长），
        // 再按瓦片包围球中心世界视深（更负 = 更远）回写 mesh.renderOrder，彻底杜绝深层远景地面画到浅层前景红柱上。
        let groupOrder = 0;
        const parent = pc.parent as THREE.Group | null;
        if (parent && parent.isGroup) {
          const dsOrder = Math.floor(parent.renderOrder / DATASET_ORDER_STRIDE) * DATASET_ORDER_STRIDE;
          if (parent.renderOrder !== dsOrder) parent.renderOrder = dsOrder;
          groupOrder = dsOrder;
        }
        const ud = pc.userData as { _splatBaseOrder?: number };
        const baseOrder = ud._splatBaseOrder ?? (ud._splatBaseOrder = pc.renderOrder);
        const bs = (pc as THREE.Mesh).geometry?.boundingSphere;
        const bsCenter = bs?.center;
        const viewZ = bsCenter
          ? r0 * bsCenter.x + r1 * bsCenter.y + r2 * bsCenter.z + e[14]!
          : e[14]!;
        tileOrder.push({ mesh: pc, groupOrder, viewZ, baseOrder });

        const len = Math.hypot(r0, r1, r2);
        if (len <= 1e-12) {
          sortSplatMesh(pc as unknown as THREE.Mesh, view);
          this._sortedOnce.add(pc);
          continue;
        }

        const ux = r0 / len, uy = r1 / len, uz = r2 / len;
        const prev = this._lastDirs.get(pc);
        const dot = prev ? ux * prev[0] + uy * prev[1] + uz * prev[2] : -2;
        if (prev && dot > ROTATE_COS_THRESHOLD) continue;

        const mesh = pc as unknown as THREE.Mesh;
        if (!asyncEnabled) {
          sortSplatMesh(mesh, view);
          this._sortedOnce.add(pc);
          this._setDir(pc, ux, uy, uz);
          continue;
        }

        const geo = mesh.geometry as THREE.InstancedBufferGeometry;
        const centerAttr = geo.getAttribute('iCenter') as THREE.InstancedBufferAttribute | undefined;
        const orderAttr = geo.getAttribute('iOrder') as THREE.InstancedBufferAttribute | undefined;
        const count = Math.min(geo.instanceCount ?? Infinity, centerAttr?.count ?? 0);

        // 首次显露的新瓦片：预算内同步排好首帧，避免未排序状态闪一帧
        if (!this._sortedOnce.has(pc) && firstRevealSplats + count <= FIRST_REVEAL_SYNC_SPLATS) {
          sortSplatMesh(mesh, view);
          firstRevealSplats += Math.max(0, count);
          this._sortedOnce.add(pc);
          this._setDir(pc, ux, uy, uz);
          continue;
        }
        this._sortedOnce.add(pc);

        // 右键旋转已显露瓦片：优先派发至固定槽位 Worker 后台离线排序，主线程不卡顿
        if (orderAttr && centerAttr && count > 1 && !this._workerDisabled) {
          if (this._inFlight.has(pc)) continue;
          const pool = getSharedS3MWorkerPool();
          const meshId = this._getMeshId(pc);
          const worker = pool?.acquirePinned(meshId) ?? null;
          if (worker) {
            this._inFlight.add(pc);
            this._setDir(pc, ux, uy, uz);
            const needPositions = this._workerCached.get(pc) !== worker;
            if (needPositions) this._workerCached.set(pc, worker);
            worker
              .sortSplats(
                meshId,
                needPositions ? (centerAttr.array as Float32Array) : undefined,
                count,
                ux,
                uy,
                uz,
                0
              )
              .then((orderF32) => {
                this._inFlight.delete(pc);
                if (this._disposed.has(pc)) return;
                if (orderF32.length === 0) {
                  this._workerCached.delete(pc);
                  this._lastDirs.delete(pc);
                  this._requestRepaint?.();
                  return;
                }
                const dst = orderAttr.array as Float32Array;
                const n = Math.min(dst.length, orderF32.length);
                dst.set(orderF32.subarray(0, n));
                orderAttr.needsUpdate = true;
                this._requestRepaint?.();
              })
              .catch(() => {
                this._inFlight.delete(pc);
                if (this._disposed.has(pc)) return;
                this._workerCached.delete(pc);
                this._lastDirs.delete(pc);
                this._workerDisabled = true;
                this._requestRepaint?.();
              });
            continue;
          }
        }

        (fallbacks ??= []).push({ mesh, dot, ux, uy, uz });
      }
    }

    // 降级兜底（无 Worker 环境）：按视角偏差从大到小排，单帧严格限制在 4ms 内分帧渐进追齐
    if (fallbacks && fallbacks.length > 0) {
      fallbacks.sort((a, b) => a.dot - b.dot);
      const t0 = performance.now();
      for (let i = 0; i < fallbacks.length; i++) {
        if (i > 0 && performance.now() - t0 >= FALLBACK_FRAME_BUDGET_MS) {
          deferred = true;
          break;
        }
        const item = fallbacks[i]!;
        sortSplatMesh(item.mesh, view);
        this._setDir(item.mesh, item.ux, item.uy, item.uz);
      }
      if (deferred) this._requestRepaint?.();
    }

    // 按「数据集档位 → 基础档位 → 视深由远到近（viewZ 升序）」回写 mesh.renderOrder，保证透明泼溅严格从后往前合成
    if (tileOrder.length > 1) {
      tileOrder.sort((a, b) => a.groupOrder - b.groupOrder || a.baseOrder - b.baseOrder || a.viewZ - b.viewZ);
      let rank = 0;
      let prevGroup = tileOrder[0]!.groupOrder;
      let prevBase = tileOrder[0]!.baseOrder;
      for (let i = 0; i < tileOrder.length; i++) {
        const item = tileOrder[i]!;
        if (item.groupOrder !== prevGroup || item.baseOrder !== prevBase) {
          prevGroup = item.groupOrder;
          prevBase = item.baseOrder;
          rank = 0;
        }
        item.mesh.renderOrder = item.baseOrder + rank;
        rank++;
      }
    } else if (tileOrder.length === 1) {
      tileOrder[0]!.mesh.renderOrder = tileOrder[0]!.baseOrder;
    }
    tileOrder.length = 0;

    this._lastView.copy(view);
    this._sorted = !hasHidden && !deferred;
  }
}
