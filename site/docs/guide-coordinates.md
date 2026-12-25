# 坐标系、锚点与高程对齐

在三维 GIS 里，坐标与单位是最容易出偏差的环节。本篇讲清楚 S3M 数据从局部坐标落到 MapLibre 地图上的完整链路，以及遇到「悬空」「无地理参考」「跨城变形」时的正确配置方式。

---

## 1. 从局部 ENU 到 Web 墨卡托

S3M 瓦片内部的顶点坐标并不是经纬度，而是以配置文件中的 `position` 为原点的 **局部东北天（ENU）直角坐标，单位为米**：

- `+X` 指向正东（East）
- `+Y` 指向正北（North）
- `+Z` 指向天顶（Up）

加载数据集时，引擎按以下链路完成定位：

```text
  瓦片局部顶点 (ENU 米)
        │  × geode.matrix（瓦片内部节点变换）
        ▼
  数据集局部 ENU（原点 = config.position）
        │  × perTilePlacement（逐瓦片 WGS84 椭球反解 → 墨卡托精确比例）
        ▼
  MapLibre / Mapbox 归一化墨卡托世界坐标 [0..1]
```

### 为什么需要逐瓦片精放置（`perTilePlacement`）

Web 墨卡托的米尺度 `s(φ) = 1 / (2πN · cos φ)` 会随纬度变化，且 WGS84 椭球的东西向与南北向曲率半径存在各向异性差异。如果整片 10~30 km 的城市模型只共用锚点处的单一常量比例，离锚点越远的建筑偏移越大。

本库**默认开启 `perTilePlacement`**，每块瓦片都会根据自身中心经纬度单独计算精确的东/北向墨卡托落点与缩放矩阵，保证从单体建筑到几十公里城市白模都能与 WGS84 / CGCS2000 底图米级贴合。

> [!NOTE]
> **坐标系基准面差异**：本库按 WGS84 / CGCS2000（天地图、OSM）进行无偏投影。如果你叠加了 **高德/腾讯（GCJ-02 火星坐标）** 底图，或加载了日本旧测地系 **Tokyo Datum（EPSG:4301）** 导出的历史数据，会出现数百米级别的基准面系统偏移——这属于底图与数据的坐标基准不一致，建议统一使用 WGS84/CGCS2000 底图或在数据生产端完成基准转换。

---

## 2. 高程对齐与贴地（`align` 与 `heightOffset`）

很多倾斜摄影或地形关联模型的高程是**绝对海拔**（例如哈尔滨索菲亚教堂的 `HeightRange` 为 `119.8m ~ 183.0m`）。如果直接叠加在海拔 `0m` 的二维矢量底图上，模型会整片悬在百米高空。

数据集提供两个独立的高程控制通道，最终垂直位移等于二者之和：

```text
最终高程位移 = computeAlignOffset(align) + heightOffset
```

| `align` 取值 | 含义 | 适用场景 |
|---|---|---|
| `'origin'`（默认） | 按 `config.position.z` 原样放置，不额外挪动 | 建筑群已有正确相对地面高程（如 CBD、鸟巢） |
| `'bottom'` | 将模型最低点（`heightRange.min` 或顶点底面）贴齐地面 `z = 0` | 倾斜摄影海拔上百米、需要直接贴合二维底图 |
| `'top'` | 将模型最高点（`heightRange.max`）贴齐地面 `z = 0` 并整体下沉 | 地下地铁站、地下管廊、人防工程（配合半透明地表透视） |
| `'center'` | 将模型垂直中心对齐到 `z = 0` | 独立单体模型或对称雕塑 |

```ts [elevation.ts]
// 添加时指定贴地并再微调 -1.5 米
await layer.addDataset({
  id: 'church',
  configUrl:
    'https://www.supermapol.com/realspace/services/3D-suofeiya_church/rest/realspace/datas/Config/config',
  align: 'bottom',
  heightOffset: -1.5,
});

// 运行时动态微调（零重建几何，立即生效）
layer.setDatasetAlign('church', 'bottom');
layer.setDatasetHeight('church', -2.0);
```

---

## 3. 无地理参考数据：锚点覆盖（`anchorOverride`）

部分 BIM、室内模型或雕塑缓存（`position.unit = "Meter"` 或 `crs = "epsg:0"`）使用的是工程平面坐标而非经纬度。如果不做处理，米制数值被当成经纬度时会飞到几内亚湾或超出有效范围。

使用 `anchorOverride` 可以将整份局部数据无损挂接到任意指定经纬度，并自动换算 `geoBounds` 让 `fitBounds()` 正常工作：

```ts [anchor-override.ts]
await layer.addDataset({
  id: 'bim-plant',
  configUrl: 'https://example.com/datas/plant/config',
  anchorOverride: {
    lon: 116.4581,
    lat: 39.9123,
    height: 0,
  },
});
```

> [!IMPORTANT]
> `anchorOverride` 不会篡改瓦片顶点本身，只是重置数据集的局部 ENU 原点，并把米制 `geoBounds` 按等距圆柱近似换算为经纬度框。不传该参数时，原有地理参考数据的解析路径与旧版逐字一致。

---

## 4. 自定义坐标适配器（`GeoAdapter`）

如果你在使用 `s3m-three` 接入自定义的 GIS 引擎（非 MapLibre / Mapbox），可以通过 `geo` 选项注入自己的 `GeoAdapter`，接管「经纬度 → 世界坐标 + 局部米尺度」的映射。详细接口定义见 **[s3m-maplibre API · 自定义 GeoAdapter](./api-maplibre.md#自定义-geoadapter)**。

---

## 下一步

坐标精准对齐后，面对成百上千块瓦片与数百万三角面的大场景，如何保证高帧率且不爆显存？继续阅读 **[瓦片调度、LOD 与性能调优](./guide-lod-budget.md)**。
