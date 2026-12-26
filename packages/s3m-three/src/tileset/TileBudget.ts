/**
 * 驻留预算与淘汰：三条软上限（瓦片数 / 三角形数 / 显存字节）与 make-before-break 裁剪。
 *
 * 从 `S3MTileset.ts` 搬出来（issue #27 的 P3 阶段），行为逐字未变。
 *
 * 为什么单独成模块：这套逻辑的全部输入是「节点表 + 纹理缓存 + 三条上限 + 可见性」，
 * 输出只有「删哪块」。它不产生几何、不发请求、不改 LOD，却占了主类近四分之一的分支，
 * 是读 `update()` 时最容易被带偏的地方。
 *
 * 两条口径必须记住（搬的时候原样保留，不是新加的）：
 *   ① **只在 make-before-break 之后裁**——新瓦片已落地、已决定由谁显示，才删没人依赖的；
 *   ② 允许 `allowUncovered` 只是内存兜底，不能当常规路径，否则「删 → 开洞 → 回补 → 再删」= 闪。
 */
import type { Texture } from 'three';
import type { Stats } from '../core/types.js';
import type { TileNode } from './types.js';
import { getNodeChildUrls } from './TileVisibility.js';

/** `TileBudget` 需要的宿主状态。全是活引用或取值函数，没有控制流回调 */
export interface TileBudgetHost {
  /** 已落地的瓦片 */
  readonly nodes: Map<string, TileNode>;
  /** 在途瓦片（只数个数，参与「预期驻留数」） */
  readonly pending: Set<string>;
  /** 共享纹理缓存 */
  readonly textureCache: Map<string, Texture>;
  /** 瓦片侧统计（淘汰时要准确扣减） */
  readonly stats: Stats;
  /** 子瓦 URL → 父瓦 URL */
  readonly parentOf: Map<string, string>;
  /** 根瓦片 URL 集合（存在驻留子孙时作为整棵子树的拓扑锚点与粗模回退，不可被淘汰） */
  readonly rootUrls?: ReadonlySet<string>;
  /** 当前担任回退/互补淡出职责的瓦片 URL（不可被安全淘汰踢出洞） */
  readonly fallbackNodes?: ReadonlySet<string>;
  /** 淘汰回调：调用方负责把场景对象与拾取表清掉 */
  onTileRemoved(node: TileNode): void;
  /** 瓦片数软上限（`S3MTileset.maxTiles`，公开可改） */
  maxTiles(): number;
  /** 三角形总数软上限（`Infinity` = 不限制） */
  maxTriangles(): number;
  /** 显存字节软上限（`Infinity` = 不限制） */
  maxMemory(): number;
  /** 请求量硬上限（`maxTiles` + 余量） */
  hardCap(): number;
  /** LOD 过渡策略，影响「正在显示的瓦片算不算不可踢」 */
  lodTransition(): 'binary' | 'incremental';
}

/** 估算单个纹理占用的显存字节数 */
export function estimateTextureBytes(tex: any): number {
  if (!tex) return 0;
  if (Array.isArray(tex.mipmaps) && tex.mipmaps.length > 0) {
    let bytes = 0;
    for (const m of tex.mipmaps) {
      if (m?.data?.byteLength) bytes += m.data.byteLength;
    }
    if (bytes > 0) return bytes;
  }
  const img = tex.image;
  if (!img) return 0;
  if (img.data && typeof img.data.byteLength === 'number') {
    return img.data.byteLength;
  }
  const w = img.width ?? 0;
  const h = img.height ?? 0;
  if (w > 0 && h > 0) {
    const factor = tex.generateMipmaps ? 1.3333333333333333 : 1;
    return Math.round(w * h * 4 * factor);
  }
  return 0;
}

/** 估算三维对象树中包含的几何缓冲字节数 */
export function estimateObjectGeometryBytes(obj: any): number {
  let bytes = 0;
  if (!obj) return 0;
  obj.traverse?.((child: any) => {
    const geo = child.geometry;
    if (geo) {
      if (geo.attributes) {
        for (const attr of Object.values(geo.attributes) as any[]) {
          if (attr?.array?.byteLength) bytes += attr.array.byteLength;
        }
      }
      if (geo.index?.array?.byteLength) {
        bytes += geo.index.array.byteLength;
      }
    }
    if (child.isInstancedMesh) {
      if (child.instanceMatrix?.array?.byteLength) bytes += child.instanceMatrix.array.byteLength;
      if (child.instanceColor?.array?.byteLength) bytes += child.instanceColor.array.byteLength;
    }
  });
  return bytes;
}

