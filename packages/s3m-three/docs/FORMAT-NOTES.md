# S3M 格式逆向档案

这份文档记录的是：**哪些字段是确定知道的、凭什么确定、上游一变怎么第一时间发现。**

S3M 没有一份能直接照着实现的完整公开规范。`Specification/S3MB/S3MBBinary.md` 覆盖了 v1/v2 的骨架，但 v3 起（MeshOpt、Draco、S3MBLOCK、CRN、高斯泼溅）大量布局只能从真实瓦片逐字节标定，再拿官方 SDK 的混淆产物交叉对账。这类知识原本散落在七个解析器的头部注释里，改一次代码就得翻七个文件——集中在这里，是为了让下一个人（或者半年后的自己）能在半小时内接手。

**最后核对**：0.4.68 / 2026-12-26（已补全 S3M 全格式分支并通过实机 WebGL2 验证）。读到与代码不一致时，以代码为准并回来改这份文档。

---

## 一、置信度分级

每个结论都标了级别。**没有标记的一律视为 A 级**。

| 级别 | 含义 | 变了会怎样 |
|:---|:---|:---|
| **A** | 官方源码 + 规范文档 + 实测三方一致 | 基本不会变；变了说明大版本换代 |
| **B** | 实测标定 + 内部不变量闭合（长度链严丝合缝、OBB 与包围球同心、`bytesRead === bytesTotal`） | 有测试兜着，改坏必红 |
| **C** | 实测标定，但样本少（1~2 块），且没有独立的内部闭合可验 | **最危险**，换个数据集就可能不成立 |
| **D** | 字段位置已知、语义未知（能跳过，不能用） | 不影响加载，但对应能力做不出来 |

C 级的处置原则：**只在新样本进来时提高级别，不靠推理提高**。D 级的处置原则：**保留原始字节，不猜语义**。

---

## 二、先判断是哪一种数据

同一个 URL 样式底下可能是三种完全不同的容器。**看两处就够**：`…/rest/realspace/datas.json` 列出的数据源名，和 `…/datas/<数据源>/config` 返回的是 JSON 还是 XML。

| 形态 | config | 瓦片 | 解析器 |
|:---|:---|:---|:---|
| S3M 瓦片缓存（主流） | JSON（`rootTiles` / `position.point3D` / `geoBounds`） | `.s3mb` v2 / v3 / v3.01，或 `.s3mblock` | `S3MBParser` / `S3MBlockParser` |
| SuperMapCache / S3M 1.x | **XML**（`<SuperMapCache>`，`sml:FileType = OSGBFile`） | `.s3m`（整棵 LOD 树同一种容器） | `S3M1Parser` |
| 高斯泼溅 | JSON，`dataType = "3DGaussianSplatting"` | `.s3mb` v3.01 + MeshOpt，**无索引包** | `S3MBParser` + `MeshOpt` |

还有第四种撞法（issue #7）：**容器形态识别对了（XML），但内容不是模型**。混合服务（模型 + 地形 + 影像共存，iServer / supermapol 上很常见）里地形/影像数据集的 config 也是 SuperMapCache XML，只是按 `Level0Width/Level0Height + Levels` 的金字塔寻址、**没有瓦片清单**。实测判别字段（3D-OlympicGreen_Plan，2026-10-30）：

| 数据集 | config 根节点 | 判别字段 |
|:---|:---|:---|
| `beijingdem`（地形） | `<SuperMapCache>` | `sml:FileExtentName = Terrainz` |
| `beijingimg`（影像） | `<SuperMapCache_Unicode>` | `sml:Type = Image`（它的 FileExtentName 是 `jpg_png` 这种扩展名样式，**不可靠**） |
| `Building` 等（模型） | `<SuperMapCache>` | `sml:FileType = OSGBFile / OSGBCacheFile`，无 FileExtentName / Type |

`classifyDatasetKind(config)` 按上表识别，认出地形/影像时 `S3MTileset.init` 会在解析锚点之前明确报错（错误带 `datasetKind` 属性），不再落到误导性的「配置中缺少 root tile」。

### 2.1 `.scp` 的 `crs` 与 `position.unit`（实测，A 级）

规范 `Specification/scp.json.md:22,59` 定义了 `crs`（`epsg:xxxx` 或 `wkt:...`，可表述任意 GB/T 30170 坐标参照系）与 `position.unit`（`Degree` / `Meter`）。**两件事要分开**：`crs` 说明数据的大地基准归属，`unit` 才决定 `position` / `geoBounds` 的数值怎么解释。官方 `Examples/example_scp.md:43` 就是 `crs:epsg:4490` 但 `position` 仍是度。

实测三份官方样例（2026-11-10）：

