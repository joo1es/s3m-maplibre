/**
 * S3MBLOCK 单文件分块瓦片（S3M 2.0+ 的 TextureSharing / StoreType=SingleFile 数据）
 *
 * 桌面端生成瓦片时选「文件类型 = S3MBLOCK」会把纹理与骨架分离存储：
 * 配置里 tiles 是 N 个 `.s3mblock`，每个文件内含若干 RO 组，每组一段 pageLOD 元信息
 * 加一份 zlib 压缩的 v2 瓦片体；纹理不跟瓦片走，而是作为「图集」内嵌在块里，
 * 材质通过图集 id（如 `-667946976.texblock`）引用，几何顶点区间绑定到图集子区域。
 *
 * 布局从真实数据（SuperMap Online `3D-CBD/Xiaopin@CBD`）逐字节标定，
 * 并与官方 `@supermapgis/s3m-content-loader` 的 S3MBlockBufferLoader 交叉验证过。
 *
 * 容器：
 * ```
 * float32 blockVersion                 // 2.1
 * uint32 groupCount                    // RO 组数，实测 1
 *   ↑ 每组重复：
 *   String  name                       // "0.s3mblock"
 *   if blockVersion <= 3.0:
 *     uint32 pageLodCount
 *       float32 rangeValue             // 与内层瓦片的 pageLOD 相同（索引冗余）
 *       uint16 rangeMode
 *       float64 boundingSphere.center.xyz + radius
 *       String  childTile              // "0_00.s3mblock"
 *   float32 version                    // 内层瓦片版本（2.1）
 *   if version >= 3: uint32 compressedType
 *   uint32 unzipSize
 *   uint32 zipSize
 *   byte    zipData[zipSize]           // zlib
 * ```
 *
 * 内层（解压后）是「段目录」结构，与经典 v2 s3mb 的区别在于各段带独立长度前缀、
 * v2 的 secondColor 独立成段、纹理段换成图集格式：
 * ```
 * uint32 options                       // bit0 = 有单体化信息
 * uint32 size → groupNode 段（pageLOD + geode）
 * uint32 size → 骨架段（v2 布局，复用 parseSkeletons）
 * if version < 3: uint32 size → secondColor 段（跳过）
 * uint32 size → 图集段（见下）
 * String  materials JSON
 * if options & 1: uint32 size → 单体化信息段
 * ```
 *
 * 图集段（纹理共享的核心）：
 * ```
 * uint32 count
 *   ↑ 每张图集重复：
 *   String  id                         // "-667946976.texblock"，材质 JSON 用它引用
 *   pad4
 *   uint32 level
 *   uint8   isSaveData                 // 1 = 纹理数据内嵌在本块
 *   uint32 width; uint32 height
 *   uint32 compressType; uint32 size; uint32 pixelFormat
 *   byte    data[size]                 // 仅 isSaveData 时存在
 *   uint32 childTexCount → String×n    // 派生图集链（祖先表）
 *   uint32 requestNameCount → String×n // 需要额外请求的 texblock 文件
 *   uint32 subTexCount                 // 图集子区域
 *     String  subName                  // "60_3.texblock"
 *     pad4
 *     uint32 offsetX; offsetY; subWidth; subHeight
 *     uint32 geoCount
 *       String  geoName                // 骨架名
 *       uint32 vertexOffset; vertexCount; texUnitIndex
 * ```
 *
 * 渲染侧不做 UV 烘焙，而是给每个顶点输出一份「所属子区域矩形」（ParsedTile.atlasRects），
 * 由着色器逐片元算 `rect.xy + fract(uv) * rect.zw`——与官方 aTextureBatchId + batch 表
 * 等价，但不需要官方的采样数组。顶点上取 fract 会让跨平铺边界的三角形反向扫纹理，别那样做。
 */
import { isSaneImageSize, isSaneSubValue } from './imageLimits.js';
import { BinaryReader, defaultInflate, safeJson } from './BinaryReader.js';
import type { InflateFn } from './S3MBParser.js';
import type { GeoPackageEntry, GroupNode, PageLOD, ParsedTile, S3MAtlasRects, S3MTexture } from './types.js';
import { packAtlases, decodeAtlasImage, blitRgba } from './AtlasPack.js';
import type { PackedAtlases } from './AtlasPack.js';
import { transcodeCRN } from './CRNDecode.js';
import { parseGroupNodeEntries, parseSkeletonEntries, parsePickInfoEntries } from './S3MBParser.js';
import { dxtPixelFormatOf, resolveTextureKind, PixelFormat, TextureCompress } from './TextureFormat.js';

/** 图集子区域，以及它绑定的几何顶点区间 */
export interface S3MSubTextureBinding {
  geoName: string;
  vertexOffset: number;
  vertexCount: number;
  /** 0 → uv，1 → uv2 */
  texUnitIndex: number;
}

export interface S3MSubTexture {
  subName: string;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  bindings: S3MSubTextureBinding[];
}

/** 一张共享图集。data 为空表示数据在别的块里（requestNames 列出要去取的文件） */
export interface S3MBlockTexture {
  id: string;
  level: number;
  width: number;
  height: number;
  compressType: number;
  pixelFormat: number;
  data: Uint8Array | null;
  childTexNames: string[];
  requestNames: string[];
  subTexInfos: S3MSubTexture[];
  /** 拼图后为 false（数据自上而下），原始 DXT 图集为 true */
  flipY?: boolean;
  /** 已被 packAtlases 合并进一张大图 */
  packed?: boolean;
  /** 拼图集合签名，纹理缓存 key 用 */
  packKey?: string;
  /**
   * `subTexInfos` 的像素坐标相对于**当前**像素的倍数（默认 1）。
   * 换成整数倍高清图后置为倍数：rect 是归一化的，但 offset/width 是像素，
   * 不换算就会落在一半的位置上，平铺时逐格漂移。
   */
  rectScale?: number;
  /**
   * leaf 模式：像素是按 `subTexInfos` 把多张精灵贴出来的**自上而下 RGBA 画布**。
   * 与 `packed` 独立（可能只有一张图集、没进拼图），但行序/关 mip 的要求相同。
   */
  composed?: boolean;
  /** 组合画布的内容签名（`源#精灵名` 排序拼接）；拼进大图后并入 packKey 区分同 id 不同内容 */
  leafSig?: string;
}

export interface S3MBlockPageLod {
  rangeValue: number;
  rangeMode: number;
  boundingSphere: { center: { x: number; y: number; z: number }; radius: number };
  childTile: string;
}

export interface S3MBlockTile extends ParsedTile {
  /** 容器版本的原始 float（2.1） */
  blockVersion: number;
  /** 块文件名（去掉 .s3mblock 后缀） */
  blockName: string;
  texturePackage: Record<string, S3MBlockTexture>;
}

export interface ParseBlockOptions {
  inflate?: InflateFn;
}

/* ------------------------------------------------------------------ 图集段 */