/**
 * 淘汰一块瓦片后，驻留统计里应该扣掉的量。
 * 三个字段的口径分别对应 residentTriangles / residentGeometryBytes / residentTextureBytes，
 * 增量维护必须和实算逐字一致：扣多了会少裁（仍超额），扣少了会多裁（画面缺块）。
 */
export interface TileFootprint {
  triangles: number;
  geometryBytes: number;
  textureBytes: number;
}

export class TileBudget {
  /** 纹理 key → 引用计数 */
  private readonly _textureRefs = new Map<string, number>();
  /** 瓦片 URL → 它引用的纹理 key 清单 */
  private readonly _tileTextureKeys = new Map<string, string[]>();
  /** 纹理对象实例 → 已落地瓦片的引用计数（解决高分替换同 key 时旧纹理泄漏问题） */
  private readonly _texInstanceRefs = new Map<Texture, number>();
  /** 瓦片 URL → 它实际持有的纹理对象实例集合 */
  private readonly _tileTextures = new Map<string, Set<Texture>>();
  /** 纹理对象实例 → 正在异步切片构建中的在途预占计数（防 breathe 间隙误 dispose） */
  private readonly _inFlightTextures = new Map<Texture, number>();
  /** 被高分替换移出 textureCache、等待旧瓦片淘汰归零后释放的纹理集合 */
  private readonly _replacedTextures = new Set<Texture>();

  // 稳态驻留量快照缓存：无加载/淘汰/纹理变更的稳态帧跳过 O(N + T) 全表求和
  private _triDirty = true;
  private _triNodesSize = -1;
  private _triStatsTiles = -1;
  private _triStatsTriangles = -1;
  private _cachedTriangles = 0;

  private _memDirty = true;
  private _memNodesSize = -1;
  private _memTexSize = -1;
  private _memStatsTiles = -1;
  private _memStatsTriangles = -1;
  private _cachedMemory = 0;

  constructor(private readonly host: TileBudgetHost) {}

  private _invalidateFootprintCache(): void {
    this._triDirty = true;
    this._memDirty = true;
  }

  /** 预占在途构建中的纹理，防止异步切片间隙被同帧淘汰逻辑误释放 */
  pinTexture(tex: Texture): void {
    this._inFlightTextures.set(tex, (this._inFlightTextures.get(tex) ?? 0) + 1);
  }

  /** 释放预占；若该纹理已被替换且无任何驻留/在途引用，则立即释放 */
  unpinTexture(tex: Texture): void {
    const cur = this._inFlightTextures.get(tex);
    if (cur === undefined) return;
    const next = cur - 1;
    if (next > 0) {
      this._inFlightTextures.set(tex, next);
      return;
    }
    this._inFlightTextures.delete(tex);
    if ((this._texInstanceRefs.get(tex) ?? 0) <= 0 && this._replacedTextures.has(tex)) {
      this._replacedTextures.delete(tex);
      tex.dispose?.();
      this._memDirty = true;
    }
  }

  /** 高分图集替换同 key 旧纹理：若无任何瓦片或在途构建引用则立刻释放，否则待归零自动释放 */
  onTextureReplaced(_key: string, prev: Texture): void {
    this._memDirty = true;
    const refs = this._texInstanceRefs.get(prev) ?? 0;
    const pinned = this._inFlightTextures.get(prev) ?? 0;
    if (refs <= 0 && pinned <= 0) {
      this._replacedTextures.delete(prev);
      prev.dispose?.();
    } else {
      this._replacedTextures.add(prev);
    }
  }

  /** 数据集销毁时释放所有被高分替换但仍被跟踪的旧纹理，避免显存残留 */
  disposeAllTrackedTextures(): void {
    this._invalidateFootprintCache();
    for (const tex of this._replacedTextures) tex.dispose?.();
    this._replacedTextures.clear();
    this._texInstanceRefs.clear();
    this._tileTextures.clear();
    this._inFlightTextures.clear();
    this._textureRefs.clear();
    this._tileTextureKeys.clear();
  }

