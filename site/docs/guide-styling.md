# 着色模式、棱线与光照

除了原样还原建筑纹理，`s3m-maplibre` / `s3m-three` 还内置了一套运行在 GPU 着色器层的样式引擎，无需重建几何即可实时切换 **9 种着色模式**、叠加 **4 种棱线画法**、动态调光，并为不同数据集指定独立风格。

## 1. 9 种着色模式（`STYLE`）

`style.mode` 使用导出的数值枚举 `STYLE`（与片元着色器 `uMode` 一一对应），通过 `layer.setStyle({ mode })` 即时切换，或用 `layer.setMode(mode, { duration })` 做压暗过渡（fade-through）：

| 枚举常量 | 数值 | 视觉效果 | 典型用途 |
|---|---|---|---|
| `STYLE.WHITE` | `0` | 纯白模 + 光照（忽略贴图与顶点色） | 简洁规划白模、突出业务叠加物 |
| `STYLE.TEXTURE`（默认） | `1` | 原始贴图 × 顶点色 | 实景倾斜摄影、精细模型原貌展示 |
| `STYLE.SOLID` | `2` | 单色（`colorA`） | 主题色调底模、统一色彩规划图 |
| `STYLE.HEIGHT` | `3` | 按世界高度从 `colorA` → `colorB` → `colorC` 渐变 | 城市天际线、楼高热力分布 |
| `STYLE.FLOORS` | `4` | 按 `floorHeight`（默认 3.2 m）离散切分楼层带状条纹 | 建筑层高直观可视化 |
| `STYLE.BATCH` | `5` | 按单体 `batchId` 哈希自动分配高区分度色板 | 检查 BIM / 白模单体化切分结果 |
| `STYLE.DYNAMIC` | `6` | 扫描线沿高度循环扫光动态特效 | 智慧城市大屏、科技感巡游 |
| `STYLE.TOP_SIDE` | `7` | 按法线朝向自动区分屋顶（`roofThreshold`）与立面 | 规划制图、屋顶光伏/绿植筛选 |
| `STYLE.CUSTOM` | `8` | 复合着色：屋顶分色 + 立面高度渐变 | 精细城市设计展示 |

```ts [style-modes.ts]
import { STYLE } from 's3m-maplibre';

// 1. 切换为高度渐变，并调柔和屋顶对比
layer.setStyle({
  mode: STYLE.HEIGHT,
  colorA: '#1e3a5f',
  colorB: '#38bdf8',
  colorC: '#e0f2fe',
  shading: 'flat', // 'flat' 面片清晰转折 | 'smooth' 平滑插值法线
});

// 2. 模式切换走平滑压暗过渡（fade-through）；透明度/颜色等标量可直接插值
await layer.setMode(STYLE.TEXTURE, { duration: 400 });
layer.setStyle({ opacity: 0.92, texMix: 0.7 }, { duration: 600, easing: 'easeInOutCubic' });
```

---

## 2. 4 种棱线绘制算法（`edges`）

城市白模与 BIM 往往需要清晰的结构轮廓线。内核内置四种不同取舍的棱线方案，并支持用数组叠加组合：

| 画法 | 原理 | 特点与适用场景 |
|---|---|---|
| `'gpu'`（推荐） | 屏幕空间深度+法线 Sobel 后处理描边（仅 WebGL2） | 零额外几何内存，适合大型白模与倾斜摄影 |
| `'line'` | 基于特征角抽取 `EdgesGeometry` 并画成屏幕空间等宽线 | 锐利清晰，适合规则建筑与 BIM（8 ms 切片构建） |
| `'offset'` | 折边线沿边法线微外推（`edgeOffset` 米） | 不被面的明暗吃掉，适合低多边形体块 |
| `'hull'` | 背面外扩轮廓（Inverted Hull，`edgeHullWidth` 米） | 卡通/建筑外轮廓强调 |

```ts [edges.ts]
// 开启 GPU 描边，并通过 setStyle 实时调色、线宽与透明度（零重建几何）
layer.setEdges('gpu');
layer.setStyle({
  edgeColor: '#0f172a',
  edgeWidth: 1.4,
  edgeOpacity: 0.75,
});

// 组合叠加：同时开特征线与外扩轮廓，并带 300ms 淡入过渡
layer.setEdges(['line', 'hull'], { duration: 300 });

// 关闭棱线（传入 false）
layer.setEdges(false);
```

---

## 3. 可调光照、材质档位与颜色管线

- **光照预设（`setLightingPreset`）**：`'default'`（标准线性 PBR）或 `'supermap'`（对齐官方 iClient3D 观感，同时切到 `'direct'` 颜色管线）。
- **可调三点光照（`setLight`）**：支持实时调节方位角（`azimuth`）、高度角（`altitude`）、主光/环境光/半球光/补光强度与颜色，以及 `'headlamp'`（头灯随视角旋转）或 `'fixed'`（固定太阳方位）模式。
- **材质档位（`setMaterialQuality`）**：`'pbr'`（默认，支持金属度、粗糙度与环境贴图）或 `'lambert'`（移动端省电档，片元约省一半）。
- **颜色管线（`setColorPipeline`）**：`'linear'`（默认，线性空间 PBR）或 `'direct'`（官方 sRGB 直乘管线，支持 `{ duration }` 压暗过渡原位切换）。

```ts [lighting.ts]
// 动态调光（固定太阳方位角 150°、仰角 52°）
layer.setLight({
  mode: 'fixed',
  azimuth: 150,
  altitude: 52,
  keyLightIntensity: 1.1,
  ambientIntensity: 0.45,
});

// 切换官方观感预设或移动端省电材质
layer.setLightingPreset('supermap');
layer.setMaterialQuality('lambert');
```

---

## 4. 数据集独立样式与绘制顺序

在同一 `S3MLayer` 内叠加多个数据集时，可以为某个数据集单独覆盖样式与绘制顺序（`renderOrder`）——只覆写声明的字段，其余字段继续跟随图层级 `setStyle`：

```ts [dataset-style.ts]
import { STYLE } from 's3m-maplibre';

await layer.addDataset({
  id: 'surroundings',
  configUrl: 'https://example.com/datas/Surrounding/config',
  style: { mode: STYLE.WHITE, colorA: '#cbd5e1', opacity: 0.65 },
  renderOrder: 0,
});

await layer.addDataset({
  id: 'focus-building',
  configUrl: 'https://example.com/datas/Tower/config',
  style: { mode: STYLE.TEXTURE, opacity: 1.0 },
  renderOrder: 1,
});
```

---

## 5. 数据集级水面特效（`waterEffect`）

若 iServer 服务的 `extensions.attachFiles` 声明了 `*.water`（如 CBD 的 `Lake@CBD`、奥林匹克公园的 `Waters@OlympicGreen`），默认 `waterEffect: true` 会自动拉取并解析水体配色与亮度（传 `false` 可关闭）：

```ts [water.ts]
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