| 样例 | crs | unit | position | 含义 |
|:---|:---|:---|:---|:---|
| `S3M_JS/data/CBD/cbd.scp` | `epsg:0` | `Degree` | 116.458, 39.912, 0 | 经纬度；`epsg:0` 只是生产端没填的占位值 |
| `S3M_JS/data/comModel/comModel.scp` | `epsg:4326` | `Degree` | **119, 41**（占位） | 与 `geoBounds` 中心差 4~5°，靠 `resolveAnchor` 的 0.5° 一致性检查兜住 |
| `Latest/…/gaussianSplatting/sculpture.scp` | `epsg:0` | **`Meter`** | -2.496, 5.575, 678.92 | **纯局部平面工程坐标**，无经纬度；`extensions.crs` 写着 `Planar Coordinate System---m / Units=METER` |

官方 JS SDK 也不读 `crs`，只在**平面场景**按 `positionUnits === "Meter"` 或经纬度超 ±180 决定要不要再投影一次（`S3MTilesLayer.js:410-425`）；3D 场景无条件 `fromDegrees`，喂第三份数据同样会错。也就是说**投影由生产端负责，运行时不做 EPSG 反算**。

本库原先完全不读这两个字段，第三份数据会被静默当成经纬度摆到几内亚湾并抬高 678 米 —— 不报错、模型形状还完全正常。现在 `readSpatialReference()` 暴露它们、非地理数据 `init()` 时告警，并用 opt-in 的 `anchorOverride` 让 App 指定该摆在哪（连 `geoBounds` 一起搬，否则 `getBounds()` / `fitBounds()` 仍会把镜头带过去）。见两份 API 文档的「坐标系与锚点覆盖」。

**S3M 1.x 必须靠魔数分流，不能靠配置。** 头 4 字节 `73 33 6D 00`（`"s3m\0"`）紧接 `78 da` 的 zlib。不分流的话，头 4 字节会被 float32 读成 1e-38 的「版本号」，再把 zlib 头当长度，报出来的是 `RangeError: Invalid typed array length` —— 一个彻底误导人的错。

---

## 三、S3MB v2 / v3 / v3.01

实现依据：`SuperMap/s3m-spec` 的 `S3M_SDK/S3M_JS/S3M_module/S3MParser/S3ModelParser.js`（Apache-2.0）+ `Specification/S3MB/S3MBBinary.md`。 —— **A 级**

与官方实现的三处已知分歧：

1. **官方 v3 非压缩分支把整个 ArrayBuffer（含文件头）当数据流** —— 官方 bug，这里按偏移读。
2. **`position` 的键名在 v3.01 换过**：老数据是 `position.x/y/z` + `units`，v3.01 是 `position.point3D` + `unit`。两个键名都得认，否则**投影单位是米的数据会被当成度**，模型甩到几千公里外。（B 级，实测）
3. **`geoBounds` 与 `position` 偶尔不一致**（生产时的占位值）。`_resolveAnchor` 的处置：偏移超过 0.5° 时改用 `geoBounds` 中心并告警。但反向不成立 —— 全 0 的退化 `geoBounds` 不能反过来否定一个正常的 `position`，那等于把模型甩到 (0,0)。（C 级）

### 3.1 骨架条目边界（B 级，重要）

v3.01 的多骨架瓦片里，**每块骨架自带的 `skeletonStreamSize` 是权威边界**；OBB 一律按「条目末尾 96 字节」定位，读完对齐到条目末尾。

**不要用「读出来像不像包围盒」做启发式。** 实测踩过的坑：子瓦第 3 块骨架在几何段与末尾 OBB 之间比别块多 4 字节填充，按启发式读出来的框是 `center(0,0,0) + extent 2.0/4.0` —— 有限、量级正常，于是放行，整条流从此偏 4 字节，下一块的 `skeletonStreamSize` 读成 1072419456、名字长度读成 13360，最后抛「未知骨架标记 0」。整套高斯数据加载失败，而报错位置离真正的错位点差了几万字节。

`readV3BoundingBox` 的启发式现在只挡「非有限 / 超地球量级」的垃圾值，边界判定交给长度链。测试用「OBB 中心 == pageLOD 里 geode 的包围球中心」来证明是**读对位置**而不是蒙对了一个有限值。

---

## 四、S3M 1.x（SuperMapCache，`.s3m`）

四块真实瓦片（root / L16 / L17 / L18）交叉标定，长度链在链尾精确闭合。 —— **B 级**

```
byte[4] 's3m\0' + zlib
  解压后：
  uint32 xmlSize; byte[] XML; <补齐 4 字节>
  uint32 geoSize;  几何流
  uint32 4;        uint32 0        // 固定小段，实测恒 0
  uint32 texSize;  纹理流

几何流：uint32 meshCount，然后每块网格
  uint32 geoName; uint32 7; uint32 772; uint32 V; uint32 0
  V × 16B   顶点 (x, y, z, w)，实测 w ≡ z
  uint32[6] 数组头 [0, 0, 0, kind=1, count=V, flag=2]
  V × 8B    UV (u, v)
  uint32[3] 索引头 [1, indexCount, 0x00040100]
  indexCount × uint16                 // 恒为 3 的倍数，最大 V-1
  u32 1, u32 materialId               // 与 XML 材质号一致
```

