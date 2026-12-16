# AGENTS.md

给 AI 编码代理与贡献者的项目说明。**动手前先读第 2 节的三条不变式**，历史拆分背景见 `packages/s3m-three/docs/ARCHITECTURE-NOTES.md`。

---

## 1. 项目结构

Monorepo，两个发布到 npm 的包（共用 `x.y` 版本世代，`z` 各自独立，改版本一律用 `bun run release`）：

| 包 | 版本 | 职责 |
|---|---|---|
| `packages/s3m-three` | 0.4.x | 宿主无关渲染内核：S3MB/S3MBlock 解析、Worker 池调度、three.js 材质/拾取/分析/动画 |
| `packages/s3m-maplibre` | 0.4.x | MapLibre / Mapbox 适配层：`S3MLayer`、投影换算、与宿主的逐帧协作（依赖 `s3m-three`） |

其余目录：

```
tests/unit/      单测（bun test ./tests/unit），本项目主战场
tests/e2e/       依赖本地静态服务 + 官方样例的端到端用例
tests/helpers/   样例数据定位（sample.ts）、meshopt 瓦片构造
site/            demo / docs 源码（Solid + Vite），产物落到 demo/ 和 docs/
tools/           发版脚本、性能基准（tools/bench/）与静态服务（serve.mjs，端口 8123）
demo/  docs/     构建产物，**已纳入 git**（GitHub Pages 直接消费）
```

---

## 1.1 `render/viewer/` 的模块边界

`S3MViewer` 是 facade，状态实现按归属拆分在 `render/viewer/` 下（`renderFrame` 无独立状态，作为唯一帧编排点留在 `S3MViewer`）：

| 模块 | 负责 | 状态 |
|---|---|---|
| `LightRig` | 光源 / 色调映射 / 环境贴图 | `_lightOptions`、四个光源、`_envRT` |
| `HeightIndex` | 世界高度范围增量维护 | `_meshHeight`、min/max |
| `SplatLayer` | 3DGS 真实视图深度排序调度 | `_lastView`、`_localDirs` |
| `EdgeDecorator` | 棱线 / 外扩轮廓 / GPU 描边 / 8ms 切片自动装饰 | `_modes`、`_nativeLines`、`_gpuEdge` |
| `PickService` | 拾取表、pickId 池、射线求交 | `pickables`、`_pickSeq`、`_freePickIds` |
| `SelectionDecorator` | 选中高亮、轮廓装饰、跨瓦片 LOD 重放与回收 | `selection`、`selectedMeshes`、装饰引用 |
| `AnalysisService` | 量算 / 通视 / 裁剪 / 天际线 / 可视域 | `_clip` |
| `TilePlacement` | 瓦片级放置、逆矩阵缓存、重锚点重摆、拾取反解 | `group.userData.tileCenter` / `placementInverse` |
| `StyleController` | 样式补间 / uniform 下发 / 动画通道 / 材质档位重建 | `_colorScratch` |
| `TileRegistry` | 瓦片注册 / 注销 / 淡入 / 样式继承 | 淡入通道序号 |
| `CommitScheduler` | 手势静默、运动期切片预算切换、提交闸门与 `compileAsync` 预热 | `_interacting`、`_cameraMoving`、节流时间戳 |
| `PathFollow` | 沿路径运动（CPU 补间 + GPU 实例化） | `_pathScratch` / `_pathScratch2` |
| `materialHelpers` | 跨模块材质判定纯函数 | 无 |

两条硬规矩：

1. **子模块触发重绘一律走 `() => host.triggerRepaint()`，不要调 `_requestRepaint()`** —— 单测通过覆盖实例上的 `triggerRepaint` 观测重绘，绕过会导致测试失明。
2. **子模块禁止值 `import` `S3MViewer`，只允许 `import type`** —— 避免 ESM 循环引用在运行时拿到 `undefined`。

---

## 1.2 `tileset/` 的模块边界

`S3MTileset` 同样是 facade，按状态归属拆在 `tileset/` 下：

