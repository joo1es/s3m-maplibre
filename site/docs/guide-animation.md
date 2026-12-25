# 动画、过渡与路径运动

`s3m-three` / `s3m-maplibre` 内置了零外部依赖的动画调度器 `Animator`，与宿主地图的逐帧渲染无缝协作：有动画在跑时自动触发重绘，动画结束立刻停帧进入零功耗静止态，绝不把页面拖成 60fps 空转永动机。

---

## 1. 三维 GIS 动效设计原则与节奏预设（`MOTION_PRESETS`）

三维城市场景里的对象体量差异极大，同样的 `duration: 400` 用在「点选单栋楼」和「全城切换专题图」上，体感完全不同。内核将传统「动画十二法则」里最适用于工程可视化的部分沉淀为四项内置能力：

| 动效维度 | 对应十二法则 | 内核能力 | 推荐用法 |
|---|---|---|---|
| **节奏与重量感** | Timing / Slow In & Out | `MOTION_PRESETS` + 31 条缓动 + 解析解弹簧 | 微反馈快而利落、全城切换沉稳、单体位移用弹簧保证打断不断层 |
| **舞台呈现** | Staging / Overlapping | `selectTransition`（先压暗背景再高亮主体） | 点击建筑时先压暗周围背景，略滞后亮起目标，建筑间切换不闪烁 |
| **弧线运动** | Arcs | `Path` `smooth: true`（向心 Catmull-Rom）+ `tangentAt` | 车流、无人机巡检平滑过弯，消除折线直角跳变 |
| **多阶段编排** | Pose-to-Pose / Follow Through | `animator.timeline()` | 串联、并行（`at: '<'`）、错峰重叠（`offset` / 负 `at`）与同帧回调 |

内置冻结预设 `MOTION_PRESETS`（只读，可直接作为 `TransitionOptions` 传入）：

| 预设名 | 参数 | 适用场景 |
|---|---|---|
| `MOTION_PRESETS.micro` | `{ duration: 160, easing: 'easeOutCubic' }` | 点选反馈、悬停高亮、指示线切换 |
| `MOTION_PRESETS.feature` | `{ spring: { stiffness: 220, damping: 24 } }` | 单体抬升、楼层抽屉拆解、重点构件弹出（支持中途改目标不断层） |
| `MOTION_PRESETS.scene` | `{ duration: 550, easing: 'easeInOutCubic' }` | 图层透明度、棱线淡入、全局配色、正交切换 |
| `MOTION_PRESETS.dramatic` | `{ duration: 750, easing: 'easeInOutQuart' }` | 全城专题图交叉淡化、昼夜光照大切换 |
| `MOTION_PRESETS.pop` | `{ duration: 360, easing: 'easeOutBack' }` | 数据柱状生长、告警单体轻强调入场 |

> [!WARNING]
> 滑块 `input`、拖拽漫游等高频连续输入**不要**挂 `transition`。连续输入每帧重写目标会不断重起曲线，手指停下后画面仍在追赶（手感发黏）；过渡应留给按钮、预设切换、点选这类离散指令。

---

## 2. 样式、模式、棱线与投影平滑过渡

可插值的视觉标量与颜色（如 `opacity`、`colorA/B/C`、`texMix`、`edgeWidth`、`selectElevation`）都接受可选的第二个参数 `TransitionOptions`（`duration` 毫秒、`easing` 缓动曲线或 `spring` 物理弹簧）；结构切换类（`mode` / `colorPipeline`）则使用专用的 fade-through 过渡接口：

```ts [transitions.ts]
import { STYLE, MOTION_PRESETS } from 's3m-maplibre';

// 1. 标量与颜色直接插值：使用全局场景节奏预设
layer.setStyle(
  { opacity: 0.9, colorA: '#1e3a5f', colorB: '#38bdf8' },
  MOTION_PRESETS.scene,
);

// 2. 着色模式平滑切换（压暗 → 同帧切模式 → 亮回来，避免突兀跳变）
await layer.setMode(STYLE.HEIGHT, { duration: 400, dim: 0.25 });

// 3. 棱线淡入 / 淡出（几何按 8ms 分片构建，透明度平滑浮现）
layer.setEdges('line', { duration: 300 });

// 4. 透视 ↔ 正交平滑过渡（零跳变）
layer.setProjection('orthographic', { duration: 600, easing: 'easeOutCubic' });
```