function parseBlockTextures(r: BinaryReader): Record<string, S3MBlockTexture> {
  const count = r.u32();
  const out: Record<string, S3MBlockTexture> = {};
  /** 异常子区域 / 异常图集尺寸的计数，最后统一 warn 一次 */
  let badSubCount = 0;
  let badTexSize = 0;

  for (let i = 0; i < count; i++) {
    const id = r.string();
    r.align4();
    const level = r.u32();
    const isSaveData = r.u8();
    const width = r.u32();
    const height = r.u32();
    const compressType = r.u32();
    const size = r.u32();
    const pixelFormat = r.u32();
    const data = isSaveData ? r.bytesCopy(size) : null;
    // 图集尺寸同样无校验。置 0 让 composeLeafAtlas 里 `!tex.width` 的保护生效
    // （返回 null = 这张图集放弃），而不是按天文数字开画布。
    const saneTexSize = isSaneImageSize(width, height);
    if (!saneTexSize) badTexSize++;

    const childTexNames = r.strings(r.u32());
    const requestNames = r.strings(r.u32());

    const subTexCount = r.u32();
    const subTexInfos: S3MSubTexture[] = [];
    for (let j = 0; j < subTexCount; j++) {
      const subName = r.string();
      // 注意：subName 后不 align（官方亦无），四个 u32 紧跟着来
      const offsetX = r.u32();
      const offsetY = r.u32();
      const subWidth = r.u32();
      const subHeight = r.u32();
      const geoCount = r.u32();
      // 同样是无校验直读：offset 异常会让 composeLeafAtlas 按
      // `offsetX + sprite.width` 算出天文数字的画布。夹到 0 保留数组下标
      // （texUnitIndex 按下标对应，少一条会让后面全部错位）。
      const saneRect =
        isSaneSubValue(offsetX) && isSaneSubValue(offsetY) &&
        isSaneSubValue(subWidth) && isSaneSubValue(subHeight);
      if (!saneRect) badSubCount++;
      const bindings: S3MSubTextureBinding[] = [];
      for (let k = 0; k < geoCount; k++) {
        const geoName = r.string();
        const vertexOffset = r.u32();
        const vertexCount = r.u32();
        const texUnitIndex = r.u32();
        bindings.push({ geoName, vertexOffset, vertexCount, texUnitIndex });
      }
      subTexInfos.push({
        subName,
        offsetX: saneRect ? offsetX : 0,
        offsetY: saneRect ? offsetY : 0,
        width: saneRect ? subWidth : 0,
        height: saneRect ? subHeight : 0,
        bindings,
      });
    }

    // 0×0 的图集不进表：拼图 / mip / 上传都会拿宽高做除数或循环上界，
    // 一张 0 尺寸的贴图能让整块瓦片的图集产出变成全空（不是「少一张」）。
    if (!saneTexSize || width <= 0 || height <= 0) continue;

    out[id] = {
      id,
      level,
      width,
      height,
      compressType,
      pixelFormat,
      data,
      childTexNames,
      requestNames,
      subTexInfos,
    };
  }

  if (badTexSize || badSubCount) {
    console.warn(
      `[s3m] 块内图集尺寸异常：${badTexSize} 张图集、${badSubCount} 个子区域已置空（不分配）`
    );
  }

  return out;
}

/**
 * 生成「每顶点的图集子区域矩形」，而不是把图集坐标烘进 UV。
 *
 * 原始 UV 是子纹理坐标，材质允许平铺（addressmode u/v = 0 即 repeat），实测很多立面
 * 平铺到 ±20 个周期。官方是在**片元**里做 `xywh.xy + fract(uv) * xywh.wh`；如果在顶点
 * 上取 fract，跨整数边界的三角形会反向扫过整个周期（Building@CBD 实测 17% 的三角形受影响，
 * 部分子纹理 100%），表现为拉丝与错位。所以这里只输出矩形，fract 留给着色器逐片元做。
 *
 * 矩形是图集归一化坐标 (x, y, w, h)；未被任何绑定覆盖的顶点写成退化矩形 (0, 0, 0, 0)，
 * 对应官方 `getTextureBatchId(...) < 0 → maxMipLevel = -1 → 该纹理单元返回 vec4(1.0)`
 * （不参与合成）。**不能**默认成 (0,0,1,1)：那等于拿整张图集当贴图，配上世界尺度的
 * 野 UV 就是一屏重复的微缩照片。
 */
/** 拼图前的原始图集元信息（重拼时要能退回去） */
interface AtlasOrigin {
  width: number;
  height: number;
  pixelFormat: number;
  compressType: number;
  dataLength: number;
  /** 原始像素。**必须留**：换高清图之后要重拼，没有它就退不回原始图集 */
  data?: Uint8Array;
  /** 退回 origin 时要一起还原的 rect 参考倍率（高清升级过的是 2，普通瓦片是 1/未定义） */
  rectScale?: number;
}

/**
 * 把一个块里的多张图集拼成一张（原地改写 `texturePackage`）。
 *
 * 单独抽出来是因为它必须能**重跑**：`_fillExternalAtlases` 会把块内嵌的缩略图换成
 * `childTexNames` 指向的高清 `.texblock`，像素变了就得重新拼、重新算 rect。
 * 所以拼图前要把原始像素存进 `origin.data`。
 *
 * 已经拼过就直接返回（重复拼会把 RGBA 当 DXT 解，整张废掉）。
 */
function packTexturePackage(texturePackage: Record<string, S3MBlockTexture>): PackedAtlases | null {
  const entries = Object.values(texturePackage);
  if (entries.some((t) => t.packed)) return null;
  const packed = packAtlases(texturePackage);
  if (!packed) return null;
  // 拼图是逐块做的，同 id 在兄弟块中落位不同，packKey 带集合签名与 leafSig 区分缓存。
  const leafSigs = entries.filter((t) => t.leafSig).map((t) => `${t.id}=${t.leafSig}`);
  const packKey =
    `${packed.width}x${packed.height}#${[...packed.offsets.keys()].sort().join(',')}` +
    (leafSigs.length ? `@${[...leafSigs].sort().join(',')}` : '');
  const isCompressed = packed.compressed ?? ((packed.compressType ?? 0) !== 0);
  for (const [id, tex] of Object.entries(texturePackage)) {
    // `packAtlases` 只拼**有像素**的条目（`data == null` 的是外部图集，像素在独立的
    // `.texblock` 里，由 `_fillExternalAtlases` 补）。这些条目没参与拼图，绝不能跟着
    // 被改写成拼图数据：一旦 `packed = true` + `origin.data = undefined`，
    // `unpackBlockTextures` 会跳过它（无从还原），二次拼图又因为
    // `entries.some(t => t.packed)` 直接拒绝 —— 整块瓦片的贴图就永久废了。
    if (!packed.offsets.has(id)) continue;
    const t = tex as S3MBlockTexture & { origin?: AtlasOrigin };
    t.origin = {
      width: tex.width,
      height: tex.height,
      pixelFormat: tex.pixelFormat,
      compressType: tex.compressType,
      dataLength: tex.data?.length ?? 0,
      data: tex.data ?? undefined,
      // `rectScale` 必须一起存：高清升级后 `tex.width` 已经是 2×、rectScale = 2，
      // 而 `subTexInfos` 还是缩略图坐标。退回 origin 时若把 rectScale 复位成 1，
      // rect 就会用缩略图坐标除以 2× 宽度 —— UV 缩进图集左上角（重载瓦片整体贴错）。
      rectScale: t.rectScale,
    };
    tex.width = packed.width;
    tex.height = packed.height;
    tex.data = packed.data;
    tex.compressType = isCompressed ? packed.compressType! : 0;
    tex.pixelFormat = isCompressed ? (packed.pixelFormat ?? 21) : 28; // DXT 块直拼或 RGBA
    tex.flipY = isCompressed; // DXT 压缩拼图同原始 DXT 图集（flipY=true）；RGBA 拼图自上而下（flipY=false）
    tex.packed = true;
    tex.packKey = packKey;
  }
  return packed;
}