| 模块 | 负责 | 状态 |
|---|---|---|
| `types.ts` | 公共类型面（`TileNode` / `S3MTilesetOptions` / `BuildTileFn` …） | 无 |
| `url.ts` | 目录拼接、绝对化、`+`/空格路径编码修补、S3M 1.x 子瓦寻址 | 无（纯函数） |
| `config.ts` | `.scp` 解析、数据集类别判别、经纬度范围、锚点定位 | 无（纯函数） |
| `TileSource` | 取字节 + Worker 池解析/离线几何组装（`#N` 组缓存 LRU 24、零拷贝传输） | `_workerClient`、`_buildTile` |
| `BlockAtlas` | `.texblock` 子请求、图集 LRU、整图替换等比/色差验证 | `_leafPending` |
| `TileBudget` | 三条软上限、淘汰候选、make-before-break 裁剪、纹理引用计数 | `_textureRefs`、`_tileTextureKeys` |
| `TileVisibility` | `update()` 可见性递归、SSE 优先级打分、fallback 深度推移 | 仅帧号（宿主持有） |
| `water.ts` | 数据集级 `*.water` XML 解析（刻意停在纯色，自定义效果由外部读 `waterEffect` + `userData.s3mWater` 接管） | 无（纯函数） |

边界约束与测试接缝：

- **对外可见缓存留在 `S3MTileset`**：`leafRequestCache` / `externalAtlasCache` / `atlasUpgraded` / `atlasUpgradeSkipped` 被单测直接读写，`BlockAtlas` 操作注入引用；`maxTriangles` / `maxMemory` setter 留在主类。
- **单测接缝不可绕开**：`degradations.test.ts` 会替换 `tileset._parseClassicTile` 注入假瓦片，`TileSource.load` 必须走宿主回注的 `classicParser`；API 表面快照（`tileset-api-surface.test.ts`、`viewer-api-surface.test.ts`）锁定了非 `_` 开头的原型与实例属性名。

---

## 2. 三条不变式

### ① 默认行为不变

**新增可选能力**一律默认关闭，显式传参才生效（默认值用 `Infinity` / `null` / 原写死值，保证不传参时代码路径一致）：

```ts
lodPixelRatioCap?: number;             // 默认 Infinity = 不截断
maxTriangles?: number;                 // 默认 Infinity = 不限制
maxTextureSize?: number;               // 默认 Infinity = 不缩放
anisotropyCap?: number;                // 默认 Infinity = 取 GPU 最大值
maxImageCache?: number;                // 默认 128
materialQuality?: 'pbr' | 'lambert';   // 默认 'pbr'
nearPlaneScale?: number;               // 默认 1
```

分界线是**旧行为本身算不算 bug**：
- **算 bug**（如 `perTilePlacement` 旧默认用单一切平面拟合墨卡托纬度缩放）→ 直接修默认值，并在变更说明里写清取值变化方向与旧值错误原因，**不要写「旧调用路径不受影响」**。
- **不算 bug**（可选策略 / 画质换性能取舍）→ 默认关闭，显式 opt-in。

### ② 先写测试，再写实现

顺序固定：**写失败测试 → 跑一遍确认失败 → 写实现 → 跑到全绿**。

### ③ 不碰 `dist/`，不手动发布

- `dist/` 由构建生成且在 `.gitignore` 中，不要提交、不要手改。
- npm 发布**只通过打 tag 触发 CI**，不要在本地执行 `npm login` / `npm publish`。
- `packages/s3m-maplibre/package.json` 的 `"s3m-three": "workspace:*"` 由 `prepublishOnly` 在 CI 发布时临时替换为 `^x.y.z`，**不要在仓库里手动改**。

---

## 3. 测试规范与验证命令

### 落点与覆盖要求

| 改动类型 | 测试文件 |
|---|---|
| 新增能力 / 开关 | `tests/unit/<主题>.test.ts` |
| 修 bug | 优先补进 `tests/unit/regressions.test.ts` |
| 纯数学（投影、矩阵、LOD、预算） | 独立单测文件，只测纯函数，不碰 WebGL |
| 真实瓦片 URL / 静态服务链路 | `tests/e2e/` |

新测试至少覆盖：
1. **默认不生效**（不传参时字段与行为同旧版一致）。
2. **边界归一**（`0` / 负数 / `Infinity` / `NaN` / 离屏 canvas / 缺失字段）。
3. **结构不变量**（如淘汰瓦片不在画面开洞、`flipY` 不镜像）。
4. **Shader 注入锚点断言**：断言 three 模板中确实存在被 `replace('#include <xxx>')` 的 chunk 名；且 `packages/s3m-three/src/render/*.ts` 中声明 `THREE.GLSL3` 的文件严禁出现 `gl_FragColor`（由 `glsl3-frag-output.test.ts` 守卫）。

### 命令与交付标准

```bash
NODE_OPTIONS= bun run typecheck                  # 三个 tsc：两包 + 根 tsconfig
NODE_OPTIONS= bun test ./tests/unit              # 全量单测（要求 0 fail）
NODE_OPTIONS= bun test ./tests/unit/xxx.test.ts  # 单文件快速迭代
NODE_OPTIONS= bun run bench:render:check         # 渲染热路径基准门禁
NODE_OPTIONS= bun run bench:analysis:check       # 空间分析基准门禁
```

