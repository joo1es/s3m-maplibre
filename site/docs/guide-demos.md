# 交互演示与调试参数

无需跳出文档站，下方直接内嵌了 **MapLibre 综合工作台**，也支持通过 URL 查询参数直连你自己的 S3M 服务进行联调与排错。

> [!NOTE]
> 为避免重复堆叠与单页多 WebGL 上下文负担，**空间分析与覆盖物**、**纯 Three.js 无地图**、**多宿主引擎对照** 已各自拆入「指南」独立章节结合讲解；**智慧城市 CBD Showcase** 则作为顶栏独立模块展示。

## 1. 综合工作台 URL 调试参数速查

在综合工作台 URL（如 `../demo/index.html?...` 或本地 `http://localhost:5173/demo/?...`）后拼接以下参数，无需改一行代码即可快速复现和测试特定场景：

| 参数 | 示例值 | 说明 |
|---|---|---|
| `url` | `?url=https%3A%2F%2F...%2Fdatas` | 加载指定的 iServer `.../datas` 集合或单个 `.../config`（记得 `encodeURIComponent`） |
| `all` | `?all=1` | 自动勾选该服务下的**全部**模型数据集（例如一次性加载 CBD 或鸟巢全套 6~7 层） |
| `basemap` | `?basemap=tdt` | 切换底图源：`openmaptiles`（默认，OpenFreeMap Positron 免 key 浅灰矢量）、`esri`、`esriStreet`、`esriImg`、`osm`、`tdt`（天地图）、`none`（纯底色） |
| `tdtKey` | `?basemap=tdt&tdtKey=<key>` | 天地图矢量 + 注记 Key（CGCS2000，国内速度最快、与 WGS84 数据零偏） |
| `maxTiles` | `?maxTiles=64` / `?maxTiles=Infinity` | 覆盖瓦片驻留上限，调试预算淘汰或关闭淘汰排查问题 |
| `compressAttrs` | `?compressAttrs=1` | 开启硬件归一化顶点属性压缩（`aColor` Uint8×4 / `normal` Int16×3 / `aBatchId` Int16），对比显存与画质 |
| `pickCache` | `?pickCache=32` / `?pickCache=64` | 开启 GPU 拾取局部区域缓存边长（像素），验证高频 hover 拾取零停顿 |
| `water` | `?water=0` | 禁用数据集级 `*.water` 水面附件解析，用于对照排查水体材质 |
| `edges` | `?edges=gpu` / `?edges=line+hull` | 启动时直接开启指定棱线画法（支持 `+` 号组合叠加） |
| `ortho` | `?ortho=local` / `?ortho=global` | 开启局部正交（仅模型）或全局正交（连同底图接管） |
| `orthoDebug` | `?orthoDebug=1` | 在控制台校验正交接管后 `viewProj` 矩阵的 `w` 行是否为 `(0, 0, 0, 1)` |
| `vector` | `?vector=1` | 叠加 MVT 矢量底图与 `fill-extrusion` 建筑，用于验证深度缓冲穿插 |
| `nos3m` | `?nos3m=1` | 仅留底图不加 S3M 层，快速隔离底图自身问题 |

### 常用联调链接模板

```text
# 1. 加载北京 CBD 全套 7 层 + 天地图底图
../demo/index.html?all=1&basemap=tdt&tdtKey=你的天地图Key&url=https%3A%2F%2Fwww.supermapol.com%2Frealspace%2Fservices%2F3D-CBD-2%2Frest%2Frealspace%2Fdatas

# 2. 用严苛瓦片预算压测重庆白模淘汰行为
../demo/index.html?maxTiles=24&basemap=none&url=https%3A%2F%2Fwww.supermapol.com%2Frealspace%2Fservices%2F3D-CQBaiMoMeiHua-2%2Frest%2Frealspace%2Fdatas

# 3. 预览 3D 高斯泼溅（寿宁阁）
../demo/index.html?url=https%3A%2F%2Fwww.supermapol.com%2Frealspace%2Fservices%2F3D-ShouNingGe%2Frest%2Frealspace%2Fdatas
```

---

## 2. 本地一键开发与预览

克隆仓库后，在根目录执行一条命令即可同时启动「双包 `tsc -w` + Worker 自动打包 + 文档站与全部演示热预览」：

```bash [本地开发]
bun install
bun run dev
```

启动后即可访问（与线上 GitHub Pages 目录结构完全一致）：
- `http://localhost:5173/docs/index.html` — 文档站首页
- `http://localhost:5173/demo/` — MapLibre 综合演示
- `http://localhost:5173/demo/analysis.html` — 空间分析与覆盖物
- `http://localhost:5173/demo/three.html` — 纯 Three.js 示例

---

## 下一步：排错与完整 API 参考

- 联调中遇到模型不显示、悬空、贴近裁切或移动端显存问题？先看 **[常见问题与排错指南](./guide-troubleshooting.md)**。
- 需要查图层构造项、数据集管理、正交投影与宿主事件？前往 **[s3m-maplibre API 参考](./api-maplibre.md)**。
- 需要查 `S3MViewer`、底层 `parseS3MB`、空间分析与性能调优细节？前往 **[s3m-three 内核 API 参考](./three.md)**。