/**
 * 把拼图退回原始图集（`_fillExternalAtlases` 换高清图之前调用）。
 *
 * ★ 调用后 `tile.textures` / `tile.atlasRects` 会被清空 —— 它们描述的是**拼图**坐标系，
 *   而此刻像素已经退回单张图集，两者不再自洽。必须紧接着调用
 *   `rebuildBlockTextureState` 才能拿去渲染。清空而不是留着旧值，是为了让「忘了重拼」
 *   立刻表现为无贴图，而不是画面上莫名其妙的错位。
 */
export function unpackBlockTextures(tile: S3MBlockTile): boolean {
  const tp = tile.texturePackage;
  if (!tp) return false;
  let any = false;
  for (const tex of Object.values(tp)) {
    const t = tex as S3MBlockTexture & { origin?: AtlasOrigin };
    if (!t.packed || !t.origin?.data) continue;
    tex.width = t.origin.width;
    tex.height = t.origin.height;
    tex.pixelFormat = t.origin.pixelFormat;
    tex.compressType = t.origin.compressType;
    tex.data = t.origin.data;
    // 退回 origin 的行序：RGBA8 画布自上而下（flipY=false），原始或块直拼 DXT 一律 flipY=true
    const isOriginRgba = (t.origin.compressType ?? 0) === 0 && t.origin.pixelFormat === 28;
    t.flipY = !isOriginRgba;
    t.packed = false;
    // 退回 origin 里存的 rectScale（高清升级过的瓦片是 2，普通瓦片是 1）。
    // 无条件写 1 会让「升级 → 拼图 → 退回 → 从 _groupCache 重载」的瓦片把
    // 缩略图坐标当成像素坐标用，整块 UV 缩到图集左上角。
    t.rectScale = t.origin.rectScale ?? 1;
    delete t.packKey;
    any = true;
  }
  if (any) {
    tile.textures = {};
    tile.atlasRects = {};
  }
  return any;
}

/**
 * 重算「纹理表 + 逐顶点矩形」。
 *
 * 调用时机：拼图状态刚变化过（首次解析、或换完高清图重拼）。两者必须一起重算 ——
 * `atlasRects` 是拼图坐标系，`textures` 是喂给渲染侧的 map，**不同步就是满屏雪花**
 * （见第十一轮事故）。
 */
export function rebuildBlockTextureState(tile: S3MBlockTile): void {
  const packed = packTexturePackage(tile.texturePackage ?? {});
  tile.atlasRects = buildAtlasRects(tile.geoPackage, tile.texturePackage ?? {}, packed);
  tile.textures = buildTextureTable(tile.texturePackage ?? {});
}

/**
 * 图集 → 渲染用的纹理表。
 *
 * ★ 必须在拼图**之后**建：拼图会原地改写 `width/height/data`，先建就会拿到拼图前的
 *   块内嵌缩略图，而 `atlasRects` 是拼图坐标系的 —— 两者差 4 倍，表现为满屏彩色雪花。
 */
function buildTextureTable(texturePackage: Record<string, S3MBlockTexture>): Record<string, S3MTexture> {
  const textures: Record<string, S3MTexture> = {};
  for (const tex of Object.values(texturePackage)) {
    if (!tex.data) continue;
    // 拼图输出是自上而下的 RGBA，v=0 就是首行：不能再翻行，也不能让 GPU 生成 mip
    // （GPU mip 会把相邻子区域混进来，层级必须由 StyleMaterial 的内联金字塔自己算）。
    // leaf 组合画布（composed）同样自上而下、同样不能开 GPU mip —— 即使它没进拼图
    // （块里只有一张图集时 packAtlases 返回 null，拼不拼的行序要求是一样的）。
    const isPacked = tex.packed === true;
    const composed = tex.composed === true;
    // RGBA 拼图 / RGBA leaf 组合画布自上而下（flipY=false）；DXT 块级直拼与原始 DXT 图集一致（flipY=true）
    const isRgba = (tex.compressType ?? 0) === 0 && tex.pixelFormat === 28;
    const topDown = (isPacked || composed) && isRgba;
    textures[tex.id] = {
      code: tex.id,
      level: tex.level,
      width: tex.width,
      height: tex.height,
      compressType: tex.compressType,
      pixelFormat: tex.pixelFormat,
      data: tex.data,
      flipY: !topDown,
      packed: isPacked,
      composed,
      packKey: tex.packKey,
    };
  }
  return textures;
}

