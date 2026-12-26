/**
 * S3MBLOCK 的图集补齐：`.texblock` 子请求、LRU 缓存、整图替换的一致性验证。
 *
 * 从 `S3MTileset.ts` 搬出来（issue #27 的 P2 阶段），行为逐字未变。
 *
 * 单独成模块的理由：这三百行只关心「像素从哪来、能不能换」，不碰节点表、不碰预算、
 * 不碰 LOD。它需要的全部状态是三个缓存 Map、两个判定结果集合，加两个只读开关
 * （`maxImageCache` / `atlasLod`），通过 `BlockAtlasHost` 注入。
 *
 * 缓存的**实例**仍由 `S3MTileset` 持有并公开（`leafRequestCache` / `externalAtlasCache`
 * 是对外可见字段，单测会直接读写），这里只操作同一份引用。
 */
import {
  canComposeLeafAtlasCompressed,
  composeLeafAtlas,
  expandTexblockRequestNames,
  parseTexblockSegments,
  rebuildBlockTextureState,
  unpackBlockTextures,
} from '../core/S3MBlockParser.js';
import type {
  LeafSprite,
  S3MBlockAtlasImage,
  S3MBlockTile,
  S3MBlockTexture,
  TexblockRequestPlan,
} from '../core/S3MBlockParser.js';
import { canAdoptAtlasWithoutBaseline, evaluateAtlasUpgrade, pickAtlasCandidate } from '../core/AtlasUpgrade.js';
import { predecodeAtlases, releasePredecodedAtlases } from '../core/atlasDecodeCache.js';
import type { AtlasDecodeItem } from '../core/atlasDecodeCache.js';
import type { AtlasPixels } from '../core/AtlasUpgrade.js';
import { authFetch } from '../core/AuthFetch.js';
import type { AuthenticateFn } from '../core/AuthFetch.js';
import type { ParsedTile } from '../core/types.js';
import { dirOf, resolveUrl } from './url.js';

/**
 * `BlockAtlas` 向宿主索取的最小面。
 *
 * 全是「读同一个对象引用 + 两个运行时可变的上限」，没有回调进宿主的方法 ——
 * 这一层是纯搬运，不需要宿主参与控制流。
 */
import { perf } from '../core/perf.js';
import type { TileCache } from '../core/TileCache.js';
import { parseTexblockWithWorker } from '../worker/S3MWorkerClient.js';

export interface BlockAtlasHost {
  /** 原始图像 / leaf 记录缓存容量上限（`S3MTileset.maxImageCache`，运行时可调） */
  imageCacheLimit(): number;
  /** 鉴权适配函数（`S3MTileset.authenticate`） */
  readonly authenticate: AuthenticateFn | undefined;
  /** 块 URL → 该文件里的全部 LOD 组 */
  readonly externalAtlasCache: Map<string, S3MBlockAtlasImage | null>;
  /** 子请求名 → 响应记录（null = 已判定不可用） */
  readonly leafRequestCache: Map<string, S3MBlockAtlasImage[] | null>;
  /** 真正被高清版顶替掉的图集 id */
  readonly atlasUpgraded: Set<string>;
  /** 拿到高清版但判定不通过 → 原因 */
  readonly atlasUpgradeSkipped: Map<string, string>;
  /** 数据集级取消信号（dispose 时中止在途 .texblock 请求） */
  signal?(): AbortSignal | undefined;
  /** 单次 `.texblock` 请求超时（毫秒，默认 15000ms，防代理/弱网半开连接永久锁死 _leafPending） */
  timeoutMs?: number;
  /** 可选本地持久化瓦片缓存（共享图集以 tier=1 写入，优先级高于深层叶子） */
  tileCache?(): TileCache | null;
}

/** `.texblock` 的失败是不是「服务端明确说没有」 */
function isPermanentTexblockError(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  return status === 404 || status === 410;
}

