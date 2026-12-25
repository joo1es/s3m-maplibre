# 空间分析、覆盖物与后处理

在真实 GIS 项目中，三维模型往往不是孤立展示的——还需要围绕模型做**量算、通视、剖切、天际线、可视域分析**，叠加**飞线/电子围栏/发光体**，甚至接入 **Bloom 辉光与体积雾** 等全屏后处理。

> [!TIP]
> 本页全部能力均可在 **[空间分析与三维覆盖物演示](../demo/analysis.html)** 中直接交互体验。

---

## 1. 五大三维空间分析

`s3m-three` 的 `analysis` 模块提供不依赖服务端的纯前端三维空间分析能力（同时支持通过 `s3m-three/analysis` 子路径在 Node / Worker 中纯数学调用）：

| 能力 | 入口方法 | 典型用途 |
|---|---|---|
| **距离与面积量算** | `measureDistance` / `measurePolyline` / `measurePolygon` | 测楼高、测间距、测屋顶面积 |
| **通视分析（Line of Sight）** | `lineOfSight(a, b, opts?)` | 监控点位规划、微波链路评估 |
| **动态剖切（Clipping）** | `setClipping({ type: 'plane' \| 'box' \| 'cross', ... })` | BIM 室内剖视、地下管廊分层查看 |
| **天际线（Skyline）** | `skyline(opts?)` | 城市规划控高审查 |
| **可视域（Viewshed）** | `viewshed({ origin, radius, ... })` | 安防摄像头覆盖、景观视线分析 |

```ts [analysis.ts]
// 1. 距离量算与通视分析（入参为经纬度 + 绝对高程 [lng, lat, alt]）
const dist = layer.measureDistance([116.456, 39.911, 20], [116.459, 39.913, 180]);
const los = layer.lineOfSight([116.456, 39.911, 20], [116.459, 39.913, 180]);
console.log('空间距离:', dist.distance3D, '是否通视:', los.visible);

// 2. 动态平面剖切（传 null 取消剖切）
layer.setClipping({
  type: 'plane',
  point: [0, 0, 50],   // ENU 坐标点（米）
  normal: [0, 0, -1],  // 指向保留侧（保留 50m 以下部分）
});
layer.setClipping(null);
```

> [!NOTE]
> 空间分析的求交与深度计算基于 **S3M 三维场景几何**。如果场景里还需要把二维底图建筑（如 MapLibre `fill-extrusion`）一并纳入遮挡，需要在外围自行补充对应高度或网格数据。

---

## 2. 3D 物理地表与地下基坑开挖

展示地下管线、地铁站（如 `SubwayStationCombined`）或地质体时，二维地图盖在上方会遮住地下结构。通过内置的 `GroundManager` 可以一键切换地表模式并开挖矩形基坑：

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

## 3. 三维覆盖物（Overlay）

你不需要为了在 S3M 场景里加一条飞线、一个脉冲光罩或一个 glTF 模型而再新建一个 MapLibre CustomLayer（那会导致与 S3M 深度缓冲互相遮挡穿帮！）。

通过 `layer.overlay.add()`，任何自定义 Three.js `Object3D` 都可以直接挂进同一个 S3M 渲染管线，**共享同一份深度缓冲、同一套 ENU 锚点、光照和正交投影**：

```ts [overlay.ts]
import * as THREE from 'three';

const handle = layer.overlay.add({
  anchor: { lon: 116.4581, lat: 39.9123, height: 120 },
  // 支持直接传 Object3D 或工厂函数（锚点重锚时工厂会自动重建）
  object: () =>
    new THREE.Mesh(
      new THREE.OctahedronGeometry(12),
      new THREE.MeshStandardMaterial({ color: '#38bdf8', emissive: '#0284c7' }),
    ),
  // 可选：每帧驱动动画（不传则为静态覆盖物，不耗电、不阻止地图进入空闲态）
  update: ({ object, dt }) => {
    object.rotation.z += dt * 1.2;
  },
  // 卸载时自行释放你创建的几何与材质
  onRemove: (obj) => {
    const mesh = obj as THREE.Mesh;
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  },
});

// 用完随时摘除（会触发 onRemove）
handle.remove();
```

> [!TIP]
> **静默零功耗原则**：不传 `update` 的静态覆盖物不会进入帧循环；如果你手动改了静态覆盖物的材质或位置，调用 `handle.requestRepaint()` 或 `handle.refresh()` 即可立即刷新一帧。

---

## 4. 后处理接管上屏（`presenter`）

想给整套 S3M 建筑和覆盖物加上 **UnrealBloomPass（夜景辉光）**、**体积雾**、**FXAA/SMAA 抗锯齿** 或自定义屏幕着色器，但又不想破坏 MapLibre 底图的深度混合？

通过 `layer.setPresenter(fn)` 接管每一帧的上屏流程：内核会先把 S3M 场景渲染到你提供的 `WebGLRenderTarget`（带颜色与深度），再交由你的后处理管线合回主画布。完整四步约定与 `PresenterContext` 说明见 **[s3m-three API · 后处理：接管上屏](./three.md#后处理接管上屏presenter)**。

仓库内置的 **[智慧城市数字孪生 Showcase](../smart-city/index.html)** 就是一个基于 `presenter` + 辉光 + 体积雾的完整生产级范例。

---

## 下一步

了解如何在二维平面制图、贴脸特写浏览以及自动化截图采集下控制相机与投影：继续阅读 **[投影模式与相机协作](./guide-projection-camera.md)**。