**交付标准**：`typecheck` 通过 + `bun test ./tests/unit` 全绿（0 fail）。样例数据位于 `../s3m-spec/S3M_SDK/S3M_JS/data/`，本地缺失会 skip 样例断言，CI 通过 `S3M_REQUIRE_SAMPLES=1` 强制要求存在。

---

## 4. 本地开发与 Windows 环境坑

```bash
NODE_OPTIONS= bun run dev      # 首次整编 + 常驻 tsc -w + vite dev（日常开发唯一命令）
NODE_OPTIONS= bun run build    # 仅在需要更新入库的 demo/ 与 docs/ 产物时运行
NODE_OPTIONS= bun run serve    # 静态服务 http://localhost:8123/s3m-maplibre/...
```

- **`dev` 常驻时不要跑 `bun run build`**：`tsc -w` 已增量编译 `packages/*/src/*.ts`，刷新页面即生效；仅当准备提交 `demo/` `docs/`（GitHub Pages 消费入库产物，修改 `packages/*/docs/API.md` 后也需 `bun run build:docs` 同步 `docs/` 以通过 `docs-site.test.ts`）或用 `serve` 看静态产物时才需 `build`。
- Demo 常用调试参数：`?ortho=local|global`、`?vector=1&mvt=<url>`、`?nos3m=1`、`?basemap=openmaptiles|esri|esriStreet|esriImg|osm|none|tdt&tdtKey=<key>`、`?orthoDebug=1`、`?edges=line|offset|hull|gpu`。

### 本机环境坑（Windows）

- Shell 环境注入了 `NODE_OPTIONS=--use-system-ca`，会导致 `bun` / `pnpm` / `npx` **静默退出**；所有命令前必须清空：`NODE_OPTIONS=`（PowerShell：`$env:NODE_OPTIONS=''; ...`）。
- 沙箱命令结束会连带终止 Job Object 子进程；常驻 GUI 用 `explorer.exe '<绝对路径>'`，杀进程在 Git Bash 下避免 `taskkill //PID` 参数转义错误。
- 沙箱访问境外底图瓦片易超时，不要靠截图空白判代码错，优先读 DOM 诊断字段或写数学单测。

---

## 5. 部署与发版

### 5.1 GitHub Pages（`.github/workflows/deploy.yml`）

`push main`、`v*` tag 或手动触发。注意 Pages 消费仓库里已提交的 `demo/` 与 `docs/`（`demo/assets/` 在 `.gitignore` 中，只提交入口 HTML 等），改动文档或演示后需 `NODE_OPTIONS= bun run build && git add demo docs`。

### 5.2 npm 发布（`.github/workflows/publish.yml`）

**唯一入口是推 tag，由一条命令完成**：

```bash
node tools/release.mjs patch --push        # 或 minor / major（只动图层加 --only maplibre）
```

内部按顺序执行：`bun run build` → `bun run typecheck` → `bun test ./tests/unit` → 提交产物与版本号 → 打 `s3m-three@x.y.z` / `s3m-maplibre@x.y.z` tag → `git push` 主干与双 tag（任一步失败立即中止）。

注意：
- **双 tag 连推，不要等 npm registry 刷新**：npm 元数据缓存约 10 分钟才更新，期间 `npm view` 返回 404 属正常现象；发布结果只看 GitHub Actions `Publish to npm` 状态。
- CI 硬校验：tag 版本必须等于对应 `package.json` 的 `version`；`node tools/release.mjs --check` 校验双包 `x.y` 同步；单测与构建全绿后走 OIDC provenance 发布并自动生成 GitHub Release。
- `git push` 直接走系统全局 `http.proxy`（默认 `127.0.0.1:10809`）与系统自带 GCM，**严禁**手加不存在的 `-c credential.helper=!...PortableGit/...`。

### 5.3 版本规则：x / y 共享，z 独立

- 只改图层：`s3m-maplibre` patch +1；只改内核：`s3m-three` patch +1；两包都改：各自 patch +1。
- 世代升级（`minor` / `major`）：两包 `x.y` **必须同步一起升**（因 `0.x` 下 `^0.4.N` 锁 minor）。
- 严禁手改 `package.json` 版本号（会漏同步 `bun.lock` 导致 CI `--frozen-lockfile` 失败），统一使用 `node tools/release.mjs [--check | --dry-run | patch | minor]`。

---

## 6. 发版检查清单