export class BlockAtlas {
  /** 进行中的 leaf 请求（stem → Promise，直接携带解析结果，避免等待期间被全局 LRU 挤出丢失） */
  private readonly _leafPending = new Map<string, Promise<S3MBlockAtlasImage[] | null | undefined>>();
  /**
   * 瞬时失败后的冷却表（stem → 可重试的时间戳）。
   *
   * 旧实现把失败直接写成 `leafRequestCache.set(stem, null)` —— 那是**永久**结论：
   * 一个 5xx / 断网 / 超时的 .texblock，会让这张图集在整个会话里都停留在低清版本，
   * 而且连「重试」这条路都被标记堵死。改成冷却窗口：窗口内跳过（避免每帧重发请求），
   * 窗口外自然重试。
   */
  private readonly _leafCooldown = new Map<string, number>();
  /** 各 `.texblock` 请求的重试次数与最近一次 HTTP 状态码（供冷却后重试透传给 authenticate 触发 401/403 续期） */
  private readonly _leafAttempts = new Map<string, number>();
  private readonly _leafLastStatus = new Map<string, number>();
  /** 瞬时失败的重试间隔（毫秒） */
  private static readonly LEAF_RETRY_MS = 30_000;
  /**
   * 已经告警过的图集 id。
   *
   * 同一张图集会出现在成百上千个 LOD 兄弟瓦片里（Building@CBD 的 9_02 / 10_02 就能刷满
   * 整屏），诊断信息按 id 只报一次，否则控制台全是重复行、真正的问题反而被淹掉。
   */
  private readonly _warned = new Set<string>();

  constructor(private readonly host: BlockAtlasHost) {}

  /**
   * 带容量上限的写入。
   *
   * 三个细节都是必需的：
   *   - **命中已有 key 要重插**，让它回到队尾，否则 Map 的插入序退化成 FIFO
   *     （热点图集被反复使用却仍然是最早被淘汰的那条）；
   *   - **用 `while` 而不是 `if`**：运行中把 `maxImageCache` 调小后，一次插入只踢一条
   *     永远追不上上限；
   *   - **上限先净化**：NaN 会让 `size > NaN` 恒假（缓存无上限，显存一路涨），
   *     0 / 负数会让每条记录刚写就被踢（缓存等于没有，每帧重复发 `.texblock` 请求）。
   */
  private _putLru<V>(cache: Map<string, V>, key: string, val: V): void {
    if (cache.has(key)) cache.delete(key);
    Map.prototype.set.call(cache, key, val);
    const rawLimit = this.host.imageCacheLimit();
    const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.max(1, Math.floor(rawLimit)) : 128;
    while (cache.size > limit) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }

  /** 命中即刷新热度（LRU 的「U」） */
  private _touch<V>(cache: Map<string, V>, key: string): void {
    if (!cache.has(key)) return;
    const val = cache.get(key)!;
    cache.delete(key);
    Map.prototype.set.call(cache, key, val);
  }

  /** 存入外部图集（带 LRU 容量上限） */
  putExternalAtlas(id: string, img: S3MBlockAtlasImage | null): void {
    this._putLru(this.host.externalAtlasCache, id, img);
  }

  /** 读取外部图集 */
  getExternalAtlas(id: string): S3MBlockAtlasImage | null | undefined {
    this._touch(this.host.externalAtlasCache, id);
    return this.host.externalAtlasCache.get(id);
  }

  /** 存入 leaf 记录段（带 LRU 容量上限） */
  putLeafRecords(name: string, recs: S3MBlockAtlasImage[] | null): void {
    this._putLru(this.host.leafRequestCache, name, recs);
  }

  /** 读取 leaf 记录段 */
  getLeafRecords(name: string): S3MBlockAtlasImage[] | null | undefined {
    this._touch(this.host.leafRequestCache, name);
    return this.host.leafRequestCache.get(name);
  }

