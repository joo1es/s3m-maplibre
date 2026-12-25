# 瓦片调度、LOD 与性能调优

三维城市场景往往包含数百个根瓦片和数千万三角面。本篇介绍 `s3m-three` / `s3m-maplibre` 的调度机制，以及针对 PC 大屏与移动端的调优配方。

---

## 1. 核心调度机制

### 按需根加载（`lazyRoots`）
大型白模或倾斜摄影的 `/config` 里可能声明数百甚至上千个 `rootTiles`（例如横滨白模包含 1624 个根瓦片）。本库默认启用 `lazyRoots: true`：
- 解析 `rootTiles` 自带的 OBB（`center` + `Extent`）或 S3M v2 AABB（`min` / `max`）与 `boundingSphere`。
- 只有进入当前相机视锥、且屏幕投影尺寸达到阈值的根瓦片才会真正发起网络请求，避免开局数百请求塞满浏览器 6 并发连接。

### 无洞细化切换（Make-Before-Break）
当相机拉近触发子瓦片细化时，调度器遵循「**先建后换**」原则：
- 子瓦片处于下载/解析/纹理上传期间，父瓦片保持可见，画面绝不出现闪白或开洞。
- 当预算淘汰发生时，被淘汰的子瓦片也会安全回退到祖先兜底节点。
- 对生产端导出的异常坏包围球（例如叶子瓦片 `boundingSphere.center` 偏飞数公里），内核会在落地前自动按 `geode.matrix` 校验纠偏，防止细化后模型凭空消失。

### Web Worker 后台解码
默认 `useWorker: true`，所有 `.s3mb` / `.s3m` 的 zlib 解压、MeshOpt / Draco / Crunch (CRN) 解码与几何属性解交错全部在独立 Web Worker 线程完成，并通过 `Transferable` 零拷贝传回主线程，避免主线程卡顿掉帧。

---

## 2. 三重资源预算刹车

只靠单一的瓦片数量上限很难适配所有数据形态（白模 1 块瓦片几千面，精模 1 块瓦片可能 30 万面）。内核提供三条可独立或组合配置的软上限（默认均为 `Infinity` 不限制，除了 `maxTiles` 默认 `64`）：

| 选项 | 默认值 | 含义 | 适用场景 |
|---|---|---|---|
| `maxTiles` | `64` | 单个数据集驻留瓦片数软上限 | 常规场景建议 `128 ~ 512`；大范围白模可设 `512 ~ 1024` |
| `maxTriangles` | `Infinity` | 驻留三角形总数软上限 | 精模/高密度白模刹车，建议 `800_000 ~ 2_000_000` |
| `maxMemory` | `Infinity` | 估算几何+纹理显存字节上限 | 移动端防 OOM，建议 `128 * 1024 * 1024`（128 MB） |
| `lodRangeScale` | `1.0` | LOD 细化灵敏度缩放 | 数值越小越精细（如 `0.8`），越大越早停在粗层省显存（如 `2.0`） |
| `compressAttributes` | `false` | 硬件归一化顶点属性压缩 | `aColor` Uint8×4、`normal` Int16×3、`aBatchId` Int16，几何显存与 Worker 传输体积省 ~38% |
| `maxGlobalConcurrent` | `Infinity` | 跨数据集全局总并发下载上限 | 多服务同屏建议 `6 ~ 8`；跨图层可传共享 `concurrencyPool: new GlobalConcurrencyPool(6)` |
| `tileTimeoutMs` | `15000` | 单瓦片/子图集防半开连接超时（ms） | 内网代理偶发卡尾包时建议 `6000 ~ 8000` 快速熔断重试 |
| `tileCache` | `undefined` | 本地持久化 IndexedDB + Worker 瓦片缓存 | 重复访问秒开；自动剥离动态 token，按「叶子 → 图集 → Root 根瓦片」分层加权 LRU 淘汰 |

```ts [budget.ts]
import { S3MLayer, GlobalConcurrencyPool } from 's3m-maplibre';

const sharedPool = new GlobalConcurrencyPool(6);

const layer = new S3MLayer({
  id: 'city',
  maxTiles: 256,
  maxTriangles: 1_500_000,
  maxMemory: 256 * 1024 * 1024, // 256 MB
  lodRangeScale: 1.2,
  compressAttributes: true,     // 硬件归一化压缩，几何显存省 ~38%
  concurrencyPool: sharedPool,  // 多图层共享全局并发池
  tileTimeoutMs: 8000,
  tileCache: true,              // 开启双表 IndexedDB 持久化缓存
});

// 运行时动态调整与主动瘦身
layer.setMaxTriangles(1_000_000);
layer.setMaxMemory(160 * 1024 * 1024);
layer.setMaxGlobalConcurrent(8);
layer.setTileTimeoutMs(6000);
layer.evictHidden();            // 回收所有隐藏数据集的瓦片显存
layer.trimMemory({ includeVisible: false, keepRoots: true }); // 主动显存瘦身
```

---

## 3. 四大场景生产配方（即抄即用）

默认全部可选优化与刹车开关均处于关闭状态（严守默认行为不变）。按你的目标运行环境直接切换对应标签页复制配置即可；也可以先打开 **[演示工作台（顶点压缩 + 拾取缓存）](../demo/index.html?compressAttrs=1&pickCache=32)** 实测效果：

