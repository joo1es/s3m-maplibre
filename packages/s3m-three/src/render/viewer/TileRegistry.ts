/**
 * 瓦片注册 / 注销：把一块已解析的瓦片挂进场景，或从场景里彻底摘掉。
 *
 * 从 `S3MViewer.ts` 搬出来（issue #27 第二轮 P11 阶段），行为逐字未变。
 *
 * 这是全工程最拥挤的一段代码：一块瓦片落地要同时写七个地方 ——
 *   ① `userData`（pickId / datasetId / 棱线标记）
 *   ② 拾取表 `picks.pickables`
 *   ③ SMID 索引 `smidMeshes`
 *   ④ 高度索引 `heights`
 *   ⑤ 点云集合与泼溅重排标记
 *   ⑥ 棱线装饰 `edges`
 *   ⑦ 新瓦片的样式继承（不透明度 / 扁平着色 / 单体 overrides / 选中重放）
 * 注销时这七处要按相反顺序清干净，漏一处就是显存泄漏或「点中的楼淡出后还在拾取」。
 *
 * 之所以能搬：这七处**都是宿主持有的容器**，本模块只操作它们的引用，
 * 自己没有状态（除了一个自增的淡入通道序号）。所以没有把控制流变成回调 ——
 * 注册顺序仍然一眼看完，只是从主类换到这个文件。
 */
import type * as THREE from 'three';
import type { Animator } from '../../anim/Animator.js';
import type { TileNode } from '../../tileset/types.js';
import type { S3MDatasetEntry } from '../DatasetManager.js';
import type { EdgeDecorator } from './EdgeDecorator.js';
import type { HeightIndex } from './HeightIndex.js';
import type { PickService } from './PickService.js';
import type { SelectionDecorator } from './SelectionDecorator.js';
import type { SplatLayer } from './SplatLayer.js';
import type { TilePlacement } from './TilePlacement.js';
import type { FeatureStyleManager } from '../FeatureStyleManager.js';
import { restoreBaseBlendState } from '../StyleMaterial.js';
import type { StyledMaterial, S3MStyle } from '../StyleMaterial.js';
import { isOwnedPointCloudMaterial } from '../PointCloudMaterial.js';
import { datasetOpacityOverride } from '../DatasetStyle.js';
import type { SceneAnchorLike } from '../tilePlacement.js';
import type { MeshUserData, PickResult } from './types.js';
import { clampOpacity, isPointCloudObject, isSharedMaterial, styledMaterialOf } from './materialHelpers.js';

/** `TileRegistry` 需要的宿主入口。全是活引用，只有少量运行期读值需要回调 */
export interface TileRegistryHost {
  readonly animator: Animator;
  readonly picks: PickService;
  readonly edges: EdgeDecorator;
  readonly sel: SelectionDecorator;
  readonly heights: HeightIndex;
  readonly splats: SplatLayer;
  readonly placement: TilePlacement;
  readonly featureStyles: FeatureStyleManager;
  /** 点云网格集合（`THREE.Points`，注册时往里加，注销时摘） */
  readonly pointClouds: Set<THREE.Points>;
  /**
   * 泼溅对象集合（`InstancedMesh`，`userData.isGaussianSplat`）。
   *
   * 和 `pointClouds` 分开：泼溅不是 `THREE.Points`，判定、样式、排序都不同。
   * 以前它哪份集合都没进 → 排序层永远遍历空集 → 泼溅从来没排过。
   */
  readonly splatMeshes: Set<THREE.Object3D>;
  /** smid → 引用它的网格（注销时给「同 smid 的其它网格」兜底查找） */
  readonly smidMeshes: Map<number, Set<THREE.Mesh>>;
  /** 图层当前样式（注册时新瓦片要继承不透明度 / 扁平着色 / 淡入时长） */
  readonly style: S3MStyle;
  /** 图层是否处于「整体半透明」（淡入结束后要恢复到这个基础状态） */
  opacityTransparent(): boolean;
  /** 是否开启瓦片级放置 */
  perTilePlacement(): boolean;
  /** 当前场景锚点（旧口径下算线宽 uniform 用） */
  sceneAnchor(): SceneAnchorLike | null;
  select(result: PickResult | null): void;
  applyPointCloudStyle(points: THREE.Points, selected?: boolean): void;
  indexMeshSmids(mesh: THREE.Mesh): void;
  unindexMeshSmids(mesh: THREE.Mesh): void;
  /** 可选钩子（回归测试会单独 stub 它）；不传时直接走 `picks.releasePickId` */
  releasePickId?(id: number): void;
  /**
   * 释放一块网格的 GPU 拾取材质。可选：不传时（老宿主 / 单测）就留着不释放。
   *
   * 拾取材质由 `Picker` 按需创建并缓存在 `mesh.userData.pickMaterial`，瓦片淘汰
   * 只清 `pickId` 的话，那份 program + uniform 会跟着瓦片一起变成孤儿。
   */
  releasePickMaterial?(mesh: THREE.Object3D): void;
  requestRepaint(): void;
  /** 宿主手势是否进行中（适配层驱动） */
  interacting(): boolean;
  /** 是否开启「手势期间静默」（`calmWhileInteracting`） */
  calmWhileInteracting(): boolean;
}