function buildAtlasRects(
  geoPackage: Record<string, GeoPackageEntry>,
  texturePackage: Record<string, S3MBlockTexture>,
  packed: PackedAtlases | null
): Record<string, S3MAtlasRects> {
  const rects: Record<string, S3MAtlasRects> = {};
  const rectOf = (name: string, key: 'uv' | 'uv2'): Float32Array => {
    const geo = geoPackage[name];
    if (!geo) return new Float32Array(0);
    const entry = (rects[name] ??= {});
    let arr = entry[key];
    if (!arr) {
      const n = geo.vertexPackage.verticesCount;
      arr = entry[key] = new Float32Array(n * 4); // 全 0 = 退化矩形 = 该单元不参与
    }
    return arr;
  };

  // 一个 geo 的顶点可能分散绑定在多张图集上（官方用纹理数组按 batch 取）。
  // 这里先把它们拼成一张大图，rect 全部换算到拼图坐标系，单张 map 就能覆盖全部顶点。
  //
  // ★ rect **不做任何裁切**，原样保留 (offsetX, offsetY, width, height)。
  //   width 里包含了子区域右 1/3 的内联 mip 金字塔（见 StyleMaterial.s3mAtlasLod），
  //   按 alpha 收缩到不透明包围盒会同时破坏两件事：mip0 的 2/3 比例、以及 mip 列的偏移量，
  //   结果就是每格采到邻格内容。透明区域交给 alphaTest 处理，不动 rect。
  const localRects = new Map<string, { x: number; y: number; w: number; h: number }[]>();
  for (const [key, tex] of Object.entries(texturePackage)) {
    if (!tex.width || !tex.height) continue;
    // subTexInfos 是「缩略图像素坐标」；换成整数倍高清图后要按 rectScale 换算，
    // 才能和 packed.offsets（也是像素）落在同一空间。
    const rs = tex.rectScale ?? 1;
    localRects.set(
      key,
      tex.subTexInfos.map((sub) => ({ x: sub.offsetX * rs, y: sub.offsetY * rs, w: sub.width * rs, h: sub.height * rs }))
    );
  }

  let groupId = 0;
  for (const [key0, tex] of Object.entries(texturePackage)) {
    if (!tex.width || !tex.height) continue;
    const off = packed ? (packed.offsets.get(key0) ?? { x: 0, y: 0 }) : { x: 0, y: 0 };
    const locals = localRects.get(key0) ?? [];
    tex.subTexInfos.forEach((sub, si) => {
      groupId++;
      const lr = locals[si] ?? { x: sub.offsetX, y: sub.offsetY, w: sub.width, h: sub.height };
      const src = (tex as { origin?: { width: number; height: number } }).origin;
      const srcArea = src ? src.width * src.height : tex.width * tex.height;
      const wideSprite = srcArea > 0 && (lr.w * lr.h) / srcArea >= 0.5;
      const fit = {
        x: (off.x + lr.x) / tex.width,
        y: (off.y + lr.y) / tex.height,
        w: lr.w / tex.width,
        h: lr.h / tex.height,
      };
      for (const b of sub.bindings) {
        const geo = geoPackage[b.geoName];
        if (!geo) continue;
        const key = b.texUnitIndex === 0 ? 'uv' : 'uv2';
        const arr = rectOf(b.geoName, key);
        // group / groupDim 只认 **基色单元（unit0）**。
        // 一个顶点可以同时出现在 unit0（立面）和 unit1（烘焙图）的 binding 里，
        // 两边都写的话后写的会覆盖前者 —— 实测就是拿烘焙图的分组去算立面 UV，
        // 整块街区的烘焙照片被贴到每一面墙上。
        const garr =
          b.texUnitIndex === 0
            ? (rects[b.geoName]!.group ??= new Float32Array(geo.vertexPackage.verticesCount))
            : null;
        const darr =
          b.texUnitIndex === 0
            ? (rects[b.geoName]!.groupDim ??= new Float32Array(geo.vertexPackage.verticesCount * 3))
            : null;
        const end = Math.min(b.vertexOffset + b.vertexCount, geo.vertexPackage.verticesCount);
        for (let v = b.vertexOffset; v < end; v++) {
          arr[v * 4] = fit.x;
          arr[v * 4 + 1] = fit.y;
          arr[v * 4 + 2] = fit.w;
          arr[v * 4 + 3] = fit.h;
          if (!garr || !darr) continue;
          garr[v] = groupId;
          // 精灵的原始像素尺寸（不是裁切后的）：决定平铺时一个周期该有多大
          darr[v * 3] = sub.width;
          darr[v * 3 + 1] = sub.height;
          darr[v * 3 + 2] = wideSprite ? 1 : 0;
        }
      }
    });
  }
  return rects;
}

/* ------------------------------------------------------------------ 子图集（.texblock） */

/** `.texblock` 里的一张图集图像（同一套排布的清晰版，没有自己的 subTexInfos） */
export interface S3MBlockAtlasImage {
  id: string;
  width: number;
  height: number;
  compressType: number;
  pixelFormat: number;
  data: Uint8Array;
}

/**
 * 解析独立的 `.texblock` 文件，返回**按段分组**的全部图像记录。
 *
 * 实测三种外层格式（判定顺序即优先级）：
 *
 * 1. **动态 pack（kMi 协议）**：`u32 count | u32 zippedLength[count] | 段[count]`，
 *    每段 = 普通容器。这是 TextureSharing leaf 模式引擎真正会拉的响应：
 *    `GET Tex_0_<code>.texblock?extratiles=Tex_0_000;Tex_0_009;…` —— extratiles 是
 *    **去扩展名**的 quadKey（带 `.texblock` 会被服务端解成别的内容），段顺序与之
 *    一一对应，官方 `kMi(buffer, quadKeyIndex)` 就是取第 i 段。
 *    守卫：count ≤ 256（官方 kMi 同限）且头部算术严丝合缝。
 * 2. **静态 pack**：`u32 count | (offset,length)[count] | 段`，段 = 单条
 *    `{nameLen|name|unzip|zip|zlib}` 条目（没有段头 count）。`Tex_0.texblock`
 *    （275 段）是这个格式 —— 但它只是离线索引，引擎并不请求它。
 * 3. **普通容器**：`u32 count | {nameLen|name|unzip|zip|zlib} × count`。
 *    `Tile_6_000000.texblock`（16 条记录）、`911305599.texblock`（1 条）属于这类。
 *
 * 段语义：pack 的第 i 段对应第 i 个请求名；容器整体算一段。
 * 记录 `id` = 条目名（如 `117_0.texblock`），leaf 组合时用它对 `subTexInfos.subName`。
 *
 * 容器不再只读第一条：旧实现把 `count` 之外的条目全扔了，多记录容器
 * （`Tile_6_000000` 这类）只能拿到第一张精灵。
 */
export async function parseTexblockSegments(
  arrayBuffer: ArrayBuffer,
  options: ParseBlockOptions = {}
): Promise<S3MBlockAtlasImage[][]> {
  const inflate = options.inflate ?? defaultInflate;
  const bytes = new Uint8Array(arrayBuffer);
  let segments: S3MBlockAtlasImage[][] | null = await tryDynPack(bytes, inflate);
  if (!segments) segments = await tryStaticPack(bytes, inflate);
  if (!segments) {
    const container = await readContainerEntries(bytes, inflate);
    if (container) segments = [container];
  }
  if (!segments) {
    throw new Error('[s3m] .texblock 无法识别的外层格式（动态 pack / 静态 pack / 容器均不成立）');
  }
  // 3D-CBD-2 的 texblock 图像是 CRN 压缩（ct=26/27，'Hx' 魔数）。leaf 组合管线
  // （composeLeafAtlas → decodeAtlasImage）只认 DXT / 已解 RGBA，这里统一在解析层
  // 转码成 DXT：与主纹理解码的 crn->dxt 路径同一份 crunch wasm。
  // 转码失败的记录原样保留（下游按缺失精灵处理并计数，不静默吞）。
  for (const seg of segments) {
    for (const rec of seg) {
      if (resolveTextureKind(rec.compressType, rec.pixelFormat) !== 'crn') continue;
      try {
        const crn = await transcodeCRN(rec.data);
        rec.data = crn.data;
        rec.width = crn.width;
        rec.height = crn.height;
        rec.compressType =
          crn.dxtFormat === 1
            ? TextureCompress.DXT1_RGBA
            : crn.dxtFormat === 3
              ? TextureCompress.DXT3
              : 14; // 14 = DXT5（见 TextureFormat 实测注释）
        rec.pixelFormat =
          crn.dxtFormat === 1
            ? PixelFormat.DXT1
            : crn.dxtFormat === 3
              ? PixelFormat.DXT3
              : PixelFormat.DXT5;
      } catch {
        // 保留原记录，交给下游缺失统计
      }
    }
  }
  return segments;
}

