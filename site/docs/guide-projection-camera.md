# 投影模式与相机协作

将三维 S3M 图层无缝融入 MapLibre / Mapbox 时，最容易被忽略但极其影响专业质感的四个细节是：**正交投影、深度缓冲策略、近裁剪面裁切、以及自动化等待空闲**。

---

## 1. 透视与正交投影（`projection`）

规划设计图、轴测图（Isometric）和工程总平图经常要求「**无近大远小畸变的正交投影**」。本库提供两种正交级别：

1. **局部正交（`setProjection('orthographic')`）**：只对 S3M 图层自身与三维覆盖物替换为同视角正交 MVP 矩阵，不改动 MapLibre 内部私有属性，稳定可靠，支持平滑动画过渡：
   ```ts
   // 600ms 平滑从透视切到正交轴测视图
   layer.setProjection('orthographic', { duration: 600, easing: 'easeInOutCubic' });

   // 切回透视
   layer.setProjection('perspective', { duration: 600 });
   ```
2. **全局正交（beta，选配）**：通过 `enableMapLibreOrtho(map)` 同步接管 MapLibre 底图、注记符号与矢量建筑（`fill-extrusion`）的投影矩阵（兼容 MapLibre v5 与 v6.20+ `projectedCamera`），使底图与 S3M 保持严格一致的正交对齐（可在 demo URL 加 `?ortho=global` 体验，详见 **[s3m-maplibre API · 全局正交](./api-maplibre.md#全局正交beta选配)**）：
   ```ts
   import { enableMapLibreOrtho } from 's3m-maplibre';

   const ortho = enableMapLibreOrtho(map);
   // 切回透视或卸载
   ortho.setEnabled(false);
   ortho.dispose();
   ```

---

## 2. 深度缓冲策略（`setDepthMode`）

MapLibre 在绘制不同图层时，自定义图层面临「是否保留底图深度」的选择：

| `DepthMode` | 行为 | 适用场景 |
|---|---|---|
| `'scene'`（默认） | 保留并复用宿主深度缓冲 | 建筑/管线等离散对象，与地形和 MapLibre `fill-extrusion` 建筑前后穿插遮挡 |
| `'clear'` | 渲染 S3M 前清空深度缓冲 | 贴地倾斜摄影、开挖地表、大范围 DEM 化模型消除与底图的共面 z-fighting |
| `'auto'` | 按 `ground` 覆盖或倾斜摄影数据集类型自动推断 `'clear'` / `'scene'` | 混合数据快速接入 |

```ts
layer.setDepthMode('scene');
```

---

## 3. 近裁剪面防裁切（`nearPlaneScale`）

当你把镜头贴近建筑立面、或钻进地铁站/BIM 室内漫游时，MapLibre 默认算出的相机近裁剪面 `near` 往往偏大，导致眼前几米内的墙体被直接切空（看穿模型内部）。

通过 `nearPlaneScale`（取值 `0 < scale < 1`，默认 `1` 不修改）可以按比例拉近近裁剪面，彻底解决「贴脸消失」：

```ts [near-plane.ts]
// 构造时指定，或在进入室内漫游时动态开启
const layer = new S3MLayer({
  id: 'subway',
  nearPlaneScale: 0.1, // 将近裁剪面缩小至原值的 1/10
});

// 退出室内时恢复默认
layer.setNearPlaneScale(1);
```

> [!WARNING]
> 不要把 `nearPlaneScale` 设得过小（例如 `0.0001`）：近裁剪面越接近 0，远处深度缓冲精度越低，可能会在几公里外的重叠墙面上引发轻微 Z-fighting。室内/贴脸场景推荐 `0.05 ~ 0.2`。

---

## 4. 空闲判定与等待（`isIdle` / `waitForIdle`）

在**自动截图、PDF 导出、自动化回归测试或 AI 智能体采集画面**时，你不能靠 `setTimeout(5000)` 盲等。

`layer.isIdle()` 可同步检查当前是否已空闲；`layer.waitForIdle()` 会联合检查 **MapLibre 底图状态（加载完成 + 相机静止）** 与 **S3M 内核状态（所有可见瓦片下载解析完成 + 纹理上传完毕 + 淡入动画结束）**，并在连续稳定 `settleMs` 后精准返回：

```ts [screenshot.ts]
map.jumpTo({ center: [116.458, 39.912], zoom: 16, pitch: 58, bearing: -25 });

const res = await layer.waitForIdle({
  settleMs: 300,     // 连续空闲 300ms 才算真正稳定
  timeout: 15000,    // 最长等待 15 秒
  onInteract: 'reset', // 用户中途拖拽地图则重置等待（也可设 'abort' 立即中止）
});

if (res.status === 'idle') {
  const dataUrl = map.getCanvas().toDataURL('image/png');
  console.log('高清无缺块截图已就绪');
}
```

---

## 下一步

理论与进阶能力全部通关！接下来看看 **[交互演示与调试参数](./guide-demos.md)**，用真实公开服务上手把玩全部功能，或者直接查阅双包完整 API 参考。
