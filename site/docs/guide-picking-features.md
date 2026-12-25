# 单体拾取与业务字段

BIM 与城市三维模型的核心价值在于「**单体化交互**」：点击任意一栋楼或构件拿到它的唯一 `SMID`，展示属性弹窗，或者根据后台业务数据批量将某些建筑高亮、隐藏、抬升。

---

## 1. GPU PickID 单体拾取

传统的射线求交（Raycaster）在百万级三角面场景里很容易卡顿。本库内置了**离屏 GPU PickID 通道**：渲染时把每个单体的 `pickId` 编码进小尺寸离屏缓冲，点选时只需 `readPixels` 读取鼠标下 1 个像素即可 O(1) 反查出：

- `smid`：单体 `SMID`（无单体化数据时为 `null`）
- `datasetId`：所属数据集 ID
- `point` / `lngLat` / `altitude`：命中点的三维坐标、经纬度与高程

```ts [picking.ts]
// 方式一：构造图层时直接绑定 onPick 回调
const layer = new S3MLayer({
  id: 'cbd',
  pickable: true,
  // 高频 hover 场景推荐开启局部区域缓存（如 32 或 64 像素）：
  // 区域内连续 mousemove O(1) 查表，消除每帧同步 readPixels GPU 停顿
  pickCacheSize: 32,
  onPick: (hit) => {
    if (!hit) {
      layer.select(null);
      return;
    }
    console.log('点击命中:', hit.datasetId, 'SMID =', hit.smid, hit.lngLat);
    layer.select(hit);
  },
});

// 方式二：在任意鼠标事件（如 hover / 右键）里主动拾取
map.on('mousemove', (e) => {
  const hit = layer.pickFromEvent(e);
  map.getCanvas().style.cursor = hit ? 'pointer' : '';
});

// 运行时按需开关区域缓存，或外部修改场景后主动失效
layer.setPickCacheSize(64);
layer.invalidatePickCache();
```

> [!TIP]
> **跨瓦片选中重放与缓存失效**：同一栋建筑可能跨越多个 LOD 瓦片。当你调用 `layer.select(hit)` 后，即使镜头拉近加载了更精细的子瓦片，内核也会在新瓦片落地时自动重放选中高亮与轮廓描边；开启 `pickCacheSize` 后，相机移动、瓦片更新、单体样式、选中拔高（`selectElevation`）、裁剪与动画变更均会自动失效缓存。

---

## 2. 选中外观与单体聚焦

你可以自定义选中高亮颜色、选中模式（变色 / 描边 / 其余压暗 `dimOthers`），并一键飞向指定 `SMID`：

```ts [select-style.ts]
layer.setStyle({
  selectColor: '#38bdf8',
  dimOthers: true,
  dimFactor: 0.35, // 未选中建筑压暗，突出目标单体
});

// 视角平滑飞向 SMID = 1042 的建筑
layer.flyToFeature(1042, { zoom: 17, pitch: 60 });
```

---

## 3. 单体级状态控制（变色 / 显隐 / 抬高）

所有单体级覆盖都写入一张轻量 GPU 状态纹理，**不修改顶点缓冲、不重建 Mesh**，支持对成千上万个单体进行高频批量更新：

```ts [feature-style.ts]
// 批量给指定单体上色、透明度、或垂直抬高（例如爆炸图 / 楼层抽出）
layer.setFeatureStyle(1042, { color: '#ef4444', opacity: 1.0, elevation: 12 });
layer.setFeatureStyle(1043, { hidden: true }); // 隐藏单个构件

// 批量重置
layer.removeFeatureStyle(1042);
layer.clearFeatureStyles();
```

> [!IMPORTANT]
> **关于 batch 粒度**：部分白模在切片时多个相邻 SMID 会合并在同一个 batch 里（`pickInfo` 共享同一批索引）。此时 GPU 状态纹理按 batch 索引生效，详细边界说明见 **[s3m-three 内核 API · 单体化](./three.md#单体化)**。

---

## 4. 业务字段驱动（着色 / 过滤 / 抬高）

本库在架构上坚持「**几何锚点在库内，业务字段映射在外部**」——这样你既可以对接 SuperMap iServer 的数据服务，也可以直接对接自己的 PostgreSQL / REST API / 实时物联网告警流：

```ts [field-driven.ts]
// 假设从业务接口拿到了「SMID → 能耗等级」映射，可直接通过 setFeaturesStyle 批量下发
const energyBySmid = new Map<number, number>([
  [1001, 25],
  [1002, 78],
  [1003, 95],
]);

layer.setFeaturesStyle(
  [...energyBySmid.entries()].map(([smid, val]) => ({
    smid,
    color: val >= 90 ? '#ef4444' : val >= 60 ? '#f59e0b' : '#22c55e',
    hidden: val < 60,
    elevation: val >= 90 ? 15 : 0,
  }))
);
```

如果你的属性直接托管在 SuperMap iServer 数据服务上，也可以配置 `attributes` 后直接使用内置的 `colorByField()`、`filterByField()`、`elevateByField()` 或 `AttributeQuery` 工具按 `SMID` 拉取属性表，详见 **[s3m-three API · 业务字段](./three.md#业务字段锚点在库内对应关系在外部)**。

---

## 下一步

静态样式和交互都通了，下面让整个三维场景动起来：继续阅读 **[动画、过渡与路径运动](./guide-animation.md)**。