三条互相印证的不变量：`indexCount` 恒被 3 整除、最大索引恰为 `V-1`、逐 LOD 几何都落在 XML 的包围球内。

三个必须记住的坑：

1. **没有法线数组**（全段扫 `|v|≈1` 最长游程只有 4~10 个）→ 必须 `computeVertexNormals()`。
2. **头里的 `format=14` 不是 `S3MPixelFormat`**（那个枚举里 14 = BGRA = 4 B/px）。照搬就把 0.5 B/px 的 DXT1 当 4 字节读 → 满屏彩噪。按 `size / (w·h)` 反推。
3. **UV 的 `v=0` 对应文件首行**，与 DXT 解码内部那次 GL 方向的 Y 翻转方向相反 → 不抵消就正好采到图集空的那半张（区域均值亮度 5.6 vs 76.1），模型一片黑块。所以置 `flipY`。

另外两件事：

- **XML 里 `RangeDataList` 写的 `.osgb` 不参与寻址**。那只是切片时的原始文件名，服务实际发布的是**同名换 `.s3m` 后缀**，路径 `datas/<数据源>/data/path/<瓦片目录>/<名>.s3m`（L16/L17/L18 实测全部 200，`?sceneName=` 不参与）。所以整棵树是同一种容器，不需要 OSG Binary 解码器。
- **XML 后面那几个 `0x30` 是对齐填充**（2~3 个，取决于 XML 长度），不是固定标记。早期文档把它当成了 `byte[3] "000"`。

---

## 五、S3MBLOCK / texblock（纹理分包）

从 `3D-CBD/Xiaopin@CBD` 与 `3D-OlympicGreen-2`（Road / Building）逐字节标定，并与官方 `@supermapgis/s3m-content-loader` 的 `S3MBlockBufferLoader` 交叉验证。 —— **B 级**

### 5.1 容器结构

一个 `.s3mblock` 文件不是“单块瓦片”，而是**一整棵 LOD 子树的打包**（例如 `1_00.s3mblock` 依次包含 `1_00`、`1_0000`、`1_000000` 三层 LOD 组）。

```
float32 blockVersion              // 2.1 或 3.0
uint32  groupCount                // RO 组数（LOD 档位数，实测 1 ~ 5 组）
  每组重复（按 LOD 从粗到细排列）：
    String  name                  // 组名，如 "1_00"、"1_0000"、"1_000000"
    if blockVersion <= 3.0:
      uint32 pageLodCount         // 外层 pageLOD 条数（注意：叶子瓦片恒为 0，见下文）
      for 0..pageLodCount:
        float32 rangeValue        // 切换阈值（RangeMode=1 时为屏幕像素直径）
        uint16  rangeMode         // 1 = Pixel_Size_OnScreen, 0 = Distance_From_EyePoint
        float64 sphere.center.xyz // 包围球中心（ENU 米）
        float64 sphere.radius     // 包围球半径（米）
        String  childTile         // 下一级瓦片名，如 "1_0000.s3mblock"
    float32 version               // 内层瓦片数据版本（如 2.1 或 3.0）
    if version >= 3:
      uint32 compressedType       // 压缩方式（0 = 默认 zlib）
    uint32 unzipSize              // 解压后字节数
    uint32 zipSize                // 压缩块字节数
    byte   zipData[zipSize]       // zlib 压缩的瓦片体（含段目录：GroupNode / 骨架 / 图集 / 材质 / 单体化）
```

### 5.2 关键语义与常见坑

- **叶子瓦片（Leaf）外层 `pageLodCount` 恒为 0，绝对不能冲掉内层 `groupNode`**：
  - S3MBLOCK 的外层 pageLOD 仅记录具有下级子代的瓦片调度门限与下级文件名。到了子树末端的叶子瓦片（没有后续子代），外层记录的 `pageLodCount` 恒为 `0`；
  - 真正包含几何摆放的权威数据在**解压后的内层 GroupNode 段**里：内层始终带有一组完整的 `PageLOD`，其中挂着该瓦片的核心 `geodes`（每个 geode 携带 4×4 的 `matrix` 空间局部变换矩阵，以及包围球与 OBB）；
  - **历史血泪 Bug**：若用外层 `pageLods.map(...)` 覆盖内层，当叶子瓦片外层为 0 条时，`mergedLods` 会直接变成空数组 `[]`，彻底丢弃内层的 `geodes`。渲染器取不到 geode 矩阵回退为单位矩阵，在存在场景大偏移的数据集（如 `Road@OlympicGreen` 矩阵平移为 `[-130, -1354, -0.15]` 米）中，表现为**瓦片细化瞬间闪烁并瞬移数公里**；且由于网格坐标偏离几公里，被 Three.js 视锥裁剪直接剔除，表现为**道路加载着加载着整片消失**；
  - **正确处理方式**：当外层 `pageLods.length === 0` 时，直接回退并完整保留内层 `groupNode.pageLods`；若内层层数多于外层，亦将超出的内层条目追加保留；
  - **官方 loader 对账**：官方 `@supermapgis/s3m-content-loader` 在解压完直接使用内层的 `groupNode = ShellEntitiesLoader.load(...)`，外层 pageLOD 仅用来跳过字节流，官方从不把内层清空。
