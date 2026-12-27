/**
 * LOD 可见性与细化判定：`update()` 的入口、两套可见性递归、增量细化的深度推移。
 *
 * 从 `S3MTileset.ts` 搬出来（issue #27 的 P4 阶段），行为逐字未变。
 *
 * 这块是瓦片集的**唯一编排点**：它读节点表算距离与像素尺寸、决定谁该细化、把子瓦排进队列，
 * 再递归分配「这块地由谁显示」，最后才让宿主裁预算（make-before-break）。
 * 之所以能搬出来，是因为它自己只持有一个帧号，其余全是宿主的活引用。
 *
 * 三条容易改错的口径（搬的时候原样保留）：
 *   ① **像素尺寸用的是写死 45° 视场**（`tan(PI/8)`），不取渲染器实际 fov，末尾还有个 `*2`
 *      按直径量——少这个 `*2` 会让细化永远差一级（贴着看也停在最粗的根图集）。
 *   ② **没有包围球的瓦片也必须记 `lastSeen`**。算不出距离不等于可以不管：`lastSeen` 恒为
 *      undefined 会让它在淘汰候选里永远排最前，硬上限一触发就踢掉正在显示的那块。
 *   ③ **可见性图不是严格的树**。同一个子瓦可能被多个父瓦引用，递归必须有 `visited` 守卫，
 *      否则指数展开甚至成环（RangeError）。
 */
import { splatLodDecision } from '../core/SplatLod.js';
import { perf } from '../core/perf.js';
import type { PageLOD } from '../core/types.js';
import type { TileNode, TileVisibilityTest } from './types.js';

/**
 * 计算一块瓦片内全部 `pageLods` 的联合包围球（用于视锥剔除）。
 *
 * - 只有 0 或 1 个有效球时返回 `null`（调用方直接沿用 `node.sphere`，零额外开销）；
 * - 含 ≥ 2 个有效球（如四叉树 L18~L21 的 4 个象限）时迭代合并成一个完全包住所有
 *   子球的包围球，保证父瓦的剔除球满足「子包围球在父之内」的不变式。
 */
export function unionPageLodSpheres(
  pageLods?: readonly PageLOD[] | null
): { center: { x: number; y: number; z: number }; radius: number } | null {
  if (!pageLods || pageLods.length < 2) return null;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  let r = 0;
  let count = 0;
  for (let i = 0; i < pageLods.length; i++) {
    const s = pageLods[i]?.boundingSphere;
    if (
      !s ||
      !Number.isFinite(s.radius) ||
      s.radius <= 0 ||
      !Number.isFinite(s.center.x) ||
      !Number.isFinite(s.center.y) ||
      !Number.isFinite(s.center.z)
    ) {
      continue;
    }
    if (count === 0) {
      cx = s.center.x;
      cy = s.center.y;
      cz = s.center.z;
      r = s.radius;
      count = 1;
      continue;
    }
    count++;
    const dx = s.center.x - cx;
    const dy = s.center.y - cy;
    const dz = s.center.z - cz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d + s.radius <= r) continue;
    if (d + r <= s.radius) {
      cx = s.center.x;
      cy = s.center.y;
      cz = s.center.z;
      r = s.radius;
      continue;
    }
    const newR = (r + d + s.radius) * 0.5;
    const t = d > 0 ? (newR - r) / d : 0;
    cx += dx * t;
    cy += dy * t;
    cz += dz * t;
    r = newR;
  }
  return count >= 2 ? { center: { x: cx, y: cy, z: cz }, radius: r } : null;
}

/**
 * 叶子瓦片共用的空数组。
 *
 * 必须冻住：`getNodeChildUrls` 会把它**挂到节点上**（`node.childUrls = list`），
 * 之后任何一处 `node.childUrls.push(...)` 都会改到这份全局共享的数组，
 * 于是「所有叶子瓦片」一起多出一批子瓦 URL —— 而且再也删不掉。
 */
const EMPTY_CHILD_URLS: readonly string[] = Object.freeze([]) as unknown as readonly string[];

/**
 * 数据集绘制顺序的步长。
 *
 * 瓦片级 order 是 `100 + depth`（depth 会到 10~20，见下面的 `targetOrder`），
 * 如果两个数据集只差 1，细化后的瓦片就会插到另一个数据集前面。所以把数据集序号
 * 放大一个量级再相加：既保证「数据集之间永远按 renderOrder 排」，又不动瓦片级
 * 的相对顺序。默认 0 → 乘积为 0，计算式与改动前逐字一致。
 */
export const DATASET_ORDER_STRIDE = 1000;

/** 归一数据集绘制顺序：只接受有限数值，其余（含 NaN / Infinity）归 0 = 现状 */
export function normalizeRenderOrder(order: unknown): number {
  return typeof order === 'number' && Number.isFinite(order) ? order : 0;
}

/**
 * 稳定获取瓦片的子瓦片 URL 列表。
 *
 * 若节点未显式挂载 childUrls（如单测构造的 mock 节点），则按 `node.childUrls ?? (node.childUrl ? [node.childUrl] : [])`
 * 的原有口径归一化后就地缓存到 node.childUrls 上，避免每帧每个节点判定时重复构造短命数组（Issue #31）。
 */
export function getNodeChildUrls(node: TileNode): readonly string[] {
  if (node.childUrls !== undefined) return node.childUrls;
  const list = node.childUrl ? [node.childUrl] : (EMPTY_CHILD_URLS as string[]);
  node.childUrls = list;
  return list;
}

const _warnedRangeModes = new Set<number>();

/**
 * 统一计算 S3M `rangeMode` 的 LOD 度量值（零分配纯函数，供 `TileVisibility` 与 `S3MTileset` 远端回收共用）。
 *
 * - `0`（Distance_From_EyePoint）：直接返回相机距离（越小越精细）；
 * - `1`（Pixel_Size_On_Screen）：投影像素直径 `screenFactor * (radius / dist)`；
 * - `2`（GeometricError，S3M 3.0 / 3D Tiles）：屏幕空间误差 SSE `screenFactor * 0.5 * (geoErr / dist)`；
 * - 未知枚举值：一次性告警并回退按 `1` 处理，杜绝静默算错。
 */