/** 解压后的裸图像记录区：`ct|w|h|pf|size|data` 可多条连排，尾部允许有无关字节 */
function readImageRecords(raw: Uint8Array, id: string): S3MBlockAtlasImage[] {
  const t = new BinaryReader(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength);
  const out: S3MBlockAtlasImage[] = [];
  while (t.remaining >= 20) {
    const compressType = t.u32();
    const width = t.u32();
    const height = t.u32();
    const pixelFormat = t.u32();
    const size = t.u32();
    if (!width || !height || size > t.remaining) break;
    out.push({ id, width, height, compressType, pixelFormat, data: t.bytesCopy(size) });
  }
  return out;
}

/**
 * 条目负载解压。`zip == unzip` 是**存储态**（未压缩，内容直接就是图像记录区）：
 * 3D-CBD-2 的 Tex_0_000.texblock 实测存在这种条目，无条件 inflate 会把整包
 * 判成「无法识别的外层格式」。zlib 流必有 ~11 字节头尾开销，zip == unzip
 * 不可能是有效 zlib，此判定安全。
 */
async function inflateEntryPayload(
  payload: Uint8Array,
  unzipSize: number,
  zipSize: number,
  inflate: InflateFn
): Promise<Uint8Array | null> {
  if (zipSize === unzipSize) return payload;
  try {
    const raw = await inflate(payload);
    return raw.length === unzipSize ? raw : null;
  } catch {
    return null;
  }
}

/** 读单条 `{nameLen|name|unzip|zip|payload}`；`exact=true` 时要求恰好消费到流尾 */
async function readOneEntry(
  r: BinaryReader,
  inflate: InflateFn,
  exact: boolean
): Promise<S3MBlockAtlasImage[] | null> {
  const at = r.offset;
  const nameLen = r.u32();
  if (nameLen < 1 || nameLen > 4096 || r.remaining < nameLen + 8) return null;
  r.offset = at; // string() 自带长度前缀，回退再读避免吃两遍
  const name = r.string();
  const unzipSize = r.u32();
  const zipSize = r.u32();
  if (exact ? zipSize !== r.remaining : zipSize > r.remaining) return null;
  const raw = await inflateEntryPayload(r.bytesCopy(zipSize), unzipSize, zipSize, inflate);
  if (!raw || raw.length !== unzipSize) return null;
  return readImageRecords(raw, name);
}