- **纹理不跟瓦片走（图集机制）**：
  - 材质通过图集 id（如 `-667946976.texblock`）引用，几何顶点的 UV 绑定到图集的子区域 → 解析时要把 UV 重映射进图集空间，多图集走货架式装箱（`AtlasPack`）。
- **根块与子瓦的图集分离**：
  - 根块（`6.s3mblock`）的图集是内嵌的（`isSaveData=1`）；但子瓦（`6_00` / `6_01`）的图集段只有元信息：`data = null` + `requestNames`，像素在同目录的 `.texblock` 里。必须补齐外部图集，否则子瓦整块无贴图变成纯白。
- **只认 `requestNames`，禁止用 `childTexNames` 替换像素**：
  - `childTexNames` 是下一级 LOD 的图集指针，它有自己的 `subTexInfos`。同一个精灵在父级与子级的命名（如 `1460_3` vs `1460_2`）和排布不同，拿父级的 rect 去套子级像素必然错位。官方从不拿它换像素。
- **Leaf 多精灵组合画布**：
  - leaf 多精灵的图集没有整图像素，只有 `subTexInfos` 里每块一个 rect，按 `subName` 把精灵贴回各 rect 组合成整张自上而下 RGBA 画布（`composeLeafAtlas`）。精灵自带「左 2/3 base + 右 1/3 内联 mip 金字塔」，与 `StyleMaterial` 的 `s3mAtlasLod` 2/3 采样公式配套，rect 一个像素都不用改。

---

## 六、MeshOpt 分支（v3.01 几何压缩）

规范里的 `CompressedDataPackage` 描述**已经落后于 v3.01 的实际数据**，布局从真实瓦片逐字节标定。 —— **B 级**

与官方 `S3M_JS` SDK 的两处分歧：

1. **官方 `parseMeshOptSkeleton` 在描述字符串后多推进 4 字节**，导致后续索引包全部错位（实测 v3.01 数据必然崩在 `parseMeshOpIndexPackage`）。按数据实际布局读。
2. **官方把「源字节长度」当 meshopt 的 filter 参数传进去**，等于不滤波。这里 normals 走八面体解码，UV / 位置按各自量化常量还原。

量化公式（用 OBB 反推验证过，误差 0）：

```
position = minVerticesValue + uint16 * vertCompressConstant
texcoord = minTexCoordValue[i] + uint16 * texCoordCompressConstant[i]
normal   = octDecode(int16 / 32767)
```

**顶点语义是位标记，不是枚举序号。** 自定义流（`CUSTOM0` / `CUSTOM1` / `GS_SCALE` / `GS_ROTATION`）原样保留解码结果，语义由数据自带的 `vertexAttributeDescript`（名字 → 槽位）给出。

---

## 七、Draco 分支（v3.01 点云压缩）

**规范里的 Draco 分支描述和实际数据对不上**，字段顺序是从真实瓦片逐字节标定（两个瓦片、5 个骨架完全一致，并用 `payloadSize` / `dracoSize` / `"DRACO"` magic / `skeletonStreamSize` 四重自校验）。 —— **C 级：样本只有两块瓦片。**

官方 `parseDracoSkeleton` 解析不了同一个服务：多了 `materialCount`，且 `version === 3` 的判定对 v3.01 不成立。

```
u32  payloadSize          // 覆盖 [本字段之后 .. 条目末尾 OBB 之前]
u32  unknown = 32         // 实测恒 32，语义未知（D 级）
i32  posUniqueId          // POSITION；-1 = 无
i32  normalUniqueId
i32  colorUniqueId
i32  secondColorUniqueId
u32  texCoordCount                    // 自定义属性个数，实测 3
i32  texCoordUniqueIds[texCoordCount]
u32  vertexAttrCount                  // 实测恒 0
u32  dracoSize
byte draco[dracoSize]                 // 标准 draco 比特流，前 5 字节 "DRACO"
pad4
String descript           // {"PointCloudClassCode":2,"PointCloudIntensity":1,"VertexWeight":0}
pad4
f64  obb[12]              // 由 parseSkeletonEntries 按条目末尾统一读
```

`descript` 的 value 是**自定义属性在 `texCoordUniqueIds` 里的下标**，不是分量数：`VertexWeight → uid2`(float 高度)、`PointCloudIntensity → uid3`、`PointCloudClassCode → uid4`。**uid1 没被 descript 引用**（实测是 0~29 的 uint32，用途不明，D 级）。

