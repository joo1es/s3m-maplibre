# 空间分析、覆盖物与后处理

在真实 GIS 项目中，三维模型往往不是孤立展示的——还需要围绕模型做**量算、通视、剖切、天际线、可视域分析**，叠加**飞线/范围罩**等三维覆盖物，以及接入 **Bloom 辉光与体积雾** 等全屏后处理。

下面的每一节都只聚焦**单一能力**（原理 + 关键参数 + 可直接复制的代码）。整页**仅保留 1 个**实时交互沙盒，避免单页堆叠多个 WebGL 上下文；每一节都可以一键在独立演示页直达对应功能。

::: demo analysis [空间分析与覆盖物实时沙盒] | 单一 WebGL 视口体验全部量算、通视、剖切、天际线、可视域、飞线与范围罩；也可点击各节链接直达独立全屏演示

---

## 1. 空间距离量算

给定两个或多个 `[lng, lat, alt]` 经纬度 + 绝对高程点，内核按 WGS84 局部切平面直接返回三维斜距、水平投影距离与高差：

```ts [measure-distance.ts]
const dist = layer.measureDistance(
  [116.456, 39.911, 20],
  [116.459, 39.913, 180],
);
console.log('三维距离:', dist.distance3D, '水平:', dist.distanceHorizontal, '高差:', dist.heightDiff);

// 多点折线量算
const poly = layer.measurePolyline([
  [116.456, 39.911, 20],
  [116.458, 39.912, 60],
  [116.459, 39.913, 180],
]);
```

[在独立演示中体验距离量算 →](../demo/analysis.html?tool=distance)

---

## 2. 空间面积量算

适用于屋顶绿化测算、施工占地评估等场景。传入闭合多边形顶点（至少 3 点），自动计算空间表面积与周长：

```ts [measure-area.ts]
const area = layer.measurePolygon([
  [116.4568, 39.9118, 12],
  [116.4582, 39.9118, 12],
  [116.4582, 39.9130, 12],
]);
console.log('面积(m²):', area.area, '周长(m):', area.perimeter);
```

[在独立演示中体验面积量算 →](../demo/analysis.html?tool=area)

---

## 3. 通视分析（Line of Sight）

判断观察点 `a` 与目标点 `b` 之间是否被 S3M 三维建筑遮挡；如果被遮挡，返回值会同时给出首个遮挡点坐标，方便在界面上用红/绿双色区分可见段与遮挡段：

```ts [line-of-sight.ts]
const los = layer.lineOfSight(
  [116.456, 39.911, 20],
  [116.459, 39.913, 180],
);
if (!los.visible) {
  console.log('被遮挡于:', los.hitPoint);
}
```

[在独立演示中体验通视分析 →](../demo/analysis.html?tool=los)

---

## 4. 动态剖切（Box / 十字剖切）

通过 `setClipping` 对整个 S3M 图层做实时 GPU 裁剪（零重建几何，传入 `null` 即可还原），常用于 BIM 分层查看与地下管廊剖视。坐标均采用场景 **ENU 局部米制坐标**（可用 `pickPosition` 直接拾取）：

```ts [clipping.ts]
// 1. Box 盒裁剪：保留盒内，切掉盒外
const p = layer.pickPosition(screenX, screenY);
if (p) {
  const [x, y, z] = p.point;
  layer.setClipping({
    type: 'box',
    a: [x - 120, y - 120, z - 120],
    b: [x + 120, y + 120, z + 120],
  });
}

// 2. 平面剖切（如限高切顶）
layer.setClipping({ type: 'plane', point: [0, 0, 50], normal: [0, 0, -1] });

// 取消剖切
layer.setClipping(null);
```

[体验 Box 裁剪 →](../demo/analysis.html?tool=box) · [体验十字剖切 →](../demo/analysis.html?tool=cross)

---

## 5. 天际线分析（Skyline）

基于当前相机位姿与离屏深度缓冲提取屏幕最上缘建筑轮廓线（`azimuths` / `elevations`），常用于城市规划控高审查。相机移动后需要重新计算：

```ts [skyline.ts]
const sky = layer.skyline({ step: 2 });
console.log('最大仰角:', Math.max(...sky.elevations));
```

[在独立演示中体验天际线 →](../demo/analysis.html?tool=skyline)

---

## 6. 360° 可视域分析（Viewshed）

以观察点为中心构建 360° 深度立方体采样，在周围栅格上标记哪些地面/立面可见、哪些处于视线阴影区，适合安防摄像头布点与景观视廊评估：

```ts [viewshed.ts]
const vs = layer.viewshed({
  origin: [116.4581, 39.9123, 60],
  radius: 300,
  grid: 64,
});
```

[在独立演示中体验 360° 可视域 →](../demo/analysis.html?tool=viewshed)

---

## 7. 三维覆盖物：飞线与范围罩

通过 `layer.overlay.add(...)` 挂接的 Three.js 对象会**自动共享 S3M 的深度缓冲、重锚点与正交投影矩阵**，放大/倾斜/切正交都不会出现漂移或错误穿插：

```ts [overlays.ts]
import * as THREE from 'three';

const handle = layer.overlay.add({
  anchor: { lon: 116.458, lat: 39.912, height: 0 },
  object: new THREE.Mesh(
    new THREE.SphereGeometry(20, 24, 16),
    new THREE.MeshBasicMaterial({ color: '#0876fd', transparent: true, opacity: 0.7 }),
  ),
});

// 卸载覆盖物
handle.remove();
```

[体验动态飞线 →](../demo/analysis.html?tool=flow) · [体验范围罩 →](../demo/analysis.html?tool=canopy)

---

## 8. 3D 物理地表与地下基坑开挖

展示地下管线或地铁站（如 `SubwayStationCombined`）时，可通过 `GroundManager` 将地表设为半透明并开挖矩形基坑：

```ts [ground.ts]
// 1. 半透明地表：透视查看地下管网与地铁结构
layer.setGroundMode('translucent');
layer.setGroundOpacity(0.55);

// 2. 基坑开挖：传入局部 ENU 矩形范围 [minX, minY, maxX, maxY]（米）
layer.setGroundMode('excavate');
layer.setExcavationBounds([-80, -60, 80, 60]);

// 恢复常规模式并清除坑口
layer.setExcavationBounds(null);
layer.setGroundMode('none');
```

---

## 9. 后处理接管上屏（`presenter`）

如果你需要 Bloom 辉光、体积雾或色调映射，但又不想让底图文字和矢量道路一起变糊，可以通过 `setPresenter` 只把 **S3M 渲染结果** 送进自定义 Three.js `EffectComposer`（页面顶部的实时沙盒即可直接切换 Bloom / 模糊体验）：

```ts [post.ts]
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';

layer.setPresenter((scene, camera, renderer, width, height) => {
  // 在这里接管最终帧合成，底图保持 100% 锐利
  composer.render();
});
```

---

## 下一步

需要把建筑从「透视」平滑切到「轴测正交」或解决近距离穿模？继续阅读 **[投影模式与相机协作](./guide-projection-camera.md)**。