/** 读 `count | 条目 × count` 容器（尾部允许有无关字节）。结构不成立返回 null。 */
async function readContainerEntries(bytes: Uint8Array, inflate: InflateFn): Promise<S3MBlockAtlasImage[] | null> {
  if (bytes.byteLength < 8) return null;
  try {
    const r = new BinaryReader(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
    const count = r.u32();
    if (count < 1 || count > 4096) return null;
    const out: S3MBlockAtlasImage[] = [];
    for (let i = 0; i < count; i++) {
      const recs = await readOneEntry(r, inflate, false);
      if (!recs) return null;
      out.push(...recs);
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
}

/** 单条目（无 count 头）：`nameLen|name|unzip|zip|zlib`，必须恰好消费整段。 */
async function readSingleEntry(bytes: Uint8Array, inflate: InflateFn): Promise<S3MBlockAtlasImage[] | null> {
  if (bytes.byteLength < 16) return null;
  try {
    const r = new BinaryReader(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
    const recs = await readOneEntry(r, inflate, true);
    return recs?.length ? recs : null;
  } catch {
    return null;
  }
}

/** 动态 pack（kMi）：`count | zippedLength[] | 段[]`，段 = 容器。算术必须严丝合缝。 */
async function tryDynPack(bytes: Uint8Array, inflate: InflateFn): Promise<S3MBlockAtlasImage[][] | null> {
  if (bytes.byteLength < 8) return null;
  try {
    const head = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = head.getUint32(0, true);
    if (count < 1 || count > 256) return null; // 官方 kMi 同限
    const header = 4 + 4 * count;
    if (header > bytes.byteLength) return null;
    let sum = header;
    const lens: number[] = [];
    for (let i = 0; i < count; i++) {
      const len = head.getUint32(4 + i * 4, true);
      if (len < 8) return null;
      lens.push(len);
      sum += len;
    }
    if (sum !== bytes.byteLength) return null;
    const segments: S3MBlockAtlasImage[][] = [];
    let off = header;
    for (const len of lens) {
      const seg = await readContainerEntries(bytes.subarray(off, off + len), inflate);
      if (!seg) return null;
      segments.push(seg);
      off += len;
    }
    return segments;
  } catch {
    return null;
  }
}

/** 静态 pack：`count | (offset,length)[] | 段`，段 = 单条裸条目（无 count 头）。 */
async function tryStaticPack(bytes: Uint8Array, inflate: InflateFn): Promise<S3MBlockAtlasImage[][] | null> {
  if (bytes.byteLength < 12) return null;
  try {
    const head = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = head.getUint32(0, true);
    if (count < 1 || count > 4096) return null;
    const tableEnd = 4 + 8 * count;
    if (tableEnd > bytes.byteLength) return null;
    const segments: S3MBlockAtlasImage[][] = [];
    for (let i = 0; i < count; i++) {
      const off = head.getUint32(4 + i * 8, true);
      const len = head.getUint32(8 + i * 8, true);
      if (off < tableEnd || len < 8 || off > bytes.byteLength - len) return null;
      const seg = await readSingleEntry(bytes.subarray(off, off + len), inflate);
      if (!seg) return null;
      segments.push(seg);
    }
    return segments;
  } catch {
    return null;
  }
}

/**
 * 解析独立的 `.texblock` 子图集文件，扁平返回全部记录（`id` = 条目名）。
 *
 * 外层格式判定见 `parseTexblockSegments`；单记录文件与旧行为完全一致。
 */
export async function parseS3MBlockTextureFile(
  arrayBuffer: ArrayBuffer,
  options: ParseBlockOptions = {}
): Promise<S3MBlockAtlasImage[]> {
  const segments = await parseTexblockSegments(arrayBuffer, options);
  return segments.flat();
}

/* ------------------------------------------------------------------ leaf 模式（多精灵组合） */

/** leaf 请求计划：把 `requestNames` 展开成官方 `_subRequestNames` 那样的子请求名 */
export interface TexblockRequestPlan {
  /** pack 基名（`Tex_0`）→ 该组子请求名（`Tex_0_000`…，保持出现顺序、组内去重） */
  packGroups: Map<string, string[]>;
  /** 普通文件名（去扩展名，如 `Tile_6_000000`） */
  plain: string[];
  /** 全部子请求名（packGroups 展开 + plain，整体去重） */
  names: string[];
}

/**
 * 展开 `requestNames` —— 逐字对应官方 `lM.prototype.createTexture` 里的 `_subRequestNames` 构造：
 *
 * - `yke(s)` = 第一个 `.` 之前的部分（`Tex_0.texblock#…` → `Tex_0`，`Tile_6_000000.texblock` → `Tile_6_000000`）；
 * - stem 首段是 `Tex` → 按 `#` 后的 3 位码展开成 `Tex_0_<code>`（**无 `#` 的 Tex 名不产生子请求**，官方如此）；
 * - 其它 → 直接用去扩展名的名字。
 *
 * 这些名字就是 pack 请求的 quadKey：`extratiles` 用 `;` 连接、**不带扩展名**。
 */
export function expandTexblockRequestNames(requestNames: readonly string[] | undefined): TexblockRequestPlan {
  const yke = (s: string): string => {
    const dot = s.indexOf('.');
    return dot >= 0 ? s.slice(0, dot) : s;
  };
  const packGroups = new Map<string, string[]>();
  const plain: string[] = [];
  for (const rn of requestNames ?? []) {
    const stem = yke(rn);
    if (stem.split('_')[0] === 'Tex') {
      const hash = rn.indexOf('#');
      if (hash < 0) continue; // 官方：Tex_* 无 #码 → 不产生子请求
      const base = yke(rn.slice(0, hash));
      const codes = rn.slice(hash + 1);
      const group = packGroups.get(base) ?? [];
      for (let i = 0; i + 3 <= codes.length; i += 3) {
        const name = `${base}_${codes.slice(i, i + 3)}`;
        if (!group.includes(name)) group.push(name);
      }
      packGroups.set(base, group);
    } else if (!plain.includes(stem)) {
      plain.push(stem);
    }
  }
  const names: string[] = [];
  for (const group of packGroups.values()) for (const n of group) if (!names.includes(n)) names.push(n);
  for (const n of plain) if (!names.includes(n)) names.push(n);
  return { packGroups, plain, names };
}

/** leaf 组合用的精灵：来自哪个子请求 + 记录本身 */
export interface LeafSprite {
  /** 子请求名（`Tex_0_000` / `Tile_6_000000`），内容签名用它区分「同名不同文件」 */
  source: string;
  image: S3MBlockAtlasImage;
}

export interface ComposedLeafAtlas {
  width: number;
  height: number;
  /** 像素或 4×4 DXT 块字节：RGBA 路径自上而下（compressType=0/pf=28），DXT 直拼路径为原始块流 */
  data: Uint8Array;
  /** 贴上了像素的 subName（按 subTexInfos 顺序） */
  matched: string[];
  /** 没拿到精灵的 subName —— 官方同样跳过（`S<0 && isLeaf → continue`），留透明 */
  missing: string[];
  /** 精灵尺寸与 rect 不一致的 subName（官方照样贴，记录供排查） */
  mismatched: string[];
  /** 内容签名：`源#记录名` 排序拼接，拼图 packKey 用它区分「同 id 不同内容」 */
  sig: string;
  /** 块级直拼保留的压缩格式（0 / undefined = RGBA8） */
  compressType?: number;
  /** 像素/块格式（28 = RGBA8，17 = DXT1，21 = DXT5） */
  pixelFormat?: number;
  /** 是否为 DXT 块级直拼产物 */
  compressed?: boolean;
}

/** 检测 leaf 精灵集合是否满足 DXT1/DXT5 同格式且 4×4 块对齐直拼条件 */
function checkLeafDxtDirect(
  W: number,
  H: number,
  placed: ReadonlyArray<{ sub: S3MSubTexture; sprite: LeafSprite }>
): { kind: 'dxt1' | 'dxt5'; blockBytes: number; compressType: number; pixelFormat: number } | null {
  if (!placed.length || W % 4 !== 0 || H % 4 !== 0) return null;
  const firstImg = placed[0]!.sprite.image;
  const firstKind = resolveTextureKind(firstImg.compressType ?? 0, firstImg.pixelFormat);
  if (firstKind !== 'dxt1' && firstKind !== 'dxt5') return null;
  const blockBytes = firstKind === 'dxt1' ? 8 : 16;

  for (const { sub, sprite } of placed) {
    const img = sprite.image;
    if (sub.offsetX < 0 || sub.offsetY < 0 || sub.offsetX % 4 !== 0 || sub.offsetY % 4 !== 0) return null;
    if (img.width <= 0 || img.height <= 0 || img.width % 4 !== 0 || img.height % 4 !== 0) return null;
    if (resolveTextureKind(img.compressType ?? 0, img.pixelFormat) !== firstKind) return null;
    const copyW = Math.max(0, Math.min(img.width, sub.width, W - sub.offsetX));
    const copyH = Math.max(0, Math.min(img.height, sub.height, H - sub.offsetY));
    if (copyW % 4 !== 0 || copyH % 4 !== 0) return null;
    if (!img.data || img.data.length < (img.width >> 2) * (img.height >> 2) * blockBytes) return null;
  }
  return {
    kind: firstKind,
    blockBytes,
    compressType: firstImg.compressType || (firstKind === 'dxt1' ? TextureCompress.DXT1_RGBA : 14),
    pixelFormat: dxtPixelFormatOf(firstKind),
  };
}

/** 供调用方预判该 leaf 图集是否能走 DXT 块级直拼（可跳过无谓的 Worker RGBA 预解码） */
export function canComposeLeafAtlasCompressed(
  tex: Pick<S3MBlockTexture, 'width' | 'height' | 'subTexInfos'>,
  sprites: ReadonlyMap<string, LeafSprite>
): boolean {
  const subs = tex.subTexInfos ?? [];
  if (!subs.length || !tex.width || !tex.height) return false;
  const placed: { sub: S3MSubTexture; sprite: LeafSprite }[] = [];
  let W = tex.width;
  let H = tex.height;
  for (const sub of subs) {
    const sprite = sprites.get(sub.subName);
    if (!sprite) continue;
    placed.push({ sub, sprite });
    W = Math.max(W, sub.offsetX + sprite.image.width);
    H = Math.max(H, sub.offsetY + sprite.image.height);
  }
  if (!placed.length || !isSaneImageSize(W, H)) return false;
  return checkLeafDxtDirect(W, H, placed) !== null;
}

/**
 * leaf 组合：把多张精灵按 `subTexInfos` 的 offset 贴成整张图集画布。
 *
 * 与官方 `requestSubTextures` 的 leaf 分支等价：
 * - 记录按 `subName` 匹配 `subTexInfos`，没匹配上的精灵忽略、没精灵的 rect 留透明；
 * - 贴图用**精灵自己的宽高**（官方 `width:D= C.width`），rect 仍按 subTexInfos 的
 *   sub 宽高（渲染侧照旧），实测两者相等（比例 1.00×1.00）；
 * - 精灵是「左 2/3 base + 右 1/3 内联 mip 金字塔」的完整小图，原样整张贴入，
 *   StyleMaterial 的 `s3mAtlasLod` 2/3 采样公式直接适用（见 render/StyleMaterial.ts）；
 * - DXT 解码缓冲底朝上，逐行倒序贴入（与 `packAtlases` 同一约定），画布行 0 = 源图顶行。
 *
 * 返回 null = 没有任何 subName 命中 / 全部解码失败。
 */
export function composeLeafAtlas(
  tex: Pick<S3MBlockTexture, 'width' | 'height' | 'subTexInfos'>,
  sprites: ReadonlyMap<string, LeafSprite>
): ComposedLeafAtlas | null {
  const subs = tex.subTexInfos ?? [];
  if (!subs.length || !tex.width || !tex.height) return null;

  const placed: { sub: S3MSubTexture; sprite: LeafSprite }[] = [];
  for (const sub of subs) {
    const sprite = sprites.get(sub.subName);
    if (sprite) placed.push({ sub, sprite });
  }
  if (!placed.length) return null;

  // 画布至少装下声明尺寸 + 所有精灵（offset + 精灵宽高）
  let W = tex.width;
  let H = tex.height;
  for (const { sub, sprite } of placed) {
    W = Math.max(W, sub.offsetX + sprite.image.width);
    H = Math.max(H, sub.offsetY + sprite.image.height);
  }

  // 画布尺寸是 max(声明尺寸, 各精灵 offset + 宽高) 累出来的，没有理论上限。
  // subTexInfos 的 offset 已在解析处夹过，但精灵尺寸 / 图集声明尺寸仍可能异常。
  if (!isSaneImageSize(W, H)) {
    console.warn(`[s3m] leaf 图集画布超限 ${W}x${H}，跳过合成`);
    return null;
  }

  // 1) 优先走 DXT 块级直拼：全员同格式 DXT1/DXT5 且画布/偏移/裁剪尺寸均为 4×4 对齐，
  //    零 CPU 解压，显存与 GPU 上传带宽降为 RGBA 的 1/4~1/8。
  const dxtDirect = checkLeafDxtDirect(W, H, placed);
  if (dxtDirect) {
    const { blockBytes, compressType, pixelFormat } = dxtDirect;
    const outBW = W >> 2;
    const outBH = H >> 2;
    const data = new Uint8Array(outBW * outBH * blockBytes);
    const matched: string[] = [];
    const missing: string[] = [];
    const mismatched: string[] = [];
    const sigs: string[] = [];
    for (const sub of subs) {
      const sprite = sprites.get(sub.subName);
      if (!sprite) {
        missing.push(sub.subName);
        continue;
      }
      const img = sprite.image;
      if (img.width !== sub.width || img.height !== sub.height) mismatched.push(sub.subName);
      const bx = sub.offsetX >> 2;
      const by = sub.offsetY >> 2;
      const copyW = Math.max(0, Math.min(img.width, sub.width, W - sub.offsetX));
      const copyH = Math.max(0, Math.min(img.height, sub.height, H - sub.offsetY));
      const copyBW = copyW >> 2;
      const copyBH = copyH >> 2;
      const srcRowBytes = (img.width >> 2) * blockBytes;
      const copyRowBytes = copyBW * blockBytes;
      const src = img.data;
      for (let r = 0; r < copyBH; r++) {
        const srcOff = r * srcRowBytes;
        data.set(src.subarray(srcOff, srcOff + copyRowBytes), ((by + r) * outBW + bx) * blockBytes);
      }
      matched.push(sub.subName);
      sigs.push(`${sprite.source}#${sub.subName}`);
    }
    return {
      width: W,
      height: H,
      data,
      matched,
      missing,
      mismatched,
      sig: sigs.sort().join(','),
      compressType,
      pixelFormat,
      compressed: true,
    };
  }

  // 2) 回退 RGBA 合成（混排格式 / 非 4×4 对齐 / 含 RGBA 精灵）
  const data = new Uint8Array(W * H * 4);
  const matched: string[] = [];
  const missing: string[] = [];
  const mismatched: string[] = [];
  const sigs: string[] = [];
  let painted = 0;

  for (const sub of subs) {
    const sprite = sprites.get(sub.subName);
    if (!sprite) {
      missing.push(sub.subName);
      continue;
    }
    const img = sprite.image;
    if (img.width !== sub.width || img.height !== sub.height) mismatched.push(sub.subName);
    const decoded = decodeAtlasImage({
      id: img.id,
      width: img.width,
      height: img.height,
      compressType: img.compressType,
      pixelFormat: img.pixelFormat,
      data: img.data,
    });
    if (!decoded) {
      missing.push(sub.subName); // 像素没贴上（非 DXT 且非已解 RGBA），按缺失处理
      continue;
    }
    // ★ 按 `subTexInfos` 声明的格子裁剪，不能按精灵自身的宽高直接拷。
    //
    // 实测图集里会出现 `img.width > sub.width` 的精灵（历史上重排版过的旧图集）。
    // 旧代码每行拷 `img.width` 个像素，起点是 `sub.offsetX`，于是**右边多出来的
    // 部分会盖住隔壁精灵**（并可能写到下一行）：视觉上就是贴图串位、同一块图案
    // 重复出现、局部出现本不该有的色块。宁可裁掉超出的边，也不要溅到邻居。
    const dstX = sub.offsetX;
    const copyW = Math.max(0, Math.min(img.width, sub.width, W - dstX));
    const copyH = Math.max(0, Math.min(img.height, sub.height, H - sub.offsetY));
    blitRgba(data, W, dstX, sub.offsetY, decoded.rgba, img.width, img.height, copyW, copyH, decoded.topDown);
    painted++;
    matched.push(sub.subName);
    sigs.push(`${sprite.source}#${sub.subName}`);
  }

  if (!painted) return null;
  return { width: W, height: H, data, matched, missing, mismatched, sig: sigs.sort().join(',') };
}

/* ------------------------------------------------------------------ 容器 */

export async function parseS3MBlock(arrayBuffer: ArrayBuffer, options: ParseBlockOptions = {}): Promise<S3MBlockTile> {
  const { tiles } = await parseS3MBlockGroups(arrayBuffer, options);
  return tiles[0]!;
}

export interface S3MBlockGroupSet {
  /** 每组 = 一层 LOD 瓦片（最粗在前） */
  tiles: S3MBlockTile[];
  /** 每组的瓦片名（去掉 .s3mblock 后缀），与 tiles 一一对应 */
  names: string[];
}

/**
 * 解析 S3MBLOCK 容器里的**全部**组。
 *
 * 一个 `.s3mblock` 文件不是"一块瓦片"，而是**一整棵 LOD 子树的打包**。实测
 * `6_01.s3mblock`（549 KB）里有 5 组：
 *
 * ```
 * 组0 6_01.s3mblock       rv=586.8  r=293.4  child=6_0100.s3mblock
 * 组1 6_0100.s3mblock     rv=1024.0 r=293.4  child=6_010000.s3mblock
 * 组2 6_010000.s3mblock   rv=1024.0 r=338.2  child=6_01000000.s3mblock / 6_01000001.s3mblock
 * 组3 6_01000000.s3mblock rv=1024.0 r=278.2
 * 组4 6_01000001.s3mblock rv=1024.0 r=278.2
 * ```
 *
 * childTile 指向的下一层**就在同一个文件里**，不是独立文件。只取第 0 组的话，
 * 4/5 的几何与它们那份精细图集全被丢掉 —— 画面上永远只有最粗一层的
 * "整栋楼缩略图"图集，这正是"官方是窗格立面、我们是整楼照片重复"的根源。
 */
export async function parseS3MBlockGroups(
  arrayBuffer: ArrayBuffer,
  options: ParseBlockOptions = {}
): Promise<S3MBlockGroupSet> {
  const inflate = options.inflate ?? defaultInflate;
  const r = new BinaryReader(arrayBuffer);

  const blockVersion = r.f32();
  const groupCount = r.u32();
  if (groupCount < 1 || groupCount > 4096) {
    throw new Error(`[s3m] S3MBLOCK 组数异常：${groupCount}`);
  }

  const tiles: S3MBlockTile[] = [];
  const names: string[] = [];

  for (let g = 0; g < groupCount; g++) {
    const name = r.string().replace(/\.s3mblock$/i, '');
    names.push(name);

    const pageLods: S3MBlockPageLod[] = [];
    if (blockVersion <= 3.0) {
      const pageLodCount = r.u32();
      for (let i = 0; i < pageLodCount; i++) {
        const rangeValue = r.f32();
        const rangeMode = r.u16();
        const boundingSphere = { center: r.vec3f64(), radius: r.f64() };
        pageLods.push({ rangeValue, rangeMode, boundingSphere, childTile: r.string() });
      }
    }

    const version = Number(r.f32().toFixed(2));
    // v3 起多了压缩类型字段：0 = **未压缩**，非 0 = deflate。旧版本没有这个字段，
    // 一律按压缩处理（记 -1 作区分）—— 否则 v1/v2 会把压缩体原样当数据读，整组乱码。
    const compressedType = version >= 3 ? r.u32() : -1;
    const unzipSize = r.u32();
    const zipSize = r.u32();
    const body = r.bytesCopy(zipSize);
    const raw = compressedType === 0 ? body : await inflate(body);
    if (compressedType !== 0 && raw.length !== unzipSize) {
      throw new Error(`[s3m] S3MBLOCK 解压长度不符：声明 ${unzipSize}，实际 ${raw.length}`);
    }

    // ---- 内层：段目录 ----
    const t = new BinaryReader(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength);
    const fileOptions = t.u32();

    const groupNode: GroupNode = parseGroupNodeEntries(t.subReader(t.u32()), version);
    const geoPackage = await parseSkeletonEntries(t.subReader(t.u32()), version);
    if (version < 3) t.skip(t.u32()); // secondColor 独立段，渲染用不到
    const texturePackage = parseBlockTextures(t.subReader(t.u32()));

    const materialsJson = t.string();
    const materials: unknown = materialsJson ? safeJson(materialsJson.replace(/\n\0/, '')) : [];

    let pickInfo: unknown = null;
    let extensions: unknown;
    if ((fileOptions & 1) === 1) {
      const idOpt = version >= 3 ? t.u32() : fileOptions; // IDInfoOption
      if ((idOpt & 1) === 1) {
        pickInfo = parsePickInfoEntries(t.subReader(t.u32()), geoPackage, version);
      }
    }
    if (version >= 3) {
      const ext = t.string();
      extensions = ext ? JSON.parse(ext) : undefined;
    }

    // ---- 图集 → 纹理表 ----
    //
    // ★ 顺序有讲究：先拼图 → 再算 rect → 最后建纹理表。
    //   拼图会原地改写 texturePackage 的 width/height/data，所以三者的坐标系必须一起定。
    //   以前 textures 建在拼图之前，于是 atlasRects 按拼图尺寸（408×192）归一化、
    //   textures 却是拼图前的块内嵌缩略图（108×192 DXT5），渲染侧 uAtlasDim 取 map 的尺寸，
    //   texSize 只有真实值的 1/4：maxMip 从 log2(64)=6 掉到 log2(16.9)=4、
    //   dFdx(uv*texSize) 同比变小 → mip 几乎恒为 0 → 每像素采到随机纹素。
    //   表现就是满屏彩色雪花，而且越远越糟（正是「不同视距观感不一致」）。
    const packed = packTexturePackage(texturePackage);
    const atlasRects = buildAtlasRects(geoPackage, texturePackage, packed);
    const textures = buildTextureTable(texturePackage);

    // pageLOD：容器提供的 LOD/子瓦片信息是权威；geodes 在内层 groupNode 里。
    // 注意：叶子瓦片（没有子代）在容器外层通常 pageLodCount 为 0，
    // 此时绝对不能清空 pageLods，必须回退使用内层 groupNode 携带的真实 pageLOD
    // （含关键的 geode 空间变换矩阵与包围球）。否则叶子瓦片会丢失 geode 矩阵，
    // 退化为单位矩阵渲染，表现为「闪烁后瞬移/偏移数公里」以及因视锥剔除「渲染着消失」。
    const innerLods = groupNode.pageLods ?? [];
    let mergedLods: PageLOD[];
    if (pageLods.length === 0) {
      mergedLods = innerLods;
    } else {
      mergedLods = pageLods.map((lod, i) => {
        const inner = innerLods[i];
        return {
          rangeValue: lod.rangeValue,
          rangeMode: lod.rangeMode,
          boundingSphere: lod.boundingSphere,
          childTile: lod.childTile,
          geodes: inner?.geodes ?? [],
          ...(inner?.obb ? { obb: inner.obb } : {}),
        };
      });
      if (innerLods.length > pageLods.length) {
        mergedLods.push(...innerLods.slice(pageLods.length));
      }
    }

    tiles.push({
      version,
      compressedType,
      options: fileOptions,
      groupNode: { pageLods: mergedLods } as GroupNode,
      geoPackage,
      textures,
      materials,
      pickInfo,
      extensions,
      bytesRead: t.offset,
      bytesTotal: raw.byteLength,
      blockVersion,
      blockName: name,
      texturePackage,
      atlasRects,
    });
  }

  return { tiles, names };
}