  /**
   * 补齐「图集像素不在块文件里」的那一半 —— 官方 `requestSubTextures` 的等价物。
   *
   * 根瓦片（如 6.s3mblock）的图集是内嵌的（isSaveData=1）；但**子瓦片**（6_00 / 6_01）
   * 的图集段只有元信息：`data = null` + `requestNames`，像素在同目录的 `.texblock` 里。
   * 不补这一步的后果不是「糊一点」，而是子瓦片整块无贴图：`tile.textures` 里根本没有
   * 这条纹理，材质拿不到 map，建筑变成纯白几何——精细 LOD 一旦真的加载进来就会显露。
   *
   * ★ 只认 requestNames。`childTexNames` 是**下一级 LOD 的图集指针**（官方 `_ancestorTexture`
   *   用它继承 batchTable 的 rect），它有自己的 subTexInfos：同一个精灵在父级叫 `1460_3`
   *   96x64、子级叫 `1460_2` 192x128，排布也不一样。拿父级的 rect 去套子级像素必然错位 ——
   *   上一版就是这么把画面搞坏的。官方从不拿它换像素，那个 LOD 的瓦片自己会加载。
   *
   * requestNames 展开（见 `expandTexblockRequestNames`，逐字对应官方 `_subRequestNames`）：
   *
   * 1. **整图**（`['-704919438.texblock']`，单条记录 = 整张图集）→ 用 `evaluateAtlasUpgrade`
   *    验证后整体替换；根块自带缩略图必须验证过才能换，子瓦片（无基准）至少要求长宽比一致。
   * 2. **leaf 多精灵**（`['Tex_0.texblock#000009…', 'Tile_6_000000.texblock']`，官方 isLeaf）→
   *    图集本身没有像素，只有 `subTexInfos` 里每块一个精灵 rect。按 subName 把精灵贴回
   *    各 rect（`composeLeafAtlas`），组合出整张自上而下 RGBA 画布（compressType=0 /
   *    pixelFormat=28 / flipY=false）。精灵自带「左 2/3 base + 右 1/3 内联 mip 金字塔」，
   *    与 StyleMaterial 的 `s3mAtlasLod` 2/3 采样公式直接配套，rect 一个像素都不用改。
   *
   * 请求方式：pack 组按官方 `Uci` 合并成
   * `GET Tex_0_<code>.texblock?extratiles=Tex_0_000;Tex_0_009;…`（extratiles **去扩展名**、
   * 段序 = 请求序，kMi 取第 i 段）；`Tile_*` 是普通多记录容器，整文件解析后按记录名分发。
   *
   * 不补/补失败时保持缩略图（或无贴图），由上层照常渲染几何，绝不清空已有纹理表。
   */
  async fillExternalAtlases(tile: ParsedTile, url: string): Promise<void> {
    const blockTile = tile as ParsedTile & { texturePackage?: Record<string, S3MBlockTexture> };
    const tp = blockTile.texturePackage;
    if (!tp) return;

    // 拼图块：先退回原始图集。拼图是把多张图集重排进一张大图，
    // 换高清图必须在拼图**之前**做，否则 rect 和像素两套排布对不上。
    const wasPacked = unpackBlockTextures(blockTile as S3MBlockTile);
    /** 只要像素被动过，纹理表 / rect 就必须重算 —— 否则子瓦片会整块白膜 */
    let changed = false;
    /** 本块这次真正跳过 / 替换掉的图集（只用来决定「这条要不要报」，不跨块累积） */
    const skippedHere = new Map<string, string>();
    const upgradedHere = new Set<string>();
    const markSkipped = (id: string, reason: string): void => {
      skippedHere.set(id, reason);
      this.host.atlasUpgradeSkipped.set(id, reason);
    };

    // ① 展开 requestNames，跨图集汇总本块还缺哪些子请求（同名只拉一次）；
    //    对已命中全局 leafRequestCache 的记录当场钉进局部 localRecords（顺带刷新 LRU 热度），
    //    防止大城市场景（如 Building@CBD 400+ leaf 精灵争抢 128 上限）在 await 期间把共享草坪/立面挤丢，
    //    导致 composeLeafAtlas 留 alpha=0 空洞被 alphaTest 裁穿。
    const plans = new Map<string, { tex: S3MBlockTexture; plan: TexblockRequestPlan }>();
    const localRecords = new Map<string, S3MBlockAtlasImage[] | null>();
    const packMiss = new Map<string, string[]>();
    const plainMiss: string[] = [];
    for (const [id, tex] of Object.entries(tp)) {
      const plan = expandTexblockRequestNames(tex.requestNames);
      if (!plan.names.length) continue; // 只挂了 childTexNames（根瓦片形态）→ 一个请求都不发
      plans.set(id, { tex, plan });
      for (const [base, group] of plan.packGroups) {
        const miss: string[] = [];
        for (const n of group) {
          if (this.host.leafRequestCache.has(n)) {
            if (!localRecords.has(n)) localRecords.set(n, this.getLeafRecords(n) ?? null);
          } else {
            miss.push(n);
          }
        }
        if (!miss.length) continue;
        const acc = packMiss.get(base) ?? [];
        for (const n of miss) if (!acc.includes(n)) acc.push(n);
        packMiss.set(base, acc);
      }
      for (const n of plan.plain) {
        if (this.host.leafRequestCache.has(n)) {
          if (!localRecords.has(n)) localRecords.set(n, this.getLeafRecords(n) ?? null);
        } else if (!plainMiss.includes(n)) {
          plainMiss.push(n);
        }
      }
    }

    // ② 拉取（先全部 await，再动图集状态；跨瓦片并发时同名请求共享同一个 Promise，
    //    且把拉回的记录直接钉入 localRecords，彻底隔离并发 LRU 淘汰竞争）
    const pending: Promise<void>[] = [];
    for (const [base, names] of packMiss) {
      let groupFetch: Promise<Map<string, S3MBlockAtlasImage[] | null>> | null = null;
      const startGroup = () => (groupFetch ??= this.fetchLeafPack(url, base, names));
      for (const n of names) {
        pending.push(
          this.ensureLeafFetch(n, () => startGroup().then((res) => res.get(n))).then((recs) => {
            if (recs !== undefined) localRecords.set(n, recs);
          })
        );
      }
    }
    for (const n of plainMiss) {
      pending.push(
        this.ensureLeafFetch(n, () => this.fetchLeafFile(url, n)).then((recs) => {
          if (recs !== undefined) localRecords.set(n, recs);
        })
      );
    }
    if (pending.length) await Promise.all(pending);
    if (this.host.signal?.()?.aborted) return;

    const recordsOf = (n: string): S3MBlockAtlasImage[] | null | undefined =>
      localRecords.has(n) ? localRecords.get(n) : this.getLeafRecords(n);

    // ②.5 预解码：把本块将要解块的图集缓冲一次性丢给 Worker。
    //
    // 后面的 composeLeafAtlas / rebuildBlockTextureState 仍是同步函数（改异步会一路
    // ripple 到解析器），但它们内部的 decodeAtlasImage 会先查这张按缓冲对象记账的
    // 缓存 —— 命中就跳过解块。实测这块占主线程 2.7 秒，是「加载时页面卡死」的主要来源之一。
    //
    // 收集不全也不影响正确性：没收集到的照常在主线程解，只是慢一点。
    const decodeItems: AtlasDecodeItem[] = [];
    const seenBuffers = new Set<Uint8Array>();
    const addItem = (img: { width?: number; height?: number; pixelFormat?: number; compressType?: number; data?: Uint8Array | null } | null | undefined) => {
      if (!img?.data || seenBuffers.has(img.data)) return;
      seenBuffers.add(img.data);
      decodeItems.push({
        width: img.width ?? 0,
        height: img.height ?? 0,
        pixelFormat: img.pixelFormat ?? 0,
        compressType: img.compressType ?? 0,
        data: img.data,
      });
    };
    const spritesByAtlas = new Map<string, Map<string, LeafSprite>>();
    for (const [id, { tex, plan }] of plans) {
      const sprites = new Map<string, LeafSprite>();
      for (const n of plan.names) {
        const recs = recordsOf(n);
        if (!recs) continue;
        for (const r of recs) sprites.set(r.id, { source: n, image: r });
      }
      spritesByAtlas.set(id, sprites);
      // 同格式且 4×4 对齐的 DXT leaf 图集直接走块级直拼，无需送 Worker 解成 RGBA
      if (canComposeLeafAtlasCompressed(tex, sprites)) continue;
      addItem(tex as never);
      for (const n of plan.names) {
        const recs = recordsOf(n);
        if (!recs) continue;
        for (const r of recs) addItem(r);
      }
    }
    if (decodeItems.length) await predecodeAtlases(decodeItems);
    if (this.host.signal?.()?.aborted) return;

    try {
    // ③ 逐图集：leaf 组合优先；没匹配上任何精灵就退回「整图替换 + 验证」
    for (const [id, { tex, plan }] of plans) {
      const sprites = spritesByAtlas.get(id)!;

      const composeStarted = perf.t0();
      const composed = composeLeafAtlas(tex, sprites);
      perf.noteCompose(perf.t0() - composeStarted);
      if (composed) {
        const t = tex as S3MBlockTexture & { composed?: boolean; leafSig?: string; leafMissingCount?: number };
        // 从 _groupCache 重载已完整拼好的图集时，若本轮因瞬时失败导致缺失精灵反而变多，保留旧完整画布不倒退
        if (t.composed && tex.data && typeof t.leafMissingCount === 'number' && composed.missing.length > t.leafMissingCount) {
          continue;
        }
        const isCompressed = composed.compressed === true;
        t.composed = true;
        t.leafSig = composed.sig;
        t.leafMissingCount = composed.missing.length;
        t.flipY = isCompressed; // DXT 块直拼同原始 DXT（flipY=true）；RGBA 回退自上而下（flipY=false）
        tex.data = composed.data;
        tex.compressType = isCompressed ? composed.compressType! : 0;
        tex.pixelFormat = isCompressed ? (composed.pixelFormat ?? 21) : 28; // DXT 块或 RGBA
        tex.width = composed.width;
        tex.height = composed.height;
        tex.rectScale = 1; // 画布与 subTexInfos 同一像素空间，rect 原样、不缩放
        this.host.atlasUpgraded.add(id);
        upgradedHere.add(id);
        changed = true;
        if (composed.missing.length || composed.mismatched.length) {
          // 官方对缺失精灵同样跳过（留透明）；尺寸不一致照样贴。都只告警，不整块拒收。
          console.warn('[s3m] leaf 图集部分精灵异常：', id, {
            missing: composed.missing,
            mismatched: composed.mismatched,
          });
        }
        continue;
      }

      // —— 整图替换回退（官方 isLeaf=false 的路径）——
      // 子瓦片的图集段只有元信息（data = null），没有可比的基准，只能直接采用；
      // 根块自带缩略图，必须验证过才能换。
      const hasBaseline = !!tex.data;
      const accept = (img: S3MBlockAtlasImage): boolean => {
        if (!hasBaseline) {
          // 没有缩略图可比，但**长宽比一致还不够**：`subTexInfos` 的像素 rect 要用
          // `rectScale = img.width / tex.width` 换算到新图空间，非整数倍会让它落到
          // 半个纹素上，双线性采样直接跨格 —— 视觉上就是同一块花纹重复、规整的深色块。
          //
          // 实测 3D-CBD-2 的子瓦就踩在这上面：元信息声明 1536x1024 的图集，实际拉到的
          // `.texblock` 只有 384x256（0.25 倍），还有 1536x1536 对 96x64（0.063 倍）。
          // 旧判据（只比长宽比）把它当合法替换放行，rectScale 写成 0.25，整块瓦片的
          // UV 一起缩到角落里 —— 这正是「还没拉近贴图就错」的来源。
          if (!canAdoptAtlasWithoutBaseline(tex.width, tex.height, img.width, img.height)) {
            markSkipped(
              id,
              `aspect/scale(no-baseline) ${tex.width}x${tex.height} vs ${img.width}x${img.height} ` +
                `scale=${(img.width / tex.width).toFixed(3)}x`
            );
            return false;
          }
          return true;
        }
        const v = evaluateAtlasUpgrade(tex as unknown as AtlasPixels, img);
        if (v.ok) return true;
        // 「外面那张并不比块内缩略图大」是**常态**，不是异常：根瓦片自带的缩略图本来就
        // 可能是这个 LOD 的最高精度，`.texblock` 里给的是同一张。以前它被当成 SKIP
        // 记进全局表，于是每个 LOD 兄弟瓦片都把整张表重打一遍（Building@CBD/9_02 与
        // 10_02 来回刷屏）。这种「不换」不记录、不告警。
        if (v.reason === 'content' && Number.isNaN(v.meanAbsError)) return false;
        markSkipped(
          id,
          `${v.reason} aspectΔ=${(v.aspectDelta * 100).toFixed(1)}% scale=${v.scale} err=${Number.isNaN(v.meanAbsError) ? 'n/a' : v.meanAbsError.toFixed(1)}`
        );
        return false;
      };

      // ★ 不能无条件换图。实测 3D-OlympicGreen/Building 两块共 8 张图集里，
      //   只有 2 张的 child 是「同一套排布的等比放大」（长宽比 0.0%、下采样色差 8.5/11.2），
      //   其余是**重新排版**过的另一张图（长宽比偏差 5.6%~200%，色差 43~86）。
      //   直接套用 subTexInfos 会整张错位，比不换更糟 —— 所以换之前先验一遍。
      const apply = (img: S3MBlockAtlasImage) => {
        const t = tex as S3MBlockTexture & { composed?: boolean; leafSig?: string };
        // 整图是 DXT 原图（底朝上），清掉 leaf 组合状态
        t.composed = false;
        t.leafSig = undefined;
        t.flipY = true;
        // 覆盖解析阶段按内嵌缩略图填好的那份；判定不通过时不会走到这里，原样保留
        tex.data = img.data;
        tex.compressType = img.compressType;
        tex.pixelFormat = img.pixelFormat;
        // rect 是归一化的，但 subTexInfos 的 offset/width 是像素，必须按倍数换算
        tex.rectScale = tex.width > 0 ? img.width / tex.width : 1;
        tex.width = img.width || tex.width;
        tex.height = img.height || tex.height;
        this.host.atlasUpgraded.add(id);
        upgradedHere.add(id);
        changed = true;
      };

      // 候选只可能是普通请求名的第一条记录；Tex pack 段是子精灵，不是整图（与旧实现一致）。
      let candidate = this.getExternalAtlas(id);
      if (candidate === null) continue; // 已判定不可用
      if (candidate === undefined) {
        candidate = null;
        for (const n of plan.plain) {
          const recs = recordsOf(n);
          // ★ 按名字挑，不能盲取 `recs[0]`：一个 .texblock 里常常装多条记录
          //   （Tile_6_000000 实测 16 条），第一条未必是这张图集。实测 3D-CBD-2 的
          //   子瓦就是这样：元信息要 1536x1024，取第一条拿到 384x256（0.25 倍），
          //   rectScale 一写就把整块瓦片的 rect 缩到角落里。
          const hit =
            pickAtlasCandidate(recs, n, false) ??
            pickAtlasCandidate(recs, id, false) ??
            pickAtlasCandidate(recs, n);
          if (hit) {
            candidate = hit;
            break;
          }
        }
        // 记录还没到手（正在冷却重试，或刚拉回就被小容量 LRU 挤出）就不能写永久 null
        if (
          !candidate &&
          plan.plain.some((n) => this._leafCooldown.has(n) || (!localRecords.has(n) && !this.host.leafRequestCache.has(n)))
        ) {
          continue;
        }
        this.putExternalAtlas(id, candidate);
      }
      if (candidate) {
        if (accept(candidate)) apply(candidate);
      } else if (!this.host.atlasUpgradeSkipped.has(id)) {
        markSkipped(id, 'no usable external image（请求失败或只拿到子精灵）');
      }
    }

    // 每条图集的处理结果留一份可观测记录。
    //
    // 为什么要有这个：贴图错位这类现象在服务端数据上量不出来 —— 磁盘上的
    // `requestNames` 只是「该拉哪些子请求」，真正选中的是运行时 `plan.plain` 的那条
    // 记录，还要过 accept / rectScale / 拼图三道。光看文件会得出相反结论（我在这上面
    // 反复走错）。这里把「声明尺寸 → 实际选中的记录 → 最终 rectScale」原样打出来，
    // 一眼就能分出是「选错记录」「倍率不对」还是「根本没拿到」。
    //
    // ★ 只报**本块这次**新出现的异常，且每个图集 id 只报一次。以前的判据是
    //   `host.atlasUpgradeSkipped.size`（全局累积）：只要有一张图集被跳过，之后每一块
    //   瓦片都会把整张表重打一遍，同一张图集在几十个 LOD 兄弟瓦片里刷几十次 ——
    //   控制台被淹没，真问题反而看不见。`replaced` 同理，改成只看本块。
    //
    // 默认只打异常；`globalThis.__S3M_ATLAS_VERBOSE = 1` 时本块的全部图集都打。
    const verbose = Boolean((globalThis as { __S3M_ATLAS_VERBOSE?: boolean }).__S3M_ATLAS_VERBOSE);
    const rows: string[] = [];
    for (const [id, { tex }] of plans) {
      const skipped = skippedHere.get(id);
      const upgraded = upgradedHere.has(id);
      // 非 verbose 下：只报本块新出现、且没报过的异常
      if (!verbose && (!skipped || this._warned.has(id))) continue;
      const t = tex as S3MBlockTexture & { rectScale?: number; composed?: boolean };
      rows.push(
        `${id} 声明 ${tex.width}x${tex.height} rectScale=${t.rectScale ?? 1}` +
          `${t.composed ? ' composed' : ''}${upgraded ? ' replaced' : ''}` +
          `${skipped ? ` SKIP(${skipped})` : ''}`
      );
    }
    for (const id of skippedHere.keys()) this._warned.add(id);
    if (rows.length) console.warn(`[s3m-atlas] ${url.split('/').slice(-2).join('/')}\n  ` + rows.join('\n  '));

    // 像素定下来了，重新拼图并重算 rect / 纹理表（两者必须一起重算）。
    //
    // ★ 这里必须用 `wasPacked || changed || emptyTextures`，不能只看 wasPacked：
    //   ① **子瓦片**的图集是 `data = null` + `requestNames`，根本没参与拼图（wasPacked=false），
    //     像素是刚从 .texblock 拉回来的。只看 wasPacked 的后果是 `tile.textures` 永远是空的
    //     → 近看整片白膜；同时 atlasRects 也没按 rectScale 重算 → 远处马赛克噪点。
    //   ② 从 `_groupCache` 重载的块在上一轮建完几何后会被 `unpackBlockTextures` 退回紧凑 origin
    //     以释放几十 MB 的拼图 RGBA，此时 `tile.textures` 为空，重载时需重新拼装。
    const emptyTextures =
      Object.keys(blockTile.textures ?? {}).length === 0 && Object.values(tp).some((t) => !!t.data);
    if (wasPacked || changed || emptyTextures) rebuildBlockTextureState(blockTile as S3MBlockTile);
    } finally {
      if (decodeItems.length) releasePredecodedAtlases(decodeItems);
    }
  }

