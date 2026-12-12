# 单体拾取与业务字段

BIM 与城市三维模型的核心价值在于「**单体化交互**」：点击任意一栋楼或构件拿到它的唯一 `SMID`，展示属性弹窗，或者根据后台业务数据批量将某些建筑高亮、隐藏、抬升。

---

## 1. GPU PickID 单体拾取

传统的射线求交（Raycaster）在百万级三角面场景里很容易卡顿。本库内置了**离屏 GPU PickID 通道**：渲染时把每个单体的 `pickId` 编码进小尺寸离屏缓冲，点选时只需 `readPixels` 读取鼠标下 1 个像素即可 O(1) 反查出：

- `id`：单体 `SMID`
- `datasetId`：所属数据集 ID
- `worldPosition` / `lngLat`：命中点的三维坐标与经纬度

```ts [picking.ts]
// 方式一：构造图层时直接绑定 onPick 回调
const layer = new S3MLayer({
  id: 'cbd',
  pickable: true,
  onPick: (hit) => {
    if (!hit) {
      layer.clearSelection();
      return;
    }
    console.log('点击命中:', hit.datasetId, 'SMID =', hit.id, hit.lngLat);
    layer.select(hit.id, hit.datasetId);
  },
});

// 方式二：在任意鼠标事件（如 hover / 右键）里主动拾取
map.on('mousemove', (e) => {
  const hit = layer.pickFromEvent(e);
  map.getCanvas().style.cursor = hit ? 'pointer' : '';
});
```

> [!TIP]
> **跨瓦片选中重放**：同一栋建筑可能跨越多个 LOD 瓦片。当你调用 `layer.select(smid)` 后，即使镜头拉近加载了更精细的子瓦片，内核也会在新瓦片落地时自动重放选中高亮与轮廓描边，不会因为切换 LOD 而丢失选中态。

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
layer.setFeatureStyle(1042, { color: '#ef4444', opacity: 1.0, heightOffset: 12 });
layer.setFeatureStyle(1043, { visible: false }); // 隐藏单个构件

// 批量重置
layer.clearFeatureStyle(1042);
layer.clearAllFeatureStyles();
```

> [!IMPORTANT]
> **关于 batch 粒度**：部分白模在切片时多个相邻 SMID 会合并在同一个 batch 里（`pickInfo` 共享同一批索引）。此时 GPU 状态纹理按 batch 索引生效，详细边界说明见 **[s3m-three 内核 API · 单体化](./three.md#单体化)**。

---

## 4. 业务字段驱动（着色 / 过滤 / 抬高）

本库在架构上坚持「**几何锚点在库内，业务字段映射在外部**」——这样你既可以对接 SuperMap iServer 的数据服务，也可以直接对接自己的 PostgreSQL / REST API / 实时物联网告警流：

```ts [field-driven.ts]
// 假设从业务接口拿到了「SMID → 能耗等级」映射
const energyBySmid = new Map<number, number>([
  [1001, 25],
  [1002, 78],
  [1003, 95],
]);

// 按数值区间动态着色（绿色低能耗 → 红色高能耗）
layer.setFieldColor(energyBySmid, {
  stops: [
    [0, '#22c55e'],
    [60, '#f59e0b'],
    [90, '#ef4444'],
  ],
});

// 过滤：只显示能耗 >= 60 的高耗能建筑
layer.setFieldFilter(energyBySmid, (val) => val >= 60);

// 抬高：把重点告警建筑向上弹出 15 米
layer.setFieldLift(energyBySmid, (val) => (val >= 90 ? 15 : 0));
```

如果你的属性直接托管在 SuperMap iServer 数据服务上，也可以直接使用 `s3m-three` 内置的 `queryIServerAttributes` 便利工具按 `SMID` 拉取属性表，详见 **[s3m-three API · 业务字段](./three.md#业务字段锚点在库内对应关系在外部)**。

---

## 下一步

静态样式和交互都通了，下面让整个三维场景动起来：继续阅读 **[动画、过渡与路径运动](./guide-animation.md)**。