回归测试：`tests/unit/draco.test.ts`，fixture 是 `pointcloud.s3mb`（单骨架 6149 点）和 `pointcloud-multi.s3mb`（4 骨架 —— 多骨架才是藏 bug 的地方）。断言 `bytesRead === bytesTotal`、属性清单、自定义映射。**改字段顺序这几条必红。**

---

## 八、纹理

### 8.1 「是不是 CRN」只能看 `compressType`

纹理头里两个字段特别容易搞混 —— **A 级，实测三组组合**：

| 版本 | `compressType` | `pixelFormat` | 实际 |
|:---|:---|:---|:---|
| v3.00 | 26 | 13（ABGR，无意义） | CRN，数据以 `Hx` 开头 |
| v3.00 | 14 | 21 | DXT5 裸块 |
| v3.01 | 50000 | 32856（GL_RGBA8，也不是 DXT） | CRN，数据以 `Hx` 开头 |

- v3.00 的 `compressType` **直接借用了 PixelFormat 的数值**（26/27 = CRN）。
- v3.01 改成了 GL 压缩枚举：33776 DXT1、33779 DXT5、38000 WEBP、38001 CRN、38002 KTX2，外加自定义的 50000（CRN_DXT5）。

**按 `pixelFormat` 26/27 判断 CRN 的话，真实服务里的 CRN 纹理会被当成未知格式整包丢掉，模型变成无贴图灰模。** 这个坑踩过一次。

### 8.2 CRN

`pixelFormat` 26/27 是 crunch 的熵编码容器，不是裸 DXT 块。必须先转码回 DXT 才能上传 —— 用内联的 `crunch_decoder` wasm，只取第 0 层（其余交给 three 生成），然后交回现有 DXT 链路。

iServer 在「纹理压缩 = CRN_DXT5」时会把整包纹理都压成这个格式，**不是边角情况**。实测跑过：`3D-BianDianZhan3`（512², v3.00）、`3D-BIMTreeModel` / `3D-local3DCache-SubwayStationCombined`（32²/64², v3.01）、`3D-scyx`（1024²）。

### 8.3 DXT 与 flipY

DXT 块走 `CompressedTexture` 直传，GPU 硬件解压（需要 `WEBGL_compressed_texture_s3tc` 与 `s3tc_srgb` **两个**扩展；缺 srgb 变体会让 SRGBColorSpace 的贴图发白）。移动端大多没有 s3tc，回退 Worker 解成 RGBA。

压缩纹理不能 `generateMipmaps`，得用数据自带的 mip 或用 2/3 采样公式。S3M 1.x 的 UV 需要注意 8.3 之外的那次 Y 翻转（见第四节）。

### 8.4 KTX2 / ETC / PVRTC / ASTC 与扩展原始格式（已实现）

- **ETC1 / ETC2（RGB8 / RGBA8 EAC / Punchthrough）**与 **PVRTC 4bpp / 2bpp**：纯 TS 软解实现位于 `core/ETCTextureDecode.ts` 与 `core/PVRTCTextureDecode.ts`，不依赖硬件扩展。
- **ASTC**：`S3MViewer` 挂载时检测 `WEBGL_compressed_texture_astc` 扩展，支持时走 `CompressedTexture` 硬件直传；缺失扩展时调用 `setASTCDecoder` 钩子软解。
- **KTX2**：`core/KTX2Decode.ts` 实现完整 KTX2 头部 / DFD / Level Index 解析，支持 None / ZLIB / ZSTD（经 `setZstdDecompressor`）超压缩，以及 Raw RGBA/RGB、BC1–BC3、ETC2 载荷直接解码；内嵌 BasisU（ETC1S / UASTC）可通过 `setKTX2TranscoderLoader` 接入外部转码器。
- **扩展原始像素格式**：`TextureDecode.ts` 补齐 `LUMINANCE_8/16`、`ALPHA`、`ALPHA_4_LUMINANCE_4`、`LUMINANCE_ALPHA`、`RGB_565/BGR565`、`PF_RGB8/RGBA8/RGB32F/RGBA32F` 的完整 RGBA8 归一输出。

---

## 九、3DGS 泼溅参数（已标定，A 级）

**曾经是本文档最大的未解项，现在解了。** 结论不是靠统计猜的，是从官方 worker
`SuperMap3D/Workers/GaussianSplating.js`（3.9 KB）里逐字读出来的：

```js
function j(t){                                     // scale
  a[n*3+0] = Math.exp(t[n*4+0]/16 - 10)
  a[n*3+1] = Math.exp(t[n*4+1]/16 - 10)
  a[n*3+2] = Math.exp(t[n*4+2]/16 - 10)
}
function D(t){                                     // rotation
  c = t[n]/127.5 - 1; f = t[n+1]/127.5 - 1; x = t[n+2]/127.5 - 1
  s = Math.sqrt(Math.max(0, 1 - (c*c + f*f + x*x)))
  a[n] = s; a[n+1] = c; a[n+2] = f; a[n+3] = x      // (w, x, y, z)
}
```

