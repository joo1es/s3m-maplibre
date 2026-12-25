# 数据源与 S3M 服务形态

同样长成 `https://host/realspace/services/3D-xxx/rest/realspace/datas/<名称>/config` 的 SuperMap 服务地址，底层其实存在多种截然不同的数据形态。在写业务代码前先摸清它们，可以避免 90% 的「加载不出来」排查弯路。

---

## 1. URL 入口的正确写法

`configUrl` 接受以下三种合法入口：

1. **iServer Realspace 数据源配置（最常见）**：
   `https://host/iserver/services/3D-xxx/rest/realspace/datas/<数据源名>/config`
2. **静态托管的 `.scp` 配置文件**：
   `https://cdn.example.com/models/cbd/cbd.scp` 或相对路径 `./data/cbd.scp`
3. **单块 `.s3mb` 瓦片直连**（用于调试或单体测试）

> [!WARNING]
> **两个最常踩的 URL 坑**：
> 1. **`config` 末尾不要加 `.xml` 或 `.json`**：写成 `.../datas/Building/config.xml` 会被 iServer 拒绝返回 `HTTP 406`。
> 2. **不要把 `.../rest/realspace/datas` 清单地址直接塞给 `configUrl`**：`datas` 返回的是一个数据集列表数组，需要先请求 `.../datas.json` 遍历拿到每个子项的 `path + '/config'`，再逐个调用 `addDataset()`。

---

## 2. 四种核心 S3M 形态

| 形态 | `/config` 格式 | 瓦片容器 | 典型场景 | 解析路由 |
|---|---|---|---|---|
| **主流 S3M 2.x / 3.x** | JSON (`version: 2 / 3 / 3.01`) | `.s3mb` | BIM、人工建模、白模、点云 | `parseS3MB`（含 MeshOpt / Draco） |
| **S3MBlock 图集分包** | JSON (`rootTiles` 指向 `.s3mblock`) | `.s3mblock` + `.texblock` | 新版 CBD、鸟巢等大型纹理场景 | `parseS3MBlock` + `BlockAtlas` |
| **S3M 1.x (SuperMapCache)** | XML (`<SuperMapCache>`) | `.s3m`（子瓦在 `data/path/`） | 早期倾斜摄影 OSGB 缓存、线框 | `parseS3M1` |
| **3D 高斯泼溅 (3DGS)** | JSON (`dataType: "3DGaussianSplatting"`) | `.s3mb` v3.01（无索引包） | 实景神经渲染、文物古建（如寿宁阁） | `parseS3MB` + `GaussianSplat` |

---

## 3. 混合服务中的地形、影像与非 S3M 数据

一个 iServer 3D 服务（`.../datas.json`）底下往往同时混着**模型、地形（DEM/Terrainz）、影像（Image）、甚至 KMZ 或矢量缓存**。

你可以使用本库导出的纯函数 `parseConfigText` 与 `classifyDatasetKind`，在列出数据集菜单时提前过滤或标注非模型图层：

```ts [probe-datas.ts]
import { parseConfigText, classifyDatasetKind } from 's3m-three';

const list = await (await fetch(`${serviceBase}/datas.json`)).json();

for (const item of list) {
  const configUrl = `${item.path}/config`;
  try {
    const text = await (await fetch(configUrl)).text();
    const cfg = parseConfigText(text);
    const kind = classifyDatasetKind(cfg); // 'model' | 'terrain' | 'imagery'
    console.log(item.name, '→', kind);
  } catch (err) {
    // 空配置或 ZIP/KMZ 压缩包会在这里抛出明确语义错误
    console.warn('跳过非 S3M 数据源:', item.name, err);
  }
}
```

- `classifyDatasetKind` 会自动识别 `Terrainz` / `Terrain` / `DEM` / `OSGBTerrainFile` 为 `'terrain'`，`Type=Image` 为 `'imagery'`。
- 如果直接把地形或影像 `configUrl` 传给 `addDataset()`，`S3MTileset.init()` 也会提前拒绝并附带 `err.datasetKind`，方便上层按类型友好提示。

---

## 4. 非阻塞首帧初始化（`nonBlockingInit`）

默认情况下（`nonBlockingInit: false`），`addDataset()` 会等待「拉取 `/config` → 下载并解析第一块根瓦片」全部完成后才 resolve。这保证了旧版调用方在 `await addDataset()` 之后画面上立刻有内容。

但在公有服务带宽较低、或单块根瓦片体积达到 1~2 MB（如大型城市白膜）的场景下，同步等待会让页面长时间停留在加载中，无法立刻飞向目标区域。开启 `nonBlockingInit: true` 后：

```ts
await layer.addDataset({
  id: 'city',
  configUrl,
  nonBlockingInit: true, // 拿到 /config 立即返回，首块根瓦片异步入队流式加载
});

// 几十毫秒内即可拿到 geoBounds 并飞到目标城市，模型随后渐进浮现
const bounds = layer.getBounds();
if (bounds) map.fitBounds(bounds, { pitch: 58 });
```

> [!TIP]
> 交互式地图应用强烈建议开启 `nonBlockingInit: true`；而自动化截图或离线测试脚本需要保证首块瓦片已就绪时，保持默认的 `false`（或配合 `await layer.waitForIdle()`）。

---

## 5. 私有服务鉴权（`authenticate`）

如果 S3M 服务部署在内网网关后，需要动态附加 Token、Header 或签名查询参数，不必在业务层拦截全局 `fetch`，直接传入 `authenticate` 钩子即可——它会覆盖 `/config`、所有瓦片、外部 `.texblock` 图集以及 `.water` 附件请求：

```ts
const layer = new S3MLayer({
  id: 'private-s3m',
  authenticate: async (url, kind, ctx) => {
    // 401 重试时可按 ctx.lastStatus === 401 强制刷新 Token，实现长会话无感续期
    const token = await getAccessToken({ forceRefresh: ctx?.lastStatus === 401 });
    return {
      url: `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`,
      headers: { Authorization: `Bearer ${token}` },
    };
  },
});
```

---

## 下一步

摸清数据源后，最常遇到的视觉问题是「模型飘在空中」「几公里外轻微偏移」或「局部工程数据飞到大西洋」。继续阅读 **[坐标系、锚点与高程对齐](./guide-coordinates.md)**。