### 选中态分阶段过渡（`selectTransition`）

默认情况下 `layer.select(hit)` 为即时高亮（保持零额外帧开销）。开启 `selectTransition` 后，选中交互会自动应用「先压暗周围建筑（`style.dim`）、略滞后亮起目标主体与描边（`style.selectMix`）」的分阶段重叠节奏：

```ts [select-transition.ts]
import { MOTION_PRESETS } from 's3m-maplibre';

// 方式 A：图层级统一开启（传毫秒数或 TransitionOptions，默认关闭）
layer.setStyle({ selectTransition: 220 });

// 方式 B：保持全局关闭，仅在单次点击时按需启用
map.on('click', (e) => {
  const hit = layer.pickFromEvent(e);
  layer.select(hit, { transition: MOTION_PRESETS.micro });
});
```

- **切换建筑不闪烁**：从建筑 A 直接点选建筑 B 时，背景压暗（`uDim`）保持稳定，仅新目标重新平滑亮起。
- **取消选中不突兀**：调用 `layer.select(null)` 时逻辑选区立刻清零，视觉高亮槽位等待平滑淡出完成后再释放；若淡出中途再次点选新建筑，旧淡出回调自动作废。

---

## 3. 单体动画（生长、弹出与错峰波浪）

非常适合用于「BIM 构件拆解爆炸」「告警楼栋弹出」「重点区域渐入」等大屏动效：

```ts [feature-anim.ts]
import { MOTION_PRESETS } from 's3m-maplibre';

// 把 SMID=1042 的建筑用弹簧动效向上抬起 25 米并标红（中途改目标速度连续不断层）
layer.animateFeature(
  1042,
  { elevation: 25, color: '#f97316' },
  MOTION_PRESETS.feature,
);

// 批量错峰：每个单体依次延后 12ms，视觉呈波浪推进，同时摊平每帧纹理重烘峰值
layer.animateFeatures(
  [1042, 1043, 1044, 1045],
  { elevation: 20, opacity: 0.9 },
  { duration: 500, easing: 'easeOutCubic', stagger: 12 },
);
```

---

## 4. 路径运动与样条弧线平滑（CPU 跟随）

对于几十到几百个运动单体（如重点巡检设备、场景内可动构件），使用 `followPath` 可让指定 `SMID` 单体沿 ENU 路径按**累计弧长**恒速运动。默认保持原始折线；传入 `smooth: true` 或 `{ segments, alpha }` 可启用向心 Catmull-Rom 样条弧线平滑（默认 `alpha = 0.5`，顶点疏密不均也不打结/不尖刺）：

```ts [path-follow.ts]
import { Path } from 's3m-maplibre';

// 让 SMID=2048 的单体沿平滑弧线循环运动
layer.followPath(
  2048,
  [
    [0, 0, 0],
    [120, 0, 0],
    [120, 120, 0],
    [0, 120, 0],
  ],
  {
    duration: 12000,
    loop: true,
    closed: true,
    smooth: true, // 开启向心 Catmull-Rom 样条圆角平滑（默认 false）
    easing: 'linear',
  },
);

// 独立使用 Path 时，也可直接采样位置与单位切线方向（用于驱动外部 glTF 朝向）
const arc = new Path([[0, 0, 0], [80, 0, 0], [80, 80, 0]], { smooth: { segments: 24 } });
const pos = [0, 0, 0];
const dir = [0, 0, 0];
arc.sampleAt(0.5, pos);
arc.tangentAt(0.5, dir);

// 随时停止该单体的路径运动
layer.stopPath(2048);
```