export function computeLodMetric(
  rangeMode: number | undefined,
  radius: number,
  rawRefineRange: number,
  dist: number,
  screenFactor: number
): number {
  switch (rangeMode) {
    case 0:
      return dist;
    case 2:
      return screenFactor * 0.5 * (rawRefineRange / dist);
    case 1:
    case undefined:
      return screenFactor * (radius / dist);
    default:
      if (!_warnedRangeModes.has(rangeMode)) {
        _warnedRangeModes.add(rangeMode);
        console.warn(`[s3m] 未知的 rangeMode=${rangeMode}，回退按像素尺寸（rangeMode=1）计算 LOD`);
      }
      return screenFactor * (radius / dist);
  }
}

/** 统一计算 S3M `rangeMode` 对应的 LOD 阈值（与 `computeLodMetric` 同源，杜绝细化与回收漂移） */
export function computeLodThreshold(rangeMode: number | undefined, rangeValue: number, scale: number): number {
  switch (rangeMode) {
    case 2:
      // GeometricError 模式下标准 SSE 阈值为 16~18px（默认 lodRangeScale=3.0 → 6*3=18px）
      return 6 * scale;
    case 0:
    case 1:
    case undefined:
    default:
      return rangeValue * scale;
  }
}

/**
 * 统一判定非根子瓦是否已超出远端回收阈值（供 `S3MTileset._reclaimFarSubtiles` 复用，
 * 保证与 `TileVisibility.update` 的 `rangeMode` 0/1/2 口径严格对称）。
 */
export function isLodTooFar(
  node: Pick<TileNode, 'rangeMode' | 'rangeValue' | 'childRangeValue' | 'sphere'>,
  dist: number,
  screenFactor: number,
  scale: number,
  reclaimSlack: number
): boolean {
  if (!node.sphere) return false;
  const rawRefineRange =
    typeof node.childRangeValue === 'number' && node.childRangeValue > 0
      ? node.childRangeValue
      : node.rangeValue;
  const metric = computeLodMetric(node.rangeMode, node.sphere.radius, rawRefineRange, dist, screenFactor);
  const threshold = computeLodThreshold(node.rangeMode, node.rangeValue, scale);
  switch (node.rangeMode) {
    case 0:
      return metric > threshold / reclaimSlack;
    case 2:
      return rawRefineRange > 0 && metric <= threshold * reclaimSlack;
    case 1:
    case undefined:
    default:
      return metric <= threshold * reclaimSlack;
  }
}

/** `TileVisibility` 需要的宿主状态 */
export interface TileVisibilityHost {
  /** 已落地的瓦片 */
  readonly nodes: Map<string, TileNode>;
  /** 判定过永久失败的瓦片（不再入队、不再等） */
  readonly failed: Set<string>;
  /** 在途瓦片 */
  readonly pending: Set<string>;
  /** 配置里的入口瓦片 */
  readonly rootUrls: readonly string[];
  /** 子瓦 URL → 父瓦 URL */
  readonly parentOf: Map<string, string>;
  /** 当前由谁负责显示（binary 模式下写；incremental 模式下由递归维护） */
  readonly primaryNodes: Set<string>;
  /** 增量细化模式下兜底填充的父级瓦片 */
  readonly fallbackNodes: Set<string>;
  /** fallback 兜底瓦片的材质深度偏移系数 */
  readonly fallbackOffset: { factor: number; units: number };
  /** LOD 切换范围缩放系数（> 1 更倾向保留粗模） */
  lodRangeScale(): number;
  /** LOD 过渡策略 */
  lodTransition(): 'binary' | 'incremental';
  /** 数据集之间的绘制顺序基值（默认 0 = 现状），见 `DATASET_ORDER_STRIDE` */
  renderOrder(): number;
  /** 进一帧，返回新的帧号（对应原来的 `this._frame++`） */
  beginFrame(): number;
  /** 当前帧号 */
  frame(): number;
  /** 把子瓦排进加载队列（带上父瓦 URL，供淘汰后补洞） */
  /**
   * 入队一个瓦片（可选传入屏幕空间误差优先级分数，越大越优先出队）。
   * **必须返回是否真的新进了队列**：已在队列里时会刷新其最新优先级并返回 false。
   */
  enqueue(url: string | null, parentUrl?: string, priority?: number): boolean;
  /** 显示职责已分配完毕，此刻才允许裁预算 */
  trimBudget(): boolean;
}