::: code-group

```ts [移动端 / 无 S3TC 防闪退]
import { S3MLayer } from 's3m-maplibre';

const layer = new S3MLayer({
  id: 'mobile-s3m',
  compressAttributes: true,         // 硬件归一化压缩，几何显存省 ~38%
  lodPixelRatioCap: 1.5,            // 截断 3x DPR 屏超采样，瓦片量直降 40%~60%
  maxTextureSize: 1024,             // 非图集贴图封顶 1024px，显存降到 1/4
  anisotropyCap: 4,                 // 各向异性过滤封顶 4x
  materialQuality: 'lambert',       // 省掉 PBR 高光/环境计算，片元开销减半
  maxTiles: 64,
  maxTriangles: 500_000,
  maxMemory: 128 * 1024 * 1024,     // 128 MB 显存硬刹车，防 iOS/安卓闪退
  maxGlobalConcurrent: 4,
});
```

```ts [桌面大屏 / 高画质交互]
import { S3MLayer } from 's3m-maplibre';

const layer = new S3MLayer({
  id: 'desktop-s3m',
  compressAttributes: true,         // 几乎无肉眼精度损失，显存与传输体积省 ~38%
  pickCacheSize: 32,                // 高频 mousemove 悬停拾取零 readPixels 停顿
  materialQuality: 'pbr',
  lodTransition: 'incremental',     // 子瓦就绪即显，无整块跳变
  maxTiles: 384,
  maxTriangles: 2_500_000,
  maxGlobalConcurrent: 6,
  tileCache: true,                  // 开启双表 IndexedDB 持久化缓存，二次打开秒开
});
```

```ts [弱网 / 公网 iServer]
import { S3MLayer } from 's3m-maplibre';

const layer = new S3MLayer({
  id: 'wan-s3m',
  cullRefine: true,                 // 视野外瓦片不细化，省带宽
  tileTimeoutMs: 8000,              // 半开连接 8 秒快速熔断重试
  maxGlobalConcurrent: 6,           // 防止打满浏览器同域连接池拖垮底图
  maxEnqueuePerFrame: 4,            // 停稳瞬间平滑放流，避免主线程峰值卡顿
  movingSliceBudgetMs: 2,           // 相机运动中每帧切片压至 2ms
  tileCache: { maxBytes: 256 * 1024 * 1024 },
});
```

```ts [超大城市多图层共用]
import { S3MLayer, GlobalConcurrencyPool } from 's3m-maplibre';

// 多图层 / 离屏截图共用同一个并发池，总并发严格受控
const sharedPool = new GlobalConcurrencyPool(6);

const layer = new S3MLayer({
  id: 'metro-city',
  concurrencyPool: sharedPool,
  totalMaxTiles: 320,               // 跨数据集动态均衡总瓦片配额
  maxMemory: 384 * 1024 * 1024,
  compressAttributes: true,
  cullRefine: true,
  tileCache: true,
});
```

:::

> [!TIP]
> 在大范围倾斜摄影场景中，把 `lodPixelRatioCap` 设为 `1.5` 并开启 `compressAttributes: true`，往往可以在几乎看不出画质损失的前提下减少 50%+ 显存占用。遇到移动端闪退或粗模卡住时可参考 **[常见问题与排错指南](./guide-troubleshooting.md)**。

---

## 4. 实时观测加载进度、诊断快照与硬件压缩能力

通过 `onStats` 回调、`layer.stats` 或只读诊断快照 `layer.getDiagnostics()`，你可以给 UI 绘制真实加载进度条并在线排障：

```ts [stats.ts]
const layer = new S3MLayer({
  id: 's3m',
  onStats: (stats) => {
    const pct = stats.required > 0 ? Math.round((stats.ready / stats.required) * 100) : 100;
    console.log(`进度 ${pct}% | 瓦片 ${stats.tiles} | 三角面 ${stats.triangles} | DrawCalls ${stats.drawCalls}`);
  },
});

// 运行态深度诊断（含每数据集并发、排队、超时、提交闸门积压、IDB 命中率与 S3TC 硬件压缩支持度）
const diag = layer.getDiagnostics();
if (diag.s3tcSupported === false) {
  // 无 WEBGL_compressed_texture_s3tc 扩展（常见于 iOS Safari / 部分安卓）：DXT 会回退 4 B/px RGBA
  layer.setMaxMemory(128 * 1024 * 1024);
  layer.setLodPixelRatioCap(1.5);
}
```

---

## 5. 能力降级上报（`degradations`）

如果遇到少数暂未完全支持的特性（例如 S3M v2 旧式顶点量化），可通过 `unsupported` 策略控制行为：
- `'warn'`（默认）：打印一次中文告警并降级渲染，不拖垮整个场景。
- `'silent'`：静默记录到 `stats.degradations`。
- `'throw'`：在组装几何前立即抛出永久性错误，供严格校验流水线拦截。

---

## 下一步

至此你已经掌握了全部核心基础！下面进入 **进阶能力** 章节，从 **[着色模式、棱线与光照](./guide-styling.md)** 开始把三维画面调到电影级质感。
