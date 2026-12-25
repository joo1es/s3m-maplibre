# 动画、过渡与路径运动

`s3m-three` / `s3m-maplibre` 内置了零外部依赖的动画调度器 **`Animator`**，与宿主地图的逐帧渲染无缝协作：**有动画在跑时自动触发重绘，动画结束立刻停帧进入零功耗静止态**，绝不把页面拖成 60fps 空转永动机。

---

## 1. 样式、模式、棱线与投影平滑过渡

可插值的视觉标量与颜色（如 `opacity`、`colorA/B/C`、`texMix`、`edgeWidth`、`selectElevation`）都接受可选的第二个参数 `TransitionOptions`（`duration` 毫秒、`easing` 缓动曲线或 `spring` 物理弹簧）；结构切换类（`mode` / `colorPipeline`）则使用专用的 fade-through 过渡接口：

```ts [transitions.ts]
import { STYLE } from 's3m-maplibre';

// 1. 标量与颜色直接插值：700ms 渐变透明度与主色
layer.setStyle(
  { opacity: 0.9, colorA: '#1e3a5f', colorB: '#38bdf8' },
  { duration: 700, easing: 'easeInOutCubic' },
);

// 2. 着色模式平滑切换（压暗 → 切模式 → 亮回来，避免突兀跳变）
await layer.setMode(STYLE.HEIGHT, { duration: 400, dim: 0.25 });

// 3. 棱线淡入 / 淡出
layer.setEdges('line', { duration: 300 });

// 4. 透视 ↔ 正交平滑过渡（零跳变）
layer.setProjection('orthographic', { duration: 600, easing: 'easeOutCubic' });
```

内置缓动曲线包括：`linear`、`easeInQuad`、`easeOutQuad`、`easeInOutQuad`、`easeInCubic`、`easeOutCubic`、`easeInOutCubic`、`easeInOutSine`、`easeOutBack` 等，也可传入自定义 `(t: number) => number`、弹簧参数 `{ stiffness, damping }` 或面向三维 GIS 体量分级的冻结预设 `MOTION_PRESETS`（`micro` / `feature` / `scene` / `dramatic` / `pop`）。

可选开启选中态分阶段过渡（默认关闭）：`layer.setStyle({ selectTransition: 220 })` 或单次 `layer.select(hit, { transition: MOTION_PRESETS.micro })`，先压暗周围建筑再略滞后亮起目标，切换建筑时背景不闪烁。

---

## 2. 单体动画（生长、弹出与高亮呼吸）

非常适合用于「BIM 构件拆解爆炸」「告警楼栋弹出」「重点区域渐入」等大屏动效：

```ts [feature-anim.ts]
// 把 SMID=1042 的建筑用弹簧动效向上抬起 25 米并标红
layer.animateFeature(
  1042,
  { elevation: 25, color: '#f97316' },
  { spring: { stiffness: 180, damping: 18 } },
);

// 批量编排多个单体（如逐层展开）
layer.animateFeatures(
  [
    { smid: 1042, style: { elevation: 10 } },
    { smid: 1043, style: { elevation: 20 } },
  ],
  { duration: 600, easing: 'easeOutCubic' },
);
```

---

## 3. 路径运动（CPU 单体跟随）

对于几十到几百个运动单体（如重点巡检设备、场景内可动构件），可以使用 `followPath` 让指定 `SMID` 单体沿 ENU 折线自动平移与对齐前进方向：

```ts [path-follow.ts]
// 让 SMID=2048 的单体沿 ENU 路径循环运动
layer.followPath(
  2048,
  [
    [0, 0, 0],
    [120, 40, 0],
    [200, -30, 0],
  ],
  {
    duration: 12000,
    loop: true,
    smooth: true, // 可选：向心 Catmull-Rom 样条平滑拐角，默认 false
    easing: 'linear',
  },
);

// 随时停止该单体的路径运动
layer.stopPath(2048);
```

> [!TIP]
> 如果要驱动的是外部自定义 `THREE.Object3D`（例如 glTF 无人机/车辆）沿经纬度飞行，推荐使用 **[三维覆盖物 `layer.overlay.add()`](./guide-analysis-overlays.md#3-三维覆盖物overlay)** 配合 `Path` 工具类在 `update` 回调中逐帧更新位置。

---

## 4. 万级 GPU 实例化路径动画

在智慧交通或大规模物流可视化中，如果需要在画布上同时驱动 **5,000 ~ 50,000 辆车/光点** 沿路网流动，CPU 逐帧算矩阵会成为瓶颈。

内核提供 **GPU 路径管理器**（`registerGPUPath` / `bindGPUPath` / `setGPUPathTime`），将路径采样点打包进数据纹理，由顶点着色器根据统一时钟 `uPathTime` 在 GPU 上并行计算每个单体的位置与朝向，**单次 Draw Call 即可流畅驱动万级移动目标**。详细 API 与数据布局见 **[s3m-three API · GPU 路径动画（万级）](./three.md#gpu-路径动画万级)**。

---

## 5. 整批样式交叉淡化（`crossFadeStyles`）

当需要在两套大规模业务指标配色（例如「2020 年人流热力」→「2026 年人流热力」）之间做电影级切换时，逐个单体开动画代价太高。`crossFadeStyles` 使用双状态纹理在片元着色器内直接按权重插值，**无论 100 栋还是 10 万栋建筑，切换开销恒定 O(1)**：

```ts [cross-fade.ts]
layer.crossFadeStyles(
  new Map([
    [1001, { color: '#22c55e' }],
    [1002, { color: '#ef4444', elevation: 12 }],
  ]),
  { duration: 800, easing: 'easeInOutCubic' },
);
```

---

## 6. 调度器直连、时间线编排与生命周期

你可以通过 `layer.animation` 直接访问底层 `Animator` 实例，注册自定义数值通道、用 `timeline()` 编排串联 / 并行 / 错峰重叠动效、取消指定通道或一键清空全部在途动画：

```ts [animator-ctrl.ts]
import { MOTION_PRESETS } from 's3m-maplibre';

// 编排多阶段时间线（支持串联、并行 at: '<'、错峰 offset / 负 at 与同帧回调）
const tl = layer.animation.timeline([
  { key: 'style.opacity', to: 0.5, transition: MOTION_PRESETS.scene },
  { key: 'style.edgeOpacity', to: 1, at: '<', offset: 60, transition: MOTION_PRESETS.micro },
]);
await tl.finished;

// 取消单条通道，或清空全部在途动画（图层销毁时也会自动清理）
layer.animation.cancel('style.opacity');
layer.animation.clear();
```

---

## 下一步

接下来探索三维 GIS 最核心的业务工具箱：继续阅读 **[空间分析、覆盖物与后处理](./guide-analysis-overlays.md)**。