  /** 同名子请求去重：命中缓存立即返回记录；否则共享进行中的 Promise 并直接回传结果 */
  ensureLeafFetch(
    stem: string,
    start: () => Promise<S3MBlockAtlasImage[] | null | undefined | void>
  ): Promise<S3MBlockAtlasImage[] | null | undefined> {
    if (this.host.leafRequestCache.has(stem)) return Promise.resolve(this.getLeafRecords(stem));
    const until = this._leafCooldown.get(stem);
    if (until !== undefined) {
      if (performance.now() < until) return Promise.resolve(undefined);
      this._leafCooldown.delete(stem);
    }
    const inflight = this._leafPending.get(stem);
    if (inflight) return inflight;
    const p = start()
      .then((res) => (res === undefined ? this.getLeafRecords(stem) : res))
      .finally(() => this._leafPending.delete(stem));
    this._leafPending.set(stem, p);
    return p;
  }

  /** 单次 `.texblock` 请求默认超时（15 秒），与瓦片取源超时口径一致 */
  static readonly LEAF_TIMEOUT_MS = 15_000;

  private async _parseTexblockOffThread(buf: ArrayBuffer): Promise<S3MBlockAtlasImage[][]> {
    const viaWorker = await parseTexblockWithWorker(buf, false);
    if (viaWorker) return viaWorker;
    return parseTexblockSegments(buf);
  }