  /** 记录瓦片引用的纹理 key 与纹理对象实例，并递增引用计数 */
  registerTileTextures(url: string, textureKeys: string[], textures?: Texture[]): void {
    this._invalidateFootprintCache();
    // 同一个 url 重新登记（LOD 重载 / 换高清图后重拼）时，先递增新键再递减旧键：
    // 既避免仍被本瓦片引用的共享纹理被误 dispose，又能在旧键归零时同步释放 GPU 纹理。
    const prev = this._tileTextureKeys.get(url);
    const prevInstances = this._tileTextures.get(url);
    this._tileTextureKeys.set(url, textureKeys);
    const node = this.host.nodes.get(url);
    if (node) {
      node.textureKeys = textureKeys;
    }

    const nextInstances = new Set<Texture>();
    if (textures && textures.length > 0) {
      for (const tex of textures) nextInstances.add(tex);
    } else {
      for (const key of textureKeys) {
        const tex = this.host.textureCache.get(key);
        if (tex) nextInstances.add(tex);
      }
    }
    this._tileTextures.set(url, nextInstances);
    for (const tex of nextInstances) {
      this._texInstanceRefs.set(tex, (this._texInstanceRefs.get(tex) ?? 0) + 1);
    }

    for (const key of textureKeys) {
      this._textureRefs.set(key, (this._textureRefs.get(key) ?? 0) + 1);
    }

    if (prev) {
      for (const key of prev) {
        const cur = this._textureRefs.get(key);
        if (cur === undefined) continue;
        const n = cur - 1;
        if (n > 0) {
          this._textureRefs.set(key, n);
        } else {
          this._textureRefs.delete(key);
          const tex = this.host.textureCache.get(key);
          if (tex && (this._texInstanceRefs.get(tex) ?? 0) <= 0 && (this._inFlightTextures.get(tex) ?? 0) <= 0) {
            tex.dispose?.();
            this.host.textureCache.delete(key);
          }
        }
      }
    }

    if (prevInstances) {
      for (const tex of prevInstances) {
        const cur = this._texInstanceRefs.get(tex);
        if (cur === undefined) continue;
        const n = cur - 1;
        if (n > 0) {
          this._texInstanceRefs.set(tex, n);
        } else {
          this._texInstanceRefs.delete(tex);
          if ((this._inFlightTextures.get(tex) ?? 0) <= 0) {
            this._replacedTextures.delete(tex);
            tex.dispose?.();
            let removedByKey = false;
            if (prev) {
              for (const k of prev) {
                if (this.host.textureCache.get(k) === tex) {
                  this.host.textureCache.delete(k);
                  removedByKey = true;
                }
              }
            }
            if (!removedByKey) {
              for (const [k, cached] of this.host.textureCache) {
                if (cached === tex) this.host.textureCache.delete(k);
              }
            }
          }
        }
      }
    }
  }

