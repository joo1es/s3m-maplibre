# 多宿主引擎对照（MapLibre / Mapbox）

`s3m-maplibre` 采用「渲染内核 + 地图宿主适配层」分离架构：`S3MViewer` 与地图库完全解耦，`S3MLayer` 负责在 **MapLibre GL（v4 / v5 / v6）** 与 **Mapbox GL（v2 / v3）** 之间统一相机矩阵、投影参数与图层顺序。

---

## 1. 宿主引擎实时对照演示

下方内嵌演示固定了同一份北京 CBD 模型与俯仰机位，可在控制条中切换引擎（MapLibre / Mapbox）、版本号与 CDN 源并重载对比渲染结果：

::: demo host [宿主切换实时对照（MapLibre / Mapbox）] | 固定同一份 CBD 模型与机位，切换引擎、版本号与 CDN 并重载对比

---

## 2. 宿主差异与适配要点

| 对比维度 | MapLibre GL v4 / v5 / v6 | Mapbox GL v2 / v3 |
|---|---|---|
| **WebGL 抗锯齿配置** | v5+ 须写 `canvasContextAttributes: { antialias: true }` | 顶层 `antialias: true`（或兼容上下文参数） |
| **自定义层顺序查询** | `map.getLayersOrder()`（`getStyle().layers` 不含 custom 层） | `map.getStyle().layers` / `beforeId` 需显式对齐 |
| **正交投影接管** | 支持 `enableMapLibreOrtho(map)`（兼容 v5 与 v6.20+ `projectedCamera`） | 建议使用局部正交 `layer.setProjection('orthographic')` |
| **授权 / Token** | 完全开源免 Token | 需配置 Mapbox `accessToken` |

---

## 3. 同一图层代码无缝迁移

业务代码不需要为 Mapbox 单独重写一套 S3M 逻辑——只要宿主实现了自定义图层协议（`addLayer` / `onAdd` / `render`），传入同一份 `S3MLayer` 配置即可：

```ts [host-switch.ts]
import { S3MLayer, STYLE } from 's3m-maplibre';

// 无论是 maplibregl.Map 还是 mapboxgl.Map，S3MLayer 的初始化与数据集 API 完全一致
const layer = new S3MLayer({
  id: 's3m-cbd',
  maxTiles: 256,
  nearPlaneScale: 0.05,
  style: { mode: STYLE.TEXTURE, shading: 'flat' },
});

map.on('style.load', async () => {
  map.addLayer(layer);
  await layer.addDataset({
    id: 'building',
    configUrl: './data/CBD/cbd.scp',
    nonBlockingInit: true,
  });
});
```

> [!NOTE]
> 如果你完全不需要底图和地图宿主，请直接阅读 **[纯 Three.js 无地图接入](./guide-three.md)**，仅安装 `s3m-three` 即可。

---

## 下一步

继续了解 **[数据源与 S3M 服务形态](./guide-datasources.md)**，或直接查阅 **[投影模式与相机协作](./guide-projection-camera.md)**。