/** `update()` 的可选行为开关 */
export interface TileVisibilityOptions {
  /**
   * 用 `isVisible` 限制「要不要为视野外瓦片请求子瓦片」。默认等于 `isVisible` 是否传入，
   * 保持旧口径（传了回调就参与细化判定）。对应公开的 `cullRefine`。
   */
  refineCull?: boolean;
  /**
   * 用 `isVisible` 决定 `group.visible`。默认 `false`——不传时行为与改动前逐字一致。
   *
   * 为什么必须独立于 `refineCull`：`cullRefine` 省的是下载与解码，画不画是另一回事。
   * three 自己的视锥是错的（`projectionMatrix` 被换成完整 MVP、`matrixWorldInverse`
   * 只是相机平移的逆，两者相乘把视锥整体平移了「相机到锚点」的距离，见 #36），
   * 所以瓦片的绘制可见性必须由这里按宿主 MVP 判定。
   */
  visibleCull?: boolean;
  /**
   * 冻结「为新瓦片入队」。默认 `false`——不传时行为与改动前逐字一致。
   *
   * 宿主手势进行中（拖拽 / 缩放 / 旋转）时打开：本帧照常算 `needRefine`、照常
   * 决定可见性，只是**不把新的子瓦排进加载队列**。松手后的下一帧自动补上，
   * 不需要任何额外通知。
   *
   * 为什么值得单列一个开关：拖拽时视野每帧都变，触发的请求最多，而这些请求的
   * 解析、建几何、传纹理全在主线程上，正好和宿主的拖拽渲染抢同一个线程 ——
   * 越拖越卡是必然的。冻结之后拖拽只剩渲染，松手再细化，观感差别很明显。
   *
   * 代价：松手后需要等一个 LOD 周期才补到当前精度。属于取舍，不是 bug，
   * 所以默认关闭（AGENTS.md 不变式①）。
   */
  pauseRefine?: boolean;
  /**
   * 单帧最多新建多少个请求。默认 `Infinity`（不限制，旧行为）。
   *
   * 治的是「一停就狂加载」：镜头停住的瞬间 `needRefine` 会同时为几十上百块瓦片成立，
   * 一帧之内全排进队列，接下来几秒主线程全是解析 / 建几何 / 传纹理 —— 体感就是
   * 「刚停下来反而更卡」。按帧限量之后峰值被摊平，代价是补细节慢一点。
   */
  /**
   * 可选：画面中心权重回调（返回 `(0, 1]`，屏幕正中 = 1，越靠近边缘/角落越小）。
   * 倾斜俯视视角下，底部前景边缘瓦片虽然离相机更近，但用户视线集中在画面中心，
   * 乘上该权重可让瓦片从画面中央向外圈辐射加载，而不是从底边和边角开始。
   */
  screenCenterWeight?: (
    center: { x: number; y: number; z: number },
    node?: TileNode,
    radius?: number
  ) => number;
  /**
   * 可选：中心凹预取阈值（0..1，默认关闭）。
   * 仅当交互期希望「屏幕中心持续细化、边缘静默省 CPU」时传入：
   * 若某瓦片的 `screenCenterWeight < foveatedCenterMinWeight`，跳过本次子瓦片入队
   * （不影响已落地瓦片可见性与淘汰）。`<= 0` 或非有限数等价于关闭。
   */
  foveatedCenterMinWeight?: number;
  maxEnqueuePerFrame?: number;
}

/** 写死 45° 视场对应的 1 / tan(π/8) 常量（避免每帧每瓦片重复算 Math.tan） */
const INV_TAN_PI_OVER_8 = 1 / Math.tan(Math.PI / 8);

export class TileVisibility {
  /** 内部 Set/Map 容器复用，避免每帧 update 产生大量短命对象引起 GC 抖动（Issue #31） */
  private readonly _visited = new Set<string>();
  /** 本帧视锥判定缓存：仅当 refineCull 与 visibleCull 同时开启时复用，避免单开时产生额外 Map 哈希 */
  private readonly _visCache = new Map<string, boolean>();
  private _useVisCache = false;
  /**
   * 本次 update 里「只因为祖先分支被收起 / 被视锥裁掉」而隐藏的瓦片。
   *
   * 可见性图是 DAG：同一个子瓦可能既挂在被裁掉的父瓦下，也挂在可见父瓦下。
   * 前者先访问时会把子瓦标记成 visited 并隐藏；后者再访问时被 `visited` 挡掉，
   * 于是这块瓦**永远画不出来**（表现为转到某个角度时一片空洞，且不会自愈）。
   * 记下这一类，让可见分支可以重新判一次。
   */
  private readonly _culledOnly = new Set<string>();
  private readonly _roots = new Set<string>();
  private readonly _nextPrimary = new Set<string>();
  private readonly _nextFallback = new Set<string>();
  private readonly _nodeDepths = new Map<string, number>();
  /** 记录上一帧各 fallback 节点的深度，深度不变且保持 fallback 时无需重复遍历 */
  private readonly _lastFallbackDepths = new Map<string, number>();
  /** 当前正处于 Bayer 互补退场中的父瓦片（上一帧集合，用来精确还原 uTileFade = 1） */
  private readonly _crossFadeNodes = new Set<string>();
  /** 本帧被正在淡入的子瓦替代、需保持可见并互补退场的父瓦片（url → 子瓦最小进度） */
  private readonly _nextCrossFade = new Map<string, number>();

  constructor(private readonly host: TileVisibilityHost) {}

  /** 本帧的视锥判定回调（由 `update` 注入，只在本次 update 内有效） */
  private _visibleTest?: TileVisibilityTest;
  /** 本次 update 是否按视锥决定绘制 */
  private _visibleCull = false;

  /** 节点是否被视锥剔除；优先用多 pageLod 的联合球 `cullSphere`，没有包围球时一律保留 */
  private _culled(node: TileNode): boolean {
    const test = this._visibleTest;
    const sphere = node.cullSphere ?? node.sphere;
    if (!this._visibleCull || !test || !sphere) return false;
    if (this._useVisCache) {
      const cached = this._visCache.get(node.url);
      if (cached !== undefined) return !cached;
    }
    return !test(sphere.center, sphere.radius, node);
  }