  private async _fetchTexblockSegments(baseUrl: string, rel: string): Promise<{ url: string; segments: S3MBlockAtlasImage[][] }> {
    const url = resolveUrl(dirOf(baseUrl), rel);
    if (!url) throw new Error('无法拼出 URL');
    const tileCache = this.host.tileCache?.() ?? null;
    if (tileCache) {
      const cached = await tileCache.get(url);
      if (this.host.signal?.()?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      if (cached) {
        return { url, segments: await this._parseTexblockOffThread(cached) };
      }
    }
    const masterSig = this.host.signal?.();
    const reqCtrl = new AbortController();
    const onMasterAbort = (): void => reqCtrl.abort();
    if (masterSig?.aborted) reqCtrl.abort();
    else masterSig?.addEventListener('abort', onMasterAbort, { once: true });

    const timeoutMs =
      typeof this.host.timeoutMs === 'number' && Number.isFinite(this.host.timeoutMs) && this.host.timeoutMs > 0
        ? this.host.timeoutMs
        : BlockAtlas.LEAF_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (!reqCtrl.signal.aborted) reqCtrl.abort();
    }, timeoutMs);

    const attempt = this._leafAttempts.get(rel) ?? 0;
    const lastStatus = this._leafLastStatus.get(rel);
    const authCtx = lastStatus !== undefined ? { attempt, lastStatus } : { attempt };

