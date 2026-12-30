# s3m-three API 参考

> 对应 `s3m-three` 的 `packages/s3m-three/src/index.ts` 导出面

---

## 目录

- [安装](#安装)
- [快速开始](#快速开始)
- [核心概念](#核心概念)
- [`S3MViewer`](#s3mviewer)
- [样式（S3MStyle）](#样式s3mstyle)
- [拾取与属性](#拾取与属性)
- [投影](#投影)
- [业务字段：锚点在库内，对应关系在外部](#业务字段锚点在库内对应关系在外部)
- [动画与过渡](#动画与过渡)
- [三维覆盖物（overlay）](#三维覆盖物overlay)
- [后处理：接管上屏（presenter）](#后处理接管上屏presenter)
- [纯 three.js 使用](#纯-threejs-使用)
- [底层 API](#底层-api)
- [性能调优与显存管理](#性能调优与显存管理)
- [已知限制](#已知限制)
- [数据与许可](#数据与许可)

---

## 安装

```bash
npm install s3m-three three
```

`three` 是 peer 依赖，需要宿主项目自己提供（要求 `>=0.155.0`）。下限取 0.155 是因为该版本把光照默认值切成物理单位，更早的 three 会把方向光放大约 π 倍，白模直接过曝。

本包**不 import 任何地图 API**，宿主无关：可以单独用于任意 three 场景，也可以被上层适配层驱动（MapLibre / Mapbox 用法见 [s3m-maplibre](../s3m-maplibre/docs/API.md)，它内部就是在用本包）。

### TypeScript

包内置类型声明（`dist/index.d.ts`），由 TS 源码直接编译产出，开箱可用。公开 API 会暴露 `THREE.Mesh` / `THREE.Group` 等对象，three 自身不带类型声明，需要另装 `@types/three`。

```ts
import { S3MViewer, S3MTileset, STYLE, type PickResult } from 's3m-three';

// 无 three 依赖的纯解析 / 纯数学子路径（可在 Node / Worker 中单独引入）：
import { parseS3MB, setDracoDecoderLoader, setCrunchDecoderLoader } from 's3m-three/core';
import { analyzeLineOfSight, buildClipPlanes } from 's3m-three/analysis';
import { Animator, Path, easing } from 's3m-three/anim';
```

---

## 快速开始

`S3MViewer` 是把场景、相机、灯光、拾取、选中、样式都封好的宿主无关查看器，只差你自己喂帧：

```js
import * as THREE from 'three';
import { S3MViewer } from 's3m-three';

const renderer = new THREE.WebGLRenderer({ antialias: true });
document.body.appendChild(renderer.domElement);

const viewer = new S3MViewer({
  configUrl: '.../jingmo.scp',
  onRequestRepaint: () => {},        // 接自己的渲染循环
  getBearing: () => 0,               // 可选：让灯光跟着视角走
});
viewer.geo = null;                   // null = 标准 Web 墨卡托兜底；也可注入自定义 GeoAdapter
viewer.mount(renderer.domElement, renderer.getContext());

function tick() {
  const mvp = new THREE.Matrix4();   // 你的 world→clip 矩阵
  const p = camera.position;
  viewer.renderFrame({
    mvp: mvp.elements,
    cameraEnu: [p.x, -p.z, p.y],     // three（y 朝上）→ ENU（z 朝上）
    fovRad: THREE.MathUtils.degToRad(camera.fov),
    canvasHeight: renderer.domElement.height,
  });
  requestAnimationFrame(tick);
}
```

完整可运行版本见仓库 `demo/three.js`（一个文件，含轨道控制、切片统计、样式切换）。

---

## 核心概念

### 坐标链路

```
S3M 顶点（数据集局部 ENU，米）
  → 数据集 Group 偏移：把各数据集锚点对齐到「场景锚点」
  → L 矩阵：ENU → Web Mercator 归一化坐标
  → 宿主传入的 mercator→clip 矩阵
```

three 场景原点固定在**场景锚点**（第一个成功加载的数据集的位置），所有顶点只保留「相对锚点的米」。这是 3D Tiles `RTC_CENTER` 的同类做法，目的是避免 float32 在墨卡托大坐标下抖动。

多数据集叠加时，每个数据集一个 `THREE.Group`，用 `position` 承担锚点差。因此**所有数据集应当位于同一城市量级**（几公里内），跨城市叠加会重新引入精度问题。

### 锚点

锚点来自数据集配置的 `position`，但会做一致性校验：若 `position` 与 `geoBounds` 中心偏差超过 0.5°，判定为生产时的占位脏数据，回退到 `geoBounds` 中心。

回退的前提是 `geoBounds` 本身可用（`usableGeoBounds()`）：字段缺失、非有限值、超出经纬度量级、或**退化成全 0 / 一个点**的都算不可用。这条是踩过坑加的——OSGB 那类配置根本没有经纬度范围，全 0 的框反过来把唯一正确的 `position` 判成异常，结果是视角和模型一起跑到几内亚湾。`getBounds()` 同样只统计可用的框，宁可不移动视角，也不甩到 `(0,0)`。

`position` 有两种写法都认：老数据是 `position.x/y/z` + `units`，v3.01 起改成 `position.point3D.{x,y,z}` + `unit`。第二个键名必须认，否则投影单位是米的数据会被当成度。

OSGB（`SuperMapCache` XML）的配置只给 `<sml:Position>`（经纬度原点）和 `<sml:BoundingBox>`（以原点为中心的**米制**局部盒），解析时按等距圆柱近似反算成 `geoBounds`：`Δlon = x / (111320·cos φ)`、`Δlat = y / 110540`。

### 瓦片与 LOD

配置里的 `tiles`（桌面导出）或 `rootTiles`（iServer，可多棵）是瓦片树入口。LOD 按规范里的 `RangeMode` 判定：

| rangeMode | 含义 | 判定 |
|---|---|---|
| 0 | `Distance_From_EyePoint` | 相机到包围球中心距离 < rangeValue 时细化 |
| 1 | `Pixel_Size_OnScreen` | 包围球投影像素半径 > rangeValue 时细化 |
| 2 | `Geometric_Error` | 规范枚举里没有这一档。按屏幕像素半径近似处理 |

关于 2：线上高斯泼溅与点云服务的 pageLOD 全是这一档，且 `rangeValue` 与包围球半径成固定比例（实测根瓦片 `0.664 / 10.455`、子瓦片 `0.332 / 3.7`，比例都约 0.064），更像「相对屏幕的几何误差」而不是绝对像素。按 1 处理方向是对的（近处细化），只是阈值偏小时会多下几层，用 `lodRangeScale` 收。

多骨架瓦片（每块 geode 一个 pageLOD）的 `sphere` / `rangeValue` 取自其中一块，细化判定是整块瓦片共用的；子引用则会把**每个 pageLOD 的 `childTile` 都收集**进 `childUrls`，所以一层细化会正确扇出到 N 块子瓦。

### 单体化

S3M 瓦片里可能带 `pickInfo`：`SMID → batchId + 顶点区间`。解析时会把它展开成逐顶点的 `aBatchId` 属性，于是 GPU 可以按单体着色、按单体拾取。没有单体化信息的几何 `batchId = -1`，只能整块拾取。

#### batch 粒度：多个 SMID 共用一个 batch

单体化的分辨率只到 **batch**，不是 SMID。实测有数据会把若干相邻铺面合并成一个 batch（白模里甚至 81 个 mesh 共用一个材质码），于是「给 3 号楼单独上色」这件事在几何层面就不成立。

内部规则（确定性的，不再「最后写的说了算」）：

- **任一 SMID 需要隐藏 → 整批隐藏**；
- **颜色 / 抬高取 SMID 最小的那一个**；
- 真的发生时只 `console.warn` 一次，不会每次重写纹理都刷屏。

先摸清数据能细到什么程度：

```ts
const audit = viewer.auditBatches();
// { smids, batches, conflicts: [{ datasetId, batchId, smids }], conflictingSmids }
```

`conflicts` 为空说明这批数据可以放心按单体操作；不为空时，这些单体对应「按 batch 罩层」之类的做法，靠本库的单体化通道做不到。

---

## `S3MViewer`

宿主无关的三维查看器：场景、相机、灯光、uniforms、拾取、选中描边、棱线、高度跟踪、数据集注册全在这里，不依赖任何地图 API。宿主只负责两件事——提供 WebGL 上下文（`mount`）和每帧喂矩阵（`renderFrame`）。

### 构造函数

```ts
new S3MViewer(options?: S3MViewerOptions)
```

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `configUrl` | `string` | — | 单数据集简写 |
| `datasets` | `S3MDatasetOptions[]` | `[]` | 多数据集叠加 |
| `style` | `Partial<S3MStyle>` | 见[样式](#样式s3mstyle) | 初始样式 |
| `ground` | `GroundOptions` | — | 3D 物理地表面 / 基坑开挖配置 |
| `pickable` | `boolean` | `true` | 是否响应拾取 |
| `anchorOverride` | `{ lon: number; lat: number; height?: number }` | 不传 = 关闭 | 给没有地理参考的局部米数据指定经纬度锚点（只对 `configUrl` 单数据集简写生效；多数据集请逐个在 `S3MDatasetOptions.anchorOverride` 上指定）。不传时 config / anchor 解析路径与旧版逐字一致，详见[坐标系与锚点覆盖](#坐标系与锚点覆盖) |
| `autoProjectCrs` | `boolean` | `false` | 单数据集简写专用（默认关闭，不变式 ①）：当 `.scp` 为受支持的投影 EPSG（CGCS2000 3°/6° 带、西安 80、北京 54、UTM、Web Mercator 3857）且单位为 `Meter` 时，自动反算 `position` 与 `geoBounds` 为经纬度，详见[坐标系与锚点覆盖](#坐标系与锚点覆盖) |
| `waterAnimation` | `boolean` | `false` | 单数据集简写专用（默认关闭，不变式 ①）：为 `*.water` 水面几何启用内置动态波纹着色器（双层程序法线 + 菲涅尔高光，由 `renderFrame` 推进 `uTime`）；默认 `false` 保持原有纯色渲染 |
| `maxTiles` | `number` | `64` | 每个数据集驻留瓦片上限，超了淘汰最久没用的（不是停止加载） |
| `maxTriangles` | `number` | `Infinity` | 每个数据集**驻留三角形总数**的软上限（不限制）。`maxTiles` 数不了「一块精模几十万面」，这条按实际面数做刹车，走同一套 make-before-break 淘汰，不开洞 |
| `maxMemory` | `number` | `Infinity` | 每个数据集**驻留显存/内存字节数**的软上限（不限制）。包含几何缓冲精确字节与纹理显存估计，超限走同一套 make-before-break 淘汰，不开洞 |
| `maxGlobalConcurrent` | `number` | `Infinity` | 跨数据集共享的**全局总并发下载上限**（不限制，各数据集独立用 `maxConcurrent`）。多图层同屏建议设为 `6~8` 防打满浏览器连接池，按画面中心优先级跨图层出队 |
| `concurrencyPool` | `ConcurrencyPool` | 内部新建 | 可选外部注入的跨实例共享并发调度池（如 `new GlobalConcurrencyPool(6)`）。主地图与离屏取景/多 `S3MViewer` 传入同一实例即可共用并发额度；单实例 `dispose()` 不销毁外部池 |
| `tileTimeoutMs` | `number` | `15000` | 单块瓦片与 `.texblock` 子图集下载防半开连接超时（毫秒）。内网代理卡尾包时可设 `6000~8000` 快速熔断重试；`<= 0` 或非有限值归一为 `15000` |
| `tileCache` | `boolean \| IndexedDBTileCacheOptions \| TileCache` | `undefined` | 本地持久化瓦片缓存（默认关闭）。传 `true` 或配置对象开启内置双表 IndexedDB（`tiles` + `meta`，touch 零写放大、裁剪零反序列化、遇 `QuotaExceededError` 紧急裁掉最旧 50% 叶子并重试）+ Worker 异步落盘缓存（自动剥离动态 token，按「叶子 0 → 共享图集 1 → Root 根瓦片 2」分层加权 LRU 淘汰） |
| `totalMaxTiles` | `number` | — | 多数据集全局驻留瓦片总预算；开启后在可见数据集间动态均衡分配，防止叠加爆显存 |
| `lightingPreset` | `'default' \| 'supermap'` | `'default'` | 光照预设；`'supermap'` 对齐官方 iClient3D 观感（同时切到 `direct` 颜色管线），显式 `light` 字段仍优先生效 |
| `light` | `LightOptions` | — | 场景光照配置，可配环境光与主平行光的颜色、强度、模式与方位角/高度角 |
| `toneMapping` | `THREE.ToneMapping` | `THREE.NoToneMapping` | 色调映射模式（避免 ACESFilmic 压暗暗部及导致建筑与底图色差），可显式指定 `ACESFilmicToneMapping` 等 |
| `toneMappingExposure` | `number` | `1.0` | 色调映射曝光度 |
| `polygonOffset` | `{ factor: number; units: number }` | — | 三角面材质深度偏移（共面摩尔纹 / 重合面归属的人工定序），数据集级可覆盖 |
| `maxConcurrent` | `number` | `4` | 每个数据集并发请求数 |
| `unsupported` | `'warn' \| 'throw' \| 'silent'` | `'warn'` | 图层级降级处置策略（数据集级可覆盖），见[降级上报](#降级上报degradations) |
| `authenticate` | `AuthenticateFn` | — | 鉴权适配钩子（全局默认，数据集级可覆盖）：所有主线程请求（`/config`、瓦片、`.texblock`、棱线、属性查询）发出前统一改写 URL 或附加 Header，支持 401 重试上下文 `ctx.lastStatus` 续期 |
| `useWorker` | `boolean` | `true` | 用 Web Worker 解析经典 `.s3mb` 瓦片（inflate / Draco / MeshOpt 全在 Worker 跑，主线程只做 fetch 与几何组装）；Worker 不可用或崩溃时自动永久降级主线程。S3MBLOCK 路径仍主线程解析 |
| `compressAttributes` | `boolean` | `false` | 硬件归一化顶点属性压缩（默认关闭，不变式 ①）：`aColor` 用 `Uint8Array×4` normalized（省 75%）、`normal` 用 `Int16Array×3` normalized（省 50%，精度 ~0.002°）、`aBatchId` 在 Int16 范围内用 `Int16Array`（省 50%，超界自动回退 Float32）；典型瓦片总顶点属性显存与 Worker 传输体积省 ~38%，可在数据集级覆盖 |
| `pickCacheSize` | `number` | `0` | GPU 拾取局部区域缓存边长（像素，默认 `0` 关闭，不变式 ①）。传 `>= 2`（推荐 `32` 或 `64`）时，首次拾取渲染并回读 `P×P` 局部 ID 补丁；相机/画布/场景未变时补丁内连续 Hover 拾取 O(1) 命中，零重绘、零同步 `readPixels` GPU 停顿；瓦片、样式（含 `selectElevation`）、选区、裁剪与动画变更自动失效缓存；运行时可用 `setPickCacheSize()` 开关与 `invalidatePickCache()` 手动失效 |
| （随 `useWorker`）纹理解码 | `boolean` | `true` | DXT / CRN / WEBP 纹理解码与 `.s3mb` 解析共用同一个 Worker（`core/TextureDecode.ts` 三方共用同一份实现，WEBP 走可 transfer 的 ImageBitmap）；失败自动回主线程，产物逐字节一致 |
| （随 `useWorker`）几何组装 | `boolean` | `true` | 顶点解交错 / 法线计算 / 同材质合批合并（`core/TileGeometry.ts`）随解析在 Worker 完成，主线程只做 three 对象包装；Worker 不可用时主线程跑同一份实现，产物一致 |
| （随 `useWorker`）DXT 压缩直传 | 自动 | 自动 | 宿主 GL 同时支持 `WEBGL_compressed_texture_s3tc`(+srgb) 时，dxt1/dxt5（含 CRN 转码产物）不解码直接 `CompressedTexture` 上传，显存与上传带宽降为 1/4~1/8；块长与 4×4 对齐公式不符、flipY 图集、移动端无扩展时自动回退 RGBA 解码 |
| `perTilePlacement` | `boolean` | `true` | 瓦片级切平面放置与拾取反解（**默认开启**）。每块瓦片用自身中心纬度计算墨卡托比例与反解拾取，消除「全场景共用一个常量切平面」在大范围（距场景锚点 20 km 处 0.26% 误差，约 26 m；200 km 处 2.8 km）下的累积尺度误差与拾取偏移。逆矩阵自动缓存在瓦片 group 上避免拾取性能损耗。可显式传 `false` 回退旧版单一全场景切平面（下游若缓存了旧坐标或与旧数据对齐时使用） |
| `bakeMercator` | `boolean` | `undefined`（自动） | 全球大尺度下逐顶点烘焙精确 Web 墨卡托偏移（Issue #15）。消除大范围单瓦片内因墨卡托纬度非线性缩放导致的视差游动与呼吸效应。默认 `undefined`：当瓦片集根节点包围球半径 > 25 km 时自动启用；<= 25 km 时保持关闭（顶点 buffer 逐字节与旧版相同）。传 `true` / `false` 强制开关 |
| `lodRangeScale` | `number` | `1.0` | LOD 切换距离缩放系数，> 1 更倾向保留粗模，< 1 提前细化 |
| `lodTransition` | `'binary' \| 'incremental'` | `'binary'` | LOD 细化过渡策略。`'binary'`（默认）：整节点二值切换，所有子瓦片全部就绪或失败后整块替换；`'incremental'`：增量细化（primary / fallback 双列表 + LEQUAL 深度推移），子瓦片就绪一个显示一个，未就绪区域由最近父瓦片（fallback）垫底填充，消除整块跳变与慢 child 阻塞，极端角度接缝无缝衔接且不出洞 |
| `fallbackOffset` | `{ factor?: number; units?: number }` | `{ factor: 1, units: 2 }` | 增量细化模式下 fallback 兜底瓦片的材质深度偏移系数，向远处推移深度配合 gl.LEQUAL 消除共面 z-fighting |
| `cullRefine` / `frustumCullRefine` | `boolean` | `false` | **细化**视锥剔除（Issue #25，`frustumCullRefine` 为等价别名，两者取或）：开启后视野外的瓦片不再请求与细化子瓦片，减少转头与大范围场景下的无效下载、Worker 解码与显存上传。默认 `false`（不变式 ①，保持全向加载）。**它只管请求，不管绘制**——「画不画」由 `S3MViewer` 每帧按宿主 MVP 算正确视锥后剔除（Issue #36，默认生效），两者互相独立 |
| `calmWhileInteracting` | `boolean` | `true` | **手势期间静默**：宿主拖拽 / 缩放 / 旋转进行中时，暂停新瓦片入队并跳过瓦片淡入，松手后的下一帧自动补齐。解决「边拖边加载」——拖拽时视野每帧都变、触发的请求最多，而解析 / 建几何 / 传纹理都在主线程，正好和拖拽渲染抢同一个线程。代价是松手后晚一个 LOD 周期才补精度。**默认 `true`**（0.4.x 起）——旧默认是「先做功能、没考虑手感」，纠正它是把交互优先摆正；要边拖边细化显式传 `false`。适配层负责判定「用户手势」：MapLibre 的 `easeTo` / `flyTo` 也触发 `movestart`，程序驱动的镜头巡游期间**不应**暂停。运行时用 `setInteracting(true/false, kind?)` 通知 |
| `adaptiveInteraction` | `boolean \| AdaptiveInteractionOptions` | `false` | **自适应交互细化与 CPU 帧预算保护**（默认 `false`，严守不变式 ①）：开启后取代全量硬冻结——滚轮/双指缩放期（`kind='zoom'`）保持**包围球半径感知的画面中心凹预取**（边缘仍静默，大建筑贴近镜头时恒给满分权重）并在主线程充裕且无待传分带 RGBA 纹理时每帧软提交 1 块，实现边拉近边更新高清材质；内置 **EMA/P95 监控、单帧尖峰熔断与连续帧间隔（`maxFrameIntervalMs`，默认 34ms ≈ 29.4 FPS，兜底弱核显/少核机掉帧）双保险迟滞恢复**；多数据集配合 `loadPriority` 按优先级抢占并发槽与提交名额；停稳后缩短静默窗（默认 24ms）并按帧余量每帧放行最多 3 块。可通过 `getDiagnostics().cpuGuard` 观测 |
| `lodPixelRatioCap` | `number` | `Infinity` | LOD 判定屏幕高度的 **DPR 上限**（不截断）。默认按 `canvasHeight` 物理像素算，与官方 `calcPixFromCam` 同口径；3x DPR 手机上由此会多细化、多拉瓦片，传 `2` 即按「CSS 高度 × 2」截断 |
| `anisotropyCap` | `number` | `Infinity` | 各向异性过滤上限（不封顶 = 取 GPU 最大值，通常 16）。移动端封到 4 / 8 肉眼通常无差，采样成本明显下降。**图层级**：运行时 `setAnisotropyCap()` 会立刻应用到已上传纹理（改采样参数 + 重传，不重解码、不重载瓦片），图集纹理恒为 1 |
| `maxTextureSize` | `number` | `Infinity` | 纹理长边像素上限（不限制）。非图集的 RGBA / WebP 产物按 2× 盒式滤波减半到上限内；DXT 压缩直传与图集不受影响。**图层级**，但只影响之后解码的纹理（已解码的不重解） |
| `maxImageCache` | `number` | `128` | 纹理缓存条数上限。一条 = 一张已解码的瓦片纹理，1024² RGBA 约 4MB，128 条即约 512MB 显存；低端设备 32~48。LRU，降下来下次淘汰时释放 |
| `materialQuality` | `'pbr' \| 'lambert'` | `'pbr'` | 光照模型。`lambert` 用 `MeshLambertMaterial` 替换 PBR，去掉 GGX 与环境球谐，片元约省一半；白模 / 纯色 / 按高度着色几乎无差。**图层级**：同页多个图层各用各的，互不覆盖；不传则跟随模块级默认（`setMaterialQuality`）。只影响之后创建的材质 |
| `colorPipeline` | `'linear' \| 'direct'` | `'linear'` | 颜色管线。`direct` = 官方 iClient3D 的 sRGB 直乘（同时关掉纹理解码），`lightingPreset: 'supermap'` 会选它。**图层级**：同页多图层各用各的；已加载瓦片可运行时 `setColorPipeline(q, { duration })` 走 fade-through 平滑切过去（重建材质 + 重传纹理，不重下瓦片） |
| `motionBlur` | `{ mode?: 'afterimage' \| 'velocity'; damp?: number \| 'auto'; maxOffset?: number }` | 不传 = 关闭 | 可选的运动模糊后处理（**默认关闭**，不传时渲染路径与旧版逐字一致）。低端 / 移动设备低帧率下，用帧间残影在感知层面填补卡顿与边缘闪烁。`afterimage`（缺省）= 当前帧 + 上一帧全屏混合，几乎零边际 GPU 成本；`velocity` = 按上一帧 ↔ 当前帧相机矩阵逐像素反推屏幕速度、沿速度方向 8 tap 采样（方向感知，只覆盖相机运动）。`damp` 为拖尾长度（仅 afterimage），`'auto'`（缺省）按实时 FPS 收敛为 `0.55^(60/fps)`（封顶 0.92）—— 拖尾长度按**时间**恒定，帧率越低 damp 越小，低帧率下反而几乎不拖；数值钳 [0, 0.98]；`maxOffset` 为拖影上限（仅 velocity），速度向量的最大屏幕偏移按绘图缓冲宽度的百分比计，缺省 `0.05`，数值钳 [0, 1]。运行时 `setMotionBlur(null)` 关闭并释放 RT。仅 WebGL2（WebGL1 静默回退直渲）；已知限制：拖影只在当前帧几何覆盖范围内（合成 quad 依赖本帧深度保住遮挡正确性）；RT 用 HalfFloatType 存线性值（高光不被 clamp，代价是三张全屏纹理显存 ×2） |
| `depthMode` | `'scene' \| 'clear' \| 'auto'` | `'scene'` | 本层绘制前深度缓冲处理策略。`'scene'`（默认）：保留宿主深度，建筑/管线等离散对象受地形正常遮挡；`'clear'`：先清深度再画，贴地倾斜摄影/开挖地表/大范围 DEM 化模型消除共面 z-fighting；`'auto'`：按 ground 覆盖或数据集类型自动推断 |
| `buildTile` | `BuildTileFn \| null` | — | 自定义瓦片构建器（测试 / 服务端渲染时注入） |
| `attributes` | `AttributeQueryOptions` | — | 可选的 iServer 数据服务配置，配了才能用 `colorByField()` 等便利方法；不配就自己取数 + `setFeaturesStyle()`，见[业务字段](#业务字段锚点在库内对应关系在外部) |
| `onRequestRepaint` | `() => void` | — | 宿主请求重画的信号：纯 three 宿主接自己的渲染循环 |
| `getBearing` | `() => number` | — | 地图朝向（弧度），让灯光跟着视角走；不传则灯光方向固定 |
| `onStats` | `(s: Stats) => void` | — | 统计更新 |
| `onReady` | `(entry) => void` | — | 某个数据集就绪 |
| `onPick` | `(f: PickResult \| null) => void` | — | 拾取结果 |
| `onError` | `(e: unknown) => void` | — | 瓦片加载 / 解析错误 |
| `prewarmShading` | `boolean` | `true` | 首帧后自动预热另一种 `shading` 变体，避免首次切换时现场编译着色器卡一帧。见[样式过渡](#样式过渡) |

`configUrl` 与 `datasets` 二选一；同时给时以 `datasets` 为准。

### 挂载与帧驱动

```ts
mount(canvas: HTMLCanvasElement, gl: WebGLRenderingContext | WebGL2RenderingContext): void
unmount(): void
renderFrame(opts: {
  mvp: ArrayLike<number>;              // 宿主本帧的 world→clip 矩阵（ Mercator 归一化 → clip ）
  cameraEnu: [number, number, number]; // 相机在场景 ENU 中的位置（米）
  fovRad: number;                      // 本帧垂直视场角（弧度）
  canvasHeight: number;                // 绘图缓冲高度，供 LOD 屏幕误差计算
}): boolean                            // 返回 true = 本帧有变化，宿主应继续驱动下一帧
prewarmShading(): Promise<void>        // 手动预热另一种 shading 变体（默认已在首帧后自动做一次）
```

`mvp` 由宿主负责给出：地图宿主（如 s3m-maplibre）从 `render()` 入参提取；纯 three 宿主用自己的投影 × 视图矩阵。viewer 会在其后再乘 ENU → Mercator 矩阵，所以**传进来的 mvp 作用在 Mercator 归一化坐标上**，不是场景米制坐标。

`geo` 是可写的 `GeoAdapter | null`：`null` 用内置的墨卡托兜底（`worldFromLngLat` / `lngLatFromWorld`），地图宿主注入适配器以支持任意 CRS / 自定义投影。

内置兜底使用高精度 **WGS84 椭球模型**（$a=6378137, f=1/298.257223563$）：
- `worldFromLngLat` 返回带有各向异性尺度的对象：`{ x, y, z, meterInMercatorEast, meterInMercatorNorth, meterInMercatorUp, meterInMercator, altitude }`
  - 东西向尺度对应卯酉圈半径 $N(\varphi) = a / \sqrt{1 - e^2 \sin^2\varphi}$：$1 / (2\pi N \cos\varphi)$
  - 南北向尺度对应子午圈半径 $M(\varphi) = a(1 - e^2) / (1 - e^2 \sin^2\varphi)^{3/2}$：$1 / (2\pi M \cos\varphi)$
  - 竖直向高程尺度 `meterInMercatorUp` **取宿主口径的球面 3857**：$1 / (2\pi R \cos\varphi)$，$R = 6378137$（`mercatorUnitPerMeterUp()`）
  - `meterInMercator` 保留作为向前兼容属性，取值从旧版球面近似 $1/(2\pi R\cos\varphi)$ 升级为真实的 WGS84 椭球东向尺度（属于精度修正，默认生效且更精准）
  - 彻底消除传统单标量模型在南北/东西方向上 0.4%~0.67% 的各向异性拉伸与米级系统残差。
- **为什么竖向单独走球面**：横向（东/北）由**经纬度网格**约束 —— 底图瓦片按经纬度铺，模型顶点的经纬度由 `enuToLngLat`（椭球积分）算出，所以「ENU 米 → 墨卡托」这条捷径必须用同一套 $N/M$，否则模型与底图错开 0.14%（东西）/ 0.26%（南北）。竖向没有经纬度约束，口径由宿主定：宿主把 z 列乘 `pixelsPerMeter`，而 `pixelsPerMeter = mercatorZfromAltitude(1, lat) · worldSize`，归一化后正是 $1/(2\pi R \cos\varphi)$。用椭球 $N$ 会让楼高多出 0.138%。
- 包导出了高精度大地测量工具：`primeVerticalRadius`, `meridianRadius`, `mercatorUnitPerMeterUp`, `enuToLngLat`, `lngLatToEnu` 及 `WGS84_A`, `WGS84_E2`, `MERCATOR_R` 常量。

### 数据集管理

```ts
addDataset(ds: S3MDatasetOptions): Promise<S3MDatasetEntry>
removeDataset(id: string): void
clearDatasets(): void
setDatasetVisible(id: string, visible: boolean): void
recomputeAnchors(): void                    // CRS 切换 / geo 重注入后重算锚点与 offset
getDatasetHeight(id?: string): number
setDatasetHeight(idOrHeight: string | number, heightOffset?: number): void
setDatasetAlign(idOrAlign: string | DatasetAlignment, align?: DatasetAlignment): void
computeAlignOffset(tileset: S3MTileset | null, align?: DatasetAlignment): number
```

```ts
interface S3MDatasetOptions {
  id: string;                           // 唯一标识
  name?: string;                        // 展示名
  configUrl: string;                    // .scp 地址
  visible?: boolean;                    // 默认 true
  maxTiles?: number;                    // 覆盖 viewer 级配置
  maxGroupCache?: number;               // S3MBLOCK 组缓存 LRU 条数上限（默认 24）
  heightOffset?: number;                // 初始应用层垂直附加偏移（米，在 align 基准之上）
  align?: DatasetAlignment;             // 垂直对齐基准（'origin' | 'bottom' | 'top' | 'center'）
  anchorOverride?: AnchorOverride;      // 局部平面工程数据显式经纬度锚点覆盖
  autoProjectCrs?: boolean;             // 自动反算受支持的投影 EPSG（默认 false）
  nonBlockingInit?: boolean;            // 默认 false；true = 解析完 config 即返回，首块根瓦片异步入队流式加载
  style?: Partial<S3MStyle>;            // 数据集级外观覆盖（patch 合并），默认跟随图层
  renderOrder?: number;                 // 数据集之间的绘制顺序，默认 0
  polygonOffset?: { factor: number; units: number }; // 覆盖图层级材质深度偏移
  enableEdges?: boolean;                // 是否允许对该数据集自动构建 CPU 棱线（默认 true）
  waterEffect?: boolean;                // 是否自动解析数据集级 *.water 附件（默认 true）
  waterAnimation?: boolean;             // 为 *.water 水面启用内置动态波纹着色器（默认 false）
  useWorker?: boolean;                  // 覆盖图层级 Worker 开关
  compressAttributes?: boolean;         // 覆盖图层级硬件归一化顶点属性压缩开关
  unsupported?: UnsupportedPolicy;      // 覆盖图层级降级处置策略
  authenticate?: AuthenticateFn;        // 覆盖图层级鉴权钩子
}
```

**数据集级样式**是 patch 合并：数据集写过的字段优先，没写的继续跟随图层级 `setStyle`（实现上只有被覆盖的键才分裂 uniform，其余与图层共用同一个对象，所以图层改色仍然自动生效，也不引入逐帧成本）。

- 支持：`mode` / `colorA` / `colorB` / `colorC` / `floorHeight` / `texMix` / `roofThreshold` / `ambientGain` / `metalness` / `roughness` / `opacity` / `dimFactor` / `shading`。
- 不支持：`edges`、选中态与描边（`selectColor` / `selectMode` / `outline*` / `dimOthers`）—— 棱线 / 描边材质是整层一份，仍跟图层走；点云（3DGS）也不跟数据集样式。
- `style` 是静态配置：图层 `setStyle` 不会改数据集已覆盖的键。

**`renderOrder`** 只决定数据集之间的先后，瓦片级 `100 + depth` 的相对关系不变（内部按 `renderOrder * 1000` 平移）。两个边界：只在**同一透明度批次**内有效（three 先画不透明再画透明，不透明数据集永远画在透明数据集之前）；同一数据集的瓦片之间不按它排序。运行时用 `setDatasetRenderOrder(id, order)` 调整。

`addDataset` 在 `mount()` 之前调用会抛错（此时还没有 WebGL 上下文）。

**垂直高程的两个独立通道**：

| 通道 | 含义 | 改它会影响什么 |
|---|---|---|
| `baseAlignOffset` | 由 `align` 语义算出的基准偏移（`'origin'` / `'bottom'` / `'top'` / `'center'`） | 换基准时自动重算，用户偏移原样保留 |
| `userOffset` | 应用层设置的附加偏移（贴地高程、手动微调） | `setDatasetHeight` 只改这一项 |

最终落位 = `baseAlignOffset + userOffset`。

`setDatasetHeight(id, h)` 语义是**「在当前 align 基准之上再抬升 h 米」**，不覆盖 align 基准。所以把模型贴到真实地面高程（`setDatasetHeight(id, 40)`）不会破坏 `align='top'` 的「顶部对齐地表并下沉」语义；`setDatasetAlign` 切换基准时手动偏移也原样保留。

`getDatasetHeight(id?)` 返回的是 `userOffset`（不含 align 基准）。

### 样式与棱线

```ts
setStyle(patch?: Partial<S3MStyle>, transition?: TransitionOptions): void
getStyle(): S3MStyle & { modeLabel: string }
setOpacity(opacity: number, transition?: TransitionOptions): void
setEdges(edges: EdgesOption, transition?: TransitionOptions): void
```

`transition` 用来给能插值的字段加过渡，语义见[动画与过渡](#动画与过渡)；不传则和旧版一样即时生效。

`setStyle` 是**合并**语义，只传要改的字段。除了 `shading`（编译期宏，需重编译着色器）、`edges` / `edgeThreshold` / `forceCpuEdges`（结构变更，走 `setEdges` / 重建棱线）之外，其余字段都是 uniform / 材质状态更新，热切换成本很低。

棱线优先用**数据自带的棱线包**（`primitiveType === 13` 的索引包）：解析时就建好 `LineSegments`，开关只是切 `visible`，成本为零。数据里没有时才用 `EdgesGeometry` 在 CPU 端现算（8ms 一帧切片，超过 12 万索引直接跳过）。棱线画成**屏幕空间等宽线**（`packages/s3m-three/src/render/EdgeLines.ts`）：WebGL 的 `lineWidth` 恒定 1px，只有把每条棱摊成面向屏幕的四边形才能真的调粗细。

`setEdges` 收 `boolean | 'line' | 'offset' | 'hull' | 数组`：`'offset'` 让折边线沿边法线外推（不再被面的明暗吃掉），`'hull'` 走背面外扩轮廓（白模 + 卡通描边），数组可叠加。细节见[棱线画法](#棱线画法edges)。

数据自带棱线包时 `edgeWidth` / 外扩 / 单体跟随都不生效（那是 `LineBasicMaterial`）；要这些能力就把 `style.forceCpuEdges` 打开，改由 CPU 现算。

> 注意：棱线包**不能**当三角面画。把它当 `TRIANGLES` 提交，每条棱线都会被连成一根几十上百米的尖刺。

### 光照控制 (Adjustable Lighting)

```ts
setLight(patch: Partial<LightOptions>): void
getLight(): LightOptions
```

```ts
interface LightOptions {
  /** 环境光颜色，默认 0xffffff */
  ambientColor?: number | string;
  /** 环境光强度，默认 0.8 */
  ambientIntensity?: number;
  /** 主平行光颜色，默认 0xffffff */
  mainColor?: number | string;
  /** 主平行光强度，默认 0.9 */
  mainIntensity?: number;
  /**
   * 光照模式：
   * - 'headlamp': 头灯模式（默认）。平行光方向随相机视线/地图航向角 (bearing) 旋转，始终保持从观察者斜上方照射。
   * - 'fixed': 固定世界坐标方位。模拟真实太阳光照射，方位角与高度角在世界空间保持固定。
   */
  mode?: 'headlamp' | 'fixed';
  /** 方位角（弧度，默认 0.5）。headlamp 模式为相对视线夹角；fixed 模式 0 为正北 */
  azimuth?: number;
  /** 高度角/仰角（弧度，默认 0.8，约 46°） */
  altitude?: number;
}
```

调用 `setLight` 会即时更新场景光源并自动触发重新绘制（`triggerRepaint()`）。

### 金属度 / 粗糙度与环境贴图

```ts
viewer.setStyle({ metalness: 0.85, roughness: 0.25 });
await viewer.setEnvironment('/env/city_2k.hdr', 1.0); // 等距柱状图（2:1），null = 关闭
```

- `metalness` / `roughness` 走共享 uniform（`uMetalness` / `uRoughness`），注入在
  `metalnessmap_fragment` 之后改写 `metalnessFactor` / `roughnessFactor`：不重建材质、
  不重编译 program，可以进 `setStyle` 的过渡通道逐帧插值。
- **不传 = 不覆盖**（内部用 `-1` 当哨兵），保持数据自身的口径：`metalness` 恒 0，
  `roughness` 由 S3M 的 `shininess` 映射（常见 0.95）。
- 只有 `materialQuality: 'pbr'`（默认）支持；`'lambert'` 模板里没有这两个 chunk，注入是 no-op。
- **图层级**：两个 uniform 是每个 viewer 自己的一份，同页多个图层互不影响。
- 过渡起点取数据侧常见值（`roughness` ≈ 0.95、`metalness` = 0），不是 0 —— 否则
  `setStyle({ roughness: 0.2 }, { duration })` 会先跳到 0 再爬回来。
- ⚠️ 金属几乎没有漫反射，**没有环境贴图时 `metalness` 一高就整片发黑**，只剩平行光的
  高光点。先 `setEnvironment()` 挂一张等距柱状图（内部会转成 PMREM 预滤波），
  强度由 `scene.environmentIntensity` 控制。

### 颜色管线（`linear` / `direct`）与过渡

```ts
new S3MLayer({ colorPipeline: 'direct' });          // 建图层时定档（图层级）
await layer.setColorPipeline('direct', { duration: 400 });  // 运行时平滑切
```

- `'direct'` = 官方 iClient3D 的 sRGB 直乘管线（贴图字节值不解码 → 常数 Lambert 直乘
  → 输出前抵消 OETF），`lightingPreset: 'supermap'` 会同时选它并把各向异性收回 1。
- 切换牵扯三样东西：材质宏（换 program）、纹理 `colorSpace`（重传）、各向异性档位。
  **都不需要重新下载瓦片** —— 改完 `needsUpdate` 重传一次像素即可。
- `duration > 0` 走 fade-through：压暗（`uFade` 到 0.35）→ 同一帧里换管线 → 亮回来。
  不做逐像素混合：两条管线的差异有一部分在采样端（硬件 sRGB 解码 vs 原始字节），
  要混合就得让贴图恒为原始字节并在片元里手动解码，那会改掉默认路径的采样数学。
- 同页多个图层各持自己的管线，`setColorPipeline` 只影响本层。
- `setAnisotropyCap()` 同样即时生效（改采样参数 + 重传），不再"只影响之后创建的纹理"。

### 单体样式与状态

```ts
setFeatureStyle(smid: number, style: FeatureStyle): void
setFeaturesStyle(smids: number[], style: FeatureStyle): void
getFeatureStyle(smid: number): FeatureStyle | null
getFeatureStyles(): Map<number, FeatureStyle>
removeFeatureStyle(smid: number): void
clearFeatureStyles(): void
flushOverrides(): void          // 手动刷脏标记（紧接着读纹理 / 截图 / 导出前用）
getAllMeshes(): THREE.Mesh[]    // 当前驻留的全部网格
```

`FeatureStyle.opacity` 支持单体独立透明度（batch 粒度）：写入状态纹理第 2 行 alpha，片元里与全局透明度、贴图 alpha 叠乘。约定 `0 < opacity < 1` 生效，`opacity <= 0` 等价 `hidden`，`1` / 不传 = 不覆盖；有淡化单体时该块材质自动开混合，清除后还原为全局透明度语义。与 LOD / 拾取 / 描边兼容（淡化只是改像素 alpha，不参与深度剔除）。

### 字段着色 / 过滤 / 抬高

```ts
setAttributeSource(options: AttributeQueryOptions | null): void
getLoadedSmids(): number[]
auditBatches(): BatchAudit
getThematicField(): string | null
setThematicColors(colors: Map<number, string> | null, field = 'custom'): void
clearThematic(): void
getFilterField(): string | null
filterByField(options: FieldFilterOptions): Promise<FieldFilterResult>
clearFieldFilter(): void
getElevationField(): string | null
elevateByField(options: FieldElevationOptions): Promise<FieldElevationResult>
setThematicElevation(elevations: Map<number, number> | null, field = 'custom'): void
clearThematicElevation(): void
colorByField(options: ColorByFieldOptions): Promise<ThematicResult>
setFilter(filter: S3MFilter | null): void
getFilter(): S3MFilter | null
clearFilter(): void
```

详见[业务字段](#业务字段锚点在库内对应关系在外部)。

### 3D 物理地表与基坑

```ts
setGroundMode(mode: GroundMode): void
setGroundOpacity(opacity: number): void
setGroundOcclude(enabled: boolean): void
setExcavationBounds(bounds: [number, number, number, number] | null): void
```

自带的物理地表网格锚定在**场景 ENU 高程**，解决的是「模型自身地上 / 地下结构的物理覆盖与透视关系」（地铁站、基坑这类数据没有真实地表 DEM 可用）：

- `'translucent'` 半透明地表，地下结构透过地表显现（遮挡默认关闭）
- `'excavate'` 基坑范围内片元 `discard` ⇒ 挖空井口，坑外地下部分被地表挡住（遮挡默认开启）

**遮挡是独立开关**（`ground.occlude` / `setGroundOcclude`），且**与地表模式解耦**：`mode: 'none'` 时也可以单独开启 —— 不显示任何地表，只留一块隐形地面把地面以下切掉。它由一块 `colorWrite = false`、`renderOrder = -1000` 的纯深度代理完成——遮挡是在片元绘制那一刻由深度测试决定的，半透明覆盖网格排在 transparent 队列末尾，写不写深度都挡不住已经画完的建筑。开挖模式下代理会在坑口同步开洞，否则井口就白挖了。

**地表高度默认跟随主数据集抬升量**（`ground.trackHeight`，默认 `true`）：贴地时模型整体抬到地面高程，切割面必须跟到同一高程，否则整个模型被齐根切掉。设为 `false` 则钉死在当前高度——高程调整只动模型不动切割面，适合「调埋深 / 控制切掉多少」的交互。

它与 MapLibre terrain 不存在替代关系，但也不是互斥的两套机制：两者都只是往同一个深度缓冲里写深度，谁更近谁赢。terrain 表达「真实世界地面的起伏遮挡」，物理地表代理表达「模型自身的一刀切地上 / 地下语义」——平面表达不了山体那种半山腰遮挡，而地形已写入更近深度的像素上，平面代理也写不进去。贴地（`setDatasetHeight`）后物理地表网格的高度会跟随主数据集的抬升量自动同步，保证覆盖关系不错位。

### 拾取与空间查询

```ts
pick(x: number, y: number): PickResult | null
pickPosition(x: number, y: number): { lngLat: [number, number]; altitude: number; point: [number, number, number] } | null
drillPick(x: number, y: number, limit?: number): PickResult[]
getRayAt(x: number, y: number): THREE.Ray | null
select(result: PickResult | null, opts?: { silent?: boolean; transition?: number | TransitionOptions }): void
getFeatureBounds(smid: number): [[number, number], [number, number]] | null
setPickCacheSize(size: number): void                   // 运行时开关/调整 Hover 拾取区域缓存边长（0 = 关闭，2~256 = 启用）
readonly pickCacheSize: number                         // 当前 Hover 拾取区域缓存边长（0 = 未开启）
invalidatePickCache(): void                            // 主动令 GPU 拾取区域缓存失效
```

坐标是**相对 canvas 左上角的 CSS 像素**（宿主适配层负责把鼠标事件换算过来）。返回值结构见[拾取与属性](#拾取与属性)。

拾取走 GPU：把「物体编号 + batchId」编码成 RGBA 渲染到 **1×1** 离屏目标再读那一个像素——viewport 仍是整块画布、原点平移到点击点，于是整幅画面按原样光栅化，只有点击点那一格落在目标上。代价与三角面数无关，且天然只命中最前面的可见面。

### 三维空间分析（量算 / 通视 / 裁剪）

```ts
measureDistance(a: LngLatAlt, b: LngLatAlt): { distance3D; distanceHorizontal; heightDiff }
measurePolyline(points: LngLatAlt[]): { length3D; lengthHorizontal }
measurePolygon(points: LngLatAlt[]): { area3D; areaHorizontal; perimeter }

lineOfSight(a: LngLatAlt, b: LngLatAlt, opts?): {
  visible: boolean; distance: number; blockedDistance: number | null;
  blockedPoint: [number, number, number] | null; visibleRatio: number;
}

setClipping(opt: ClipOptions | null): void      // 平面 / Box / 十字
readonly clipping: ClipOptions | null

skyline(opts?: { width?; height?; step? }): SkylineResult | null
viewshed(opts: { origin: LngLatAlt; radius: number; grid?; eyeHeight?; size? }): ViewshedResult | null
```

- 入参是**经纬度 + 绝对高程**，直接用 `pickPosition(x, y)` 的返回值；交互（取点、拖拽、标签、撤销）属于应用层，不进库。
- 纯数学部分（距离 / 面积 / 通视判定 / 半空间生成）导出在 `s3m-three` 根上，**不依赖 WebGL**，可以在 Worker 或服务端复用。
- 面积有两套口径：`area3D` 是坡面真实面积（Newell 法），`areaHorizontal` 是水平投影（鞋带公式）。建筑面积、用地面积按后者。
- `lineOfSight` 走 CPU 射线求交（`Raycaster` 打全部 pickable mesh），几十万面是几十毫秒量级，适合点击式查询；要拖拽时逐帧刷新得等深度图批量采样版本。
- 裁剪是**图层级**的（每个 `S3MLayer` 一个 `WebGLRenderer`，平面挂在它的 `clippingPlanes` 上），同页其它图层不受影响。传 `null` 取消。
- **高斯泼溅同样响应这组平面**：显示与拾取两套 `SplatMaterial` 都开了 three 的标准 clipping，按高斯中心整片剔除（不做片元级软裁）；GPU 拾取复用同一个 renderer，因此也点不中被切掉的高斯。
- **两个已知边界**：① 只做「切掉」不做**封口**，剖开后看到的是空壳/背面；② 半空间求交只能表达凸区域，凹多边形裁剪需要多组并集，three 的 `clippingPlanes` 表达不了。
- **分析范围只包含 S3M 场景里的几何**：MapLibre 底图地形与 MVT 建筑不在这个场景里，不参与遮挡判断。

**天际线 / 360° 可视域**（P1）走的是「一次离屏深度 pass + CPU 归约」：

- `skyline()`：用当前视角渲染一张 `RGBADepthPacking` 深度图，按列取最上面的几何像素，
  反投影成（方位角, 仰角）。一次调用 = 一趟额外渲染 + 一次全图回读，**不要每帧调**，
  相机停下后算一次。精度由 `width` 决定（640 宽 ≈ 0.56°/列）。
- 结果里除了角度，还有 `screen`（每列天际线像素的**归一化屏幕坐标** `[x0,y0,x1,y1,…]`）
  和 `hasGeometry`（纯天空列）。要在**地图上描天际线**，直接用这两个：
  深度图本来就是屏幕空间的产物，换算成角度只为读数，画线再投影一次反而多一层误差。
  `hasGeometry = 0` 的列必须断开，否则线会横穿天空掉到画面底部。
- 天际线绑定位姿：镜头一动就作废，应用层要在 `movestart` 清掉、`moveend` 按需重算。
- `viewshed()`：从观察点朝 6 个方向各渲染一次「到观察点的距离」，再在 CPU 上对
  地面网格逐格比较，返回 `raster`（1 可见 / 0 遮挡 / -1 无效）。一次调用 = 6 趟渲染 + 6 次回读，
  成本明显更高，只在点击/松手时算。
- 两者都**不做建筑立面逐像素着色**（那要把立方体深度注入每种材质的 shader）。
- 已知限制：`overrideMaterial` 换材质时**实例化网格（点云/树木）不参与遮挡**。

#### 分析范围：只含 S3M 场景，底图内容要外围自己补

`skyline()` / `viewshed()` / `lineOfSight()` 都只看 **S3M 场景里的几何**：

- MapLibre 的 `fill-extrusion` 建筑、terrain 地形不在 three 场景里，**不参与遮挡**；
- raster 底图本来就没有高度，没什么可参与；
- 也**读不到** MapLibre 的深度：自定义图层画在主 framebuffer 里，帧内拿不出来；而深度 pass 用的是自己的 FBO + `overrideMaterial`，两套深度不共享。

要「整座城市的天际线」，只能**复制一份几何**进来。这一步属于外围，库提供两个必要的原语：
`lngLatToPoint()`（经纬度 → 场景 ENU）和 `include`（只参与这一趟深度渲染的额外几何）。

```ts
// 1) 从底图矢量源取当前视野的建筑（高度字段各家不同，见下面的坑）
const feats = map.querySourceFeatures('openmaptiles', { sourceLayer: 'building' });

// 2) 轮廓 → 场景 ENU → 挤出
const proxy = new THREE.Group();
for (const f of feats) {
  const h = Number(f.properties.render_height ?? f.properties.height ?? 0);
  if (!(h > 0)) continue;
  const shape = new THREE.Shape(
    f.geometry.coordinates[0].map(([lng, lat]) => {
      const p = layer.lngLatToPoint({ lng, lat, altitude: 0 });
      return new THREE.Vector2(p[0], p[1]);
    })
  );
  proxy.add(new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false })));
}

// 3) 只喂给这一趟深度渲染：不进主渲染，不会和 MapLibre 重复画
const r = layer.skyline({ width: 1280, height: 720, include: [proxy] });
```

`include` 的语义：对象在采集期间临时挂进 viewer 场景，采集完立刻摘掉
（已经有 parent 的会被跳过）。`viewshed()` 同样支持这个参数。

**三个坑**：

1. **高度字段口径不统一** —— `render_height`（OpenMapTiles）/ `height`（OSM 原始）/ `building:levels × 3`，
   要和底图样式里 `fill-extrusion-height` 的表达式保持一致，否则会出现「分析里有一栋、画面上没有」。
2. **要素会重复** —— `querySourceFeatures` 返回当前视野内所有已加载瓦片的要素，跨瓦片边界的建筑会出现多次，
   需要按 id 或几何去重，否则代理几何叠在一起（对天际线无害，对统计有害）。
3. **代理 ≠ 画面** —— 底图如果用了 `fill-extrusion-height` 插值或 terrain 抬升，代理和实际渲染会有偏差；
   要完全一致，就得让底图建筑也由自己渲染，那已经超出「分析」的范围了。

`demo/analysis.html` 里有可运行的例子：「含底图天际线」（只喂分析）+「显示代理」（把代理塞进画面看效果）。

```ts
type ClipOptions =
  | { type: 'plane'; normal: [number, number, number]; point: [number, number, number] }
  | { type: 'box'; a: [number, number, number]; b: [number, number, number] }
  | { type: 'cross'; center: [number, number, number]; keepX: 1 | -1; keepY: 1 | -1;
      horizontal?: boolean; keepZ?: 1 | -1 };
```

法线一律指向**保留侧**（与 three 的 `Plane` 口径一致：`normal·p + constant >= 0` 保留）。

### LOD 与统计

```ts
setLodRangeScale(scale: number, datasetId?: string): void
readonly lodRangeScale: number
readonly lodTransition: 'binary' | 'incremental'
setLodTransition(mode: 'binary' | 'incremental'): void
setCullRefine(enabled: boolean): void             // 细化视锥剔除开关，默认 false
readonly cullRefine: boolean
setCalmWhileInteracting(enabled: boolean): void   // 手势期间静默（暂停细化 + 跳过淡入），默认 true
readonly calmWhileInteracting: boolean
setAdaptiveInteraction(opt: boolean | AdaptiveInteractionOptions): void // 自适应交互细化与 CPU 帧预算保护，默认 false
readonly adaptiveInteraction: boolean
setInteracting(on: boolean, kind?: InteractionKind): void // 适配层通知「用户手势开始 / 结束」（可选区分 zoom / pan），开关关闭时无副作用
readonly interacting: boolean
prewarmStyleVariants(modes?: StyleMode[]): Promise<void>  // 预编译「以后会用到的着色模式」的 program
setLodPixelRatioCap(cap: number): void        // Infinity = 不截断（默认）
readonly lodPixelRatioCap: number
setMaxTriangles(n: number, datasetId?: string): void   // Infinity = 不限制（默认）
readonly maxTriangles: number
setMaxMemory(bytes: number, datasetId?: string): void  // 显存字节上限，Infinity = 不限制（默认）
readonly maxMemory: number
setMaxGlobalConcurrent(limit: number): void            // 跨数据集全局总并发上限，Infinity = 不限制（默认）
readonly maxGlobalConcurrent: number
setTileTimeoutMs(ms: number, datasetId?: string): void // 单瓦片/子图集防半开超时（ms），默认 15000
readonly tileTimeoutMs: number
getDiagnostics(): ViewerDiagnostics                    // 轻量只读运行态诊断快照（active/queued/heldCommits/timedOut/prunedStale/hardCapBlocked/tileCache）
clearTileCache(): Promise<void>                        // 一键清空本地持久化瓦片缓存（未启用时无操作）
evictHidden(options?: { keepRoots?: boolean }): number // 回收全部隐藏数据集的瓦片显存与缓存（keepRoots=true 保留根瓦片轮廓）
trimMemory(options?: { datasetId?: string; includeVisible?: boolean; keepRoots?: boolean }): number // 主动显存/内存瘦身入口
setAnisotropyCap(cap: number): void           // Infinity = 取 GPU 最大值（默认）；即时应用到已上传纹理
readonly anisotropyCap: number
setMaxTextureSize(n: number): void            // Infinity = 不限制（默认）
readonly maxTextureSize: number
setPickCacheSize(size: number): void          // Hover 拾取区域缓存边长（像素），0 = 关闭（默认）
readonly pickCacheSize: number
invalidatePickCache(): void                   // 主动失效 GPU 拾取区域缓存
readonly maxImageCache: number
setDepthMode(mode: DepthMode): void            // 运行时调整深度处理策略（'scene' | 'clear' | 'auto'）
readonly depthMode: DepthMode                  // 当前深度策略
setMotionBlur(cfg: MotionBlurOptions | null): void  // 运行时开关运动模糊；null = 关闭并释放 RT 显存
readonly motionBlur: MotionBlurOptions | null       // 当前配置（归一化后的副本）
setPresenter(p: ViewerPresenter | null): void      // 接管上屏做自己的后处理，见[后处理](#后处理接管上屏presenter)
readonly presenter: ViewerPresenter | null         // 当前接管者；null = 由库自己合成
readonly stats: Stats
readonly fps: number
getBounds(): [[number, number], [number, number]] | null  // 合并经纬度范围
```

`lodPixelRatioCap` 只在**有限值**时才去读 `canvas.clientHeight`，默认状态下不产生任何额外开销；离屏 canvas（`clientHeight` 为 0）自动退回物理像素口径。截断会把每块瓦片的屏幕投影放大同样倍数，几何误差与纹理密度同步变差，取舍见[性能调优](#性能调优与显存管理)。

```ts
interface Stats {
  tiles: number; loading: number; failed: number;
  meshes: number; vertices: number; triangles: number; datasets: number;
  /** GPU 侧观测，没有渲染器（未 mount / 纯解析）时恒为 0 */
  drawCalls: number; programs: number; textures: number; geometries: number;
  /** 场景里出现过的降级项（跨数据集去重）。空数组 = 所有数据的能力都完整实现了 */
  degradations: DegradationKind[];
}
```

`S3MTileset.pendingWork` 是给**宿主帧链**用的数字：排队待请求 + 在途 + 退避待重试。

```ts
readonly pendingWork: number   // 0 = 这一轮彻底干完了，宿主可以停下不再请求帧
```

为什么需要单独一个值：`stats.loading` 只涵盖「正在飞的请求」。可重试的失败（5xx / 超时 / 网关抖动）会进 `_retryAt` 退避，此时 `loading` 已经是 0，但 `update()` 下一轮还要把它们重新入队。宿主若是**按需渲染**（Mapbox GL 就是这样，没人 `triggerRepaint()` 就一帧都不出），只看 `loading` 就会在退避期停止驱动 —— 一停帧 `update()` 不再跑，退避的瓦片永远不再入队，画面永久停在当前这一级。所以 `S3MViewer.renderFrame()` 的续帧判定是：

```ts
stats.loading > 0 || pendingWork > 0
```

两个边界：

- **404 / 410 不计入**：那是 `MissingTileError`（`permanent = true`），直接判 failed、不退还，`pendingWork` 立刻归零 —— 一张永久失效的瓦片不该让地图永远重绘。
- 退避**到期那一刻仍然计入**（它只是「等下一帧再来一轮」），续帧不会在到期前断掉。

### 降级上报（degradations）
**「解析不了」应该抛错，「解析得了但画不出该有的样子」必须显式说出来。** 后者最容易被写成静默降级 —— 用户看到一个能跑但不对的画面，会去怀疑数据、怀疑网络、怀疑显卡，很难怀疑到「这个分支还没做完」。

目前只有一类：

| kind | 数据 | 现状 |
|:---|:---|:---|
| `gaussian-splatting-points` | 3DGS（`dataType = "3DGaussianSplatting"`） | **按 Points 渲染**。只在数据声明是 3DGS、骨架里却真的没有 `gsScale` / `gsRotation` 两条流时才触发；量化格式早已标定，MeshOpt（u8 log）与 Draco（f32 直读）两种压缩都走正常泼溅路径，见 FORMAT-NOTES 第九节 |

三层可见，任选自己需要的：

1. **`ParsedTile.degradations`** —— 单块瓦片，解析期打标。只有真的命中才写字段，非 3DGS 数据的 `ParsedTile` 形状与旧版逐字一致。
2. **`stats.degradations`** —— 整个场景，跨数据集去重。状态栏 / 诊断面板直接读它，不必翻 console。
3. **`console.warn`** —— 首次遇到告警一次。同一类只报一次：一个 3DGS 服务一上来几十块瓦片都是同一个原因，不去重会把真正有用的日志冲掉。

处置策略 `unsupported`（默认 `'warn'`），图层级和数据集级都能配，数据集优先：

```ts
new S3MLayer({ /* ... */, unsupported: 'warn' })          // 图层级默认
viewer.addDataset({ /* ... */, unsupported: 'throw' })    // 数据集级覆盖
```

| 值 | 行为 | 适用 |
|:---|:---|:---|
| `'warn'`（默认） | 首次告警一次，照常出图 | 大多数情况。**不传参时的渲染路径与旧版逐字未变**，只是多一条日志 |
| `'throw'` | 拒绝这类瓦片，标 `permanent` 不重试（不会在重试里空转） | 宁可不出图，也不要出一张看不出是错的图 |
| `'silent'` | 只进 `stats.degradations`，不告警 | 已经自己接管提示的 UI |

纯函数 `planDegradations(incoming, known, policy)` 也导出了，需要自定义聚合（比如按数据集分行显示）时可以直接用。

### 坐标系与锚点覆盖

`s3m-three` 默认假定 `.scp` 的 `position` 是 WGS84 经纬度（度）+ 高程米，瓦片顶点是相对
该锚点的局部 ENU 米。官方规范允许任意 CRS（`crs: epsg:xxxx` / `wkt:...`），
并且 `position.unit` 可以是 `Meter`。本库提供两套 opt-in 能力（均默认关闭，不变式 ①）：

```ts
// 1. 显式把局部米原点挂到指定经纬度（适合 epsg:0 无地理参考的纯平面工程坐标）
new S3MViewer({
  configUrl: './sculpture.scp',
  anchorOverride: { lon: 116.4581, lat: 39.9123, height: 0 },
});

// 2. 自动反算已知投影 EPSG（CGCS2000 3°/6° 带 4513–4554 / 4491–4512、
//    西安 80、北京 54、UTM 32601–32760、Web Mercator 3857）
new S3MViewer({
  configUrl: './cgcs2000-city.scp',
  autoProjectCrs: true,
});

// 3. 独立调用或注册自定义 EPSG 反算器（如接入 proj4 处理任意地方坐标系）
import {
  readSpatialReference,
  applyAnchorOverride,
  reprojectConfigToGeographic,
  projectToLonLat,
  isSupportedProjectedEpsg,
  registerCrsConverter,
} from 's3m-three';
const ref = readSpatialReference(config);        // { crs, epsg, unit, wkt, isGeographic }
const patched = applyAnchorOverride(config, { lon: 116.4581, lat: 39.9123 });
const geo = projectToLonLat(4547, 500000, 2500000); // → { lon, lat }
registerCrsConverter(99999, (x, y) => ({ lon: ..., lat: ... }));
```

`applyAnchorOverride` 与 `reprojectConfigToGeographic` 均为纯函数：改写 `position` 并同步平移/反算 `geoBounds`，不修改入参。
`S3MTileset.init()` 在传了 `anchorOverride` 时优先应用手动锚点，否则在 `autoProjectCrs: true` 且 EPSG 受支持时自动反算。

`S3MTileset.spatialRef` 是 getter（不占实例公共字段，避免挤掉
`tileset-api-surface` 的快照），`init()` 后可读。非地理数据且未传
`anchorOverride` / `autoProjectCrs` 时 `init()` 会 `console.warn` 一次 —— 旧版会静默把米当度，
模型形状完全正常却整块落在错误位置，比报错更难查。数值口径保持不变（不变式 ①）。

**边界**：`lon / lat / height` 非有限或超范围抛 `RangeError`；`height` 省略按 0。
`anchorOverride` / `autoProjectCrs` 只对 `configUrl` 单数据集简写生效；用 `datasets: [...]`
时请在每个 `S3MDatasetOptions` 上单独指定，避免一个锚点搬走全部数据集。

---

## 投影

```ts
// S3MViewer 不提供投影切换：内核只消费宿主传入的 mvp。
// 需要正交时由宿主自行替换 mvp；s3m-maplibre 的 S3MLayer 封装了 setProjection(..., transition?)。
```

内核只消费宿主给的 `mvp`；正交 MVP 由宿主在传入前自行替换，数学工具（`buildOrthoMVP` / `extractFovRadians` / `extractNearFar` / `extractProjectionMatrix`）从本包导出，见[投影](#投影)。

### 等待空闲（截图 / 智能体采集）

```ts
isIdle(): boolean
waitForIdle(options?: WaitForIdleOptions): Promise<WaitForIdleResult>

interface WaitForIdleOptions {
  settleMs?: number;                 // 连续空闲多长时间才算稳定，默认 300ms（<=0 归一为 0）
  timeout?: number;                  // 兜底超时，默认 15000ms（Infinity 不限时）
  onInteract?: 'reset' | 'abort';    // 等待期间用户拖拽策略：默认 'reset'（重等新视口）；'abort' 立刻返回 'interrupted'
  signal?: AbortSignal;              // 外部取消信号，触发后返回 'aborted'
  hostReady?: () => boolean;         // 宿主附加就绪判据（S3MLayer 自动接入 map.loaded() && !map.isMoving()）
  pollIntervalMs?: number;           // 轮询间隔，默认 50ms
}

interface WaitForIdleResult {
  status: 'idle' | 'timeout' | 'interrupted' | 'aborted' | 'disposed';
  elapsedMs: number;
  interacted: boolean;               // 期间是否发生过用户手势（reset 模式也能感知画面曾被拖动）
  stats: Stats;
}
```

- 综合检查：手势 / 相机静止、着色器预热完成、全部可见数据集 `.scp` 初始化完成、`pendingWork === 0`（含在途、排队、退避重试与 `heldCommits` 提交闸门）、`loading === 0 && ready === required`、无在途分带纹理上传、无 `tile.*.fade` 瓦片淡入动画（业务层无限循环动画不阻塞）。
- `unmount()` / `dispose()` 时会立即结清全部在途 `waitForIdle()` 并返回 `{ status: 'disposed' }`，避免 Promise 永久挂起。

### 释放

```ts
dispose(): void
```

---

## 样式（S3MStyle）

```ts
interface S3MStyle {
  mode: S3MStyleMode;
  colorA: string;       // 白膜基色；顶/侧分色中的顶面色；高度渐变低端色
  colorB: string;       // 顶/侧分色中的侧立面色；高度/楼层渐变高端色
  colorC: string;       // 动态扫描色 / 复合渐变高端色
  selectColor: string;  // 选中单体高亮色
  floorHeight: number;  // 楼层估算层高，默认 3.2
  speed: number;        // 动态扫描速度倍率
  opacity: number;      // 0.05 ~ 1
  shading: 'flat' | 'smooth';
  dimOthers: boolean;   // 选中时压暗其他建筑
  outline: boolean;     // 选中单体描边
  outlineStyle?: 'edges' | 'hull'; // 描边画法：'edges' 单体棱线（默认）| 'hull' 背面外扩轮廓
  outlineColor?: string;  // 描边颜色，默认跟随 selectColor
  outlineWidthPx?: number; // 选中棱线粗细（像素，默认 3），仅 outlineStyle: 'edges'
  outlineWidth?: number;   // 外扩轮廓粗细（米，默认 0.9），仅 outlineStyle: 'hull'
  edges: EdgesOption;   // 全局棱线：boolean | 'line' | 'offset' | 'hull' | 数组
  edgeColor: string;    // 棱线颜色
  edgeWidth?: number;   // 全局棱线粗细（像素，默认 1.2）
  edgeOpacity?: number; // 棱线透明度（0.1 ~ 1.0），默认 0.45
  edgeThreshold?: number; // 棱线临界角（度，默认 55）：相邻面法线夹角超过它才描边，调大滤掉浅坡
  edgeOffset?: number;  // 折边线沿边法线外推距离（米，默认 0.15），仅 edges 含 'offset'
  edgeHullWidth?: number; // 背面外扩轮廓厚度（米，默认 0.9），仅 edges 含 'hull'
  forceCpuEdges?: boolean; // 忽略数据自带的棱线包，一律 CPU 现算（默认 false）
  roofThreshold?: number; // 顶面法线判定阈值，默认 0.65
  metalness?: number;   // 金属度 0~1，不传 = 保持数据自身（0）。pbr 才有意义，见「金属度 / 粗糙度与环境贴图」
  roughness?: number;   // 粗糙度 0~1，不传 = 保持数据自身（shininess 映射，常见 0.95）
  fadeIn?: number;      // 新瓦片淡入时长（毫秒，默认 0 = 关闭）
}
```

### 棱线画法（`edges`）

`edges` 从 boolean 扩成了 `boolean | EdgeStyle | EdgeStyle[]`，默认 `false`（不开）。

| 取值 | 效果 | 代价 |
|---|---|---|
| `true` / `'line'` | CPU 折边线（旧口径，行为逐字不变） | 焊合 + 折边判定 + 每段 4 顶点几何 |
| `'offset'` | 折边线 + 沿「边法线」外推 `edgeOffset` 米，线不会被面的明暗吃掉 | 同上，多一条 `aNormal` 属性 |
| `'hull'` | 背面外扩轮廓（选中侧 `outlineStyle: 'hull'` 的整场景版）：顶点沿法线鼓 `edgeHullWidth` 米、只画背面 | 不建新几何，只是把网格多画一遍 |
| `'gpu'` | **后处理描边**：法线 + 深度渲进 RT，全屏 Sobel 找折边与轮廓 | 零 CPU 成本、线宽像素级可控；代价是几何多渲一遍（无贴图无光照）+ 一次全屏 pass，且**只支持 WebGL2** |
| `['line', 'hull']` | 折边线 + 外扩轮廓叠加 | 两者之和 |

几条口径：

- `'offset'` 隐含折边线：外推是折边线的修饰，不是另一种线。
- `'gpu'` 是**后处理**，不在材质里求导：`dFdx` 只在 2×2 quad 内求差，quad 里跨出三角形的像素是同一三角形的外推值，所以片元着色器看不到三角形边界（平面着色几何的折边恰好就是三角形边界，实测法线导数恒为 0）。实现见 `render/GpuEdgePass.ts`：
  1. 用 `MeshNormalMaterial` 覆盖材质把场景渲进 RT（颜色 = 法线，深度 = 深度纹理）；
  2. 全屏 quad 按 `edgeWidth` 像素采样 4 邻域，取「法线差 / 相对深度差」的最大值当描边；
  3. `gl_FragDepth` 写回该像素深度并开 `depthTest` —— 所以被地形 / 底图挡住的地方描边也会被挡住。
  `edgeWidth` 在这里是采样偏移（线宽 ≈ 2×），`edgeThreshold` 是折边敏感度。可以和 `'line'` 叠加（`['gpu', 'line']`）。WebGL1 上自动跳过。
- 数组顺序无关、重复值无副作用；未知值（宿主传错字符串）一律当关，不抛错也不误开。
- 换画法（`line` ↔ `hull` ↔ `offset`）是结构变更，会先拆掉旧装饰再重建；同一画法重复设置不重建几何，滑块逐帧调样式也不卡。
- 外扩轮廓对**实例化几何跳过**：壳是 mesh 的子节点，不吃 `instanceMatrix`，硬挂会让所有实例的壳叠在原点。
- `forceCpuEdges: true` 时无视数据自带的棱线包（`primitiveType 13`），一律 CPU 现算 —— 那批 native 棱线是 `LineBasicMaterial`，线宽恒 1px，`edgeWidth` / 外扩 / 单体跟随全都吃不上。代价是 CPU 要按 8ms 一帧切片建线。

### 着色模式

| 常量 | 值 | 说明 |
|---|---|---|
| `STYLE.WHITE` | 0 | 白模：忽略贴图与顶点色，纯色 + 光照 |
| `STYLE.TEXTURE` | 1 | 原色：贴图 × 顶点色 |
| `STYLE.SOLID` | 2 | 单色（`colorA`） |
| `STYLE.HEIGHT` | 3 | 按高度连续渐变（`colorA` → `colorB`） |
| `STYLE.FLOORS` | 4 | 按楼层离散分层，层高取 `floorHeight` |
| `STYLE.BATCH` | 5 | 按单体自动分配色相 |
| `STYLE.DYNAMIC` | 6 | 动态扫描：底色按高度渐变 + 扫描线自下而上循环 |
| `STYLE.TOP_SIDE` | 7 | 顶面/侧面分色：顶面（`colorA`）与立面/侧面（`colorB`）智能分色 |
| `STYLE.CUSTOM` | 8 | 自定义复合模式：顶面分色 + 侧立面高度渐变 |

所有模式都在同一个 `MeshStandardMaterial` 的片元着色器里用 `uMode` 分支实现，切换不重建几何、不重建材质。

### 关于「按单体」配色

`STYLE.BATCH` 的色相是对 `batchId` 做哈希（`s3mHash`）得到的。这里有个很容易踩的坑：**`batchId` 在着色器里是 varying**。GPU 逐像素做透视校正插值时，即使一个三角形三个顶点的 `aBatchId` 完全相等，三次乘加的舍入误差也不会正好抵消，结果会带 `1e-7` 量级的相对误差，而且逐像素不同（不同 GPU / 驱动还不一样）。

这个误差本身无害，但哈希是混沌放大器：`fract(p*0.1031)` → `p*(p+33.33)` → `p*2p`，每级放大几十倍。实测 `batchId≈4.2 万` 时，`1e-7` 的抖动就能把哈希输出从单一值扩散到 `0.20~0.78` 整个区间 —— 表现就是**整屏彩色噪点**，而且只在部分机器上出现。

所以凡是「按 id 取值」的地方都先取整（`s3mBatchId()` = `floor(vBatchId + 0.5)`）：按单体配色、单体状态纹理（隐藏 / 独立改色）采样、选中判定统一走它。同一个单体在所有像素上得到完全相同的颜色，跨 GPU 一致。

### 关于 `shading`

**默认 `'flat'`（平面着色）**。原因：白模 / OSGB 转 S3M 的数据，法线多是共享顶点平均出来的，平滑插值会让墙面出现大片斑驳。平面着色在片元里用屏幕空间导数算法线，墙面干净得多。

倾斜摄影这类本身法线连续的模型，可以改成 `'smooth'`。

### 关于光照

主光与补光方向**每帧跟随 `getBearing` 回调重算**（主光在镜头后上方偏左 150°、仰角 50°；补光偏右 215°、仰角 30°）。相当于一盏头灯，保证任意旋转角度下白模都是受光的，不会转到背光面就一片死灰。

如果你需要固定的物理太阳方向，可以自行替换 viewer 内部的 `_keyLight` / `_fillLight`（非公开 API，升级可能变化）。

---

## 拾取与属性

```ts
interface PickResult {
  datasetId: string;
  datasetName: string;
  objectId: number;      // 网格在图层内的编号
  batchId: number;       // 单体编号，-1 表示无单体化信息
  skeletonName: string;
  centerLngLat: [number, number] | null;
  mesh: THREE.Mesh | THREE.InstancedMesh;

  // 以下由几何实时计算
  smid: number | null;   // S3M 单体化信息里的 SMID
  height?: number;       // 米，单体包围盒 z 跨度
  baseElevation?: number;
  size?: [number, number];   // 外接盒 [宽, 深]
  bboxArea?: number;         // 外接盒底面积（㎡）
  floors?: number;           // 高度 / floorHeight
  triangles?: number;        // 本单体自身三角面数
  vertices?: number;
  bbox?: [[number, number, number], [number, number, number]];
}
```

> **注意**：`height` / `floors` / `bboxArea` 这些是**从几何算出来的**，不是业务属性表。OSGB 转 S3M 的数据通常不带属性表，`smid` 是与 iServer 侧数据对齐的唯一标识，业务字段需要你自己按 `smid` 去外部关联 —— 库不内置这个对应关系，见[业务字段](#业务字段锚点在库内对应关系在外部)。

需要接业务属性时，用 `onPick` 拿到 `smid` 后自行查询：

```ts
new S3MViewer({
  onPick: async (f) => {
    if (!f?.smid) return;
    const info = await fetch(`/api/building/${f.smid}`).then((r) => r.json());
    showPanel({ ...f, ...info });
  },
});
```

---

## 投影

内核消费的是宿主给的 `mvp`（Mercator 归一化 → clip），不区分透视 / 正交——**正交 MVP 由宿主在传入前自行替换**。MapLibre 宿主（s3m-maplibre 的 `S3MLayer`）的做法是：MapLibre ≥ 5 的 `render()` 入参会把 `projectionMatrix`（view→clip）和 `modelViewProjectionMatrix`（world→clip）分开给，视图矩阵可以精确解出来：

```
V = P⁻¹ × MVP
正交 MVP = P_ortho · V ，P_ortho 半高 = 相机距 × tan(fov/2)
```

半高取「目标深度处透视视锥的半高」，于是正交与透视在目标平面上逐点重合；zoom 改的是相机距离，距离减半 = 半高减半 = 放大一倍，pan / pitch / rotate 与透视手感一致。拾取、选中描边、按单体着色 / 隐藏 / 抬高都读同一个相机，自动跟随，不需要额外适配。

边界：

- 解出的视图矩阵会做刚体校验（3×3 正交、底行 `[0,0,0,1]`）；校验不过说明两个输入矩阵不同源，同样退回透视并告警。
- MapLibre < 5 只给合并矩阵，解不出独立投影矩阵，宿主会 `console.warn` 一次并保持透视，不会静默画错。

底层数学在 `packages/s3m-three/src/render/OrthoProjection.ts`，从包入口导出（`buildOrthoMVP` / `extractFovRadians` / `extractNearFar` / `extractProjectionMatrix`），`npm test` 里的 `tools/test-ortho.mjs` 用合成矩阵钉住：视图矩阵还原、目标平面重合、正交语义、zoom 映射、near/far 深度映射、三类非法输入拒绝。

---

## 业务字段：锚点在库内，对应关系在外部

S3M 瓦片里**只有单体 ID（SMID）和顶点区间，没有任何业务字段**。所以"哪个字段代表这栋楼、这栋楼在业务系统里是谁"这件事，库不替你做——鉴权、主子表、多数据源、字段命名每家都不一样，一旦内置就得跟着业务改。

库只提供三个锚点：

| 能力 | API |
|---|---|
| 拿到单体 ID | `onPick` 回调里的 `feature.smid` |
| 单个 / 批量落样式 | `setFeatureStyle(smid, style)` / `setFeaturesStyle(smids, style)` |
| 批量上色 | `setThematicColors(Map<smid, color>)` |

推荐写法是**外部取数 → 自己算 → 落样式**：

```ts
const smids = viewer.getLoadedSmids();                       // 当前加载进来的单体
const rows = await myOwnApi(smids);                          // 你自己的后端、自己的鉴权
const colors = new Map<number, string>();
for (const [smid, row] of rows) colors.set(smid, pickColor(row.用途));
viewer.setThematicColors(colors);                            // 一次写纹理，不重建几何
```

### 内置的 iServer 便利版（可选）

如果业务属性**刚好**发布在同一个 iServer 的**数据服务**里（`data-xxx/rest/data`，和三维服务 `3D-xxx/rest/realspace` 是两个服务），且单体 ID 列就是 `SmID`、没有额外鉴权，可以直接用内置的三个方法，省掉自己写查询：

```ts
const viewer = new S3MViewer({
  configUrl: '.../jingmo.scp',
  attributes: {
    dataServiceUrl: 'https://host/iserver/services/data-xxx/rest/data',
    datasetName: 'DataSource:zhoubian',   // 数据源:数据集，只写数据集名时默认补 DataSource:
    // idField 默认 SmID，对应 scp 里的 idFieldName
  },
});

await viewer.colorByField({ field: 'SmMaxZ', type: 'ramp' });   // 数值列：连续色带
await viewer.colorByField({ field: 'KEYID', type: 'category' }); // 字符串列：同值同色
await viewer.filterByField({ field: '用途', values: ['住宅'] });  // 只显示命中
await viewer.elevateByField({ field: 'SmMaxZ', scale: 0.5 });    // 按字段抬高
```

它的能力边界很明确，超出就别硬套，自己写：

- **只认 iServer 数据服务**，换后端没有口子；
- **键固定是 `SmID`**（可用 `idField` 改名，但语义仍是"属性表里有一列等于 smid"）；
- 三个方法**各自查各自的**，共享的只是 `AttributeQuery` 内部那份整行缓存；
- 默认范围是**当前已加载的单体**（`getLoadedSmids()`），不是整个数据集。实测每条要素约 5KB（模型数据集每条都挂着 `geometry.model`），全量几千栋会变成几十 MB，所以按 200 个一批分片；
- 查询结果按 SMID 缓存**整行**，换字段只重算颜色、重写一维纹理，不重建几何、不重编译着色器，也不再发请求；
- 手动 `setFeatureStyle()` 的颜色优先级高于专题色；
- `transform` 用来归并取值：`KEYID` / `ENTITYID` 这种基本一栋一个值的字段直接上分类色会变成"随机色"，要么改用 `ramp` / `breaks`，要么用 `transform` 把编码截到能分组的层级。

不接数据服务也能自己算颜色（比如按几何派生量：高度 / 面积 / 楼层）：

```ts
viewer.setThematicColors(new Map([[423, '#ef4444'], [424, '#22c55e']]));
viewer.clearThematic();
```

`AttributeQuery` 也能单独用（不依赖 viewer）：

```ts
import { AttributeQuery } from 's3m-three';

const query = new AttributeQuery({ dataServiceUrl, datasetName: 'DataSource:zhoubian' });
const schema = await query.loadSchema();          // [{ name: 'SmID' }, ...]，也能用来判断有没有属性表
const rows = await query.queryBySmids([423, 424]); // Map<smid, { SmID, ENTITYID, KEYID, ... }>
```

拾取结果里的 `attributes` 不在 `PickResult` 上：`pick()` 只负责拿 SMID，业务字段要按 SMID 再查一次。demo 里的属性卡就是这么补的（点楼 → 查 `featureResults` → 追加字段行）。

### 过滤 / 抬高

同一份属性除了上色，还能直接拿来过滤和抬高——都是「查一次字段 → 写进每网格的单体状态纹理」，不重建几何、不重编译着色器。

```ts
// 只显示 30~80 米之间的建筑
await viewer.filterByField({ field: 'SmMaxZ', min: 30, max: 80 });

// 按编码精确匹配（values 按 String(value) 比）
await viewer.filterByField({ field: 'KEYID', values: ['C10100SVK57YDUALQHRR00'] });

// 反过来：隐藏 20 米以下的
await viewer.filterByField({ field: 'SmMaxZ', max: 20, mode: 'hide' });

// 自定义条件
await viewer.filterByField({ field: 'SmMaxZ', keep: (v) => Number(v) > 100 });

viewer.clearFieldFilter();   // 恢复全量，不影响 setFilter() 的规则

// 抬高：字段值 × 倍率（米）
await viewer.elevateByField({ field: 'SmMaxZ', scale: 0.5 });

// 或者自己映射，第二个参数是数据分布
await viewer.elevateByField({
  field: 'SmMaxZ',
  map: (v, r) => ((v - r.min) / (r.max - r.min)) * 200,
  max: 120, // 封顶
});
viewer.clearThematicElevation();
```

返回值够用：`filterByField` 给 `{ total, matched, missing, hidden }`，`elevateByField` 给 `{ matched, missing, min, max, appliedMax }`。

几个约定：

- `filterByField` 与 `setFilter()` 是**叠加**关系（两个都放行才显示）；被隐藏的单体不渲染、也不参与拾取；`onMissing` 控制查不到属性的单体怎么算（默认保留）；
- `keep` 模式记的是「命中集合」，之后才加载进来的单体不在集合里，同样隐藏——符合「只显示命中的」，也不会漏出新瓦片里的建筑；
- `elevateByField` 的抬高量写在单体状态纹理的第四通道，顶点着色器加到 z 上；手动 `setFeatureStyle(smid, { elevation })` 优先级更高；
- 抬高只改显示、不改几何，但**拾取和高亮都跟着抬高后的位置走**：GPU 拾取的那一趟渲染会采样同一张状态纹理，选中棱线也会加上同样的偏移，所以抬起来的楼点得中、描边也贴在楼上；
- 上色 / 过滤 / 抬高共用同一个 `AttributeQuery` 缓存，切字段不会重复查；
- 不想走网络时，用 `setThematicElevation(new Map([[423, 20]]))` 直接塞 SMID → 抬高米数。

### 为什么这么重，以及怎么减

数据服务没有「只取属性」的接口。iServer 2026 上逐项试过，结论如下（数据集 `DataSource:zhoubian`，4461 条）：

| 尝试 | 结果 |
|---|---|
| `queryOption: 'ATTRIBUTE'`（body / query string / 大小写） | **完全被忽略**，几何照返回 |
| `hasGeometry` / `returnGeometry` / `withGeometry`（顶层与 `queryParameter` 内） | 全被忽略 |
| `fromIndex` / `toIndex` | 被忽略，不能翻页 |
| `maxFeatures` | ✅ 生效，但只能「取前 N 条」 |
| `.fastjson` 替代 `.json` | ✅ 模型数据集 −40~50% |
| 逐条 `GET /rest/data/feature/{a}-{b}-{idx}.json` | 957B/条（`model` 为 null），但 300 条并发 16 要 2~14s，反而不如一次 POST |
| 二维数据源 `DataSource_erwei` | ✅ 若同名数据集存在，体积只有 1/2.5（`REGION` 而非 `GEOMODEL3D`） |

体积的 90% 是 `geometry.model`：每条要素都带着自己那栋楼的 S3M 模型字节（deflate 压缩后约 2.5KB），而我们要的只是几个字段。所以策略是「一次把全部字段捞回来，尽量少发请求」：

- 响应格式按数据集自动选（`format: 'auto'`）。模型数据集的 `model` 是 byte[]，`.fastjson` 用 hex 表示只要 2 字符/字节，`.json` 是十进制数字数组（3~4 字符/字节），所以走 fastjson；二维数据集的几何是坐标 double，hex 反而更胖（实测 3.9KB vs 2.4KB/条），那种就留在 json。判断依据是 `features.json` 返回的 `geometryType`，一次几十字节。
  fastjson **不是严格 JSON**（`0.0D`、`423L`、`x'D7A34040…'` 都是 Java 字面量），`AttributeQuery` 会先在字符串上把 `x'…'` 抹成 `null` 再 `JSON.parse`——顺便省掉了整个模型的解析开销；解析失败自动回退 `.json`。
- 默认取字段表里除 `SmGeometry` / `SmIndexKey` 外的**全部字段**（字段名本身很便宜，模型才是大头），这样换专题字段、看属性卡都命中缓存。
- 需要压到极限时，如果同一份数据还发布了二维数据源，把 `datasetName` 指过去即可：

```ts
attributes: {
  dataServiceUrl: '.../rest/data',
  datasetName: 'DataSource_erwei:cheng',   // 二维版本，同样的属性、没有模型
}
```

实测同一批 100 栋：

| 数据集 | 格式 | 体积 |
|---|---|---|
| `DataSource:zhoubian`（模型） | json | 9.2 KB/条 |
| `DataSource:zhoubian`（模型） | fastjson（自动） | 6.3 KB/条 |
| `DataSource:cheng`（模型） | json | 10.8 KB/条 |
| `DataSource:cheng`（模型） | fastjson（自动） | 5.5 KB/条 |
| `DataSource_erwei:cheng`（二维） | json（自动） | 2.1 KB/条 |

`AttributeQuery` 还提供 `format`、`chunkSize`、`fields` 三个开关，以及 `query.stats`（`{ requests, bytes, ms }`）用来观察实际开销。

---

## 动画与过渡

> 设计取舍与性能模型见仓库内 `packages/s3m-three/docs/ANIMATION.md`；本节是面向调用方的 API 契约。

动画系统只有一个判据：

> **能不能在不碰 material / program / geometry 的前提下，用一个 float 把这一帧画出来？**

能，就走 `Animator` 逐帧插值，成本 O(1)（单体是 O(受影响网格)）；不能，就只能编排「淡出 → 换 → 淡入」，不要试图对结构做插值。

三条必须知道的约定：

1. **单一写者**：每帧只有 `Animator.tick()` 写渲染状态。公开 API 只写目标值，所以 `getStyle()` 会立刻返回终值，屏幕上的值由 `viewer.style` / uniforms 逐步推进。
2. **同 key 覆盖，不排队**：连续调用不会积压，新动画从**当前显示值**续走。
3. **空闲零成本**：没有活跃 track 时 `tick()` 第一行就返回 `false`，宿主据此停止重绘。

### 快速开始

```ts
import { S3MViewer, STYLE, Path } from 's3m-three';

const viewer = new S3MViewer({ /* ... */ });

// 样式过渡：能插值的字段走动画，不能插值的仍即时生效
viewer.setStyle({ colorA: '#ef4444', opacity: 0.6 }, { duration: 600, easing: 'easeOutCubic' });
viewer.setOpacity(0.5, { duration: 400 });

// 单体：抬高与变色各走一条通道，互不覆盖
viewer.animateFeature(smid, { elevation: 120, color: '#ef4444' }, { duration: 800 });
viewer.animateFeatures(smids, { opacity: 0 }, { duration: 500, stagger: 8 });

// 位移 / 姿态
viewer.moveFeature(smid, [120, 0, 0], { duration: 1200, easing: 'easeInOutCubic' });
viewer.rotateFeature(smid, Math.PI / 2, [pivotX, pivotY, 0], { duration: 600 });

// 沿折线运动（弧长参数化）
viewer.followPath(smid, [[0, 0, 0], [80, 0, 0], [80, 60, 0]], {
  duration: 6000,
  loop: true,
  offset: [baseX, baseY, 0],
});
viewer.stopPath(smid);

// 整批换色 / 换高度：双纹理交叉淡化（目标表是全量替换，先复制现有表）
const nextStyles = new Map(viewer.getFeatureStyles());
nextStyles.set(smid, { ...(nextStyles.get(smid) ?? {}), color: '#22c55e' });
viewer.crossFadeStyles(nextStyles, { duration: 800 });

// 结构变更：只能编排
viewer.setEdges(true, { duration: 400 });
await viewer.setMode(STYLE.HEIGHT, { duration: 300, dim: 0.35 });

// 调度器直连
viewer.animator.cancel('style.opacity');   // 停在当前值
viewer.animator.finish('style.opacity');   // 直接到终值
```

### 过渡参数（TransitionOptions）

```ts
interface TransitionOptions {
  /** 时长（毫秒）。0 / 不传 = 立即生效 */
  duration?: number;
  /** 延迟（毫秒） */
  delay?: number;
  /** 缓动曲线：内置名或自定义 (t) => number。默认 'linear' */
  easing?: EasingName | EasingFn;
  /** 打断策略，默认 'proportional' */
  retarget?: 'proportional' | 'fixed';
  /** 弹簧。给了它就忽略 duration / easing */
  spring?: { stiffness: number; damping: number; epsilon?: number };
  /** 批量错峰间隔（毫秒），仅 animateFeatures 消费 */
  stagger?: number;
  /** 自然结束或 finish() 时回调；cancel() 不调用 */
  onComplete?: () => void;
}
```

- **`duration: 0` 且没有 `delay` / `spring` 时立即写入**，不建 track；带 `delay` 仍会建 track，延迟结束后瞬间到位。`animator.to()` 的立即分支会同步调用 `onComplete`，但 `setStyle` / `setEdges` 的即时分支不会回调；要确保回调触发，就给一个大于 0 的时长、加 `delay`，或自己调用。
- **`easing` 首次默认 `linear`；retarget 时省略 `easing` 会沿用该通道上一次的曲线**（不是重置成 linear）。要固定观感就每次都显式传。
- **`onComplete` 是通道级的**：一次调用驱动 N 条通道（例如 `setStyle({ colorA, opacity }, ...)` 或 `animateFeature` 同时改多个属性），回调就会在各通道结束时各触发一次。需要「全部结束只回调一次」就自己在调用方计数，或拆成多次单属性调用。retarget 时旧的 `onComplete` 会被新调用的值覆盖（不传就是清空）。
- **打断保速**（`retarget: 'proportional'`，默认）：新时长为 `base × 剩余距离 / 总距离`，并夹在 `[15%, 100%] × base`；`base` 是本次传入的 `duration`，不传则沿用上一次。只差 1% 的修正不会也走完整 600ms。`'fixed'` 则每次都走完整时长。
- **spring**：没有时长概念，靠物理收敛，中途改目标位置和速度都连续。收敛判据是位移与速度同时小于 `epsilon`（默认 `1e-3`），判定后 track 结束；`epsilon` 设得过小会长时间不收敛，让 `tick()` 一直返回 `true`。典型 `{ stiffness: 120, damping: 14 }`。
- **一次调用的参数对所有通道生效**。要「透明度 800ms、颜色 200ms」，分两次 `setStyle` 调用，不要指望一个对象里逐通道配置（目前没有 per-channel transition 表）。
- `easing` 默认是 **`linear`**，不是 CSS 的 `ease`。短过渡（300ms 以内）用 `easeOutCubic` 最接近网页上那种手感；要精确对齐设计稿就给 `cubicBezier(...)`，它和 CSS 的数值约定一致。
- **连续输入不要开补间**。滑块 `input`、指针跟随、拖拽这类每帧都可能来的输入，直接把值写进去（`setStyle({ opacity })` 不带 `transition`）。加了 `{ duration: 200 }` 就是每次输入都从当前值重新起一条曲线，手指停了画面还在追，体感就是「黏」。补间留给离散指令：按钮、预设、模式切换。这条比选哪条曲线重要得多，也最容易被顺手加错。

#### 曲线库

```ts
import { easing, cubicBezier, steps, EASING_NAMES, MOTION_PRESETS } from 's3m-three';

easing('easeOutCubic');
cubicBezier(0.4, 0, 0.2, 1);   // 与 CSS cubic-bezier() 数值对齐
steps(6, 'end');                // 6 档离散跳变
easing((t) => t * t);           // 自定义曲线：(t: number) => number
EASING_NAMES;                   // 全部内置名，适合生成下拉框
MOTION_PRESETS.feature;         // GIS 节奏预设：micro / feature / scene / dramatic / pop
```

内置 31 条：`linear`，以及 `{In, Out, InOut} × {Quad, Cubic, Quart, Quint, Sine, Expo, Circ, Back, Elastic, Bounce}`。名字拼错会直接抛错，不会静默退化成「没动画」。自定义曲线约定 `0 → 0`、`1 → 1`；库不做钳制。

另提供面向三维 GIS 体量分级的冻结预设 `MOTION_PRESETS`：
- `micro`：`{ duration: 160, easing: 'easeOutCubic' }`（点选、悬停等瞬时反馈）
- `feature`：`{ spring: { stiffness: 220, damping: 24 } }`（单体抬升、拆解，打断不断层）
- `scene`：`{ duration: 550, easing: 'easeInOutCubic' }`（图层透明度、棱线、配色、正交）
- `dramatic`：`{ duration: 750, easing: 'easeInOutQuart' }`（专题图交叉淡化、昼夜切换）
- `pop`：`{ duration: 360, easing: 'easeOutBack' }`（数据可视化柱体生长、告警强调）

打断时缓动会从 `t=0` 重新起算。`easeOutCubic` 恰恰是起点速度最大，方向突变会有点「顿」；连续拖拽 / 跟随类交互优先用 `spring`，或者把 `retarget` 保速交给默认策略。

### 样式过渡

```ts
setStyle(patch?: Partial<S3MStyle>, transition?: TransitionOptions): void
setOpacity(opacity: number, transition?: TransitionOptions): void
setEdges(edges: EdgesOption, transition?: TransitionOptions): void
setMode(mode: StyleMode, opts?: { duration?: number; dim?: number }): Promise<void>
```

已注册的样式通道（其余键即使带了 `transition` 也即时生效）：

| 通道 | 维度 | 写回 |
|---|---|---|
| `style.opacity` | 1 | 共享 `uOpacity`；混合开关只在跨 `0.999` 时切一次 |
| `style.colorA` / `colorB` / `colorC` / `selectColor` / `edgeColor` | 3 | 线性空间 RGB |
| `style.texMix` / `floorHeight` / `selectOpacity` / `selectEmissive` / `selectElevation` / `dimFactor` / `roofThreshold` / `ambientGain` / `metalness` / `roughness` / `edgeWidth` / `edgeOpacity` / `edgeOffset` / `edgeHullWidth` / `outlineWidth` | 1 | 直接写 uniform / 字段 |
| `style.edgeFade` | 1 | 棱线淡入乘子，`setEdges` 内部使用 |
| `style.fade` | 1 | 整体压暗乘子，`setMode` 内部使用 |
| `style.selectMix` / `style.dim` | 1 | 选中高亮与背景压暗乘子，`selectTransition` 分阶段过渡使用 |

**不能插值的字段**：`mode`（用 `setMode`）、`shading`（编译期变体，切换会取预热好的 program）、`edges`（用 `setEdges`，走 `uEdgeFade` 淡入淡出）、`edgeThreshold`（要重建棱线几何）、`selectMode` / `outline` / `outlineStyle` / `outlineColor` / `outlineWidthPx`、`speed` / `depthWrite` / `fadeIn`。它们会即时生效，过渡参数对它们无效。

几个容易误解的点：

- **颜色在线性空间插值**。端点严格吻合，但中间色比 CSS 的 sRGB 过渡更亮、更灰。目前没有 `colorSpace: 'srgb'` 开关；要 CSS 观感就自己算中间色再分段 set，或接受这个差异。
- **`getStyle()` 返回目标值**，动画进行中也一样。判断「现在显示到哪」读 `viewer.style` 或对应 uniform，不要拿 `getStyle()` 做帧间逻辑。
- **全局透明度允许到 0**。`setOpacity(0)` 就是彻底看不见：`uOpacity` 写 0，同时 `renderFrame()` 跳过本层绘制——**不画颜色也不写深度**，所以不会出现「看不见却把底图挡出一个洞」的经典问题。`getStyle().opacity` 与屏幕值一致。
- **`transparent` 只在跨阈值时切一次**，不会逐帧抖 program。但「从 1 到 0.5」的第一帧仍会有一次 program 切换/编译，几十毫秒级的首帧卡顿落在这里。
- **`setEdges(true, { duration })` 只对屏幕空间等宽棱线做 `uEdgeFade` 淡入**：几何仍旧 8ms 一片地建，建好一块亮一块。数据自带的线段包是直接切 `visible`，不会淡入。关闭时淡完才 `dispose`，避免「啪」一下消失。
- **`setMode` 是压暗 → 换 → 亮回来**：`duration` 默认 300ms，`dim` 默认 0.35（夹在 0.05~1），Promise 在亮回来后 resolve。重复调用靠代次号作废旧编排；切到当前模式是空操作。`uFade` 与 `dimFactor` 是两条独立通道，不会打架。
- **`fadeIn` 只作用于之后新加载的瓦片**（首次加载 / LOD 换瓦），不是「当前瓦片淡入」。默认 0；开启后淡入期间瓦片进透明队列，几百块同时淡入有一小段额外开销。
- **选中态过渡（`selectTransition`）默认关闭**：传毫秒数或 `TransitionOptions`（如 `setStyle({ selectTransition: 220 })` 或单次 `select(hit, { transition: MOTION_PRESETS.micro })`）开启「先压暗周围建筑、略滞后高亮主体」的分阶段重叠节奏；建筑间切换保持背景压暗不闪烁，取消选中先平滑淡出再释放高亮槽位。

### 单体动画

```ts
animateFeature(smid: number, style: Partial<FeatureStyle>, transition?: TransitionOptions): void
animateFeatures(smids: number[], style: Partial<FeatureStyle>, transition?: TransitionOptions): void
moveFeature(smid: number, translation: [number, number, number], transition?: TransitionOptions): void
moveFeatureBy(smid: number, delta: [number, number, number], transition?: TransitionOptions): void
rotateFeature(smid: number, rotation: FeatureStyle['rotation'], pivot?: [number, number, number], transition?: TransitionOptions): void
rotateFeatureBy(smid: number, deltaRotation: number | [number, number, number], pivot?: [number, number, number], transition?: TransitionOptions): void
```

`animateFeature` 能动画的属性：

| 字段 | 通道 | 维度 | 说明 |
|---|---|---|---|
| `translation` | `feature.<smid>.translation` | 3 | 相对原始位置的**绝对**偏移（米，数据集局部 ENU：x 东 / y 北 / z 天；多数据集相对各自锚点） |
| `elevation` | `feature.<smid>.elevation` | 1 | 单体垂直拔高（米） |
| `opacity` | `feature.<smid>.opacity` | 1 | 单体透明度（batch 粒度；`<= 0` 等价 `hidden`） |
| `color` | `feature.<smid>.color` | 3 | 单体自定义色，线性空间插值 |
| `rotation` | `feature.<smid>.rotation` | 3 | 姿态旋转（欧拉角分量插值） |

- **每个属性一条独立通道**，同一单体「一边抬高一边变色一边平移」互不覆盖。重复设置同一属性会 retarget，不会排队。
- **`translation` 是绝对偏移**，不是增量。增量用 `moveFeatureBy`；它的起点读当前 `translation`，连续调用会累加。
- **`rotation` 的写法**：`number` = 绕 Z 轴（天向）的弧度；`[rx, ry, rz]` = 欧拉角；`[x, y, z, w]` = 四元数；也接受 `THREE.Euler` / `Quaternion` / `Matrix3` / `Matrix4`。`pivot` 是**局部坐标**的旋转轴心，默认 `[0,0,0]`——绕模型原点转通常会把楼甩出去，记得传包围盒中心。
- **旋转按欧拉角三分量线性插值**。目标与当前相差接近 ±π 时可能走「长边」。连续自转别用一次性大角度，改用 `rotateFeatureBy` 每次加小角度，或拆成多段。
- **`hidden` 不可插值**，会立即生效。要「淡出再隐藏」：
  ```ts
  viewer.animateFeature(smid, { opacity: 0 }, {
    duration: 300,
    onComplete: () => viewer.setFeatureStyle(smid, { hidden: true }),
  });
  ```
- **`stagger` 只被 `animateFeatures` 消费**：第 i 个单体的延迟 = `delay + i × stagger`。一万个单体错峰 8ms，总时长不变，但每帧只推进一小批，峰值自然摊平。
- **位移 / 旋转会自动关掉受影响网格的 `frustumCulled`**，否则移出原始包围球后整块瓦片会凭空消失；值回到 0 时恢复。
- **未加载的 smid 也会保留目标样式**，等对应瓦片加载后自动套用。通道写入对空网格是无害的。
- **`removeFeatureStyle` / `clearFeatureStyles` 会回收该单体的全部通道**，动画随之中断（不会回调 `onComplete`）。

`FeatureStyle` 里剩下的 `hidden` 是即时字段；`gpuPath` 不通过 `animateFeature` 驱动，见下一节。

### 路径运动（CPU）

```ts
class Path {
  constructor(
    points: ArrayLike<number> | Array<[number, number, number]>,
    opts?: { closed?: boolean; smooth?: boolean | { segments?: number; alpha?: number } }
  );
  readonly length: number;                                   // 总弧长（米）
  sample(s: number, out: Float32Array | number[]): void;     // 按已走距离取点
  sampleAt(t: number, out: Float32Array | number[]): void;   // 按归一化进度取点
  sampleTangent(s: number, out: Float32Array | number[]): void;  // 按已走距离取单位切线
  tangentAt(t: number, out: Float32Array | number[]): void;      // 按归一化进度取单位切线
}

followPath(smid, points: Path | ArrayLike<number> | Array<[number, number, number]>, opts?: PathFollowOptions): void
stopPath(smid: number): void
```

```ts
interface PathFollowOptions {
  duration?: number;          // 走完全程的时长（毫秒）
  speed?: number;             // 线速度（米/秒）；给了 duration 就以 duration 为准
  loop?: boolean;             // 循环
  closed?: boolean;           // 折线首尾相连（传 Path 实例时无效，构造时决定）
  smooth?: boolean | { segments?: number; alpha?: number }; // 可选向心 Catmull-Rom 弧线平滑（默认 false）
  easing?: EasingName | EasingFn;  // 作用在**已走距离**上，默认 linear（恒速）
  offset?: [number, number, number]; // 路径整体偏移（米）
  onComplete?: () => void;    // 非循环走完时回调
}
```

- 缓动作用在**弧长**上，不是顶点索引。顶点疏密不均也不会忽快忽慢；`easeInQuad` 半程只走 1/4 距离。
- `duration` 与 `speed` 都不给时默认 2000ms。`speed` 按米/秒换算时长。
- 路径点是**数据集局部 ENU 米坐标**（相对该单体所属数据集的锚点；单数据集时就是场景 ENU），不是经纬度；`offset` 相当于路径原点。落点写进 `translation`，所以拾取、选中描边、棱线会整体跟随。
- `loop: true` 时每次走完从起点重来（进度通道的 `read` 恒为 0）；`onComplete` 只在非循环时回调。闭合路径 + 循环才是无缝的。
- 对同一 smid 再次 `followPath` 也会从新路径的**起点**重新开始，不是从当前位置接续；要接续就先 `stopPath`，自行裁掉已走路段并换算 `offset`。
- `stopPath` 停在当前位置并回收通道，不回弹。零长路径直接忽略，不建 track。
- **不要和 `moveFeature` 同时驱动同一个单体**：两者都写 `translation`，后写的会覆盖前者。
- CPU 路线适合几十到几千个 mover；上万个请用下面的 GPU 路径。

### GPU 路径动画（万级）

```ts
registerGPUPath(points, opts?: { id?: number; name?: string; closed?: boolean; smooth?: boolean | PathSmoothOptions }): number
unregisterGPUPath(id: number): boolean
getGPUPathManager(): GPUPathManager

bindGPUPath(smid: number, path: number | Path | ArrayLike<number> | Array<[number, number, number]>, options?: Omit<GPUPathOptions, 'pathId'>): number
unbindGPUPath(smid: number): void
setGPUPathProgress(smid: number, progress: number): void
setGPUPathTime(time: number, autoAdvance?: boolean): void
getGPUPathTime(): number
```

```ts
interface GPUPathOptions {
  pathId: number;                 // registerGPUPath 返回的 ID
  speed?: number;                 // 归一化进度/秒，0.05 ≈ 20 秒一圈
  phase?: number;                 // 初始相位（0~1）
  loop?: 'loop' | 'pingpong' | 'clamp' | boolean;  // boolean false = clamp
  autoHeading?: boolean;          // 按路径切线自动转向（默认 true）
}
```

- 路径按**等弧长**烘成一张 `RGBA32F` 纹理：每行一条路径，256 个采样点，`RGBA = x, y, z, yaw`。yaw 做了连续角度展开，避免 ±π 处插值回旋。GPU 双线性采样得到平滑位置与朝向。路径点同样是**数据集局部 ENU**。
- `autoHeading` 把模型 **+X 轴**转到路径切线方向（`yaw = atan2(dy, dx)`，逆时针为正）。如果你的模型正前方不是 +X，需要自己在建模侧转好，或用 `autoHeading: false` 自己算朝向。
- 单体参数写进状态纹理第 5 行 `[pathId, speed, phase, modeFlag]`，顶点着色器自己算位置，CPU 每帧只写一个 `uPathTime`。几万个单体也只有一次 uniform 写入。
- **路径 ID 决定纹理行**。`height = maxId + 1`，不要用很大的稀疏 ID；不传 `id` 时自增分配。
- `bindGPUPath` 传折线时会自动注册并返回 pathId；传数字则复用已注册路径。绑定后该网格的视锥剔除会被关闭（解绑不会自动恢复）。
- `setGPUPathProgress` 会把该单体的 `speed` 置 0、`phase` 设为进度，用于手动定位。`setGPUPathTime(t, false)`（默认）会冻结自动推进并写入指定秒数；`setGPUPathTime(t, true)` 写入后恢复自动推进。
- **自动推进按帧累加 `0.016` 秒**，不是真实时钟。低帧率下会变慢；需要严格速度时每帧用 `setGPUPathTime(elapsedSeconds, false)` 自己驱动。
- **只要 GPU 路径库非空，`renderFrame()` 就会一直返回 `true`**（即使没有单体绑定、或你把 `uPathTime` 冻结），宿主会持续重绘。暂停 / 结束时应 `unbindGPUPath` 并 `unregisterGPUPath`，否则等于空转烧电。
- `unbindGPUPath` 删除 `FeatureStyle.gpuPath`，单体回到静态状态。
- **拾取与包围盒都跟着走**：`PICK_VERT` 与主着色器采样同一份路径纹理（row5 → 路径纹理 → 位置 + yaw），所以运动中的单体点得中；`getFeatureBounds()` 用同一套公式（`phase + uPathTime × speed`，再按 loop 模式夹取）在 CPU 复算位置与朝向。三者共用一份语义，改其中一处必须同步另外两处。
- **仍然按原位置的**：属性过滤、以及你自己按 `pickId` 建的空间索引——它们不碰渲染状态，没有「当前显示位置」的概念。
- GPU 路径与 `followPath` / `moveFeature` 不要同时作用于同一个单体。

`getGPUPathManager()` 返回的 `GPUPathManager` 还提供 `registerPath` / `unregisterPath` / `getPath` / `hasPath` / `getPathIds` / `clear` / `count` / `getTexture` / `dispose`，一般用上面的 viewer 包装即可。

### 双纹理交叉淡化（crossFadeStyles）

```ts
crossFadeStyles(
  targetStyles: Map<number, FeatureStyle> | Record<string | number, FeatureStyle>,
  transition?: TransitionOptions
): void
```

把目标单体状态烘到第二张状态纹理，只动一个 `uBatchMix` 从 0 到 1，顶点 / 片元采样状态纹理时按它 `mix(A, B)`。整套状态（颜色 / 抬高 / 平移 / 透明度 / 隐藏 / 姿态 / GPU 路径参数）都能过渡，CPU 每帧只写一个 float；`hidden` 这种布尔量在 50% 处切换。

- **目标表是「全量替换」，不是合并**。提交时会 `clear()` 现有 `featureStyles` 再写入 `targetStyles`；没出现在目标表里的单体将失去自定义样式。要保留的条目必须自己带上。
- 没有过渡（`duration` 为 0 且无 `spring`）时直接提交，不建 track。
- 过渡期间状态纹理多一次采样；大规模换色 / 换高时这仍比逐单体建动画通道便宜几个数量级。
- 这是「全城换色」的正确入口。`setThematicColors` / `colorByField` 本身是即时批量操作，不会自动走交叉淡化；需要过渡就自己构造目标样式表再调 `crossFadeStyles`。
- **不要手动 `animator.cancel('batch.mix')`**：它只会停在中间混合值，且不提交目标。要终止就再调一次 `crossFadeStyles`（会重置 mix 并重新准备），或用 `animator.finish('batch.mix')` 让它走完提交。
- 过渡按调用时的网格快照准备，中途新加载的瓦片不参与这次混合，会按提交前状态显示。瓦片频繁进出的场景建议等稳定后再切。

### 调度器直连（Animator）

`viewer.animator` 是公开的 `Animator` 实例；也可以脱离 three 单独使用（纯数学，Node 可跑）。

```ts
import { Animator, type Channel } from 's3m-three';

const animator = new Animator(() => performance.now()); // 可注入时钟，便于测试

let value = 0;
const channel: Channel = {
  dim: 1,
  read: (out) => { out[0] = value; },
  write: (v) => { value = v[0]; },   // 必须 O(1) 且不分配
};

animator.register('demo.value', channel);
animator.onActive = () => requestAnimationFrame(loop);
animator.to('demo.value', 1, { duration: 600, easing: 'easeOutCubic' });

function loop(now: number) {
  if (animator.tick(now)) requestAnimationFrame(loop);
}
```

| 成员 | 说明 |
|---|---|
| `register(key, channel)` / `unregister(key)` / `unregisterPrefix(prefix)` | 通道注册与回收；注册同名会覆盖 |
| `has(key)` / `isActive(key)` | 通道是否存在 / 是否有活跃 track |
| `to(key, target, opts?)` | 推向目标；未注册的 key 抛错；`dim=3` 必须传三元数组 |
| `timeline(steps)` | 编排串联、并行（`at: '<'`）、错峰重叠（`offset` / 负 `at`）与同帧回调（`{ call }`）；返回 `{ finished, active, cancel(), finish() }`，由 `tick()` 单时钟驱动 |
| `cancel(key)` | 停在当前值，不写终值、不回调 |
| `finish(key)` | 直接写终值并结束，回调 `onComplete` |
| `clear()` | 丢弃全部 track 与活跃时间线（并结清其 `finished` Promise） |
| `tick(now?)` | 推进一帧，返回是否还有活跃动画；无 track 时零成本早退 |
| `onActive` | 新建 track / 立即写值 / `finish` 时触发，宿主用它踢一帧重绘；retarget 不触发 |
| `budgetMs` | 单帧写入预算，默认 2.5ms；超了把剩余通道推到下一帧 |
| `skippedLastTick` | 上一帧因超预算没推进的通道数 |
| `activeCount` / `active` | 活跃 track 数量 / 是否有动画 |

内置通道 key：

| 前缀 | 用途 |
|---|---|
| `style.*` | 样式字段（见上表）、`style.edgeFade`、`style.fade`、`style.selectMix`、`style.dim` |
| `feature.<smid>.translation` / `.elevation` / `.opacity` / `.color` / `.rotation` | 单体属性，按需惰性注册 |
| `feature.<smid>.path` | 路径进度 0→1 |
| `tile.<seq>.fade` | 新瓦片淡入，用完即回收 |
| `batch.mix` | 交叉淡化混合系数 |
| `projection.t` | 仅 `S3MLayer` 注册，正交投影插值 |

超预算时被跳过的通道**这一帧完全不推进**，下一帧按绝对时间追上——跳一帧不丢状态，只是晚一帧显示。`budgetMs` 是整帧写入预算，不是每通道预算；相机也在动时不要把它吃满。

### 帧驱动与生命周期

`S3MViewer.renderFrame()` 内部已经在渲染前调用 `animator.tick()`，并把「是否还有动画」并入返回值。宿主只需要：

```ts
function frame(now: number) {
  const needsNextFrame = viewer.renderFrame({ /* mvp / cameraEnu / fovRad / canvasHeight */ });
  if (needsNextFrame) requestAnimationFrame(frame);
}
```

- **不要自己再调一次 `animator.tick()`**，会双倍推进。
- `renderFrame()` 返回 `true` 的条件：动画进行中、`STYLE.DYNAMIC`、GPU 路径活跃、瓦片加载中、瓦片层级变化。动画结束那一帧必须回到 `false`，否则宿主会永远重绘。
- 时钟是 `performance.now()` 的绝对时间。标签页切回来不会补帧，而是直接到当前时间对应的进度；弹簧则会因长时间未推进直接判定收敛。
- `onActive` 负责在空闲时踢第一帧。宿主是按需渲染的（MapLibre 尤其如此），漏了这一步的现象就是「点了按钮没反应，直到别的操作触发重绘才跳到终态」。
- **动画期间不要绕过 animator 直写 uniform**（例如 `viewer.uniforms.uColorA.value.set(...)`），否则会和动画互相覆盖。公开 API 一律走 `setStyle` / `animateFeature`。

### 已知边界

下面这些是**设计上就不会做**的，不是待办：

- `mode` / `shading` / `edgeThreshold` 不是可插值属性：`mode` 是着色分支，`shading` 是编译期变体，`edgeThreshold` 要重建 `EdgesGeometry`。前者用 `setMode` 的 fade-through，后两者即时切换。`edges` 的开关本身有 `uEdgeFade` 淡入淡出（`setEdges(true, { duration })`），只是几何构建仍然分片。
- `fadeIn` 会让淡入中的瓦片进入透明队列；首次加载几百块瓦片时有一小段额外开销，默认关闭。想彻底躲开透明队列只能改成抖动透明，观感会变成「点状渐显」，没有做。
- 地图宿主（MapLibre / Mapbox）下相机矩阵每帧由宿主喂入，**不要自己 tween `camera.position`**，相机动效走 `map.easeTo` / `flyTo` / `fitBounds`（`flyToFeature` 已经是这个路子）。纯 three 宿主没人覆盖相机，才可以在 animator 里做轨道插值。

下面这些是**已经解决、但需要知道实现口径**的：

- `shading` 首次切换不再现场编译：首帧后会自动预热另一种变体（选项 `prewarmShading`，默认开），切换时直接取 program 缓存。预热期间跳一两帧渲染，肉眼不可见；要自己挑时机就关掉选项、手动调 `prewarmShading()`。
- 全局 `opacity` 可以到 0：到 0 时本层**跳过绘制**，不写颜色也不写深度，不会在底图上留洞。
- GPU 路径运动中的单体：**拾取已经准确**（`PICK_VERT` 与主着色器采样同一份路径纹理，含 loop / pingpong / clamp 与自动朝向），**`getFeatureBounds()` 也按同一公式在 CPU 复算**。仍按原位置计算的只剩「属性过滤」这类不涉及空间的逻辑，以及你自己按 `pickId` 做的空间索引。

---

## 三维覆盖物（overlay）

`viewer.overlay` 用来往场景里放**不属于 S3M 数据**的东西：飞线、范围罩、风机模型、光柱、扫描圈。

它不预设形态。没有 `addMarker` / `addFlowLine` 这类方法，只有三个东西：一个 three 对象、一个锚点、一个可选的每帧钩子。具体长什么样由你自己造 —— 形态太多了，一旦写进 API 就得长期维护一张谁记不住的字典。

放在内核里而不是单独发包，是因为它只从 `S3MViewer` 拿四样设施：`scene`、`sceneAnchor`、`lngLatToPoint`、`requestRepaint`。没有一样是 S3M 专有的，纯 three 场景（`sceneAnchor` 为 `null`）给个手写锚点也能用。这个依赖方向是硬约束：它不 import `DatasetManager`，也不按 smid 找 mesh，哪天需要了，那它就该搬出去。

### 快速开始

```ts
// 放一个现成对象：底座负责摆到经纬度上，并跟着锚点变化
const gltf = await new GLTFLoader().loadAsync('/models/turbine.glb');
const h = viewer.overlay.add({
  anchor: [120.124, 30.281, 12],
  object: gltf.scene,
  rotation: [-Math.PI / 2, 0, 0],   // Z-up 导出的 BIM / glb 要转
  scale: 2,
});

h.remove();   // 几何和材质归你 dispose，底座不替你做
```

需要自己造几何时，把 `object` 换成工厂即可，锚点的 ENU 坐标会作为参数传进来：

```ts
const h = viewer.overlay.add({
  anchor: [120.1, 30.2, 0],
  object: (enu) => new THREE.Mesh(ribbon(arc(enu, target)), material),
});
```

三个可直接抄的完整例子在仓库 `site/src/examples/` 下：`flow-line.ts`（飞线，带 shader 与锚点重建）、`range-canopy.ts`（静态范围罩）、`model-cover.ts`（整模型遮罩，带运行时调参）。

### 传实例还是传工厂

`object` 接受 `Object3D`，也接受 `(enu) => Object3D`。这只影响一件事 —— 锚点变化时怎么处理：

| 传什么 | 锚点变化时 | 适合 |
|---|---|---|
| 实例 | 容器平移补偿，对象本身不动 | 加载好的 glb、静态几何 |
| 工厂 | 用新锚点重新调用工厂，整块重建 | 经纬度已经烘进顶点的几何（飞线、贴地折线） |

两种不能混。工厂模式下几何里的 ENU 是按**旧锚点**算的，平移补偿救不回来，只会整片错位；实例模式下容器管位置就够了，重建纯属浪费。

### `OverlaySpec`

| 字段 | 默认 | 说明 |
|---|---|---|
| `object` | 必填 | `Object3D` 或 `(enu: [x, y, z]) => Object3D` |
| `anchor` | 必填 | `[lng, lat, alt]` 或 `{ lng, lat, altitude }` |
| `rotation` | `[0, 0, 0]` | 弧度，XYZ 顺序 |
| `scale` | `1` | 单值等比，或 `[x, y, z]` |
| `offset` | `[0, 0, 0]` | 相对锚点的 ENU 偏移（米），微调用 |
| `depth` | `'occluded'` | 见下面的深度策略 |
| `update` | 无 | 每帧钩子。**不传就是静态对象**，不进帧循环 |
| `onRemove` | 无 | 摘掉时回调（`remove` / `clear` / 重建 / 销毁都会触发） |
| `visible` | `true` | 初始可见性 |

`depth` 两个取值：

- `'occluded'`（默认）：和建筑共用深度缓冲，被楼挡住就看不见。三维覆盖物该有的样子。
- `'always'`：永远画在最前，底座会把对象所有材质的 `depthTest` / `depthWrite` 关掉并抬高 `renderOrder`。**之后你自己换材质不会自动套用**，要重新 `refresh()`。范围罩别用它，用了就是一张贴纸，没有前后关系。

### `OverlayHandle`

| 成员 | 说明 |
|---|---|
| `object` | 当前挂着的对象。工厂模式重锚后会指向新对象，别长期持有旧引用 |
| `remove()` | 摘掉并触发 `onRemove`，重复调用无副作用 |
| `setVisible(v)` | 切可见性 |
| `refresh()` | 重新套用 `rotation` / `scale` / `offset` / `depth`，结尾请求一次重绘 |
| `requestRepaint()` | **只**请求重绘，不动位姿 |

### 三层容器：`content` 的 transform 归你

每个覆盖物内部是 `root → pivot → content`：`root` 管锚点补偿，`pivot` 放锚点位置和 `offset`，`content` 就是你的对象。

底座**不碰 `content` 的 position / rotation / scale**，这是刻意留的。所以「让罩子跟着某个单体走」这种需求，不用等库支持，自己在 `update` 里改 `content.position` 就行。

### 几条必须知道的行为

- **不传 `update` 就真的是静态的**：不进 `tick()`、不请求重绘，地图该空闲就空闲。挂两百个静态模型不会让宿主永远满帧跑。这条是整套东西能上生产的前提，别反过来。
- **改完要自己喊一声**。静态对象改了材质、几何或缩放之后，必须调 `handle.requestRepaint()`。静态对象不进帧循环，地图空闲时不产生新帧，你不喊就一直在显示旧画面。拖滑块「看着没反应」就是这个原因，值其实早写进去了。
- **重绘请求只有一条来源**：`renderFrame()` 里的 `needsNextFrame` 会并上 `overlay.hasAnimated`，覆盖物不自己起 `requestAnimationFrame`。
- **锚点变化没有事件**。要感知就用 `update` 拿到的 `frame.anchorMoved`（只在那一帧为 `true`），或者自己比 `sceneAnchor` 的快照。`addDataset` / `removeDataset` 之后锚点会挪，工厂模式的对象这时会被重建。
- **裁剪是全局的**。`setClipping` 开的裁剪会把覆盖物一起裁掉 —— `renderer.clippingPlanes` 本来就作用于整个场景，没法反向排除。做基坑开挖时飞线和罩子跟着消失，不是 bug。
- **覆盖物不在拾取表里**。点它会穿透到后面的建筑，这通常是想要的行为。
- **场景是 Z-up**。`BoxGeometry(w, d, h)` 三个参数正好是 x/y/z，天然对齐；`CylinderGeometry` / `ConeGeometry` 的主轴是 Y，不绕 X 转 90° 就是个躺平的桶。

### 已知边界

下面这些是**现在不做**的，不是待办：

- **覆盖物拾取**：要动 `PickResult` 这个公共类型面，得加一个 overlay 分支。场景没定之前做，容易留个半成品 API。
- **跟随单体（`follow: smid`）**：要挂进瓦片注册/注销流程，成本比整个底座还高。建筑物本来不动，真要跟随就在 `update` 里调 `getFeatureBounds(smid)` 重算并改 `content.position`。
- **文字和标签**：用 MapLibre 的 Marker / symbol 更划算 —— 排版、清晰度、hover、批量都是现成的。放进 three 等于把这些重写一遍，一千个标签就是一千张纹理。

---

## 后处理：接管上屏（presenter）

`setPresenter()` 把「场景 → 屏幕」这一步交给使用者。库仍然负责把场景渲进自己的 RT，
然后交出**颜色**与**深度**两张纹理，之后画什么、画几趟、怎么上屏，全是你的事。

```ts
const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), compositeMaterial);
const quadScene = new THREE.Scene();
quadScene.add(quad);
const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

viewer.setPresenter({
  render(ctx) {
    // 1. 效果串在 presenter 内部：亮部提取 → 横/竖两趟模糊（ping-pong RT）
    // 2. 合成 quad 绑本帧的颜色 / 深度 / 模糊结果
    compositeMaterial.uniforms.tSrc.value = ctx.color;
    compositeMaterial.uniforms.tDepth.value = ctx.depth;
    // 3. 上屏是自己的责任：先回默认 framebuffer 再画
    ctx.renderer.setRenderTarget(null);
    ctx.renderer.render(quadScene, quadCamera);
  },
});
viewer.setPresenter(null);   // 解除接管，RT 立刻释放
```

这是「开个口子」而不是「一套后处理框架」：没有 pass 列表、没有顺序、没有共享池。
想叠加多个效果就在自己的 `render` 里串，库不参与编排。完整可跑的示例见
`site/src/examples/post-presenter.ts`（高斯模糊与辉光两种效果、可分离卷积 + 合成，
含逐段注释），数据集演示面板里的「后处理（presenter）」就是它。

### 每帧拿到的 `PresenterContext`

| 字段 | 说明 |
|---|---|
| `renderer` | `THREE.WebGLRenderer`，同一个宿主上下文 |
| `scene` / `camera` | 本帧已就位的场景与相机，想再渲一遍做第二个 pass 可以直接用 |
| `width` / `height` | 绘图缓冲尺寸（像素），不是 CSS 尺寸 |
| `color` | 场景渲好的颜色纹理：**线性空间**、透明底、premultiplied |
| `depth` | 同尺寸深度纹理。合成时用来写回 `gl_FragDepth` |

### 四件事必须自己做

这四条是接管上屏的全部代价，漏了都能出画，只是错得很难查：

| 漏掉 | 现象 |
|---|---|
| 色调映射（`toneMapping()`，跟着 `renderer.toneMapping` 走） | 整层比直渲发亮，高光糊成一片 |
| linear→输出色彩空间（`linearToOutputTexel()`） | 整层发灰、发暗 |
| 用 `ctx.depth` 写回 `gl_FragDepth` | 后画的宿主图层（标注、其它 custom layer）挡不住建筑，被楼穿过去；**GPU 描边也会穿透模型** —— 它在 presenter 之后画，依赖本帧已经写好的深度 |
| 合成时丢掉空像素（`depth >= 1` 或 `color.a ≈ 0`） | 天空 / 没画过几何的地方被当成不透明画上去，MapLibre 底图整片被盖掉 |

合成片元着色器的开头应该是这个形状（`render/MotionBlurPass.ts` 与
`site/src/examples/post-presenter.ts` 都是这么写的）：

```glsl
float d = texture( tDepth, vUv ).x;
if ( d >= 0.999999 ) discard;      // 天空 / 本帧没画过几何
vec4 c = texture( tSrc, vUv );
if ( c.a <= 0.004 ) discard;       // 透明底，别盖住宿主底图
gl_FragDepth = d;                  // 深度必须回到宿主 framebuffer
```

前两个不用手写公式：`toneMapping()` 与 `linearToOutputTexel()` 由 three 的片元前缀提供。
**不要用 `#include <tonemapping_fragment>` / `<colorspace_fragment>`** —— 这两个 chunk
内部硬写 `gl_FragColor`，而声明了 `glslVersion: GLSL3` 之后 three 不再注入这个别名，
展开必然编译失败（`ERROR: 'gl_FragColor' : undeclared identifier`），内联成函数调用即可。

### 必须知道的约定

- **独占上屏**。设了 presenter，库不再自己合成，结尾要 `renderer.setRenderTarget(null)`
  再画，否则画面停在上一次。
- **与运动模糊互斥**。两者都要接管同一步：`setPresenter` 会自动关掉 `motionBlur` 并 warn；
  反过来设了 presenter 之后再开 `motionBlur` 不生效，也会 warn（presenter 一直赢 ——
  它是你自己的代码，悄悄丢掉比拒绝设置更糟）。
- **需要 WebGL2**（`DepthTexture`）。不支持时回退直渲并 warn 一次，画面与没设 presenter 一致。
- **只处理 S3M**。底图（MapLibre 的矢量、地形）根本不在这张 RT 里，所以后处理不会影响它们 ——
  这也意味着「整屏级」效果（比如让 bloom 把底图照亮）在当前架构下做不到。
- **RT 是 HalfFloat**。存的是 tone map 之前的线性值，高光不被 clamp；代价是显存与带宽 ×2。
  尺寸变化、`unmount`、`restoreContext` 时库自己重建/释放，不用你管。
- **静态画面不会自己重绘**。presenter 里有动画（时间 uniform 之类）时自己
  `viewer.triggerRepaint()`，库不替你判断「还在动」。
- **状态交接有边界**。`PresenterTarget` 负责把场景渲进 RT、调用你的 `render`，收尾统一
  `renderer.resetState()` 拉回「屏幕 + 默认状态」，但**不负责清屏**，也不改动你已经画上去的
  像素。如果 presenter 里直接调 raw gl 绕过了 three 的状态缓存，交回前不要假设 three 的缓存
  仍与 GL 一致；后面还有 GPU 描边要画，它依赖同一个 framebuffer 的深度。

---

## 纯 three.js 使用

`S3MViewer` 之下还有一层完全裸的用法：`core/` 解析与 `tileset/` 瓦片树都是宿主无关的，可以直接塞进任意 three 场景（`demo/three.js` 是一个完整例子，走的就是 `S3MViewer`；下面是不用 viewer 的最底层接法）：

```ts
import * as THREE from 'three';
import { S3MTileset, createSharedUniforms, STYLE, syncRendererTextureCapabilities } from 's3m-three';

const renderer = new THREE.WebGLRenderer({ antialias: true });
// 同步 S3TC / ASTC 压缩纹理直传与各向异性上限（等价于 S3MViewer 内部口径），越早调用越好
syncRendererTextureCapabilities(renderer);

const uniforms = createSharedUniforms();
uniforms.uMode.value = STYLE.TEXTURE;  // 切样式就是改这个 int

// S3M 顶点是局部 ENU（x 东 / y 北 / z 天），three 是 y 朝上
const root = new THREE.Group();
root.rotation.x = -Math.PI / 2;
scene.add(root);

const tileset = new S3MTileset({
  configUrl: '.../jingmo.scp',
  maxTiles: 64,
  uniforms,
  onTile: (node) => root.add(node.group),  // 每个瓦片一个 Group，坐标是米制局部 ENU
});
await tileset.init();  // 返回时首棵瓦片已构建完成

// 每帧驱动 LOD：相机位置要反算回 ENU（world x,y,z ← ENU x,-z,y）
tileset.update(
  [camera.position.x, -camera.position.z, camera.position.y],
  THREE.MathUtils.degToRad(camera.fov),
  renderer.domElement.height
);
```

需要自己补的部分（`S3MViewer` 不代劳）：

| 事项 | 说明 |
|---|---|
| 光照 | 渲染用的是 `MeshStandardMaterial`，自己加 `HemisphereLight` + `DirectionalLight` |
| 多数据集对齐 | 每份数据各有锚点，`S3MViewer` 会把锚点差写进数据集的 `Group.position`（米），裸用法需要自己算一次 |
| 贴地与经纬度 | 没有地图就没有墨卡托那一步，只有局部米制坐标 |
| 拾取 / 描边 / 样式 UI | `Picker`、等宽棱线、`setStyle` 都在 `S3MViewer` 上，裸用法要直接操作 `uniforms` 和 Mesh |
| 瓦片卸载 | 超出 `maxTiles` 时按「最久没进有效范围」淘汰，同帧再比距离 |
| 视锥剔除 | 瓦片的 three 剔除已统一关闭（three 拿 `projectionMatrix × matrixWorldInverse` 算视锥，与本库的相机口径不一致，见 Issue #36）。走 `S3MViewer` 会自动按宿主 MVP 剔除；裸用法自己给 `update()` 传 `isVisible` 与 `{ visibleCull: true }`，否则视野外的瓦片也会提交 draw call |

---

## 底层 API

### `parseS3MB`

```ts
parseS3MB(buffer: ArrayBuffer, options?): Promise<S3MParsedTile>
```

纯解析，**不依赖 three**，可在 Node 里跑：

```ts
import { parseS3MB } from 's3m-three/core';
import { inflateSync } from 'node:zlib';

const tile = await parseS3MB(buf, { inflate: inflateSync });
console.log(tile.version, Object.keys(tile.geoPackage));
```

解析结果可用 `bytesRead === bytesTotal` 自检——不等说明偏移算错了。

**v3 骨架条目额外暴露 `obb`**（`GeoPackageEntry.obb`，局部 ENU 系的中心 + 三个半轴）。多骨架瓦片里每块 geode 范围各不相同，而 pageLOD 的包围球只取自其中一块，做按块剔除 / 贴地要用条目自带的这个。它是按 `skeletonStreamSize` 定位到「条目末尾 96 字节」读出来的，而不是靠猜——几何段与 OBB 之间可能还有对齐填充（实测高斯泼溅 / 点云多块瓦片里就有块比别的块多 4 字节），靠固定长度往后推会整条流错位，下一块骨架的名字长度会读到垃圾，报出来是「未知骨架标记」。

**多容器自动分流与容器解压**：`parseS3MB` 自动识别三种载荷入口，无需调用方手工判定：
- **S3M 1.x（`"s3m\0"` + zlib）**：自动交给 `parseS3M1` 解码几何、UV、启发式法线/顶点色、索引与 DXT 纹理；
- **独立 `.spz`（Niantic NGSP v1 / v2 / v3，含 gzip 封装）**：自动交给 `parseSPZ` 解出 3DGS 位置、缩放、旋转、透明度与 0–3 阶球谐系数；
- **S3MB v2 / v3 / v3.01**：支持 zlib、`compressedType = 2`（Gzip）、LZ4 Frame（`decompressLZ4Frame`）与 Zstd（通过 `setZstdDecompressor` 注入）；同时支持 v2 量化压缩顶点（`VertexTag = 2`）、非三角形图元（`triangulatePrimitive` 覆盖类型 5/6/8/9/10）、`instanceMode = 29` 管线双矩阵实例化、S3M 3.0 `PBRPass` + `tangent` + `secondColor` + `PageLOD.animations` 关键帧与骨骼蒙皮数据。

当遇到未知魔数或损坏的格式头时，仍会抛出 `S3MFormatError`（`e.permanent === true`），`S3MTileset` 见到 `permanent` 不做无效重试且同类错误只上报一次。

### MeshOpt 压缩几何

v3 瓦片默认用 MeshOpt 压几何。解析器内部按需 `import` 内联的 meshoptimizer wasm 解码器（约 22KB），只有真的遇到 MeshOpt 瓦片才会加载，v1/v2 与未压缩的 v3 不受影响。

解码后的顶点属性已经还原成 float，下游无感知：

```
position = minVerticesValue + uint16 * vertCompressConstant
texcoord = minTexCoordValue[i] + uint16 * texCoordCompressConstant[i]
normal   = octDecode(int16 / 32767)
```

回归校验（60 个真实瓦片，校验偏移、索引范围、法线归一化、包围盒与 OBB 尺寸）：

```bash
bun run test:meshopt
```

需要 WebAssembly；不支持 wasm 的环境会在遇到 MeshOpt 瓦片时抛明确错误。

**自定义属性流与高斯泼溅属性不再被丢弃**：`CUSTOM0` / `CUSTOM1` / `GS_SCALE` / `GS_ROTATION` 四条语义会原样保留成顶点属性（`custom0` / `custom1` / `gsScale` / `gsRotation`，每点 4 字节），名字到槽位的映射来自数据自带的 `vertexAttributeDescript`（实测高斯服务是 `{"GS_Rotation":1,"GS_Scale":0}`）。以前这几条流解码后直接扔掉，于是 `3DGaussianSplatting` 数据到渲染层只剩「位置 + 颜色」，上层拿不到泼溅的尺寸与朝向。

每块骨架还带一份原始流清单 `vertexPackage.meshOptInfo`（各语义的压缩字节数与解码后每点 stride），排查新数据时先看它，比对着十六进制猜快得多。

**两条 GS 流与球谐（SH）均已接通泼溅着色器**：`gsScale`（MeshOpt u8 log 量化 / Draco f32 直读）与 `gsRotation`（u8 归一化 / SPZ v1.1 smallest-three 自动残差判别 / Draco f32），以及 1–3 阶球谐属性（`sh` / `shDegree`，配合 `evaluateSHColor` 与 GPU 球谐数据纹理 `USE_SPLAT_SH`）均已完整接入 `SplatBuilder` / `SplatMaterial` 渲染链路。

### Draco 几何（点云与三角网格）

v3.01 支持 Draco 压缩分支（骨架 tag = `DRACO`），涵盖点云与三角网格（`TRIANGULAR_MESH`）。接法与 MeshOpt 相同：内联 wasm 解码器（约 266KB）只在遇到时动态 `import`，解码后并入同一套 attribute 组装：点云按 `primitiveType = 1` 交给 `THREE.Points`（分类码/强度/权重一并解出）；三角网格按面解出顶点索引与法线，按 `primitiveType = 4` 交给 `THREE.Mesh`。遇到未知几何类型自动 warn 降级并跳过，避免整层崩溃。

**这个分支的字段顺序与规范描述对不上，是从真实瓦片逐字节标定的**（偏移以骨架 tag 字段之后为 0）：

```
u32  payloadSize       // 覆盖「本字段之后 … 条目末尾 OBB 之前」
u32  未知（实测恒 32）
i32  pos / normal / color / secondColor 各自的 draco 属性 uid（-1 = 无）
u32  自定义属性个数（实测 3）+ i32[] 各自的 uid
u32  vertexAttrCount   // 实测恒 0
u32  dracoSize; byte[dracoSize]   // 标准 draco 比特流，开头 5 字节 "DRACO"
String descript        // {"PointCloudClassCode":2,"PointCloudIntensity":1,"VertexWeight":0}
```

`descript` 的值是「该属性在自定义 uid 数组里的**下标**」，不是分量数。OBB 不在这段里读，由 `parseSkeletonEntries` 统一按条目末尾 96 字节取。

官方 SDK 的 `parseDracoSkeleton` 在这个分支上**解析不了同一个服务**：字段顺序里多了一个 `materialCount`，而且 `version === 3` 的判定对 v3.01 瓦片不成立。所以这里不能照官方实现抄。

读偏的兜底是四重自校验（`payloadSize` 覆盖范围 / `dracoSize` / `"DRACO"` 魔数 / 骨架自带的 `skeletonStreamSize`，并自动兼容带与不带 `materialCount` 材质表的容器头）加单骨架 64M 点数上限，支持 `INT8/16/32`、`UINT8/16/32`、`FLOAT32/64` 等完整 Draco 数据类型以及网格 UV、`secondColor` 与材质绑定。回归测试覆盖在 `tests/unit/draco.test.ts` 与 `tests/unit/draco-spz-sh-s3m1.test.ts`。

### 自定义解码器钩子与扩展工具

除内置懒加载的 MeshOpt / Draco / Crunch 与零依赖纯 TS 解码器（LZ4 Frame、ETC1/ETC2、PVRTC 4bpp/2bpp、KTX2 容器、SPZ v1–v3、CGCS2000/UTM 投影反算）外，本包还导出以下可注入钩子与底层工具：

```ts
import {
  setDracoDecoderLoader,
  setCrunchDecoderLoader,
  setZstdDecompressor,
  setASTCDecoder,
  setKTX2TranscoderLoader,
  parseSPZ,
  parseKTX2Container,
  decodeKTX2,
  decodeETC1,
  decodeETC2RGB,
  decodeETC2RGBA,
  decodePVRTC4bpp,
  decodePVRTC2bpp,
  decompressLZ4Frame,
  triangulatePrimitive,
  evaluateSHColor,
  S3MAnimationPlayer,
  createAnimatedWaterMaterial,
} from 's3m-three';

// 自定义 Draco / Crunch Wasm 来源（传 null 恢复内置懒加载）
setDracoDecoderLoader(async () => {
  const createModule = (await import('https://cdn.example.com/draco_decoder.mjs')).default;
  return createModule();
});
setCrunchDecoderLoader(async () => import('https://cdn.example.com/crunch_decoder.module.js'));

// 可选：Zstd 解压、无硬件扩展时的 ASTC 软解、KTX2 内嵌 BasisU（ETC1S / UASTC）转码
setZstdDecompressor((bytes) => zstdDecompress(bytes));
setASTCDecoder((data, w, h, bx, by) => astcDecodeRGBA(data, w, h, bx, by));
setKTX2TranscoderLoader((container) => basisTranscodeToRGBA(container));
```

节点与骨骼动画由 `S3MAnimationPlayer` 驱动：当瓦片包含 `PageLOD.animations`（`nodes` / `skins` / `keyframeAnimations`）时，`buildTileObjects` 自动挂载 `group.userData.animationPlayer`，并由 `S3MViewer.renderFrame` 逐帧推进（也可在裸 three 场景中手动调用 `player.update(dt)` / `player.evaluate(t)`）。

### `S3MTileset`

单个数据集的瓦片树。不依赖 three，可以用注入的 `buildTile` 在 Node 里跑通完整链路（URL 解析 → 解析 → LOD 调度），适合做数据体检。

```ts
const ts = new S3MTileset({ configUrl, buildTile: async () => ({ group: null, stats: {} }) });
await ts.init();
ts.update([0, 0, 500], 0.64, 900); // 相机在局部 ENU 的位置
```

`configUrl` 必须指向**某个数据源的 config**，不是 `datas` 目录：

```
https://host/iserver/services/3D-xxx/rest/realspace/datas/<数据源名>/config
```

数据源名可以是中文（如 `寿宁阁`），`new URL()` 会自动百分号编码；后缀只能写 `config`，写 `config.xml` 会 406。只给到 `…/realspace/datas` 时拿到的是一个资源清单数组，`JSON.parse` 不报错但没有 `position` / `rootTiles`，表现为「视角跳到 (0,0) + 一句缺少 root tile」——先用 `…/datas.json` 列出数据源，再逐个拼 `/config`。这类报错会带上 config 的类型标记（`FileExtentName` / `Type` / `fileType` / `dataType`），便于区分「清单当配置」和「桌面导出漏瓦片清单」两种病因。

混合服务（模型 + 地形 + 影像共存）里还有第三种触发面：地形/影像数据集的 config 也是 XML，但**没有瓦片清单**。`init` 会按类型标记提前拒绝并说明病因（见 [FORMAT-NOTES 第二章](./FORMAT-NOTES.md#二先判断是哪一种数据)），不再落到「缺少 root tile」：

```
Error: 数据集 beijingdem 是地形缓存（FileExtentName=Terrainz），本层仅支持模型类 S3M 数据集
```

配套导出的五个纯函数，方便自建数据集列表与做体检：

```ts
parseConfigText(text)      // JSON 与 SuperMapCache XML 两种配置统一成同一种形状（含 fileType / fileExtentName / cacheType）
classifyDatasetKind(config) // → 'model' | 'terrain' | 'imagery'；只有认出确凿的非模型标记才判 terrain / imagery
usableGeoBounds(bounds)    // 判断 geoBounds 是否真的可用；不可用返回 null（见「锚点」）
fixPathEncoding(url)       // 补路径里没编码但服务端会改写的字符：+ → %2B、空格 → %20
```

`classifyDatasetKind` 的判别字段来自实测：地形 = `FileExtentName=Terrainz`；影像 = `Type=Image`（影像的 `FileExtentName` 是 `jpg_png` 这类扩展名样式，不可靠）。认不出标记的一律返回 `'model'`，保证行为与旧版一致；`init` 对非模型数据集抛出的错误上带 `datasetKind` 属性，数据集列表 UI 可以据此标注或跳过。

`fixPathEncoding` 这条是硬需求：OSGB 转出来的瓦片名就是 `Tile_+002_+001`，而 iServer 按 `URLDecoder` 解路径，未编码的 `+` 会变成空格 → 404「瓦片数据不存在」。`new URL()` 认为 `+` 在 path 里合法，不会替我们编码，所以拼完 URL 必须补这一刀（query 里的 `+` 不动，那本来就是空格约定）。

失败处理分两类：**网络类**错误退避重试（`maxRetries`，默认 2 次）；**格式类**错误（`e.permanent === true`，例如 S3M 1.x 容器）直接判失败不重试，并且整棵瓦片树里同类错误只回调一次 `onError`，避免几十块瓦片刷同样的日志。

### 单体属性工具

```ts
resolveFeature(geo, batchId)   // → { smid, segments }
measureSegments(geometry, segments)  // → 包围盒 + 单体三角面数
buildAttributes({ smid, box, triangles, floorHeight })  // → S3MFeatureAttributes
```

---

## 性能调优与显存管理

| 手段 | 说明 |
|---|---|
| `totalMaxTiles` | 多数据集全局瓦片总预算（如 `96` 或 `128`），自动在可见数据集间均衡分配配额，隐藏数据集时自动回收预算，防止多图层叠加爆显存 |
| `maxTiles` | 单数据集瓦片驻留上限，默认 64。叠加多个数据集时建议配合 `totalMaxTiles` 或下调至 32~48 |
| `maxTriangles` | 单数据集驻留面数软上限，默认不限制。`maxTiles` 只数瓦片个数，精模场景（一块几十万面）建议配 60 万~120 万 |
| `maxMemory` | 单数据集驻留显存/内存软上限（字节），默认不限制。精确统计几何缓冲与纹理显存，超限按 make-before-break 自动主动回收 |
| `lodPixelRatioCap` | LOD 判定用屏幕高度的 DPR 上限，默认不截断。见下方「移动端 / 差设备」 |
| `anisotropyCap` | 各向异性过滤上限，默认取 GPU 最大值。移动端 4 / 8 通常肉眼无差 |
| `maxTextureSize` | 纹理长边像素上限，默认不限制。手机上 1024 即可，显存降到 1/4 |
| `maxImageCache` | 纹理缓存条数，默认 128。低端机 32~48，和 `maxTextureSize` 一起管显存 |
| `materialQuality: 'lambert'` | 换成 Lambert 光照，片元约省一半。白模 / 按高度配色看不出差别，贴图模式会略平。图层级设置，同页其它图层不受影响 |
| `motionBlur: { mode: 'afterimage' }` | 运动模糊后处理（默认关闭）。低端机低帧率下用帧间残影填卡顿：`afterimage` 每帧只多两次全屏混合，`damp: 'auto'` 按实时 FPS 自适应拖尾长度。建议与上面的预算开关搭配用。注意 RT 为 HalfFloat（半精度浮点，显存 / 带宽 ×2），显存极度吃紧时权衡是否开启 |
| `maxImageCache` | 原始图集与 leaf 段图像记录的 LRU 缓存容量上限（默认 128），超限自动淘汰旧缓存，防止漫游时内存不断累积 |
| `maxGroupCache` | `S3MTileset` 块文件（`.s3mblock`）组缓存的 LRU 上限（默认 24）。多数据集叠加时调小可进一步压低 JS 堆占用 |
| 纹理引用计数 | 瓦片淘汰时按引用计数释放未被其他瓦片复用的 `Texture` 并调用 `dispose()`，真正归还 GPU 显存 |
| 几何/材质深度释放 | 瓦片注销时深度遍历对象树，彻底释放 `Mesh`、`Points`（点云/高斯泼溅）以及 `LineSegments`（棱线包）的 `BufferGeometry` 与材质 |
| `maxConcurrent` | 每数据集并发，默认 4。公开服务建议 2~3 |
| `loadSliceBudgetMs` | 加载期主线程切片预算（毫秒），默认 8；`0` = 关闭。一块瓦片「落地」是条同步链（解块图集 → 建几何 → 建纹理 → 首次编译着色器），实测大瓦片能占住主线程 1.8 秒，期间输入事件排不上队、页面等于卡死。开了切片后每花掉这个预算就 `await` 让出一轮事件循环，**总加载时长基本不变，但全程可交互**。小瓦片不受影响（预算没超时是同步返回）。设为 `0` 可回退到「一口气做完」 |
| `movingSliceBudgetMs` | 相机运动期间的加载切片预算，默认等于 `loadSliceBudgetMs`。典型值 2~3：运动时每帧 16ms 要留给动画与输入，加载只拿一小片；停下自动恢复。适配层用 `movestart` / `moveend` 驱动，**程序驱动的镜头动画也算运动** |
| `maxEnqueuePerFrame` | 单帧最多新建多少个瓦片请求，默认 `Infinity`（不限制）。镜头停住的瞬间几十块瓦片会同时达标，一帧全灌进队列就是「一停就狂加载」；典型值 3~6，峰值被摊平、补细节慢一两秒 |
| 关闭 `edges` | 棱线是 CPU 端构建的等宽线几何（每段线段 4 个顶点），内存和 drawcall 都随网格数增长，大场景慎用 |
| `shading: 'flat'` | 与 `'smooth'` 性能相当，但视觉更干净 |
| 不透明度 < 1 | 会开启混合并关闭深度写入，overdraw 明显上升，仅用于演示 |
| 批量改单体样式 | 同一同步块里的多次 `setFeatureStyle` 会合并成一次状态纹理重写，见下 |
| `pick` 只渲染 1 个像素 | 已内置；hover 高亮、框选这类高频拾取不再有整屏开销 |

实测（上海某区，5 数据集叠加，45 万三角面，1440×900）：**85~90 fps**。

### 场景推荐配置

库本身不做设备嗅探，所有刹车**默认全部关闭**（不传参时行为与旧版逐字一致）。以下三套常见生产环境的显式配置可直接复制到业务代码里按自身数据微调：

```ts
// 1. 移动端 / iOS Safari（3x 屏、无 S3TC 回退 RGBA 时防单页显存闪退）
new S3MLayer({
  configUrl,
  lodPixelRatioCap: 2,          // 3x 屏 → 判定高度 2556 压到 ~1704，少约半层细化
  maxMemory: 128 * 1024 * 1024, // 无 S3TC 回退 RGBA（显存 4~5x）时的防闪退底线
  maxTriangles: 800_000,        // 驻留面数超了就淘汰最久没用的瓦片
  maxTiles: 40,
  maxTextureSize: 1024,         // 非图集 RGBA 长边 2048 → 1024，显存降到 1/4
  maxImageCache: 48,            // 限制已解码贴图驻留张数
  anisotropyCap: 4,             // 各向异性 16 → 4
  maxConcurrent: 2,             // 并发 4 → 2，降低主线程上传尖峰
  movingSliceBudgetMs: 2,       // 漫游期间每帧切片预算收紧到 2ms
  materialQuality: 'lambert',   // 去掉 PBR GGX 与环境球谐，片元约省一半
});

// 2. 弱网 / 跨公网 iServer（二次访问走本地缓存，防请求雪崩）
new S3MLayer({
  configUrl,
  tileCache: true,              // 开启 IndexedDB 本地持久化缓存
  maxConcurrent: 2,
  maxGlobalConcurrent: 4,       // 多数据集共用并发上限，不挤占底图与业务接口
  maxEnqueuePerFrame: 4,        // 摊平停手瞬间的批量入队峰值
  tileTimeoutMs: 25_000,        // 高 RTT 下避免正常大瓦片被误判超时
  movingSliceBudgetMs: 3,
});

// 3. 超大城市场景 / 多数据集叠加（CBD + 倾斜摄影 + BIM 同屏）
new S3MLayer({
  datasets,
  totalMaxTiles: 96,            // 跨可见数据集均衡分配总瓦片预算
  maxTiles: 48,
  maxTriangles: 1_200_000,
  maxMemory: 512 * 1024 * 1024,
  maxImageCache: 96,
  maxGlobalConcurrent: 6,
  maxEnqueuePerFrame: 6,
  loadSliceBudgetMs: 6,
  movingSliceBudgetMs: 2,
  cullRefine: true,             // 跳过视锥外细化，减少转头无效下载
});
```

> **为什么移动端必须带上 `maxMemory`**：桌面 GPU 普遍支持 `WEBGL_compressed_texture_s3tc`，DXT1/DXT5 可直传显存；但 iOS Safari 与大量安卓机缺少 S3TC 扩展，纹理会回退软解成 4 B/px RGBA，实测显存直接放大 **4~5 倍**（运行态可通过 `viewer.getDiagnostics().s3tcSupported` 观测是否为 `false`）。若数据集中主要是 `256²~512²` 的建筑贴图，单靠 `maxTextureSize: 1024` 拦不住显存增长，必须用 `maxMemory` 配合 `lodPixelRatioCap` 兜住 iOS 单页 Jetsam 闪退红线。

### 移动端 / 差设备

五个开关性质不同，按「改不改画质」分两类：

| 开关 | 性质 | 观感代价 |
|---|---|---|
| `lodPixelRatioCap` | 画质换性能 | 有，见下表 |
| `maxTextureSize` | 画质换显存 | 贴图略软；1024 与 2048 在手机上肉眼几乎无差 |
| `anisotropyCap` | 画质换采样成本 | 斜视角立面清晰度略降；4 / 8 通常看不出 |
| `maxConcurrent` | 纯加载节奏 | 无（只是瓦片到达得慢一点，掉帧少） |
| `maxTriangles` | 兜底刹车 | 正常无感，见下 |

**为什么 `lodPixelRatioCap` 在手机上收益最大**：LOD 的屏幕空间误差按 `canvasHeight` 物理像素算（与官方 `calcPixFromCam` 同口径），而手机 DPR 3 的绘图缓冲高度比 1440×900 桌面还高——细化层数与瓦片请求会多出近 3 倍，同时片元填充量再乘 2 倍多。截断只吃掉超采样的那部分，代价是每块瓦片在屏幕上铺得更开，几何误差与纹理密度同步变差：

| 力度 | 判定高度（iPhone 15） | 几何误差 / 纹理密度 | 体感 |
|---|---|---|---|
| 不截断（默认） | 2556 | 基准 | 最清晰，最费 |
| `2` | 1704 | ×1.5 / ×1/1.5 | 近景细看略软，整体几乎无感 |
| `1.5` | 1278 | ×2 / ×1/2 | 立面与地面贴图明显变软 |
| `1`（等价于按 CSS 高度） | 852 | ×2.84 / ×1/2.84 | 糊，圆形构件出棱角，不建议 |

**`maxTextureSize` 的三个边界**（都需要知道，否会踩意外的坑）：

- **图集不缩放**：S3MBLOCK 的 `AtlasPack` 大图与 leaf 组合画布的 UV 已重映射到子区域，缩放会让整体错位，`createTexture` 里直接跳过。
- **压缩直传不缩放**：走 `CompressedTexture`（DXT / CRN 转码）时纹理在 GPU 里就是块数据，重采样没意义；真要省显存就在调用侧关掉压缩直传，或接受它已经是 1/4~1/8 的体积。
- **缩放发生在 Worker 里**：`maxSize` 随解码请求一起传给共享 Worker，主线程零成本；Worker 不可用时才回落到主线程（4096² 减半一次约 10~50ms，属于一次性成本）。

**`maxTriangles` 是兜底刹车而不是画质档位**：没超预算时代码路径不触发，画质零损失；超了只在「不显示」或「位置已被可见子瓦接手」的瓦片里淘汰，所以不会开洞。

### 批量改单体样式

单体状态（颜色 / 抬高 / 隐藏）写在**每个网格各自一张一维纹理**里，改一个单体就是重写这张纹理。
逐个高亮时最贵的就是这里：一块白模网格常有几千个 batch，每改一个单体就全量重算一遍，500 个门店 × 6848 个 batch 就是 340 万次迭代。

所以内部做了两层合并：

- **按 SMID 定位网格**：维护 `SMID → 网格` 反查表，改一个只重算包含它的那几块；
- **脏标记 + 微任务合并**：同一个同步块里的多次调用只重算一次。微任务一定在下一帧 `renderFrame()` 之前跑完，画面不会看到中间状态。

```ts
// 300 次调用 → 1 次纹理重写
for (const smid of hits) viewer.setFeatureStyle(smid, { color: '#ef4444' });

// 需要同步拿到结果（紧接着读纹理、截图、导出）时手动刷
viewer.flushOverrides();
```

`filterByField` / `colorByField` / `elevateByField` / `setThematicColors` 这类**全局**改动会重算所有网格，但同样被合并成一次。

---

## 已知限制

- **实例化单体（`instanceMode` 16 / 17）**：白模中较常见（`pickInfo` 里给的是 `instanceIds` 而不是 `batchId`）。目前支持正常网格渲染，单体级操作（`setFeatureStyle` / `filterByField` / `elevateByField`）与 GPU 单体拾取走的都是 `aBatchId`，对 16 / 17 实例化几何暂不生效（`instanceMode = 29` 管线实例化已展开合并，支持完整样式与拾取）。
- **外部解码器钩子（Zstd / BasisU / 软解 ASTC）**：内置零依赖链路已覆盖 zlib / Gzip / LZ4 Frame、DXT / CRN / WebP / ETC1 / ETC2 / PVRTC、KTX2 容器（None / ZLIB + Raw / BC1–BC3 / ETC2）与 WebGL2 硬件 ASTC；遇到 Zstd 载荷、KTX2 内嵌 BasisU（ETC1S / UASTC）或在缺 ASTC 硬件扩展的设备上需软解 ASTC 时，请分别通过 `setZstdDecompressor` / `setKTX2TranscoderLoader` / `setASTCDecoder` 按需注入。
- **多数据集跨城市叠加精度**：跨城市广域（数十公里以上）多个不同中心的数据集叠加受 WebGL 单精度 float32 深度和位置精度限制，建议同场景数据集位于同一城市量级内（几公里内）。

---

## 数据与许可

- 本库代码 Apache-2.0。
- `packages/s3m-three/src/core/DXTTextureDecode.ts` 来自 [SuperMap/s3m-spec](https://github.com/supermap/s3m-spec)（Apache-2.0）。
- `packages/s3m-three/src/vendor/crunch_decoder.module.js` 是 crunch 的 emscripten 构建（Apache-2.0），wasm 内联、仅改动加载方式。
- `packages/s3m-three/src/vendor/meshopt_decoder.module.js` 是 [meshoptimizer](https://github.com/zeux/meshoptimizer) 官方解码器（MIT，© Arseny Kapoulkine），未做修改。
- S3M 规范文本遵循 CC BY-ND 4.0，不得修改规范文本后再发布。
