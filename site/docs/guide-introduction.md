# 简介与技术选型

**s3m-maplibre** 与 **s3m-three** 是一套在浏览器端原生解析并渲染 SuperMap **S3M / S3MB / S3MBlock / 3DGS** 三维瓦片的开源工具链。无需将现有 iServer 三维服务离线转换为 3D Tiles，也不需要引入专有 Cesium 分支，即可在 **MapLibre GL JS**、**Mapbox GL JS** 或 **纯 Three.js** 场景中直接加载海量三维模型。

---

## 为什么需要它

在传统 GIS 工程中，如果你手头已经有 SuperMap iServer 发布的倾斜摄影、BIM、城市白模、地下管线或 3D 高斯泼溅服务，但前端地图栈选择了轻量的 MapLibre GL JS 或 Three.js，通常会遇到两个痛点：

1. **格式转换成本高**：转成 3D Tiles 不仅耗费磁盘与算力，还会丢失原始单体 `SMID` 映射、动态更新链路与 iServer 实时发布能力。
2. **闭源客户端过重**：引入完整三维地球引擎往往带来数 MB 体积、与二维矢量底图风格割裂、以及难以接入自定义 Three.js 生态的问题。

本项目直接在浏览器内用 **TypeScript + Web Worker + WebAssembly** 实现完整的 S3M 二进制解析、纹理转码、LOD 调度与 Three.js 渲染，做到「直连现网服务、零中转转换、原生融入地图或 3D 引擎」。

---

## 双包分界与选型

仓库由两个版本同步（`x.y` 共享、`z` 独立）、职责清晰的 npm 包组成：

| 包名 | 职责定位 | 典型使用场景 | 依赖 |
|---|---|---|---|
| **`s3m-maplibre`** | MapLibre / Mapbox 原生自定义图层适配层 | 在 MapLibre GL / Mapbox GL 地图上叠加 S3M 三维建筑、倾斜摄影、BIM、点云与空间分析 | `s3m-three` + `three` + `maplibre-gl` (peer) |
| **`s3m-three`** | 宿主无关的 S3M 解析与 Three.js 渲染内核 | 纯 Three.js 展厅、数字孪生大屏、无地图场景、或需要自定义 `GeoAdapter` 接入其他引擎 | `three` (peer) |

> [!TIP]
> **一句话选型**：只要你的页面有 MapLibre / Mapbox 底图，直接装 **`s3m-maplibre`**；如果只是纯 Three.js 场景、或者只想单独调用 `parseS3MB()` / `S3MTileset`，装 **`s3m-three`**。

```text
  SuperMap iServer / 静态 .scp + .s3mb / .s3m / .s3mblock
                          │
            ┌─────────────▼─────────────┐
            │        s3m-three          │  ← 宿主无关内核
            │  Worker 解析 · 瓦片树 LOD │
            │  着色 · 拾取 · 分析 · 动画 │
            └─────────────┬─────────────┘
                          │
            ┌─────────────▼─────────────┐
            │       s3m-maplibre        │  ← 地图适配层
            │  S3MLayer · 墨卡托精放置  │
            │  全局正交 · 近裁剪面适配  │
            └───────────────────────────┘
```

---

## 支持的数据形态一览

经过全网 **200+ 公有 Realspace 服务（800+ 真实数据集）** 的系统实测，支持范围涵盖：

| 数据形态 | 瓦片格式 | 支持情况 |
|---|---|---|
| 精细人工建模 / BIM / 城市白模 / 管线 | `.s3mb` (v2 / v2.1 / v3 / v3.01) | ✅ 完整支持（含 MeshOpt / Draco / 实例化 / 多索引包） |
| 现代图集分包场景（如 CBD / 鸟巢） | `.s3mblock` + `.texblock` | ✅ 完整支持（含 `#N` 组解引用与外部高清图集升级） |
| 历史倾斜摄影与模型缓存（S3M 1.x） | `.s3m`（`<SuperMapCache>` XML） | ✅ 完整支持（含自动 `data/path/` 子瓦寻址与多索引包线框） |
| 3D 高斯泼溅（3DGS） | `.s3mb` v3.01 (`3DGaussianSplatting`) | ✅ 完整支持（各向异性协方差投影、视角排序、拾取与透明度） |
| 点云（LAS / 分类点云） | `.s3mb` (Draco / MeshOpt `0x10000`) | ✅ 完整支持 |
| 数据集级水面特效 | `*.water` (Ogre XML 附件) | ✅ 支持解析并暴露 `waterEffect` 参数 |
| 地形 / 影像栅格缓存 | `Terrainz` / `DEM` / `Image` | 自动识别为非模型并给出明确语义提示，不误报缺瓦片 |

---

## 宿主兼容矩阵

| 宿主引擎 | 支持版本 | 说明 |
|---|---|---|
| **MapLibre GL JS** | `v4.x` / `v5.x` | 一等公民支持；v5 原生兼容 Globe 与 Mercator 模式 |
| **Mapbox GL JS** | `v2.x` / `v3.x` | 通过自定义图层接口兼容（需注意 Mapbox Token） |
| **Three.js** | `>= 0.158`（推荐 `0.169+`） | `peerDependencies`，打包器自动去重保证单实例 |
| **浏览器运行环境** | Chrome / Edge / Firefox / Safari 现代版 | 需要 WebGL2 + WebAssembly（MeshOpt / Draco / CRN 解码） |

---

## 推荐阅读路线

- 想立刻跑通第一个三维场景？继续阅读下一篇 **[5 分钟快速开始](./guide-getting-started.md)**。
- 已经跑通，想解决实际项目中的服务地址、坐标偏移或性能卡顿？直奔 **[核心概念：数据源](./guide-datasources.md)**。
- 需要查阅某个方法的精确参数签名？右侧或左侧栏随时跳转 **[s3m-maplibre API](./api-maplibre.md)** / **[s3m-three 内核 API](./three.md)**。
