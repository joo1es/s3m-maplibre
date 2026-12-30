# 常见问题与排错指南

开发过程中遇到「模型不显示」「悬空偏移」「贴脸裁切」「手机端闪退」或「拾取不准」时，不用逐页翻文档——直接按**症状**对照下表定位根因与最小解法。

---

## 1. 模型加载不出来 / HTTP 406 / 报“缺少 root tile”

| 现象 | 常见原因 | 解决方案 |
|---|---|---|
| 请求返回 `HTTP 406` | iServer 数据源 `config` 末尾误加了 `.xml` 或 `.json` 后缀 | 写成 `.../rest/realspace/datas/<名称>/config`（不要加扩展名） |
| 报错 `配置中缺少 root tile` | 把 `.../datas` 清单地址直接传给了 `configUrl` | 先请求 `.../datas.json` 拿到每个子项的 `path + '/config'`，再逐个 `addDataset()` |
| 报错 `是地形/影像缓存` | 混合服务中混入了 DEM 地形或影像图层 | 用 `parseConfigText` + `classifyDatasetKind` 预筛出 `kind === 'model'` 的数据集 |
| 报错 `mount() 之前调用 addDataset` | 在 `map.addLayer(layer)` 执行前就调用了 `addDataset()` | 保证先 `map.addLayer(layer)` 再 `await layer.addDataset(...)`，或在构造参数中直接传 `configUrl` / `datasets` |
| 控制台 `CORS` 报错 | 服务端未返回允许跨域的响应头 | 在 Nginx / iServer 网关补 `Access-Control-Allow-Origin`，本地联调可走同域反向代理 |

```ts [diag-load.ts]
// 线上排错第一步：打印只读诊断快照，一眼看清加载/超时/报错状态
console.table(layer.getDiagnostics().datasets);
```

---

## 2. 模型飘在百米高空、飞到几内亚湾或与底图错位

### 症状 A：模型整片悬在空中（如索菲亚教堂海拔 120 m）
倾斜摄影或地形关联模型常带绝对海拔高程，叠加到 `z = 0` 的二维底图上就会悬空。用 `align: 'bottom'` 一键贴地，必要时再用 `heightOffset` 微调：

```ts [fix-floating.ts]
await layer.addDataset({
  id: 'church',
  configUrl,
  align: 'bottom',   // 最低点贴齐地面 z = 0
  heightOffset: -1,  // 可选微调（米）
});

// 地下地铁站/管廊则用 align: 'top' 让顶面贴齐地表并自然下沉
layer.setDatasetAlign('subway', 'top');
```

### 症状 B：模型飞到 `(0, 0)` 几内亚湾或 `fitBounds` 失效
数据是局部平面工程坐标系（`.scp` 里 `position.unit = "Meter"`、`crs = "epsg:0"`），缺少经纬度。通过 `anchorOverride` 指定它的地理挂接点：

```ts [fix-local-crs.ts]
await layer.addDataset({
  id: 'sculpture',
  configUrl: './data/sculpture/sculpture.scp',
  anchorOverride: { lon: 116.4581, lat: 39.9123, height: 0 },
});
```

### 症状 C：与底图系统性错位 300~500 米
通常是 **WGS84 / CGCS2000 数据**叠加到了 **GCJ-02（高德/腾讯火星坐标）** 底图。建议改用天地图 / OSM / OpenFreeMap 等无偏底图，或通过 `geo` 选项注入自定义 `GeoAdapter`。

---

## 3. 相机贴近建筑立面或进室内漫游时，墙面整片消失

MapLibre 内部将近裁剪面硬编码为 `nearZ = canvasHeight / 50`（在 zoom 16.5 时约合 **13 米**），镜头离墙体小于 13 米就会被近裁剪面切空。

通过 `nearPlaneScale`（推荐 `0.05 ~ 0.2`）按比例拉近近裁剪面即可：

```ts [fix-near-plane.ts]
const layer = new S3MLayer({
  id: 'bim-indoor',
  nearPlaneScale: 0.1, // 将 near 缩小到 1/10，贴脸看立面不再裁切
});

// 退出室内时可随时恢复默认
layer.setNearPlaneScale(1);
```

---

## 4. 移动端或核显设备卡顿、白屏或直接闪退（OOM）

原因通常有两个：
1. **3x DPR 屏过度细化**：LOD 按物理像素计算，3x 手机比 1x 桌面多拉 3~5 倍瓦片；
2. **缺少 S3TC 硬件压缩扩展**：iOS Safari 与部分安卓机不支持 `WEBGL_compressed_texture_s3tc`，DXT 纹理会软解回 4 B/px RGBA，显存暴涨 4~5 倍。

通过 `getDiagnostics().s3tcSupported` 实时探测，并套用移动端安全配置：

```ts [fix-mobile-oom.ts]
const diag = layer.getDiagnostics();
if (diag.s3tcSupported === false) {
  // 缺 S3TC 硬件压缩：收紧显存上限、截断 LOD DPR、限制贴图尺寸
  layer.setLodPixelRatioCap(1.5);
  layer.setMaxMemory(128 * 1024 * 1024);
  layer.setMaxTextureSize(1024);
  layer.setAnisotropyCap(4);
  layer.setMaterialQuality('lambert');
}

// 页面切入后台或隐藏业务图层时主动回收显存
layer.evictHidden();
layer.trimMemory({ includeVisible: false, keepRoots: true });
```