  /**
   * @param camEnu 相机在该数据集局部 ENU 坐标系中的位置（米）
   * @param fovRad 垂直视场角（弧度）
   * @param screenHeight 视口像素高度
   * @returns 瓦片加载队列或可见性是否发生变化
   */
  update(
    camEnu: [number, number, number],
    fovRad: number,
    screenHeight: number,
    isVisible?: TileVisibilityTest,
    options?: TileVisibilityOptions
  ): boolean {
    const curFrame = this.host.beginFrame();
    this._visibleTest = isVisible;
    this._visibleCull = options?.visibleCull === true;
    // 旧口径：传了回调就参与细化判定；显式给了 refineCull 才以它为准
    const refineCull = options?.refineCull ?? isVisible !== undefined;
    this._useVisCache = refineCull && this._visibleCull && isVisible !== undefined;
    if (this._useVisCache) this._visCache.clear();
    let hasChanges = false;
    const debugLod = Boolean((globalThis as { __S3M_LOD_DEBUG?: boolean }).__S3M_LOD_DEBUG);
    // 手势期间冻结新请求：只挡入队，不动 needRefine / 可见性 / 淘汰
    const pauseRefine = options?.pauseRefine === true;
    // 单帧入队上限：给「镜头停住时几十块瓦片同时达标」封顶
    const enqueueCap = options?.maxEnqueuePerFrame;
    const maxEnqueue = typeof enqueueCap === 'number' && Number.isFinite(enqueueCap) ? Math.max(0, enqueueCap) : Infinity;
    const centerWeightFn = options?.screenCenterWeight;
    const rawFoveated = options?.foveatedCenterMinWeight;
    const foveatedMinWeight =
      typeof rawFoveated === 'number' && Number.isFinite(rawFoveated) && rawFoveated > 0
        ? rawFoveated
        : 0;
    let enqueuedThisFrame = 0;

    // 提纯循环不变量
    const rawScale = this.host.lodRangeScale();
    const scale = rawScale > 0 ? rawScale : 1.0;
    const screenFactor = screenHeight * INV_TAN_PI_OVER_8;
    const camX = camEnu[0];
    const camY = camEnu[1];
    const camZ = camEnu[2];
    void fovRad;

    for (const node of this.host.nodes.values()) {
      if (!node.sphere) {
        // 没有包围球（S3M 1.x 叶子瓦片：XML 是 `<PageLods><Geode>`，没有 PagedLOD）时
        // 算不出距离，但**仍要记「最近用过」**：`lastSeen` 恒为 undefined 会让它在
        // `_pickVictim` 里永远排最前（`?? -1`），硬上限一触发 `allowUncovered`，
        // 第一块被踢掉的就是正在显示的那块 —— 画面立刻一个洞，下一帧又加载回来。
        node.lastSeen = curFrame;
        node.needRefine = false;
        continue;
      }

      const c = node.sphere.center;
      const dx = c.x - camX;
      const dy = c.y - camY;
      const dz = c.z - camZ;
      // ⚠️ 不能写 `|| 1e-6`：相机坐标混进 NaN 时 sqrt 也是 NaN，NaN 是 falsy，
      // 会被兜成 1e-6 —— 每个瓦片都「近在眼前」，一帧内全部排队细化。
      // NaN 说明算不出距离，按「极远」处理更安全（宁可少细化）。
      const rawDist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const dist = Number.isFinite(rawDist) && rawDist > 0 ? rawDist : Number.MAX_VALUE;
      node.distance = dist;

      const byDistance = node.rangeMode === 0;
      const rawRefineRange =
        typeof node.childRangeValue === 'number' && node.childRangeValue > 0
          ? node.childRangeValue
          : node.rangeValue;
      const metric = computeLodMetric(node.rangeMode, node.sphere.radius, rawRefineRange, dist, screenFactor);

      // 在有效范围内（留一倍余量）的算「正在用」，淘汰时按这个帧号排优先级
      const threshold = computeLodThreshold(node.rangeMode, node.rangeValue, scale);
      const refineThreshold = computeLodThreshold(node.rangeMode, rawRefineRange, scale);
      const inRange = byDistance ? dist < threshold * 2 : metric > threshold * 0.5;
      if (inRange) node.lastSeen = curFrame;

      const childUrls = getNodeChildUrls(node);
      // 加入 8% 迟滞区间（Hysteresis Band），防止相机在 LOD 临界距离处发生父子瓦片逐帧来回横跳闪烁
      const hFactor = node.needRefine ? (byDistance ? 1.08 : 0.92) : 1.0;

      const splat =
        node.splatSigma && node.sphere
          ? splatLodDecision({
              splats: node.splatCount ?? node.stats?.vertices ?? 0,
              radius: node.sphere.radius,
              distance: dist,
              sigma: node.splatSigma,
              screenHeight,
              hasChild: childUrls.length > 0,
            })
          : null;

      let needRefine = splat
        ? splat.needRefine
        : childUrls.length > 0 &&
          (byDistance ? metric < refineThreshold * hFactor : metric > refineThreshold * hFactor);
      const cullSphere = node.cullSphere ?? node.sphere;
      if (needRefine && refineCull && isVisible && cullSphere) {
        const vis = isVisible(cullSphere.center, cullSphere.radius, node);
        if (this._useVisCache) this._visCache.set(node.url, vis);
        if (!vis) needRefine = false;
      }
      node.needRefine = needRefine;

      if (debugLod) {
        const dbgSeen = ((globalThis as { __S3M_LOD_SEEN?: Set<string> }).__S3M_LOD_SEEN ??= new Set<string>());
        if (!dbgSeen.has(node.url) && dbgSeen.size < 260) {
          dbgSeen.add(node.url);
          // eslint-disable-next-line no-console
          console.log('[LOD]', JSON.stringify({
            url: node.url.split('/').pop(), mode: node.rangeMode, rangeValue: node.rangeValue,
            radius: node.sphere.radius, dist: +dist.toFixed(1), metric: +metric.toFixed(1),
            threshold: +threshold.toFixed(1), needRefine, childUrls: childUrls.map((u) => u.split('/').pop()),
            parent: node.parentUrl ? node.parentUrl.split('/').pop() : null,
          }));
        }
      }

      if (needRefine && !pauseRefine) {
        const centerWeight =
          centerWeightFn && cullSphere
            ? centerWeightFn(cullSphere.center, node, cullSphere.radius)
            : 1;
        // 中心凹预取过滤：交互期跳过屏幕边缘瓦片的子瓦入队，把网络/Worker/主线程留给画面正中央目标
        if (foveatedMinWeight > 0 && centerWeight < foveatedMinWeight) {
          perf.noteFoveatedSkip(1);
          continue;
        }
        // 屏幕空间误差比值作为加载优先级：当前正在屏幕上显示的父瓦片严格优先于
        // 尚未上屏的深层隐身节点（避免深层子瓦抢占队列饿死可见父瓦的兄弟，导致画面长期停在粗模）；
        // 同级内离相机越近、投影误差超出阈值越多的瓦片越优先出队。
        const basePriority = splat
          ? (node.sphere.radius > 0 ? (screenFactor * node.sphere.radius) / Math.max(dist, 1e-3) : 1)
          : byDistance
            ? refineThreshold / Math.max(metric, 1e-3)
            : metric / Math.max(refineThreshold, 1e-3);
        const priority = (node.group.visible ? 1e4 : 0) + basePriority * centerWeight;
        for (let i = 0; i < childUrls.length; i++) {
          // 单帧配额用完就收手：剩下的留到下一帧，别一次把队列灌满
          if (enqueuedThisFrame >= maxEnqueue) break;
          const childUrl = childUrls[i]!;
          if (!this.host.failed.has(childUrl) && !this.host.nodes.has(childUrl) && !this.host.pending.has(childUrl)) {
            // 只有**真的**进队列才算一次配额、才算状态变化（已在队列中时仅刷新最新优先级并返回 false）
            if (this.host.enqueue(childUrl, node.url, priority)) {
              hasChanges = true;
              enqueuedThisFrame++;
            }
          }
        }
      }
    }

    // 树状递归更新所有瓦片的可见性（确保每个位置只渲染一层最适合的 LOD，避免父子瓦片重叠 Z-fighting）
    this._visited.clear();
    this._culledOnly.clear();
    // 根集合 = 配置里的入口瓦片 + 所有「父瓦已不在档」的瓦片。
    // 后者必须有：淘汰掉一块中间层瓦片后，它下面的子孙会瞬间变成"无父"状态，
    // 如果只按 rootUrls 走，它们全部不可达，会被下面那条防御规则一起隐藏 ——
    // 症状就是「进去先渲染出来，然后整片消失，偶尔闪一下」。
    this._roots.clear();
    for (let i = 0; i < this.host.rootUrls.length; i++) {
      this._roots.add(this.host.rootUrls[i]!);
    }
    for (const [url, node] of this.host.nodes) {
      const p = node.parentUrl ?? this.host.parentOf.get(url);
      if (!p || !this.host.nodes.has(p)) this._roots.add(url);
    }

    if (this.host.lodTransition() === 'incremental') {
      if (this.updateIncremental(this._roots, this._visited)) {
        hasChanges = true;
      }
    } else {
      this._nextCrossFade.clear();
      for (const rootUrl of this._roots) {
        if (this.updateVisibility(rootUrl, true, this._visited)) {
          hasChanges = true;
        }
      }
      this.host.primaryNodes.clear();
      // 数据集级顺序：binary 模式没有 fallback 深度推移，整组共用一个基值。
      // 基值为 0 时写的就是原本的 0，与改动前逐字一致。
      const baseOrder = normalizeRenderOrder(this.host.renderOrder()) * DATASET_ORDER_STRIDE;
      for (const [url, node] of this.host.nodes) {
        if (!node.group.visible) continue;
        if (!this._nextCrossFade.has(url)) this.host.primaryNodes.add(url);
        if (node.group.renderOrder !== baseOrder) {
          node.group.renderOrder = baseOrder;
          hasChanges = true;
        }
      }
      this.host.fallbackNodes.clear();
      for (const u of this._nextCrossFade.keys()) this.host.fallbackNodes.add(u);
    }

    // 防御：若有任何未被 root 树访问到的游离瓦片，全部隐藏
    for (const [url, node] of this.host.nodes) {
      if (!this._visited.has(url)) {
        if (node.group.visible) {
          node.group.visible = false;
          hasChanges = true;
        }
        this._restoreCrossFade(url, node);
        this._crossFadeNodes.delete(url);
        // 不能先查 `fallbackNodes` 再还原：`updateIncremental` 末尾已经把那张表
        // **整批换成这一帧的结果**，上一帧是 fallback、这一帧游离（容器不再被遍历）
        // 的瓦片在表里根本查不到 —— polygonOffset 就永久留在材质上（所有面一起
        // 往深/浅偏，Z-fighting 反过来），等它重新变 primary 时也没人清。
        // `restorePolygonOffset` 自身幂等（没有 `_fallbackOffsetKey` 就直接返回）。
        if (this.host.lodTransition() === 'incremental' && this.restorePolygonOffset(node)) hasChanges = true;
        // 隐藏了还留在「主显示集合」里，预算淘汰会把它当成不可踢的（占着名额）
        this.host.primaryNodes.delete(url);
      }
    }

    // 游离节点还原完毕后再同步本帧的 _crossFadeNodes，避免游离的退场父瓦漏还原负值 uTileFade
    this._crossFadeNodes.clear();
    for (const u of this._nextCrossFade.keys()) this._crossFadeNodes.add(u);

    // 显示职责已经分配完毕，现在才裁预算（make-before-break）：
    // 此时「谁在负责显示这块地」是确定的，只踢没人依赖的那块，不会开出洞来
    if (this.host.trimBudget()) hasChanges = true;

    // 兜底：绝不允许空场。
    // 可见性递归是按「先访问先决定」处理的，而 LOD 图不一定是严格的树 —— 同一个子瓦可能
    // 被多个父瓦引用（不同层级指向同一份数据），它可能先在某条"隐藏分支"里被访问掉，
    // 之后就再也拿不到显示机会，最终出现「一块都不显示」的整片消失。
    // 这里做最后一次校正：凡是位置没有被任何可见子瓦接手的瓦片，一律自己显示。
    let anyVisible = false;
    for (const node of this.host.nodes.values()) {
      if (node.group.visible) {
        anyVisible = true;
        break;
      }
    }
    // 视锥剔除生效时允许空场：镜头转开就是要什么都不画，此时点亮会被上面的剔除抵消。
    if (!anyVisible && this.host.nodes.size > 0 && !this._visibleCull) {
      // 必须**从最深的开始**点亮。Map 的插入序通常是「父在前、子在后」：按那个顺序
      // 走，父刚被点亮、子还看不见 → 子的 covered 判定为假 → 子也点亮，最后所有
      // LOD 层级同时可见（严重 Z-fighting、整片块状闪烁）。深→浅时先点亮叶子，
      // 父级走到时看到「已有可见子瓦接管」就停手，每个位置只留一层。
      const pending: TileNode[] = [];
      for (const node of this.host.nodes.values()) if (!node.group.visible) pending.push(node);
      // 深度用父链现算并缓存（`_nodeDepths` 只有 incremental 那条路才填）
      const depthCache = new Map<string, number>();
      const depthOf = (n: TileNode): number => {
        const hit = depthCache.get(n.url);
        if (hit !== undefined) return hit;
        let d = 0;
        let cur: TileNode | undefined = n;
        const seen = new Set<string>();
        while (cur && d < 64 && !seen.has(cur.url)) {
          seen.add(cur.url);
          const p = cur.parentUrl ?? this.host.parentOf.get(cur.url);
          if (!p) break;
          const pn = this.host.nodes.get(p);
          if (!pn) break;
          cur = pn;
          d++;
        }
        depthCache.set(n.url, d);
        return d;
      };
      pending.sort((a, b) => depthOf(b) - depthOf(a));
      for (const node of pending) {
        if (node.group.visible) continue;
        const childUrls = getNodeChildUrls(node);
        let covered = false;
        for (let i = 0; i < childUrls.length; i++) {
          const c = this.host.nodes.get(childUrls[i]!);
          if (c && c !== node && c.committed !== false && c.group.visible) {
            covered = true;
            break;
          }
        }
        if (!covered) {
          // 祖先已经在画这块地（DAG 里子瓦先被点亮过）→ 不用自己再画一遍
          let pUrl = node.parentUrl ?? this.host.parentOf.get(node.url);
          for (let guard = 0; pUrl && guard < 64; guard++) {
            const pn = this.host.nodes.get(pUrl);
            if (!pn) break;
            if (pn.group.visible) {
              covered = true;
              break;
            }
            pUrl = pn.parentUrl ?? this.host.parentOf.get(pn.url);
          }
        }
        if (!covered && !node.group.visible) {
          node.group.visible = true;
          this.host.primaryNodes.add(node.url);
          hasChanges = true;
        }
      }
    }

    // 视锥回调只在本次 update 内有效：`updateVisibility` / `updateIncremental` 是公开方法，
    // 被单独调用时不该沿用上一帧的判定
    this._visibleTest = undefined;
    this._visibleCull = false;

    return hasChanges;
  }

