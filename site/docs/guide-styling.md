# 着色模式、棱线与光照

除了原样还原建筑纹理，`s3m-maplibre` / `s3m-three` 还内置了一套运行在 GPU 着色器层的样式引擎，无需重建几何即可实时切换 8 种着色模式、叠加 4 种棱线画法、动态调光，并为不同数据集指定独立风格。

---

## 1. 8 种着色模式（`mode`）

通过 `layer.setStyle({ mode })` 即可实时切换全层样式（均在着色器内完成，零几何重建）：

| `mode` 取值 | 视觉效果 | 典型用途 |
|---|---|---|
| `'texture'`（默认） | 原始贴图 + 材质色 | 实景倾斜摄影、精细模型原貌展示 |
| `'texMix'` | 原贴图与自定义色调按 `texMix` 比例融合 | 夜景泛蓝、规划对比、主题风底模 |
| `'solid'` | 纯色白模（`colorA`） | 简洁规划白模、突出业务叠加物 |
| `'height'` | 按世界高度从 `colorA` → `colorB` → `colorC` 渐变 | 城市天际线、楼高热力分布 |
| `'floor'` | 按 `floorHeight`（米）切分楼层带状条纹 | 建筑层高直观可视化 |
| `'roof'` | 按法线朝向自动区分屋顶（`roofThreshold`）与立面 | 规划制图、屋顶光伏/绿植筛选 |
| `'feature'` | 按单体 `SMID` 哈希自动分配高区分度色板 | 检查 BIM / 白模单体化切分结果 |
| `'scan'` | 扫光/脉冲动态特效 | 智慧城市大屏、科技感巡游 |

```ts [style-modes.ts]
// 切换为高度渐变白模，并调柔和屋顶对比
layer.setStyle({
  mode: 'height',
  colorA: '#1e3a5f',
  colorB: '#38bdf8',
  colorC: '#e0f2fe',
  shading: 'lit', // 'lit' 受光照 | 'flat' 无光照纯色
});

// 配合过渡参数，平滑渐变到新样式（600ms）
layer.setStyle({ mode: 'texture', opacity: 0.95 }, { duration: 600, easing: 'easeInOutCubic' });
```

---

## 2. 4 种棱线绘制算法（`edges`）

城市白模与 BIM 往往需要清晰的结构轮廓线。内核内置四种不同取舍的棱线方案，甚至支持用数组叠加组合：

| 画法 | 原理 | 特点与适用场景 |
|---|---|---|
| `'gpu'`（推荐） | 屏幕空间深度+法线卷积后处理描边 | 零额外几何内存，适合大型白模与倾斜摄影 |
| `'line'` | 基于特征角抽取 `EdgesGeometry` 矢量线段 | 锐利清晰，适合规则建筑与 BIM |
| `'offset'` | 沿法线微外扩描边 | 适合平滑曲面或低多边形体块 |
| `'hull'` | 背面外扩轮廓（Inverted Hull） | 卡通/建筑外轮廓强调 |

```ts [edges.ts]
// 开启 GPU 描边，调整宽度与颜色
layer.setEdges('gpu', { color: '#0f172a', width: 1.2, opacity: 0.75 });

// 组合叠加：同时开特征线与 GPU 描边
layer.setEdges(['line', 'gpu']);

// 关闭棱线
layer.setEdges('none');
```

---

## 3. 可调光照、材质档位与颜色管线

- **可调三点光照（`setLighting`）**：支持实时调节太阳方位角/高度角、主光强度、环境光强度以及头灯跟随相机（`headlamp`），让白模在任意旋转角度下都有清晰的体块明暗关系。
- **材质档位（`materialQuality`）**：`'pbr'`（默认，支持金属度、粗糙度与程序化环境贴图）或 `'lambert'`（移动端省电档）。
- **颜色管线（`colorPipeline`）**：`'linear'`（默认，物理线性空间 + 色调映射）或 `'direct'`（直出贴图原始色，适合需要严格还原原图色值的倾斜摄影）。

```ts [lighting.ts]
layer.setLighting({
  azimuth: 42,
  elevation: 52,
  sunIntensity: 1.1,
  ambientIntensity: 0.55,
  followCamera: true,
});
```

---

## 4. 数据集独立样式与绘制顺序

在同一 `S3MLayer` 内叠加多个数据集时，可以为某个数据集单独覆盖样式与绘制顺序（`renderOrder`）——只覆写声明的字段，其余字段继续跟随图层级 `setStyle`：

```ts [dataset-style.ts]
await layer.addDataset({
  id: 'surroundings',
  configUrl: 'https://example.com/datas/Surrounding/config',
  style: { mode: 'solid', colorA: '#cbd5e1', opacity: 0.65 },
  renderOrder: 0,
});

await layer.addDataset({
  id: 'focus-building',
  configUrl: 'https://example.com/datas/Tower/config',
  style: { mode: 'texture', opacity: 1.0 },
  renderOrder: 1,
});
```

---

## 5. 数据集级水面特效（`waterEffect`）

若 iServer 服务的 `extensions.attachFiles` 声明了 `*.water`（如 CBD 的 `Lake@CBD`、奥林匹克公园的 `Waters@OlympicGreen`），传入 `waterEffect: true` 后，内核会自动拉取并解析水体配色与亮度：

```ts
await layer.addDataset({
  id: 'lake',
  configUrl: 'https://www.supermapol.com/realspace/services/3D-CBD-2/rest/realspace/datas/Lake@CBD/config',
  waterEffect: true,
});
```

> [!NOTE]
> 内核对水面刻意止步于解析真实水色与材质标记（`material.userData.s3mWater = true`），并在 `tileset.waterEffect` 上暴露完整参数（法线速度、菲涅尔、反射/折射系数等），方便业务侧按需挂接自己的水波着色器，而不强行绑定固定风格。

---

## 下一步

样式调漂亮后，下一步让用户能点中建筑、查看属性、并按业务指标驱动万级单体变色与过滤：继续阅读 **[单体拾取与业务字段](./guide-picking-features.md)**。