| 流 | 编码 | 语义 |
|:---|:---|:---|
| `gsScale` (4 B) | 3 个 u8 | `exp(byte/16 - 10)` 米。值域 [4.5e-5, 380] 米 |
| `gsRotation` (4 B) | 3 个 u8 | `(b/127.5 - 1)` 得 x/y/z；w 由单位化补出 |
| 两条流的第 4 字节 | —— | **填充，官方完全不用** |

**为什么当初看它像乱码**：第 4 字节确实不参与解码，于是同一瓦片里它一会儿是 0、
一会儿是 207（填充残留）。把它当 32 位整数或第 4 个分量去套，怎么都对不上。
只取前 3 字节、w 由单位化补出，立刻就是干净的四元数。

两条判定分支，靠数据自己区分：

| 条件 | 分支 | 公式 |
|:---|:---|:---|
| `isSPZCompress && version === 1.1` | smallest-three | 10-10-10-2 打包，最大维由单位化补 |
| 其余（**当前线上数据都是这条**） | `D()` | 3 个 u8 直接归一化 |

**判据是四元数模长残差**：`D()` 分支下 `|q|²` 等于 1 到 float32 精度（实测 2.2e-16，
个别 8e-3 是 u8 量化本身的误差）；把同一份数据按 smallest-three 解，残差会到 1e-1 量级。
实现里两条都写了（`decodeRotation` / `decodeRotationSmallestThree`），测试用残差钉住选择。

落点：`core/GaussianSplat.ts`（解码 + 协方差）、`render/SplatMaterial.ts`（实例化四边形）、
`GeometryBuilder` 里「有 gsScale/gsRotation 就画泼溅，否则退回 Points」的分流。

> **降级只在数据不自洽时才报**：声明是 3DGS、骨架里却没有这两条流。参数完整的数据
> 走正常泼溅路径，不再产生 `gaussian-splatting-points`。机制本身（`stats.degradations`
> / `unsupported`）保留，见 `API.md#降级上报degradations`。

### 9.1 Draco 容器：泼溅流是 f32 真实值，不是 u8 量化

上面那套 u8 log 量化是 **MeshOpt** 骨架的格式（寿宁阁）。官方行标样例
`Latest(S3M 3.0&行标)/sampledata/gaussianSplatting/sculpture.scp` 走 **Draco**
（`s3m:VertexCompressionType=DRACO`、`s3m:FileType=PointCloudFile`，
`extensions.gaussianSplatInfo.totalGaussians = 53195`），
`customVertexAttribute = {"GS_Rotation":1,"GS_Scale":0}` 指向两条 Draco 自定义属性：

| 属性 | 分量 | 类型 | 实测首点 |
|:---|:---|:---|:---|
| `GS_Scale` | 3 | float32 | (0.008855, 0.002361, 0.000200) 米 |
| `GS_Rotation` | 4 | float32 | `(w,x,y,z)` = (0.986080, -0.051973, 0.109283, -0.114035) |

两条都是**解码器已经还原好的真实值**，没有任何量化。`Draco.ts` 把它们归一成
`gsScale` / `gsRotation`（`dtype='f32'`，stride 12 / 16），四元数从官方的
`(w,x,y,z)` 重排成 three 的 `(x,y,z,w)`；`GeometryBuilder` 按 `dtype` 选
`decodeScaleF32` / `decodeRotationF32` 直读，**不反量化回 u8**（那会二次损失精度）。

顺序判据：官方 `decodeRotation` 的 w 恒由 `sqrt(1-x²-y²-z²)` 补出，即 w ≥ 0。
Draco 首点首分量 0.986、末分量 -0.114 —— 只有 `(w,x,y,z)` 才符合这个规范。

**旧实现为什么画成点云**：`Draco.ts` 的自定义属性分支只挑 `PointCloudClassCode`，
注释写着「其余渲染层用不上」，把这两条流丢了 → 解析结果只剩 position/color →
`S3MBParser` 找不到 `gsScale`/`gsRotation`，打上 `gaussian-splatting-points` →
53195 个高斯被画成一堆点。修复与回归见 `tests/unit/draco-splat.test.ts`
（含 `buildTileObjects` 断言 `Points = 0`、`instanceCount = 53195`）。

> 注意：`PointCloudFile` / DRACO 与「是不是 3DGS」无关，判据始终是
> `extensions.GaussianSplatting.isGaussianSplatting` 和那两条流在不在。

---

## 九之二、仍未标定的字段（D 级）

**保留原始字节，不猜语义。**

| 字段 | 现状 | 影响 |
|:---|:---|:---|
| Draco `uid1` | 实测 0~29 的 uint32，未被 `descript` 引用 | 未知，跳过不影响解码 |
| Draco `unknown = 32` | 实测恒 32 | 未知，跳过不影响解码 |

---

## 十、复验手册

### 10.1 上游一变，按这个顺序查