    try {
      const res = await authFetch(
        url,
        this.host.authenticate,
        'texblock',
        { signal: reqCtrl.signal },
        undefined,
        authCtx
      );
      if (!res.ok) {
        // 带上状态码：404 / 410 是「服务端明确说没有这个文件」，可以判永久；
        // 其余（5xx / 429 / 断网）是瞬时故障，只进冷却窗口，别写永久结论。
        const err = new Error(`HTTP ${res.status}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      const rawBuf = await res.arrayBuffer();
      this._leafAttempts.delete(rel);
      this._leafLastStatus.delete(rel);
      // 共享图集复用率远高于单块深层叶子，以 tier=1 异步落盘
      if (tileCache) tileCache.put(url, rawBuf, 1);
      return { url, segments: await this._parseTexblockOffThread(rawBuf) };
    } catch (e) {
      if (!this.host.signal?.()?.aborted) {
        this._leafAttempts.set(rel, attempt + 1);
        const st = (e as { status?: number } | null)?.status;
        if (typeof st === 'number') this._leafLastStatus.set(rel, st);
        else this._leafLastStatus.delete(rel);
      }
      throw e;
    } finally {
      clearTimeout(timer);
      masterSig?.removeEventListener('abort', onMasterAbort);
    }
  }

  /**
   * pack 子请求：extratiles 必须用去扩展名的 quadKey（带 .texblock 会解出错内容）。
   */
  async fetchLeafPack(baseUrl: string, _base: string, names: string[]): Promise<Map<string, S3MBlockAtlasImage[] | null>> {
    const out = new Map<string, S3MBlockAtlasImage[] | null>();
    const rel = `${names[0]}.texblock?extratiles=${names.join(';')}`;
    try {
      const { segments } = await this._fetchTexblockSegments(baseUrl, rel);
      if (this.host.signal?.()?.aborted) return out;
      if (segments.length !== names.length) {
        throw new Error(`pack 段数 ${segments.length} ≠ 请求名 ${names.length}`);
      }
      names.forEach((n, i) => {
        const seg = segments[i]!;
        this.putLeafRecords(n, seg);
        out.set(n, seg);
      });
    } catch (e) {
      if (this.host.signal?.()?.aborted) return out;
      console.warn('[s3m] leaf pack 请求失败：', resolveUrl(dirOf(baseUrl), rel), e);
      // 冷却而不是写 null：见 `_leafCooldown` 的注释
      const permanent = isPermanentTexblockError(e);
      const until = performance.now() + BlockAtlas.LEAF_RETRY_MS;
      for (const n of names) {
        if (this.host.leafRequestCache.has(n)) continue;
        if (permanent) {
          this.putLeafRecords(n, null);
          out.set(n, null);
        } else {
          this._leafCooldown.set(n, until);
        }
      }
    }
    return out;
  }

  /** 普通 `.texblock`（整图或多记录容器）：文件里的全部记录都归这个子请求名 */
  async fetchLeafFile(baseUrl: string, stem: string): Promise<S3MBlockAtlasImage[] | null | undefined> {
    const rel = `${stem}.texblock`;
    try {
      const { segments } = await this._fetchTexblockSegments(baseUrl, rel);
      const flat = segments.flat();
      this.putLeafRecords(stem, flat);
      return flat;
    } catch (e) {
      if (this.host.signal?.()?.aborted) return undefined;
      console.warn('[s3m] leaf texblock 请求失败：', resolveUrl(dirOf(baseUrl), rel), e);
      // 404/410 才写永久结论；其余只进冷却（见 `_leafCooldown` 的注释）
      if (!this.host.leafRequestCache.has(stem)) {
        if (isPermanentTexblockError(e)) {
          this.putLeafRecords(stem, null);
          return null;
        }
        this._leafCooldown.set(stem, performance.now() + BlockAtlas.LEAF_RETRY_MS);
      }
      return undefined;
    }
  }
}