  updateVisibility(url: string, parentInBranch: boolean, visited: Set<string> = this._visited): boolean {
    const node = this.host.nodes.get(url);
    if (!node) return false;
    // 必须挡住重复访问：可见性图不是严格的树 —— 同一个子瓦可能被多个父瓦引用（不同 LOD 源
    // 指向同一份数据）、淘汰后重挂父级也可能临时造出交叉引用。没有这道守卫，
    // 递归会指数级展开甚至成环，直接 RangeError: Maximum call stack size exceeded。
    if (visited.has(url)) {
      // 例外：上一次是因「祖先分支收起 / 视锥裁剪」被隐藏的，这次是被可见父瓦访问到
      // （DAG 里的共享子瓦）。这不是真正的可见性结论，卸掉标记再算一次。
      if (!parentInBranch || !this._culledOnly.has(url)) return false;
      this._culledOnly.delete(url);
    }
    visited.add(url);

    let changed = false;
    const childUrls = getNodeChildUrls(node);

    // 分支被父级收起或包围球整块在视锥外：整棵子树一起隐藏
    if (!parentInBranch || this._culled(node)) {
      if (node.group.visible) {
        node.group.visible = false;
        changed = true;
      }
      this._restoreCrossFade(url, node);
      // 记成「非结论性隐藏」：别的可见父瓦还可以来接管它
      this._culledOnly.add(url);
      for (let i = 0; i < childUrls.length; i++) {
        if (this.updateVisibility(childUrls[i]!, false, visited)) changed = true;
      }
      return changed;
    }

    // 细化前提：需要细化、至少有一个子瓦片已进场景、且没有还在下载途中的子瓦片
    let shouldRefine = false;
    if (node.needRefine && childUrls.length > 0) {
      let hasReady = false;
      let allResolved = true;
      for (let i = 0; i < childUrls.length; i++) {
        const cUrl = childUrls[i]!;
        if (this._displayable(cUrl)) {
          hasReady = true;
        } else if (!this.host.failed.has(cUrl)) {
          allResolved = false;
          break;
        }
      }
      shouldRefine = hasReady && allResolved;
    }

    // 子瓦正在 Bayer 抖动淡入时，父瓦保持可见并写入互补掩码 -(1 + childFade)，
    // 同一像素同一帧父子严格二选一，消除「父瓦立刻隐藏、子瓦从 0 起步」的露白闪烁。
    const childFade = shouldRefine ? this._childFadeProgress(node) : null;
    if (childFade !== null) {
      if (!node.group.visible) node.group.visible = true;
      this._setNodeFade(node, -(1 + childFade));
      this._nextCrossFade.set(url, childFade);
      changed = true;
    } else {
      const wantSelfVisible = !shouldRefine;
      if (node.group.visible !== wantSelfVisible) {
        node.group.visible = wantSelfVisible;
        changed = true;
      }
      this._restoreCrossFade(url, node);
    }
    for (let i = 0; i < childUrls.length; i++) {
      if (this.updateVisibility(childUrls[i]!, shouldRefine, visited)) changed = true;
    }

    return changed;
  }