```bash
# 1. 单元测试：真实瓦片 fixture，不需要网络，最快
NODE_OPTIONS= bun test ./tests/unit/parser.test.ts ./tests/unit/draco.test.ts \
  ./tests/unit/gaussian-splatting.test.ts ./tests/unit/s3mblock.test.ts

# 2. 60 个真实瓦片的 MeshOpt 结构校验（需要网络，走 SuperMap Online 公有服务）
node tools/meshopt-check.mjs --preset shenyin

# 3. 官方解析器当 oracle 对账（同一份样例，逐段比较）
node tools/official-oracle.mjs

# 4. 逐字段追踪单个瓦片，定位第一个对不上的偏移
node tools/trace-one.mjs <tile.s3mb>
```

### 10.2 七条关键不变量

解析坏了，先看这几条哪条不成立——它们把「读错位」和「数据本身有问题」区分开：

1. **`bytesRead === bytesTotal`** —— 整块流不多不少吃完。字段顺序读错，这里第一个炸。
2. **索引数量恒被 3 整除，最大索引 = `V-1`** —— 几何段边界读对了吗。
3. **每块骨架的 OBB 中心 == `pageLOD` 里 geode 的包围球中心** —— 证明读对了位置，而不是蒙对了一个有限值。
4. **分块边界链**：`skeletonStreamSize` 逐块累加严丝合缝落到条目末尾（实测 `1660+4+25396=27060`、`27060+4+32204=59268`、`59268+4+76252=135524`）。
5. **量化还原后的顶点包围盒 == OBB extent**（`meshopt-check.mjs` 逐项校验）。
6. **S3M 1.x 的三段长度链落到解压末尾**，`0x30` 填充数 = `(4 - xmlSize % 4) % 4`。
7. **纹理尺寸 == 头里的 `w × h`**，且 `size / (w·h)` 推出的字节数 = 格式的 B/px。

### 10.3 加新格式的规矩

1. **先拿真实瓦片**，至少要两个（一个根、一个细化子瓦）。只有一个样本的结论是 C 级，不要往文档里写成 B。
2. **找内部不变量**。长度链闭合、几何与包围球一致、属性个数与 descript 对得上 —— 有闭合才算标定完成，否则只是「能跑」。
3. **和官方混淆产物对账**（`official-oracle.mjs`）。官方错的地方也记下来，那是下次快速识别的指纹。
4. **先写测试再写实现**（见 `AGENTS.md`）。测试要断言不变量，不要复述实现。
5. **不确定的字段进第九节**，标注 D 级，保留原始字节。

---

## 十一、样本清单

仓库内的 fixture（离线，单测用）：

| 路径 | 大小 | 覆盖 | 对应的坑 |
|:---|:---|:---|:---|
| `tests/fixtures/draco/pointcloud.s3mb` | — | 单骨架 6149 点 | Draco 容器字段顺序 |
| `tests/fixtures/draco/pointcloud-multi.s3mb` | 96K（两块合计） | 4 骨架 | 多骨架边界、自定义映射 |
| `tests/fixtures/gaussian-splatting/Tile_0019…` | 184K（两块合计） | 3DGS 根瓦片（单骨架 1888 点） | `rangeMode=2`、`childTile` 路径 |
| `tests/fixtures/gaussian-splatting/Tile_0020…` | ↑ | 3DGS 子瓦（4 骨架 9448 点） | **+4 字节填充错位**、无索引包按 Points 出图 |
| `tests/fixtures/s3mblock/` | 936K | S3MBLOCK + 内嵌图集 | 图集 UV 重映射 |
| `tests/fixtures/osgb/` | 68K | S3M 1.x (`.s3m`) | 无后法线、`format=14`、UV flipY |

外部样例（需要网络，CI 里 `S3M_REQUIRE_SAMPLES=1` 强制执行，不设就 skip —— 静默 skip 比失败更危险）：

- `../s3m-spec/S3M_SDK/S3M_JS/data/` —— 官方 9 个样例（v1 / v2 / v3）
- SuperMap Online 公有服务 `3D-ShouNingGe`（3DGS）、`3D-CBD/Xiaopin@CBD`（S3MBLOCK）、`3D-scyx` / `3D-BianDianZhan3`（CRN）

---

## 十二、和官方 SDK 的分歧清单

按「官方错、我们对」记录。下次遇到新数据先查这张表，很可能又是同一类问题。

| 位置 | 官方实现 | 实际数据 | 后果 |
|:---|:---|:---|:---|
| `parseMeshOptSkeleton` | 描述字符串后多推进 4 字节 | 不推进 | 后续索引包全错位 |
| MeshOpt filter 参数 | 传源字节长度 | 应按各自量化常量 | 等于不滤波，精度丢失 |
| `parseDracoSkeleton` | 多读 `materialCount`；`version === 3` 判定 | 无此字段；v3.01 不满足 | 官方解析不了自己的 v3.01 点云服务 |
| v3 非压缩分支 | 整个 ArrayBuffer 当数据流 | 要从文件头之后开始 | 官方 bug |
| S3M 1.x 几何头 `format` | 当 `S3MPixelFormat` 用 | 是另外一套编码 | 把 DXT1 当 BGRA 读，满屏彩噪 |
| `PageLod.calcPixFromCam` | —— | **这条是官方对的，我们照抄** | 见下 |