export class TileRegistry {
  /** 淡入通道序号：用自增序号而不是 pickId，因为 pickId 会被回收复用 */
  private _fadeSeq = 0;

  constructor(private readonly host: TileRegistryHost) {}

  /* ---------------------------------------------------------------- 瓦片注册 */

  registerTile(node: TileNode, entry: S3MDatasetEntry): void {
    // 必须在 add / updateMatrixWorld 之前设置：后者会拿当前 matrix 算 matrixWorld 并缓存
    //
    // ★ 触发条件**不能**是「有没有包围球」。S3M 1.x 的叶子瓦片 XML 是
    //   `<PageLods><Geode>`（外面没有 `<PagedLOD>` 包装），`parseXmlLods` 解析出来
    //   pageLods 为空 → sphere 为 null。而 `entry.root` 上挂着 align 算出来的整体偏移
    //   （索菲亚教堂是 heightRange.min = 119.84），那个偏移是靠 placement 里的
    //   `- datasetOffset` 抵消的。少摆一块，这块就带着偏移显示 —— 实测 L23 整层
    //   因此沉到地下 120 m，且 `localZ - worldZ` 恒等于偏移量。
    //   缺球时用几何包围盒中心兜底；连几何都没有就退回旧口径。
    const center = node.sphere?.center ?? this.host.placement.localCenterOf(node.group);
    if (this.host.perTilePlacement() && center) {
      this.host.placement.apply(node.group, center, entry);
      // ★ 锚点还没就位时 apply 会直接返回（`entry.anchor` 在 `tileset.init()` 之后才赋值），
      //   而 init 会**同步**加载第一块根瓦片 —— 它是数据集里离锚点最近的那块，往往正是
      //   镜头正中的粗模。这块瓦片没记中心就等于没摆，顶点跟着 root 的 align 偏移
      //   沉下去 120 m（索菲亚教堂实测：粗模贴在地面、推近换成细模就正常）。
      //   把中心先记下来，`onReady` 里 `reapply()` 会按已就位的锚点重摆。
      const ud = node.group.userData as { tileCenter?: { x: number; y: number; z: number } };
      if (!ud.tileCenter) ud.tileCenter = { x: center.x, y: center.y, z: center.z };
    }
    // 上面没摆成（关掉本功能 / 缺锚点 / 几何为空）时 matrixAutoUpdate 仍是 true，走旧口径
    if (node.group.matrixAutoUpdate) {
      const sceneAnchor = this.host.sceneAnchor();
      if (sceneAnchor) {
        const sEast = sceneAnchor.meterInMercatorEast ?? sceneAnchor.meterInMercator;
        const sNorth = sceneAnchor.meterInMercatorNorth ?? sceneAnchor.meterInMercator;
        const sUp = sceneAnchor.meterInMercatorUp ?? sEast;
        const c = node.sphere
          ? ([node.sphere.center.x, node.sphere.center.y, node.sphere.center.z] as const)
          : ([0, 0, 0] as const);
        this.host.placement.updateUniforms(node.group, c, [1.0 / sEast, 1.0 / sNorth, 1.0 / sUp]);
      }
    }
    entry.root.add(node.group);
    node.group.updateMatrixWorld(true);
    // 显式初始化正在淡入的网格计数为 0，供 TileVisibility._childFadeProgress O(1) 跳过非淡入瓦片
    (node.group.userData as { _fadingMeshes?: number })._fadingMeshes = 0;

    const hasNativeEdges = node.group.userData.hasNativeEdges === true;
    // forceCpuEdges：无视数据自带的棱线包，改由 CPU 现算。native 是 1px 的
    // LineBasicMaterial，edgeWidth / 外扩 / 单体跟随全都吃不上。
    // gpu 画法由 shader 自己描边，native 线段包同样不能留
    const useNativeEdges = this.host.edges.useNativeEdges(hasNativeEdges);

    for (const child of node.group.children) {
      // 数据自带的棱线包：只跟着 edges 开关显示，不参与拾取、不参与着色
      if ((child as THREE.LineSegments).isLineSegments && (child.userData as MeshUserData).isEdgeLines) {
        // 一律登记：forceCpuEdges 之后又关掉时还要能把它们放出来
        this.host.edges.registerNativeLine(child as THREE.LineSegments, useNativeEdges && this.host.edges.enabled);
        continue;
      }

      // 点云是 THREE.Points 不是 Mesh，但同样要进拾取表、吃不透明度、跟着着色模式走
      const isPoints = isPointCloudObject(child);
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh && !isPoints) continue;
      if (isPoints) this.host.pointClouds.add(child as THREE.Points);
      // 新瓦片里的泼溅实例还没按当前视角排过，下一帧要重排。
      // 注意泼溅是 `InstancedMesh`，`isPoints` 为假，必须单独登记 —— 否则
      // `SplatLayer.sort()` 遍历的集合永远是空的，泼溅一次都不排序。
      if (isPoints) this.host.splats.markDirty();
      if ((mesh.userData as MeshUserData).isGaussianSplat) {
        this.host.splatMeshes.add(child);
        this.host.splats.markDirty();
      }
      const ud = mesh.userData as MeshUserData;
      ud.pickId = this.host.picks.allocPickId();
      ud.datasetId = entry.id;
      ud.nativeEdges = useNativeEdges;
      ud.nativeEdgesRaw = hasNativeEdges;
      this.host.picks.pickables.set(ud.pickId, {
        datasetId: entry.id,
        mesh,
        tile: node.tile,
        skeletonName: ud.skeletonName ?? '',
      });
      this.host.indexMeshSmids(mesh);
      this.host.heights.add(mesh);
      // 点云没有「棱」：给一堆孤立点建 EdgesGeometry 又慢又没意义
      // 点云没有「棱」：给一堆孤立点建 EdgesGeometry 又慢又没意义。
      // 自动描边受三道开关控制：全局 style.edges / 数据集 enableEdges / 地形绿地等关键字跳过。
      this.host.edges.autoDecorate(mesh, entry, useNativeEdges);

      // 新瓦片要继承当前的不透明度与着色方式
      if (isPoints) {
        this.host.applyPointCloudStyle(child as THREE.Points);
      } else {
        const mat = styledMaterialOf(mesh);
        if (mat) {
          // 数据集写了自己的 opacity / shading 就以它为准（patch 优先），否则跟图层
          const dsStyle = entry.options?.style;
          const dsOpacity = datasetOpacityOverride(dsStyle);
          const o = dsOpacity ?? clampOpacity(this.host.style.opacity);
          // 不写 mat.opacity：全局透明度走共享 uOpacity，材质自身 opacity 保留模型自带 alpha
          // 混合开关不能写成 `o < 0.999` 一刀切：材质自身可能是 blend / 顶点 alpha
          // 透明（s3mOpts.transparent，如 SMID 4421），注册时就被这句踩掉，
          // 表现为「刚进去没透明度，切换材质质感重建后才恢复」。
          const keepDepth = this.host.style.depthWrite !== false;
          restoreBaseBlendState(mat, o < 0.999, keepDepth);
          // 数据集覆盖的透明度记在材质上：图层改透明度、淡入结束都不能把它踩回不透明
          if (dsOpacity !== undefined) (mat.userData as MeshUserData).s3mDatasetOpacity = dsOpacity;
          // shading 走共享 uniform（uFlatShading），不写 mat.flatShading / needsUpdate——
          // transparent / depthWrite 也不是 program 决定项，整套样式继承零重编译
          if (mat.userData.uFlatShading) {
            const shading = dsStyle?.shading ?? this.host.style.shading;
            mat.userData.uFlatShading.value = shading !== 'smooth' ? 1 : 0;
            // 记下来：图层再切 shading 时，这块不跟（数据集写过就归数据集）
            if (dsStyle?.shading !== undefined) {
              (mat.userData as MeshUserData).s3mDatasetShading = dsStyle.shading;
            }
          }
          this.host.featureStyles.applyOverridesToMesh(mesh);
          this.startTileFade(mesh, mat);
        }
      }

      // 选中状态也要跟着继承：LOD 细化 / 瓦片重载会换掉 mesh，
      // 不重放就出现「点中的那栋楼一拉近就没高亮了」
      this.host.sel.replayOnto(mesh);
    }
  }

  /**
   * 新瓦片淡入（Bayer 4×4 屏幕空间抖动交叉过渡）。
   *
   * 每块网格有自己的材质实例，给一个逐材质的 `uTileFade`（0 → 1）即可；
   * 抖动丢弃在片元着色器里完成，全程留在不透明通道，**不改 `transparent` / `depthWrite`**——
   * 避免旧版 Alpha 淡入造成的露底变白、自遮挡与结束瞬间切队列闪烁。
   * 同时 `TileVisibility` 会让被替代的父瓦保持可见并写入互补编码 `-(1 + progress)`，
   * 同一像素同一帧父子严格二选一，零 Z-fighting。
   *
   * 通道 key 用自增序号而不是 pickId：pickId 会被回收复用，用它会串到新瓦片上。
   */
  startTileFade(mesh: THREE.Mesh, mat: StyledMaterial): void {
    const duration = this.host.style.fadeIn ?? 0;
    if (duration <= 0) return;
    const uFade = mat.userData.uTileFade;
    if (!uFade) return;

    // 手势期间直接显示，不注册淡入通道。
    //
    // 淡入是「每块瓦片自己一条时间线」：一批瓦片不是同时到的，几十块各从 0 淡到 1，
    // 屏幕上一片碎块各自呼吸 —— 拖拽时最明显，也是「加载和拖拽打架」的观感来源之一。
    // 直接不淡入比调短时长更有效：时长再短，只要各块不同步就还是抖。
    //
    // 开关关闭（默认）时保持旧行为，见 `S3MViewerOptions.calmWhileInteracting`。
    if (this.host.calmWhileInteracting() && this.host.interacting()) {
      uFade.value = 1;
      return;
    }

    uFade.value = 0;

    const parentGroup = mesh.parent;
    const parentUd = parentGroup?.userData as { _fadingMeshes?: number } | undefined;
    if (parentUd && typeof parentUd._fadingMeshes === 'number') {
      parentUd._fadingMeshes++;
    }
    let fadeSettled = false;
    const settleFadeCount = (): void => {
      if (fadeSettled) return;
      fadeSettled = true;
      if (parentUd && typeof parentUd._fadingMeshes === 'number') {
        parentUd._fadingMeshes = Math.max(0, parentUd._fadingMeshes - 1);
      }
    };

    const key = `tile.${++this._fadeSeq}.fade`;
    (mesh.userData as MeshUserData & { _settleTileFade?: () => void }).tileFadeKey = key;
    (mesh.userData as MeshUserData & { _settleTileFade?: () => void })._settleTileFade = settleFadeCount;
    const currentFade = (): { value: number } | undefined => styledMaterialOf(mesh)?.userData.uTileFade;
    this.host.animator.register(key, {
      dim: 1,
      read: (out) => {
        out[0] = currentFade()?.value ?? 1;
      },
      write: (v) => {
        const u = currentFade();
        if (u) u.value = v[0];
      },
    });
    this.host.animator.to(key, 1, {
      duration,
      easing: 'easeOutQuad',
      onComplete: () => {
        const u = currentFade();
        if (u) u.value = 1;
        settleFadeCount();
        (mesh.userData as MeshUserData & { _settleTileFade?: () => void }).tileFadeKey = undefined;
        (mesh.userData as MeshUserData & { _settleTileFade?: () => void })._settleTileFade = undefined;
        this.host.animator.unregister(key);
        this.host.requestRepaint();
      },
    });
  }

  /**
   * 瓦片被淘汰：从拾取表和场景里摘掉，并深度彻底释放所有几何体与材质显存。
   *
   * `entry` 是**可选**的：预算淘汰 / 距离回收走的是 `TileBudget.evictTileNode`，
   * 那边只有 `node`，回调链上根本没有 dataset entry。
   *
   * 以前这里写死 `entry.root.remove(node.group)` —— 那条路径一执行就
   * `Cannot read properties of undefined (reading 'root')`。异常发生在 pickId 清理
   * **之后**，所以画面看着正常，但：
   *   - `evictTileNode` 剩下的纹理引用递减、stats 更新全被跳过（材质不回收）；
   *   - `S3MTileset._reclaimFarSubtiles` 的循环在这里中断，后面的波次不执行；
   *   - 上层那一帧的收尾（重绘请求 / 统计）也一起没了。
   * 症状就是「洞 + 贴图错乱 + 拾取串到别的数据集」。
   *
   * 用 `group.parent` 摘是从场景移除的唯一必要动作，和 `evictTileNode` 里那次幂等。
   */
  /**
   * 单个场景对象的统一销毁入口（瓦片淘汰 `unregisterTile` 与数据集卸载 `removeDataset` 共用）。
   * 收口全部附属资源回收：动画通道、拾取表、拾取材质、棱线/外扩壳、点云/泼溅集合、SMID 索引、
   * 高度索引、单体样式纹理、几何体与非共享材质，杜绝多处清理路径漂移导致显存泄漏。
   *
   * @param transferSelection true（瓦片淘汰）时尝试将选中身份移交至承载同 SMID 的子瓦；false（整数据集卸载）时跳过移交
   */
  disposeObject(child: THREE.Object3D, transferSelection = true): void {
    const obj = child as any;
    if ((child as THREE.LineSegments).isLineSegments && obj.userData?.isEdgeLines) {
      this.host.edges.unregisterNativeLine(child as THREE.LineSegments);
    }
    if (isPointCloudObject(child)) this.host.pointClouds.delete(child);
    if (obj.userData?.isGaussianSplat) {
      this.host.splatMeshes.delete(child);
      this.host.splats.disposeMesh(child);
      if (obj.userData.splatTexture) {
        (obj.userData.splatTexture as THREE.Texture).dispose?.();
        obj.userData.splatTexture = undefined;
      }
      if (obj.userData.splatShTexture) {
        (obj.userData.splatShTexture as THREE.Texture).dispose?.();
        obj.userData.splatShTexture = undefined;
      }
    }
    // 淡入还没结束就被淘汰：把通道收掉，否则会对着已释放的材质继续写
    if (obj.userData?.tileFadeKey) {
      obj.userData._settleTileFade?.();
      obj.userData._settleTileFade = undefined;
      this.host.animator.unregister(obj.userData.tileFadeKey);
      obj.userData.tileFadeKey = undefined;
    }
    if (obj.userData?.pickId != null) {
      this.host.picks.pickables.delete(obj.userData.pickId);
      if (this.host.releasePickId) this.host.releasePickId(obj.userData.pickId);
      else this.host.picks.releasePickId(obj.userData.pickId);
      obj.userData.pickId = undefined;
      obj.userData.s3mEvicted = true;
    }
    // 拾取材质归网格所有，跟着网格一起走（放在 pickId 之后：它按 userData 找人）
    this.host.releasePickMaterial?.(obj);
    if (obj.isMesh) {
      this.host.sel.removeMeshDecorations?.(obj);
      if (transferSelection) {
        const wasSelected = this.host.sel.selectedMeshes.includes(obj);
        if (wasSelected) {
          this.host.sel.selectedMeshes = this.host.sel.selectedMeshes.filter((m) => m !== obj);
        }
        const currentSel = this.host.sel.selection;
        if (currentSel && currentSel.mesh === obj) {
          const smid = currentSel.smid;
          const carrier = (
            smid != null
              ? [...(this.host.smidMeshes.get(smid) ?? [])].find((m) => m !== obj && m.parent)
              : this.host.sel.selectedMeshes.find((m) => m !== obj && m.parent && (m.parent as any).visible) ??
                this.host.sel.selectedMeshes.find((m) => m !== obj && m.parent)
          ) as THREE.Mesh | undefined;
          if (carrier) {
            // 选中身份交给承载同一 smid 的另一块 mesh（通常是接替显示的子瓦）
            this.host.sel.selection = { ...currentSel, mesh: carrier };
            this.host.sel.replayOnto(carrier);
          } else {
            this.host.select(null);
          }
        }
      }
      this.host.edges?.removeEdges?.(obj);
      this.host.unindexMeshSmids(obj);
      this.host.heights.remove(obj);
      this.host.featureStyles.disposeMesh(obj);
      const styled = styledMaterialOf(obj);
      styled?.dispose?.();
    } else if (transferSelection && isPointCloudObject(child)) {
      // 点云不是 Mesh，但同样进过 `selectedMeshes`。漏掉这一支的话，淘汰一块
      // 被选中的点云后集合里留着一份死引用：`uSelMix` 永远是 1，整个场景永久压暗，
      // 而且再也点不亮别的单体。
      if (this.host.sel.selectedMeshes.includes(obj)) {
        this.host.sel.selectedMeshes = this.host.sel.selectedMeshes.filter((m) => m !== obj);
      }
      if (this.host.sel.selection?.mesh === obj) this.host.select(null);
    }
    // 深度释放材质（点云、普通材质、材质数组）
    //
    // 跨瓦片共用的单例（泼溅 / 点云 / 选中外扩）一律不碰：它们不属于这一块瓦片，
    // 销毁它们等于把同场景其他瓦片（甚至其他图层）的 program 和 uniform 一起作废。
    if (obj.material && !isSharedMaterial(obj.material)) {
      if (isOwnedPointCloudMaterial(obj.material)) {
        (obj.material as THREE.Material).dispose();
      } else if (Array.isArray(obj.material)) {
        obj.material.forEach((m: any) => m?.dispose?.());
      } else {
        obj.material.dispose?.();
      }
    }
    // 释放骨骼蒙皮 GPU 骨骼纹理（Three.js SkinnedMesh 渲染期间会分配 skeleton.boneTexture）
    if (obj.isSkinnedMesh && obj.skeleton) {
      obj.skeleton.dispose?.();
    }
    // 释放几何体显存缓冲
    obj.geometry?.dispose?.();
  }

  unregisterTile(node: TileNode, entry?: S3MDatasetEntry): void {
    node.group.traverse((child) => this.disposeObject(child, true));
    // entry 可能不存在（见方法头注释）：从实际父节点摘，别再依赖 entry.root
    node.group?.parent?.remove(node.group);
    entry?.root?.remove(node.group);
  }
}