  /** 若任意已就绪子瓦正在淡入（0 <= uTileFade < 0.999），返回其最小进度；否则返回 null */
  private _childFadeProgress(node: TileNode): number | null {
    const childUrls = getNodeChildUrls(node);
    let minFade = 1;
    let found = false;
    for (let i = 0; i < childUrls.length; i++) {
      const cUrl = childUrls[i]!;
      const child = this.host.nodes.get(cUrl);
      if (!child || child.committed === false) continue;
      const g = child.group;
      if (!g) continue;
      // O(1) 快路径：TileRegistry 维护了本瓦片正在淡入的网格计数，稳态为 0 时直接跳过整块瓦片，
      // 即使瓦片网格下挂载了棱线/外扩子对象也不触发任何 traverse 或闭包分配。
      const fadingCount = (g.userData as { _fadingMeshes?: number } | undefined)?._fadingMeshes;
      if (fadingCount === 0) continue;
      // 快速路径：绝大多数瓦片的 group.children 是扁平的 Mesh/Points（或仅挂了装饰性棱线/外扩子对象）
      const children = g.children;
      if (children) {
        let flat = true;
        for (let j = 0; j < children.length; j++) {
          const obj = children[j] as {
            isMesh?: boolean;
            isPoints?: boolean;
            isLine?: boolean;
            material?: any;
            children?: Array<{
              userData?: {
                isThickEdge?: boolean;
                isEdgeHull?: boolean;
                isSelectionEdge?: boolean;
              };
            }>;
          };
          if (obj.children && obj.children.length > 0) {
            let onlyDecor = true;
            for (let c = 0; c < obj.children.length; c++) {
              const cud = obj.children[c]?.userData;
              if (!cud || (!cud.isThickEdge && !cud.isEdgeHull && !cud.isSelectionEdge)) {
                onlyDecor = false;
                break;
              }
            }
            if (!onlyDecor) {
              flat = false;
              break;
            }
          }
          if (!(obj.isMesh || obj.isPoints || obj.isLine) || !obj.material) continue;
          const m = obj.material;
          if (Array.isArray(m)) {
            for (let k = 0; k < m.length; k++) {
              const f = m[k]?.userData?.uTileFade?.value;
              if (typeof f === 'number' && f >= 0 && f < 0.999) {
                if (f < minFade) minFade = f;
                found = true;
              }
            }
          } else {
            const f = m.userData?.uTileFade?.value;
            if (typeof f === 'number' && f >= 0 && f < 0.999) {
              if (f < minFade) minFade = f;
              found = true;
            }
          }
        }
        if (flat) continue;
      }
      if (typeof g.traverse !== 'function') continue;
      this._forEachNodeMaterial(child, (mat) => {
        const f = mat.userData?.uTileFade?.value;
        if (typeof f === 'number' && f >= 0 && f < 0.999) {
          if (f < minFade) minFade = f;
          found = true;
        }
      });
    }
    return found ? minFade : null;
  }