  /** 淘汰单块瓦片节点并释放专属纹理；返回这一块的占用量，供 trimBudget 增量扣减 */
  evictTileNode(victim: TileNode): TileFootprint {
    this._invalidateFootprintCache();
    // 摘节点之前按 resident* 的同一套口径算好：stats.memory 优先，没有才遍历对象树
    const triangles = victim.stats?.triangles ?? 0;
    const geometryBytes =
      victim.stats && typeof victim.stats.memory === 'number'
        ? victim.stats.memory
        : estimateObjectGeometryBytes(victim.group);
    let textureBytes = 0;

    this.host.nodes.delete(victim.url);
    victim.group?.parent?.remove(victim.group);
    this.host.onTileRemoved(victim);
    this.host.parentOf.delete(victim.url);

    this.host.stats.tiles = Math.max(0, this.host.stats.tiles - 1);
    if (victim.stats) {
      this.host.stats.meshes = Math.max(0, this.host.stats.meshes - (victim.stats.meshes ?? 0));
      this.host.stats.vertices = Math.max(0, this.host.stats.vertices - (victim.stats.vertices ?? 0));
      this.host.stats.triangles = Math.max(0, this.host.stats.triangles - (victim.stats.triangles ?? 0));
    }

    // 释放此瓦片引用的纹理计数；实例引用与在途预占均归零时才真正从 GPU / 缓存 dispose
    const keys = victim.textureKeys ?? this._tileTextureKeys.get(victim.url) ?? (victim.group?.userData?.textureKeys as string[] | undefined);
    const instances = this._tileTextures.get(victim.url);
    this._tileTextureKeys.delete(victim.url);
    this._tileTextures.delete(victim.url);
    const disposedSet = new Set<Texture>();

    if (instances?.size) {
      for (const tex of instances) {
        const cur = this._texInstanceRefs.get(tex);
        if (cur === undefined) continue;
        const ref = cur - 1;
        if (ref <= 0) {
          this._texInstanceRefs.delete(tex);
          if ((this._inFlightTextures.get(tex) ?? 0) <= 0) {
            textureBytes += estimateTextureBytes(tex);
            this._replacedTextures.delete(tex);
            tex.dispose?.();
            disposedSet.add(tex);
          }
        } else {
          this._texInstanceRefs.set(tex, ref);
        }
      }
    }

    if (keys?.length) {
      for (const key of keys) {
        // ★ 没登记过的 key 一律不碰（见原有注释：防误删共享图集）。
        const cur = this._textureRefs.get(key);
        if (cur === undefined) continue;
        const ref = cur - 1;
        if (ref <= 0) {
          this._textureRefs.delete(key);
          const tex = this.host.textureCache.get(key);
          if (tex) {
            if (disposedSet.has(tex)) {
              this.host.textureCache.delete(key);
            } else if ((this._texInstanceRefs.get(tex) ?? 0) <= 0 && (this._inFlightTextures.get(tex) ?? 0) <= 0) {
              // 只有引用归零、真被 dispose 的那张才算释放；共享纹理还被别的瓦片或在途构建引用时不扣
              textureBytes += estimateTextureBytes(tex);
              tex.dispose?.();
              this.host.textureCache.delete(key);
            }
          }
        } else {
          this._textureRefs.set(key, ref);
          const tex = this.host.textureCache.get(key);
          if (tex && disposedSet.has(tex)) {
            this.host.textureCache.delete(key);
          }
        }
      }
    }
    return { triangles, geometryBytes, textureBytes };
  }

  evictOne(allowUncovered = false, onEvicted?: (fp: TileFootprint) => void): boolean {
    // 只挑安全候选：已被子瓦接手的父瓦 → 叶子。allowUncovered 仅在超出硬上限时开启（内存兜底）
    const victim = this.pickVictim(true, allowUncovered) ?? this.pickVictim(false, allowUncovered);
    if (!victim) return false;
    this.evictAndRelink(victim, onEvicted);
    return true;
  }

  /** 当前驻留瓦片的三角形总数（只算已落地的；在途瓦片还没构建，统计不到） */
  residentTriangles(): number {
    let total = 0;
    for (const node of this.host.nodes.values()) total += node.stats?.triangles ?? 0;
    return total;
  }

  /**
   * 当前数据集驻留的显存与内存总字节数（几何缓冲精确大小 + 纹理显存估计）
   */
  residentMemory(): number {
    return this.residentGeometryBytes() + this.residentTextureBytes();
  }

  residentGeometryBytes(): number {
    let total = 0;
    for (const node of this.host.nodes.values()) {
      if (node.stats && typeof node.stats.memory === 'number') {
        total += node.stats.memory;
      } else if (node.group) {
        total += estimateObjectGeometryBytes(node.group);
      }
    }
    return total;
  }

  residentTextureBytes(): number {
    let total = 0;
    for (const tex of this.host.textureCache.values()) {
      total += estimateTextureBytes(tex);
    }
    return total;
  }

  /** 批量淘汰候选排序比较器：与 pickVictim 的优先级逐字一致（不可见优先 → lastSeen 最旧 → distance 最远） */
  private static _cmpVictim(a: TileNode, b: TileNode): number {
    const av = a.group.visible ? 1 : 0;
    const bv = b.group.visible ? 1 : 0;
    if (av !== bv) return av - bv;
    const al = a.lastSeen ?? -1;
    const bl = b.lastSeen ?? -1;
    if (al !== bl) return al - bl;
    return (b.distance ?? 0) - (a.distance ?? 0);
  }