> [!TIP]
> 构造阶段强烈建议同步开启 `compressAttributes: true`（几何显存直降 ~38%）与 `maxGlobalConcurrent: 6`。完整四套场景配方见 **[瓦片调度、LOD 与性能调优](./guide-lod-budget.md#3-四大场景生产配方即抄即用)**。

---

## 5. 矢量底图的道路/面盖在三维建筑上面

在 MapLibre 中插入 2D 矢量图层时，如果通过 `map.getStyle().layers` 查找 `beforeId`，**该数组不包含 `custom` 类型的三维图层**，导致 `beforeId` 落空、2D 图层排到了 `S3MLayer` 之后并关闭了深度测试，从而糊在建筑上面。

查找图层顺序必须改用 `map.getLayersOrder()`：

```ts [fix-layer-order.ts]
const order = map.getLayersOrder();
const s3mIdx = order.indexOf('s3m');
const beforeId = s3mIdx >= 0 ? order[s3mIdx] : undefined;
map.addLayer(my2DLayer, beforeId);
```

---

## 6. 拖拽地图掉帧、贴近仍停在粗模，或画面开洞闪烁

- **拖拽掉帧**：确认没有关闭默认的 `calmWhileInteracting: true`；公网大服务建议配合 `movingSliceBudgetMs: 2` 与 `maxEnqueuePerFrame: 4` 摊平停稳瞬间的入队峰值。
- **贴近仍停在粗模 / 画面开洞**：检查是否把 `maxTiles` 设得过小（例如 79 个根瓦片的大场景设了 `maxTiles: 32`，触达 `hardCap` 强淘汰了在显瓦片）。查看 `layer.getDiagnostics().datasets` 中的 `hardCapBlocked` 计数，调大 `maxTiles`（如 `256 ~ 512`）或改用 `maxTriangles` / `maxMemory` 控量。
- **贴地模型与底图闪烁（Z-fighting）**：对贴地倾斜摄影或大范围地面模型设置 `depthMode: 'clear'`（或 `'auto'`）。

---

## 7. 点击拾取偏移，或高频 `mousemove` 悬停拾取掉帧

- **容器带 CSS `scale` / `rotate` / `perspective` 时点偏**：不要自己拿 `e.point` 传给 `pick()`，直接调用 `layer.pickFromEvent(e)`，内部会自动对容器四角做仿射/单应反解。
- **高频悬停拾取掉帧**：每次 `pick()` 默认会同步 `readPixels` 造成 GPU 管线停顿。开启 `pickCacheSize`（推荐 `32` 或 `64`），区域内连续悬停零重绘 O(1) 命中：

```ts [fix-hover-pick.ts]
layer.setPickCacheSize(32);

map.on('mousemove', (e) => {
  const hit = layer.pickFromEvent(e);
  map.getCanvas().style.cursor = hit ? 'pointer' : '';
});
```

---

## 8. 内网服务 Token 过期（HTTP 401）如何无感续期

使用 `authenticate(url, kind, ctx)` 的第 3 参数 `ctx.lastStatus`：首次请求走内存缓存的 Token，遇到 `401` 重试时强制刷新 Token（配合单飞 Promise 合并并发刷新），整个瓦片树自动重试且不丢缓存键：

```ts [fix-auth-401.ts]
let tokenPromise: Promise<string> | null = null;
let cachedToken = '';

async function fetchToken(force = false): Promise<string> {
  if (cachedToken && !force) return cachedToken;
  if (!tokenPromise) {
    tokenPromise = fetch('/api/auth/token')
      .then((r) => r.json())
      .then((d) => (cachedToken = d.token))
      .finally(() => { tokenPromise = null; });
  }
  return tokenPromise;
}

const layer = new S3MLayer({
  id: 'private-city',
  configUrl: 'https://gw.internal/realspace/datas/City/config',
  authenticate: async (url, _kind, ctx) => {
    const token = await fetchToken(ctx?.lastStatus === 401);
    return {
      url,
      headers: { Authorization: `Bearer ${token}` },
    };
  },
});
```

---

## 9. 纯 Three.js 接入后草地棋盘格 / 贴图上下颠倒

**现象**：不用 `S3MViewer`、直接用 `S3MTileset` + `THREE.WebGLRenderer` 渲染时，地面出现棋盘格白洞，建筑立面纹理模糊或上下颠倒；同一份数据在 MapLibre / `S3MViewer` 中却正常。

**原因**：经典 `.s3mb`（v3.0）的 DXT 纹理没有 `flipY` 标记。`<= 0.4.73` 的 CPU 软解回退路径比压缩直传少翻一次行，`TextureCoordMatrix` 子图集会取错图集行，采到 alpha 为 0 的区域被 `alphaTest` 镂空。同时 `S3MTileset` 不会自动探测 GPU 纹理能力，纯 Three 宿主若不注入能力，支持 S3TC 的机器也会一直走那条回退路径。

**解法**：

1. 升级 `s3m-three >= 0.4.74`：CPU 回退路径已与压缩直传逐像素同向，不再出现错位；
2. 推荐在创建 `WebGLRenderer` 后调用一次 `syncRendererTextureCapabilities(renderer)`，同步 S3TC / ASTC 压缩直传与各向异性（省显存与上传带宽，避免回退）：

```ts [sync-texture-caps.ts]
import { syncRendererTextureCapabilities } from 's3m-three';

syncRendererTextureCapabilities(renderer);
// 可选：syncRendererTextureCapabilities(renderer, { anisotropyCap: 8 });
```

详细说明见 **[纯 Three.js 无地图接入 §4](./guide-three.md#4-直接驱动-s3mtileset-时同步纹理能力)**。

---

## 还没解决？

- 在浏览器打开 **[综合演示工作台](../demo/index.html)**，用 `?url=<你的服务地址>&basemap=none` 隔离验证是否是业务代码还是数据本身问题；
- 查阅 **[s3m-maplibre API 参考](./api-maplibre.md)** 或 **[s3m-three 内核 API 参考](./three.md)** 的完整边界说明；
- 按 `Ctrl + K` 直接搜索报错关键词、配置项或方法名。