- [ ] `typecheck` 通过，`bun test ./tests/unit` 全绿，基准检查无退化
- [ ] 三处文档同步（见第 7 节），若改了 `API.md` 已重跑 `build:docs`
- [ ] `node tools/release.mjs patch --push`（**没有明确用户指令不要执行 push / 发版**）
- [ ] GitHub Actions `Publish to npm` 绿灯

---

## 7. 文档同步（改公开行为必改三处）

| 位置 | 内容 |
|---|---|
| `README.md` | 能力表、安装子路径、快速开始、性能指标 |
| `packages/s3m-three/docs/API.md` | 内核选项表、setter 签名、底层 API、性能调优 |
| `packages/s3m-maplibre/docs/API.md` | 图层选项表、setter 签名、与内核分界及专题小节 |

源码 JSDoc 用中文写清**为什么**（解决什么现象、默认值语义、误用后果），不要复述类型签名。

---

## 8. 代码约定

- **注释解释决策，不复述代码**；涉及投影与坐标换算时必须注明单位（物理像素 / CSS 像素 / mercator `0..1` / 局部 ENU 米）。
- 不确定宿主内部行为时，直接读 `node_modules/maplibre-gl/dist/*.js` 源码验证（如 `nearZ = canvasHeight / 50`）。
- **渲染档位状态必须是图层级的**：`materialQuality` / `colorPipeline` / `srgbDecode` / `anisotropyCap` / `maxTextureSize` 沿 `S3MViewer → DatasetManager → S3MTileset → buildTileObjects → createTexture / createStyledMaterial` 透传，`undefined` 表示跟随模块级默认（兼容全局 setter）。新增状态严禁直接做成互相覆盖的模块级全局变量；`lightingPreset: 'supermap'` 必须走 `LightRig.applyColorPipeline → ctx.applyRenderProfile`。
- **调度闸门与队列三条铁律**：① 任何抑制/节流闸门（如 `CommitScheduler` 的 `frameCostMs > 16`）必须配防饿死兜底上限；② 任何占用 `_active` 并发槽位的异步取源必须带超时 `AbortController` 释放；③ 凡按 `needRefine === true` 入队/发起的请求，在条件翻转为 `false` 时必须当帧双向清理（踢出队列 + `abort` 在途请求）。
- **LOD 枚举单一真相源与宿主契约防御**：`rangeMode` 的 metric / threshold / 远端回收统一复用 `TileVisibility.ts` 中的 `computeLodMetric` / `computeLodThreshold` / `isLodTooFar`（用显式 `switch`，未知枚举一次性告警），禁止在 `S3MTileset` 与 `TileVisibility` 双写公式；访问宿主私有字段（如 MapLibre `_camera`）须集中在 `_getTransform()` 并在缺失关键字段时一次性告警。
- 提交信息格式：`feat(scope): 中文描述` / `fix(scope): …` / `chore: release …`。**没有明确指令不要 push。**

---

## 9. 常见坑速查

| 现象 | 原因与解法 |
|---|---|
| 相机贴近模型整片消失 | MapLibre `nearZ = canvasHeight / 50` 写死（zoom 16 约 13m），配 `nearPlaneScale` |
| 移动端比桌面慢数倍 | LOD 按物理像素高度算，3x DPR 细化层数与瓦片数翻倍，配 `lodPixelRatioCap: 2` |
| 贴近看仍粗模 / 画面开洞 | 触达 `hardCap = maxTiles × 1.5` 强淘汰了在显瓦片，调大 `maxTiles` 或配 `maxTriangles` |
| `replace('#include <…>')` 静默失效 | three 升级改了 shader chunk 名，单测须断言 chunk 存在 |
| 正交模式下底图与模型错位 | 仅 S3M 层正交而底图仍透视；全局对齐需 `enableMapLibreOrtho`（beta） |
| `bun` / `pnpm` 无输出直接失败 | Windows 注入了 `NODE_OPTIONS`，加 `NODE_OPTIONS=` 前缀 |
| 矢量底图线/面盖在三维模型上 | `map.getStyle().layers` **不含** custom 层导致 `beforeId` 为空、2D 层排到 3D 层后且深度测试关闭；找层顺序必须用 `map.getLayersOrder()` |
| 改了 `src/` 以为要跑 `bun run build` | `dev` 的 `tsc -w` 已编译，刷新即可；`build` 仅用于更新入库的 `demo/` `docs/` |
| `git push` 超时或弹凭据框 | 检查全局 `http.proxy`（`127.0.0.1:10809`），勿加不存在的 `PortableGit` credential helper |
| CI 报标签不一致或 `x/y` 不同步 | 用 `node tools/release.mjs --check` / `--align` 修复并同步 `bun.lock` |
