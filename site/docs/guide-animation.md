# 动画、过渡与路径运动

`s3m-three` / `s3m-maplibre` 内置了零外部依赖的动画调度器 **`Animator`**，与宿主地图的逐帧渲染无缝协作：**有动画在跑时自动触发重绘，动画结束立刻停帧进入零功耗静止态**，绝不把页面拖成 60fps 空转永动机。

---

## 1. 样式、棱线与投影平滑过渡

几乎所有视觉属性切换都接受可选的第二个参数 `TransitionOptions`（`duration` 毫秒、`easing` 缓动曲线或 `spring` 物理弹簧）：

```ts [transitions.ts]
// 1. 样式平滑过渡：700ms 渐变到高度着色
layer.setStyle(
  { mode: 'height', opacity: 0.9 },
  { duration: 700, easing: 'easeInOutCubic' },
);

// 2. 光照日照角平滑扫过（模拟日出到日落）
layer.setLighting(
  { azimuth: 210, elevation: 28 },
  { duration: 2400, easing: 'easeInOutSine' },
);

// 3. 透视 ↔ 正交平滑过渡（零跳变）
layer.setProjection('orthographic', { duration: 600, easing: 'easeOutCubic' });
```

内置缓动曲线包括：`linear`、`easeInQuad`、`easeOutQuad`、`easeInOutQuad`、`easeInCubic`、`easeOutCubic`、`easeInOutCubic`、`easeInOutSine`、`easeOutBack` 等，也可传入自定义 `(t: number) => number` 或弹簧参数 `{ stiffness, damping }`。

---

## 2. 单体动画（生长、弹出与高亮呼吸）

非常适合用于「BIM 构件拆解爆炸」「告警楼栋弹出」「重点区域渐入」等大屏动效：

```ts [feature-anim.ts]
// 把 SMID=1042 的建筑用弹簧动效向上抬起 25 米并标红
layer.animateFeatureStyle(
  1042,
  { heightOffset: 25, color: '#f97316' },
  { spring: { stiffness: 180, damping: 18 } },
);
```

---

## 3. 路径运动（CPU 单体 / 覆盖物）

对于几十到几百个运动目标（如巡检无人机、重点车辆、动画镜头标的），可以使用 CPU 路径跟随，沿经纬度或 ENU 折线自动插值位置与切线朝向：

```ts [path-follow.ts]
const handle = layer.followPath({
  target: myDroneMesh, // Three.js Object3D 或覆盖物句柄
  points: [
    [116.455, 39.910, 45],
    [116.458, 39.913, 60],
    [116.462, 39.911, 50],
  ],
  duration: 12000,
  loop: true,
  orientToPath: true, // 自动对齐前进方向
});

// 随时暂停、恢复或销毁
handle.pause();
handle.resume();
handle.dispose();
```

---

## 4. 万级 GPU 实例化路径动画

在智慧交通或大规模物流可视化中，如果需要在画布上同时驱动 **5,000 ~ 50,000 辆车/光点** 沿路网流动，CPU 逐帧算矩阵会成为瓶颈。

内核提供 **GPU 路径管理器**，将路径采样点打包进数据纹理，由顶点着色器根据统一时钟 `uTime` 在 GPU 上并行计算每条实例的位置与朝向，**单次 Draw Call 即可流畅驱动万级移动目标**。详细 API 与数据布局见 **[s3m-three API · GPU 路径动画（万级）](./three.md#gpu-路径动画万级)**。

---

## 5. 整批样式交叉淡化（`crossFadeStyles`）

当需要在两套大规模业务指标配色（例如「2020 年人流热力」→「2026 年人流热力」）之间做电影级切换时，逐个单体开动画代价太高。`crossFadeStyles` 使用双状态纹理在片元着色器内直接按权重插值，**无论 100 栋还是 10 万栋建筑，切换开销恒定 O(1)**。

---

## 6. 调度器直连与生命周期

你可以通过 `layer.animation` 直接访问底层 `Animator` 实例，注册自定义数值通道、统一取消所有在途动画或跳至终点：

```ts
// 图层销毁时所有动画自动清理，也可手动取消某条通道
layer.animation.cancelAll();
```

---

## 下一步

接下来探索三维 GIS 最核心的业务工具箱：继续阅读 **[空间分析、覆盖物与后处理](./guide-analysis-overlays.md)**。