  /** 单块节点淘汰后的父子重挂（与 evictOne / _reclaimFarSubtiles 共用同一套拓扑维护逻辑） */
  evictAndRelink(victim: TileNode, onEvicted?: (fp: TileFootprint) => void): void {
    const parentUrl = victim.parentUrl ?? this.host.parentOf.get(victim.url);
    const childUrls = getNodeChildUrls(victim);

    const fp = this.evictTileNode(victim);
    onEvicted?.(fp);

    const pendingSiblings = childUrls.filter((u) => u !== victim.url && u !== parentUrl);
    const loadedSiblings = pendingSiblings.filter((u) => this.host.nodes.has(u));
    if (loadedSiblings.length) {
      for (const k of loadedSiblings) {
        const kn = this.host.nodes.get(k);
        if (!kn) continue;
        kn.parentUrl = parentUrl ?? undefined;
        if (parentUrl) this.host.parentOf.set(k, parentUrl);
        else this.host.parentOf.delete(k);
      }
    }
    // 只有当被淘汰节点存在「仍然留驻在 nodes 里」的已加载子瓦时（中间层淘汰），才把子瓦改挂到父级；
    // 淘汰叶子节点时绝不能把叶子的未加载/404 childUrls 写进父级，否则再次拉近会永久跳过该层或卡死在 404。
    if (parentUrl) {
      const pn = this.host.nodes.get(parentUrl);
      if (pn) {
        if (loadedSiblings.length && pendingSiblings.length) {
          const merged = new Set<string>(pn.childUrls ?? []);
          if (pn.childUrl) merged.add(pn.childUrl);
          merged.delete(victim.url);
          for (const k of pendingSiblings) {
            merged.add(k);
            // 未加载兄弟也必须同步更新 parentOf，否则落地后会被误判为孤儿根导致父子 Z-fighting 或过期请求不清理
            if (!this.host.nodes.has(k) && this.host.parentOf.get(k) === victim.url) {
              this.host.parentOf.set(k, parentUrl);
            }
          }
          pn.childUrls = [...merged];
          pn.childUrl = pn.childUrls[0] ?? null;
        } else if (pn.declaredChildUrls && pn.declaredChildUrls.length > 0) {
          // 若父节点曾经因中间层淘汰被改写过 childUrls，且如今其所有运行期子瓦均已卸载，
          // 自动恢复到解析期声明的原始子列表，确保再次拉近永远能从完整 LOD 树细化。
          const curChildren = getNodeChildUrls(pn);
          const anyLoaded = curChildren.some((u) => u !== pn.url && this.host.nodes.has(u));
          if (!anyLoaded) {
            pn.childUrls = [...pn.declaredChildUrls];
            pn.childUrl = pn.childUrls[0] ?? null;
          }
        }
      }
    }
  }