> `calcPixFromCam` 的公式里有两个容易漏的细节：视场角是**写死的 45°**（`tan(22.5°)`），不取渲染器实际 fov；末尾那个 `*2`（用直径量屏幕尺寸）不能少。少这个 `*2` 会让 metric 只有官方的一半，`needRefine` 门槛永远差一级——表现是「贴着看也一直在渲染最粗的根图集，一张整楼雪碧被 uv 平铺几十遍」。实测瓦片 `6_01`：radius 293.4、rangeValue 586.8、distance ≈ 824 m、H = 854 → 官方算 734 > 586.8 该细化，旧公式只有 326。

---

## 十三、全格式分支补全记录（2026-12）

本轮基于官方 `SuperMap/s3m-spec` 规范源码（`S3ModelParser.js` / `S3MBBinary.md` / `Material.md` / `Skeleton.md` / `Texture.md` / `S3MTilesVS.js` / `S3MB.md`）与真实 GPU WebGL2 验证，补齐其余全部格式分支：

1. **S3MB v2 量化压缩（`VertexTag = 2, version < 3`）**：`S3MBParser.ts` 实现 `parseCompressVertex` / `parseCompressNormal`（int16 八面体反量化）/ `parseCompressTexCoord`（含 `bNeedTexCoordZ` 3 分量与 `TEXCOORD_IS_W` 标志位）。
2. **非三角形图元与管线双矩阵实例化（`instanceMode = 29`）**：`TileGeometry.ts` 新增 `triangulatePrimitive`（支持 `5=TRIANGLE_STRIP`、`6=TRIANGLE_FAN`、`8=QUAD_STRIP`、`9=QUAD_LIST`、`10=POLYGON`）；`expandPipeInstance29` 严格复现官方 `S3MTilesVS.js` 的 `InstancePipe` 双 3×4 矩阵（按 `uv.y > 0.5` 选 `worldMatrix0`/`worldMatrix1`、`uv7 = [uStart, uEnd, radiusScale]`、`secondary_colour` 与 `uv9` 拾取 ID），展开为单网格保留完整样式/拾取/裁剪/墨卡托烘焙兼容。
3. **容器解压扩展（`core/Decompress.ts`）**：补齐 `compressedType = 2`（Gzip）、独立 LZ4 Frame（`decompressLZ4Frame`）与 Zstd 可插拔钩子（`setZstdDecompressor`）。
4. **S3M 3.0 PBR 材质、切线、第二颜色、多纹理叠加与关键帧/骨骼动画**：
   - `GeometryBuilder.ts` 与 `styledMaterial.ts` 接入 `PBRPass`（`pbrMetallicRoughness` / `pbrSpecularGlossiness`）、`normalMap`、`aoMap`、`emissiveMap`、`tangent`、`aSecondColor` 与非图集第二纹理（`S3M_PLAIN_SEC`，注意 `uSecMap` 声明在 `#ifdef S3M_ATLAS` 之外避免编译期未定义）；
   - `S3MAnimationPlayer.ts` 解析并驱动 `PageLOD.animations`（`nodes` / `skins` / `animationContents` / `keyframeAnimations`）的平移 / 四元数 SLERP / 缩放关键帧及 `THREE.SkinnedMesh` 蒙皮骨骼，由 `S3MViewer.renderFrame` 逐帧推进。
5. **Draco 网格完整解码、独立 `.spz` 与 3DGS 1–3 阶球谐（SH）**：
   - `Draco.ts` 补齐 `DT_INT8/16/32/FLOAT64`、魔数探测可选 `materialCount` 材质表、网格 UV / `secondColor` / 自定义属性；
   - `SPZParser.ts` 实现 Niantic NGSP v1/v2/v3 独立 `.spz` 解析（gzip + 24-bit 定点坐标 + smallest-three 旋转 + SH 0–3），`parseS3MB` 自动分流；
   - `SplatMaterial.ts` 与 `SplatBuilder.ts` 支持 SPZ v1.1 smallest-three 自动残差判别与 GPU 1–3 阶球谐色彩（`USE_SPLAT_SH`，GLSL 1.00 兼容写法，禁用 `transpose()`）。
6. **S3M 1.x 法线/顶点色提取、动态波纹水面与内置 EPSG 反算**：
   - `S3M1Parser.ts` 新增 v1 法线与 RGBA 顶点色启发式提取；
   - `WaterMaterial.ts` 提供 opt-in `waterAnimation` 双层波纹动态水面；
   - `CrsProjection.ts` 提供零依赖横轴墨卡托（CGCS2000 3°/6° 带、西安 80、北京 54、UTM）与 EPSG:3857 反算，通过 opt-in `autoProjectCrs` 接入 `S3MTileset`。
