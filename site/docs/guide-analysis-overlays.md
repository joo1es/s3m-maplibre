# 空间分析、覆盖物与后处理

在真实 GIS 项目中，三维模型往往不是孤立展示的——还需要围绕模型做**量算、通视、剖切、天际线、可视域分析**，叠加**飞线/电子围栏/发光体**，甚至接入 **Bloom 辉光与体积雾** 等全屏后处理。

---

## 1. 五大三维空间分析

`s3m-three` 的 `analysis` 模块提供不依赖服务端的纯前端三维空间分析能力（全部可在 [空间分析演示](../demo/analysis.html) 中实时体验）：

| 能力 | 核心原理 | 典型用途 |
|---|---|---|
| **距离与面积量算** | 基于场景几何/BVH 精确拾取与贴面/空间计算 | 测楼高、测间距、测屋顶面积 |
| **通视分析（Line of Sight）** | 射线与 S3M 网格求交，切分通视（绿）与遮挡（红）段 | 监控点位规划、微波链路评估 |
| **动态剖切（Clipping）** | 注入 GPU 裁剪平面（支持单面/多面/盒裁剪） | BIM 室内剖视、地下管廊分层查看 |
| **天际线（Skyline）** | 离屏深度图扫描顶部轮廓线并回投屏幕/三维 | 城市规划控高审查 |
| **可视域（Viewshed）** | 从观察点渲染深度阴影贴图，实时投影可见/盲区热区 | 安防摄像头覆盖、景观视线分析 |

> [!NOTE]
> 空间分析的求交与深度计算基于 **S3M 三维场景几何**。如果场景里还需要把二维底图建筑（如 MapLibre `fill-extrusion`）一并纳入遮挡，需要在外围自行补充对应高度或网格数据。

---

## 2. 3D 物理地表与地下基坑开挖

展示地下管线、地铁站（如 `SubwayStationCombined`）或地质体时，二维地图盖在上方会遮住地下结构。通过内置的 `GroundManager` 可以一键切换地表模式：

```ts [ground.ts]
// 1. 半透明地表：透视查看地下管网与地铁结构
layer.setGroundMode('translucent');

// 2. 指定多边形开挖基坑，露出地下模型
layer.setGroundExcavation([
  [116.456, 39.910],
  [116.460, 39.910],
  [116.460, 39.913],
  [116.456, 39.913],
]);

// 恢复常规模式
layer.setGroundMode('none');
```

---

## 3. 三维覆盖物（Overlay）

你不需要为了在 S3M 场景里加一条飞线、一个脉冲光罩或一个 glTF 模型而再新建一个 MapLibre CustomLayer（那会导致与 S3M 深度缓冲互相遮挡穿帮！）。

通过 `layer.addOverlay()`，任何自定义 Three.js `Object3D` 都可以直接挂进同一个 S3M 渲染管线，**共享同一份深度缓冲、同一套 ENU 锚点、光照和正交投影**：

```ts [overlay.ts]
import * as THREE from 'three';

const handle = layer.addOverlay({
  id: 'beacon',
  anchor: { lon: 116.4581, lat: 39.9123, height: 120 },
  // 推荐用工厂函数：若 sceneAnchor 变动或 WebGL 上下文恢复，内核会自动重建
  create: () => {
    const mesh = new THREE.Mesh(
      new THREE.OctahedronGeometry(12),
      new THREE.MeshStandardMaterial({ color: '#38bdf8', emissive: '#0284c7' }),
    );
    return mesh;
  },
  // 可选：每帧驱动动画（如旋转），返回 true 请求下一帧继续重绘
  onFrame: (content, dt) => {
    content.rotation.z += dt * 1.2;
    return true;
  },
});

// 用完随时卸载并自动释放 GPU 资源
handle.dispose();
```

> [!TIP]
> 覆盖物推荐使用 `create` 工厂而非直接传裸实例：当场景里增删数据集引起 `sceneAnchor` 重算，或浏览器触发 `webglcontextrestored` 时，工厂模式可以零心智负担地自动重建。

---

## 4. 后处理接管上屏（`presenter`）

想给整套 S3M 建筑和覆盖物加上 **UnrealBloomPass（夜景辉光）**、**体积雾**、**FXAA/SMAA 抗锯齿** 或自定义屏幕着色器，但又不想破坏 MapLibre 底图的深度混合？

通过 `setPresenter(fn)` 接管每一帧的上屏流程：内核会先把 S3M 场景渲染到你提供的 `WebGLRenderTarget`（带颜色与深度），再交由你的后处理管线合回主画布。完整四步约定与 `PresenterContext` 说明见 **[s3m-three API · 后处理：接管上屏](./three.md#后处理接管上屏presenter)**。

仓库内置的 **[智慧城市数字孪生 Showcase](../smart-city/index.html)** 就是一个基于 `presenter` + 辉光 + 体积雾的完整生产级范例。

---

## 下一步

了解如何在二维平面制图、贴脸特写浏览以及自动化截图采集下控制相机与投影：继续阅读 **[投影模式与相机协作](./guide-projection-camera.md)**。