  /**
   * 单一淘汰安全判据（`pickVictim` 与 `trimBudget` 批量快路径共用同一套口径）：
   * - `refined` 必须匹配 `allowRefined`（先淘汰有已加载子瓦的父瓦，再淘汰叶子）；
   * - 非兜底模式（`!allowUncovered`）下，正在显示且处于 incremental/fallback 交叉淡出、
   *   或子瓦未全员可见的节点不可淘汰，防止画面开洞。
   */
  private _canEvict(node: TileNode, allowRefined: boolean, allowUncovered: boolean): boolean {
    const childUrls = getNodeChildUrls(node);
    let refined = false;
    for (let i = 0; i < childUrls.length; i++) {
      const u = childUrls[i]!;
      if (u !== node.url && this.host.nodes.has(u)) {
        refined = true;
        break;
      }
    }
    if (refined !== allowRefined) return false;
    // 根瓦片在仍有驻留子孙时绝不淘汰：它既是整棵子树的拓扑锚点（持有 childUrls），
    // 也是局部子瓦因视锥剔除被淘汰后的粗模回退。若提前淘汰根瓦片，后续部分子瓦出视锥
    // 被淘汰而兄弟子瓦仍驻留时，`_pumpRoots` 会因 activeRoots 拒绝重下根瓦片，导致
    // 再次移回视锥出现永久缺块。只有等所有子孙都卸载（refined === false）且根瓦片自身
    // 不可见时，才允许作为普通叶子淘汰并回收到候选池。
    // 同时，正在显示的根瓦片即使触达 hardCap（allowUncovered）也绝不能淘汰：`_enqueue`
    // 对根瓦片放行，淘汰在显根只会经 `_recycleRoot` 回池并在下一帧立刻重下，造成无限闪烁死循环。
    if (this.host.rootUrls?.has(node.url) && (refined || node.group.visible)) return false;
    if (!allowUncovered && refined) {
      // 阻止无限拍平：如果把当前中间父瓦的子瓦合并给其父节点会使父节点子列表膨胀超过 16 个，
      // 拒绝淘汰该中间父瓦，保持 LOD 四叉树层级完整（防止根瓦片攒出几百个扁平子瓦后任意一块缺失就整片退化）。
      const pUrl = node.parentUrl ?? this.host.parentOf.get(node.url);
      if (pUrl) {
        const pn = this.host.nodes.get(pUrl);
        if (pn && getNodeChildUrls(pn).length + childUrls.length > 16) return false;
      }
      if (node.needRefine === false && !node.group.visible) {
        // 子树已出视锥（自身不可见、needRefine === false 且直接子瓦均不可见）时，应先自底向上淘汰叶子，
        // 避免把视锥外深层叶子倒挂到更高层祖先上。
        let anyChildVisible = false;
        for (let i = 0; i < childUrls.length; i++) {
          const c = this.host.nodes.get(childUrls[i]!);
          if (c && c.group.visible) {
            anyChildVisible = true;
            break;
          }
        }
        if (!anyChildVisible) return false;
      }
    }
    // 父节点本帧仍在请求细化（needRefine === true）且保持正常层级扇出（<= 16）时，
    // 绝不在常规预算下淘汰其直接子瓦：防止父节点粗模重新点亮盖住清晰子瓦或反复重下死循环。
    if (!allowUncovered && !refined) {
      const pUrl = node.parentUrl ?? this.host.parentOf.get(node.url);
      if (pUrl) {
        const pn = this.host.nodes.get(pUrl);
        if (pn?.needRefine === true && getNodeChildUrls(pn).length <= 16) return false;
      }
    }
    if (!allowUncovered && node.group.visible) {
      if (this.host.lodTransition() === 'incremental' || this.host.fallbackNodes?.has(node.url)) {
        return false;
      }
      if (childUrls.length === 0) return false;
      for (let i = 0; i < childUrls.length; i++) {
        const c = this.host.nodes.get(childUrls[i]!);
        if (!c || !c.group.visible) return false;
      }
    }
    return true;
  }