  /** 写入整块瓦片全部样式材质的 uTileFade */
  private _setNodeFade(node: TileNode, val: number): void {
    if (!node.group || typeof node.group.traverse !== 'function') return;
    this._forEachNodeMaterial(node, (mat) => {
      if (mat.userData?.uTileFade) mat.userData.uTileFade.value = val;
    });
  }

  /** 结束互补退场：把之前写成负值的 uTileFade 还原为 1，避免之后拉远切回父瓦时残留在退场态 */
  private _restoreCrossFade(url: string, node: TileNode): void {
    if (!this._crossFadeNodes.has(url)) return;
    this._setNodeFade(node, 1);
  }

  private _forEachNodeMaterial(node: TileNode, fn: (mat: any) => void): void {
    node.group.traverse((obj) => {
      const target = obj as { isMesh?: boolean; isPoints?: boolean; isLine?: boolean; material?: any };
      if (!(target.isMesh || target.isPoints || target.isLine) || !target.material) return;
      const mat = target.material;
      if (Array.isArray(mat)) {
        for (let i = 0; i < mat.length; i++) if (mat[i]) fn(mat[i]);
      } else {
        fn(mat);
      }
    });
  }

  applyFallbackPolygonOffset(node: TileNode, depth: number): boolean {
    const factor = this.host.fallbackOffset.factor;
    const units = Math.max(2, (10 - Math.min(depth, 8)) * this.host.fallbackOffset.units);
    const targetKey = `${factor}:${units}`;
    let changed = false;

    this._forEachNodeMaterial(node, (mat) => {
      if (!mat.userData) mat.userData = {};
      if (!mat.userData._basePolygonOffset) {
        mat.userData._basePolygonOffset = {
          polygonOffset: mat.polygonOffset === true,
          factor: mat.polygonOffsetFactor ?? 0,
          units: mat.polygonOffsetUnits ?? 0,
        };
      }
      if (mat.userData._fallbackOffsetKey === targetKey) return;
      const base = mat.userData._basePolygonOffset;
      const targetFactor = base.factor + factor;
      const targetUnits = base.units + units;
      if (mat.polygonOffset !== true || mat.polygonOffsetFactor !== targetFactor || mat.polygonOffsetUnits !== targetUnits) {
        mat.polygonOffset = true;
        mat.polygonOffsetFactor = targetFactor;
        mat.polygonOffsetUnits = targetUnits;
        changed = true;
      }
      mat.userData._fallbackOffsetKey = targetKey;
    });
    return changed;
  }

  restorePolygonOffset(node: TileNode): boolean {
    let changed = false;
    this._forEachNodeMaterial(node, (mat) => {
      const base = mat.userData?._basePolygonOffset;
      if (!base || mat.userData._fallbackOffsetKey === undefined) return;
      if (mat.polygonOffset !== base.polygonOffset || mat.polygonOffsetFactor !== base.factor || mat.polygonOffsetUnits !== base.units) {
        mat.polygonOffset = base.polygonOffset;
        mat.polygonOffsetFactor = base.factor;
        mat.polygonOffsetUnits = base.units;
        changed = true;
      }
      delete mat.userData._fallbackOffsetKey;
    });
    return changed;
  }

  /**
   * 只有「已经进场景」的节点才能接替父瓦片显示。
   *
   * 交互 / 相机运动期间新瓦片会先排队（`S3MTileset.setCommitGate`）：它已经在
   * `nodes` 里（调度器不该重复请求），但 group 还没 add 进场景。如果把它当成
   * 就绪，父瓦片会被隐藏、子瓦片又画不出来 —— 画面出现「先消失再出现」的空洞。
   */
  private _displayable(url: string): boolean {
    const n = this.host.nodes.get(url);
    return !!n && n.committed !== false;
  }