> [!TIP]
> 如果要驱动的是外部自定义 `THREE.Object3D`（例如 glTF 无人机/车辆）沿经纬度飞行，推荐使用 **[三维覆盖物 `layer.overlay.add()`](./guide-analysis-overlays.md#3-三维覆盖物overlay)** 配合 `Path.sampleAt()` + `Path.tangentAt()` 在 `update` 回调中逐帧更新位置与朝向。

---

## 5. 万级 GPU 实例化路径动画

在智慧交通或大规模物流可视化中，如果需要在画布上同时驱动 **5,000 ~ 50,000 辆车/光点** 沿路网流动，CPU 逐帧算矩阵会成为瓶颈。

内核提供 **GPU 路径管理器**（`registerGPUPath` / `bindGPUPath` / `setGPUPathTime`），将路径等弧长采样点打包进 `RGBA32F` 数据纹理，由顶点着色器根据统一时钟 `uPathTime` 在 GPU 上并行计算每个单体的位置与朝向，单次 Draw Call 即可流畅驱动万级移动目标。`registerGPUPath` 同样支持 `smooth: true`，自动烘焙连续平滑的拐角航向角：

```ts [gpu-path.ts]
// 注册带样条圆角平滑的闭合路网（不传 smooth 则保持原始折线）
const pathId = layer.registerGPUPath(
  [
    [0, 0, 0],
    [160, 0, 0],
    [160, 160, 0],
    [0, 160, 0],
  ],
  { closed: true, smooth: true },
);

for (let i = 0; i < vehicleSmids.length; i++) {
  layer.bindGPUPath(vehicleSmids[i], pathId, {
    speed: 0.05,
    phase: i / vehicleSmids.length,
    loop: 'loop',
    autoHeading: true,
  });
}
```

详细数据布局与生命周期注意项见 **[s3m-three API · GPU 路径动画（万级）](./three.md#gpu-路径动画万级)**。

---

## 6. 整批样式交叉淡化（`crossFadeStyles`）

当需要在两套大规模业务指标配色（例如「2020 年人流热力」→「2026 年人流热力」）之间做电影级切换时，逐个单体开动画代价太高。`crossFadeStyles` 使用双状态纹理在片元着色器内直接按权重插值，无论 100 栋还是 10 万栋建筑，切换开销恒定 O(1)：

```ts [cross-fade.ts]
import { MOTION_PRESETS } from 's3m-maplibre';

layer.crossFadeStyles(
  new Map([
    [1001, { color: '#22c55e' }],
    [1002, { color: '#ef4444', elevation: 12 }],
  ]),
  MOTION_PRESETS.dramatic,
);
```

---

## 7. 时间线编排（`timeline`）与调度器直连

对于需要多阶段衔接的演示镜头（如「压暗转场 → 同帧切换模式 → 亮起的同时错峰淡入棱线」），无需手写嵌套 `onComplete` 或 `setTimeout`，直接通过 `layer.animation.timeline(steps)` 声明式编排。它完全由 `Animator.tick()` 单时钟驱动，切后台自动暂停，图层卸载时自动结清 `finished` Promise：

```ts [animator-timeline.ts]
import { STYLE, MOTION_PRESETS } from 's3m-maplibre';

const tl = layer.animation.timeline([
  // 1. 压暗画面（Anticipation 预备动作）
  { key: 'style.fade', to: 0.35, transition: { duration: 240, easing: 'easeInOutQuad' } },
  // 2. 在谷底同帧切换模式（零空白帧）
  { call: () => layer.setStyle({ mode: STYLE.HEIGHT }) },
  // 3. 亮回画面
  { key: 'style.fade', to: 1, transition: { duration: 260, easing: 'easeOutCubic' } },
  // 4. 重叠介入：比第 3 步晚 60ms 同步拉高透明度（Overlapping Action）
  { key: 'style.opacity', to: 0.92, at: '<', offset: 60, transition: MOTION_PRESETS.scene },
]);

// 可随时 await、取消（停在当前值）或直跳终态
await tl.finished;

// 调度器底层控制（图层销毁时会自动清理全部通道与时间线）
layer.animation.cancel('style.opacity');
layer.animation.clear();
```

时间线步骤支持四种定位方式：

| 写法 | 语义 |
|---|---|
| 省略 `at` | 串联：等待前一步完成后立即启动（含弹簧收敛等待） |
| `at: '<'` + 可选 `offset` | 并行 / 错峰：相对前一步**起点**同时启动，或延后 `offset` 毫秒 |
| `at: -80`（负数） | 提前重叠：在前一步预计结束前 80ms 提前介入 |
| `at: 120`（正数） | 节奏停顿：前一步结束后停顿 120ms 再启动 |

---

## 下一步

接下来探索三维 GIS 最核心的业务工具箱：继续阅读 **[空间分析、覆盖物与后处理](./guide-analysis-overlays.md)**。