  /**
   * 预算裁剪 —— 必须在可见性算完之后调用（make-before-break）：
   * 新瓦片已经落地、也已经决定由谁负责显示，这时候才把没人依赖的那块裁掉。
   * 只踢「当前不显示」或「位置已被可见子瓦接手」的瓦片；挑不出安全候选时允许
   * 暂时超出预算，等下一帧再裁 —— 宁可多占一会儿内存，也不在画面上开洞。
   *
   * 三条预算并行：瓦片数（`maxTiles`）、三角形总数（`maxTriangles`）与显存字节（`maxMemory`）。
   * `maxTriangles` / `maxMemory` 为 Infinity 时短路，行为与只有瓦片数预算时完全一致。
   * 有限上限下进循环前只统计一次驻留量，之后按淘汰的 footprint 增量扣（#30），
   * 不再每轮重扫全表。
   */
  trimBudget(): boolean {
    const maxTiles = this.host.maxTiles();
    const triangleCap = this.host.maxTriangles();
    const memoryCap = this.host.maxMemory();
    const checkTriangles = Number.isFinite(triangleCap);
    const checkMemory = Number.isFinite(memoryCap);

    const nodesSize = this.host.nodes.size;
    const texSize = this.host.textureCache.size;
    const statsTiles = this.host.stats.tiles;
    const statsTris = this.host.stats.triangles;

    let triangles = 0;
    if (checkTriangles) {
      if (
        !this._triDirty &&
        nodesSize === this._triNodesSize &&
        statsTiles === this._triStatsTiles &&
        statsTris === this._triStatsTriangles
      ) {
        triangles = this._cachedTriangles;
      } else {
        triangles = this.residentTriangles();
        this._cachedTriangles = triangles;
        this._triNodesSize = nodesSize;
        this._triStatsTiles = statsTiles;
        this._triStatsTriangles = statsTris;
        this._triDirty = false;
      }
    }

    let memory = 0;
    if (checkMemory) {
      if (
        !this._memDirty &&
        nodesSize === this._memNodesSize &&
        texSize === this._memTexSize &&
        statsTiles === this._memStatsTiles &&
        statsTris === this._memStatsTriangles
      ) {
        memory = this._cachedMemory;
      } else {
        memory = this.residentMemory();
        this._cachedMemory = memory;
        this._memNodesSize = nodesSize;
        this._memTexSize = texSize;
        this._memStatsTiles = statsTiles;
        this._memStatsTriangles = statsTris;
        this._memDirty = false;
      }
    }

    const isOver = (): boolean =>
      this.host.nodes.size + this.host.pending.size > maxTiles ||
      (checkTriangles && triangles > triangleCap) ||
      (checkMemory && memory > memoryCap);

    if (!isOver()) return false;

    const onEvicted = checkTriangles || checkMemory
      ? (fp: TileFootprint): void => {
          triangles -= fp.triangles;
          memory -= fp.geometryBytes + fp.textureBytes;
        }
      : undefined;

    let removed = false;
    let guard = 0;
    const iterationCap = this.host.nodes.size + maxTiles + 16;
    const hardCap = this.host.hardCap();

    // 批量快速路径：当没有超出 hardCap 且需要淘汰多块不可见叶子时，一次 O(N log N) 扫描排序，
    // 消除 K 次全表 O(N) pickVictim 的 O(K×N) 二次开销。
    // 只有遇到会改变父子拓扑的 refined 节点，或接近 hardCap 边界时，才走单步重扫。
    while (isOver() && guard <= iterationCap) {
      const allowUncovered = this.host.nodes.size + this.host.pending.size >= hardCap;

      // 第一优先级：优先批量淘汰「不可见叶子」（视锥外/远端最重的叶节点）。
      // 这样完全不破坏视口内正在使用的 LOD 树父子层级，避免过早淘汰中间父瓦并把
      // 几十块深层子瓦拍平挂到根瓦片上（拍平后任意一块子瓦未就绪就会令整片根瓦片退回粗模）。
      const invisibleLeaves: TileNode[] = [];
      for (const node of this.host.nodes.values()) {
        if (!node.group.visible && this._canEvict(node, false, allowUncovered)) {
          invisibleLeaves.push(node);
        }
      }
      if (invisibleLeaves.length > 0) {
        invisibleLeaves.sort(TileBudget._cmpVictim);
        let evictedAny = false;
        for (let i = 0; i < invisibleLeaves.length && isOver() && guard <= iterationCap; i++) {
          const nowAllowUncovered = this.host.nodes.size + this.host.pending.size >= hardCap;
          if (nowAllowUncovered !== allowUncovered) break;

          const leaf = invisibleLeaves[i]!;
          if (!this.host.nodes.has(leaf.url)) continue;

          const pUrl = leaf.parentUrl ?? this.host.parentOf.get(leaf.url);
          this.evictAndRelink(leaf, onEvicted);
          removed = true;
          evictedAny = true;
          guard++;

          // 若该叶子是父节点最后一个已加载子瓦，父节点从 refined 降级成叶子，需重扫纳入候选
          if (pUrl && this.host.nodes.has(pUrl)) {
            const pn = this.host.nodes.get(pUrl)!;
            const pChildren = getNodeChildUrls(pn);
            let stillHasChild = false;
            for (let j = 0; j < pChildren.length; j++) {
              const cu = pChildren[j]!;
              if (cu !== pn.url && this.host.nodes.has(cu)) {
                stillHasChild = true;
                break;
              }
            }
            if (!stillHasChild) break;
          }
        }
        if (evictedAny) continue;
      }

      // 第二优先级：无可淘汰的不可见叶子时，再淘汰已由子瓦接手的中间父瓦片
      let didRefined = false;
      const refined = this.pickVictim(true, allowUncovered);
      if (refined) {
        this.evictAndRelink(refined, onEvicted);
        removed = true;
        guard++;
        didRefined = true;
        continue;
      }

      // 第三优先级（仅 allowUncovered 硬上限兜底）：按优先级淘汰剩余叶子
      const leaves: TileNode[] = [];
      for (const node of this.host.nodes.values()) {
        if (this._canEvict(node, false, allowUncovered)) leaves.push(node);
      }

      if (leaves.length === 0) break;
      leaves.sort(TileBudget._cmpVictim);

      let evictedAny = false;
      for (let i = 0; i < leaves.length && isOver() && guard <= iterationCap; i++) {
        // 如果从 allowUncovered=true 降到了 hardCap 以内，必须重新按 allowUncovered=false 筛选
        const nowAllowUncovered = this.host.nodes.size + this.host.pending.size >= hardCap;
        if (nowAllowUncovered !== allowUncovered) break;

        const leaf = leaves[i]!;
        if (!this.host.nodes.has(leaf.url)) continue;

        const pUrl = leaf.parentUrl ?? this.host.parentOf.get(leaf.url);
        this.evictAndRelink(leaf, onEvicted);
        removed = true;
        evictedAny = true;
        guard++;

        // 若该叶子是父节点最后一个已加载子瓦，父节点从 refined 降级成叶子，需重扫纳入候选
        if (pUrl && this.host.nodes.has(pUrl)) {
          const pn = this.host.nodes.get(pUrl)!;
          const pChildren = getNodeChildUrls(pn);
          let stillHasChild = false;
          for (let j = 0; j < pChildren.length; j++) {
            const cu = pChildren[j]!;
            if (cu !== pn.url && this.host.nodes.has(cu)) {
              stillHasChild = true;
              break;
            }
          }
          if (!stillHasChild) break;
        }
      }

      if (!evictedAny && !didRefined) break;
    }

    return removed;
  }