  updateIncremental(roots: Iterable<string> = this._roots, visited: Set<string> = this._visited): boolean {
    this._nextPrimary.clear();
    this._nextFallback.clear();
    this._nextCrossFade.clear();
    this._nodeDepths.clear();
    this._culledOnly.clear();

    const traverse = (url: string, depth: number, parentCulled = false) => {
      if (visited.has(url)) {
        if (parentCulled || !this._culledOnly.has(url)) return;
        this._culledOnly.delete(url);
      }
      visited.add(url);
      this._nodeDepths.set(url, depth);

      const node = this.host.nodes.get(url);
      if (!node) return;

      const childUrls = getNodeChildUrls(node);

      // 视锥外：不进 primary/fallback，记成非结论性裁剪，允许另一条可见父分支重新接管共享子瓦
      if (parentCulled || this._culled(node)) {
        this._culledOnly.add(url);
        for (let i = 0; i < childUrls.length; i++) traverse(childUrls[i]!, depth + 1, true);
        return;
      }

      if (!node.needRefine || childUrls.length === 0) {
        this._nextPrimary.add(url);
        return;
      }

      // 避免 filter 产生临时数组与闭包
      let hasReady = false;
      let hasMissing = false;
      for (let i = 0; i < childUrls.length; i++) {
        const cUrl = childUrls[i]!;
        if (this._displayable(cUrl)) {
          hasReady = true;
        } else if (!this.host.failed.has(cUrl)) {
          hasMissing = true;
        }
      }

      if (hasReady) {
        if (hasMissing) {
          this._nextFallback.add(url);
        } else {
          // 全部子瓦已就绪，但若有子瓦仍在 Bayer 抖动淡入，父瓦暂留并走互补退场
          const childFade = this._childFadeProgress(node);
          if (childFade !== null) this._nextCrossFade.set(url, childFade);
        }
        for (let i = 0; i < childUrls.length; i++) {
          const cUrl = childUrls[i]!;
          if (this._displayable(cUrl)) {
            traverse(cUrl, depth + 1);
          }
        }
      } else {
        this._nextPrimary.add(url);
      }
    };

    for (const rootUrl of roots) {
      traverse(rootUrl, 0);
    }

    let changed = false;
    // 数据集级顺序：整组平移。默认 0 → 下面的计算式与改动前逐字一致。
    const baseOrder = normalizeRenderOrder(this.host.renderOrder()) * DATASET_ORDER_STRIDE;

    for (const [url, node] of this.host.nodes) {
      if (!visited.has(url)) continue;
      const isPrimary = this._nextPrimary.has(url);
      const isFallback = !isPrimary && this._nextFallback.has(url);

      if (isPrimary || isFallback) {
        if (!node.group.visible) { node.group.visible = true; changed = true; }
        this._restoreCrossFade(url, node);
        const depth = this._nodeDepths.get(url) ?? 0;
        // 3DGS 泼溅瓦片靠 SplatLayer 按真实视深给 mesh.renderOrder 排序；Three.js reversePainterSortStable
        // 优先比较父组 groupOrder（即 node.group.renderOrder），若把 LOD 深度 (100 + depth) 写进 group.renderOrder，
        // 会导致更深层级的远景地面瓦片（depth=3 → 103）永远晚于浅层前景亭柱（depth=2 → 102）绘制并盖住柱子。
        // 泼溅瓦片统一归齐到数据集级 baseOrder，既保多数据集层级隔离，又把组内先后完全交给视深排序。
        const isSplatTile = (node.splatSigma ?? 0) > 0 || (node.splatCount ?? 0) > 0;
        const targetOrder = isSplatTile ? baseOrder : baseOrder + (isPrimary ? 100 : 0) + depth;
        if (node.group.renderOrder !== targetOrder) { node.group.renderOrder = targetOrder; changed = true; }
        if (isPrimary) {
          if (this.host.fallbackNodes.has(url) && this.restorePolygonOffset(node)) changed = true;
        } else if (!this.host.fallbackNodes.has(url) || this._lastFallbackDepths.get(url) !== depth) {
          if (this.applyFallbackPolygonOffset(node, depth)) changed = true;
        }
      } else if (this._nextCrossFade.has(url)) {
        if (!node.group.visible) node.group.visible = true;
        this._setNodeFade(node, -(1 + this._nextCrossFade.get(url)!));
        // incremental 模式下 4 个兄弟子瓦可能不同步到达：前 3 块已 1.0 实心、第 4 块刚 0→1 时，
        // 父瓦仍需保留 fallbackPolygonOffset 与对应层级 renderOrder，避免父瓦与前 3 块实心子瓦 Z-fighting
        const depth = this._nodeDepths.get(url) ?? 0;
        const isSplatTile = (node.splatSigma ?? 0) > 0 || (node.splatCount ?? 0) > 0;
        const targetOrder = isSplatTile ? baseOrder : baseOrder + depth;
        if (node.group.renderOrder !== targetOrder) node.group.renderOrder = targetOrder;
        if (!this.host.fallbackNodes.has(url) || this._lastFallbackDepths.get(url) !== depth) {
          if (this.applyFallbackPolygonOffset(node, depth)) changed = true;
        }
        changed = true;
      } else {
        if (node.group.visible) { node.group.visible = false; changed = true; }
        this._restoreCrossFade(url, node);
        if (this.host.fallbackNodes.has(url) && this.restorePolygonOffset(node)) changed = true;
      }
    }

    this.host.primaryNodes.clear();
    for (const u of this._nextPrimary) this.host.primaryNodes.add(u);
    this.host.fallbackNodes.clear();
    for (const u of this._nextFallback) this.host.fallbackNodes.add(u);
    // 退场中的父瓦同样纳入 fallbackNodes 保护，防止预算淘汰在过渡中途把它踢出洞
    for (const u of this._nextCrossFade.keys()) this.host.fallbackNodes.add(u);
    this._lastFallbackDepths.clear();
    for (const [u, d] of this._nodeDepths) {
      if (this._nextFallback.has(u) || this._nextCrossFade.has(u)) {
        this._lastFallbackDepths.set(u, d);
      }
    }

    return changed;
  }

  /**
   * 把所有瓦片的 fallback 深度偏移恢复原状，并清空 fallback 列表。
   *
   * 切回 `binary` 模式时用；遍历所有瓦片还原材质状态，杜绝任何残留。
   */
  restoreAllPolygonOffsets(): void {
    for (const node of this.host.nodes.values()) {
      this.restorePolygonOffset(node);
    }
    this.host.fallbackNodes.clear();
    this._lastFallbackDepths.clear();
  }
}
