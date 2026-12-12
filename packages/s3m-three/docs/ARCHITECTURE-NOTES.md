# Architecture & Historical Notes

本文档归档从根目录 `AGENTS.md` 拆出的架构演进背景与历史决策记录，供深入排查或重构模块边界时查阅。日常开发硬规矩与不变式以根目录 `AGENTS.md` 为准。

---

## 1. `render/viewer/` 拆分复盘（Issue #27）

早期曾判断以下两个模块「拆了不划算」，在 Issue #27 第二轮重构中被证伪并完成拆分，留档备查避免重复推导：

- **`TileRegistry`**：原顾虑是「`_registerTile` 是 8 个模块的汇合点，抽成类要向宿主回调 10 个以上方法」。实际梳理后发现那 20 多项**全是宿主持有的容器引用**，无需回调即可原地读写，注册顺序依然集中在一个文件内一眼看完。
- **`StyleController`**：原顾虑是「`style` 是公共实例字段，移进子模块只能改成 getter，破坏实例属性快照单测」。实际上 `style` 与 `_styleTarget` 只在构造函数里初始化一次（`{ ...DEFAULT_STYLE }` 与 `{ ...this.style }`），后续全是原地修改字段——子模块持有同一对象引用即可直接修改，公共实例字段留在 `S3MViewer` 不动，API 快照完全兼容。
- **`CommitScheduler`**：将手势交互静默（`calmWhileInteracting`）、相机运动期间切片预算切换（`loadSliceBudgetMs` ↔ `movingSliceBudgetMs`）、瓦片提交闸门放行（停稳 80ms 且上帧耗时 ≤ 16ms 时每帧放行 1 块）以及 `renderer.compileAsync` 400ms 节流预编译从 `S3MViewer` 收敛为独立调度器；`S3MViewer` 保留内部 `_` 转发字段以兼容历史单测探针。
- **`FrameRenderer` 刻意不拆**：`renderFrame` 自身无独立状态，是唯一帧级编排点（串联 30+ 宿主成员），拆出只会把「一帧发生了什么」割裂到两个文件。

---

## 2. `tileset/` 水面特效边界（`water.ts`）

`water.ts` 解析数据集级 `*.water`（Ogre `SCPDescriptor` XML），水面材质**刻意停在纯色**（`waterColour × waterBrightness`），不内置波纹法线 shader 或镜像反射 RT：

- 曾验证过两轮方案：（1）解析波法线 + 太阳高光；（2）镜像 MVP + 半分辨率反射 RT。
- 在三维城市常规俯视距离上收益均撑不住成本：实测数据 `fresnelPower = 0.1` 使菲涅尔项几乎平坦，缺乏真实天空/环境反射内容时水面推不动色彩层次，反而引入额外 RT 带宽与剪裁面复杂度。
- 业务侧若需自定义动态水面，标准入口是读取 `S3MTileset.waterEffect`（完整解析参数）并匹配材质上的 ` material.userData.s3mWater === true` 自行替换材质或注入 shader。

---

## 3. 版本号对齐历史记录（`0.3.14 → 0.4.15`）

`s3m-three` 与 `s3m-maplibre` 采用 **x / y 共享、z（patch）各自独立** 的版本规则：

- 早期 `s3m-three` 曾停留在 `0.3.x` 而 `s3m-maplibre` 已演进至 `0.4.x`。由于 npm SemVer 中 `^0.y.z` 在 `0.x` 阶段锁定 minor 位，为了让使用方一眼识别两个包的 API 世代配对关系，`s3m-three` 做过一次性的 `0.3.14 → 0.4.15` minor 对齐跳跃。
- 自 `0.4.15` 起两包同处同一 `x.y` 世代，由 `tools/release.mjs --check` 在本地与 CI 中强制校验，不再出现世代漂移。