  /**
   * 挑淘汰候选。
   *
   * 顺序是**先父后叶**：子瓦已接手的父瓦本身不参与显示，踢掉是零代价；
   * 反过来先踢可见的叶子会当场开洞、下一帧再请回来（闪）。
   * @param allowRefined false = 只挑叶子；true = 也允许挑「子节点已全部显示」的父瓦片
   * @param allowUncovered true = 允许淘汰「正在显示、但位置还没被子瓦接手」的瓦片。
   *   默认 false：这种瓦片一踢，画面上立刻是一个洞，下一帧调度又会把它请回来补洞，
   *   于是「淘汰 → 开洞 → 回补 → 再淘汰」无限循环 = 屏幕不停闪烁。
   *   只有在实在挑不出安全候选时才允许（否则预算满死锁、相机移到哪都不出图）。
   */
  pickVictim(allowRefined: boolean, allowUncovered = false): TileNode | null {
    let victim: TileNode | null = null;
    for (const node of this.host.nodes.values()) {
      if (!this._canEvict(node, allowRefined, allowUncovered)) continue;
      if (!victim) {
        victim = node;
        continue;
      }
      // 可见性优先于时间戳：没有包围球的瓦片算不出距离，`lastSeen` 天然比别的瓦片旧，
      // 只看时间戳会把「正在显示」的那块先踢掉（开洞 → 回补 → 再踢 = 闪）。
      // 只有不可见的候选分不出来时，才轮到 lastSeen / distance 决定。
      const nodeVisible = node.group.visible ? 1 : 0;
      const victimVisible = victim.group.visible ? 1 : 0;
      if (nodeVisible !== victimVisible) {
        if (nodeVisible < victimVisible) victim = node;
        continue;
      }
      const a = node.lastSeen ?? -1;
      const b = victim.lastSeen ?? -1;
      if (a < b || (a === b && (node.distance ?? 0) > (victim.distance ?? 0))) victim = node;
    }
    return victim;
  }
}
