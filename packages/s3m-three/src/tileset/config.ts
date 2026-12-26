/**
 * 数据集配置的解析与判别：`.scp` 文本 → config 对象、数据集类别、经纬度范围、锚点。
 *
 * 全部是纯函数（`resolveAnchor` 只在 position 与 geoBounds 冲突时 `console.warn` 一次），
 * 从 `S3MTileset.ts` 原样搬出来（issue #27 的 P1 阶段），行为逐字未变。
 */
import { xmlAllTags, xmlBlock, xmlBlocks, xmlTag } from '../core/BinaryReader.js';
import { isSupportedProjectedEpsg, projectToLonLat } from '../core/CrsProjection.js';
import type { Anchor } from '../core/types.js';
import type { AnchorOverride, DatasetKind, GeoBounds, SpatialReference } from './types.js';
import { isValidTileUrl } from './url.js';

export type { AnchorOverride, SpatialReference } from './types.js';

/** 每度对应的米数（等距圆柱近似），与 demo 里量测瓦片尺寸用的是同一套系数 */
const METERS_PER_DEG_LAT = 110540;
const METERS_PER_DEG_LON_EQUATOR = 111320;

/**
 * 判断 config.geoBounds 是不是一张「真的能用」的经纬度范围。
 *
 * 挡掉三种情况：字段缺失 / 非有限值；超出经纬度量级（OSGB 那类只给米制局部坐标的，
 * 反算不出来就是这种）；以及退化成一条线或一个点的全 0 框。
 * 退化框尤其危险：拿它去 fitBounds 会把视角甩到几内亚湾 (0,0)，
 * 拿它去校验 position 又会把唯一正确的 position 判成异常。
 */
/**
 * 只校验**形状**：4 个有限数且不是退化成一点。不看数值是否落在经纬度范围内。
 *
 * 平面/工程米制数据的 `geoBounds` 就是米，必然超出 ±180/±90 ——
 * `applyAnchorOverride()` 要拿它做米→度换算，那种框必须先通过这一步。
 */
function shapeValidBounds(b: unknown): GeoBounds | null {
  if (!b || typeof b !== 'object') return null;
  const g = b as Partial<GeoBounds>;
  const v = [g.left, g.bottom, g.right, g.top];
  if (!v.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const { left, bottom, right, top } = g as GeoBounds;
  if (right === left && top === bottom) return null;
  return { left, bottom, right, top };
}

export function usableGeoBounds(b: unknown): GeoBounds | null {
  const box = shapeValidBounds(b);
  if (!box) return null;
  const { left, bottom, right, top } = box;
  if (Math.abs(left) > 180 || Math.abs(right) > 180 || Math.abs(top) > 90 || Math.abs(bottom) > 90) return null;
  return box;
}

/** 兼容解析 JSON 与 XML 格式的 SuperMap .scp / config 配置文件（导出以便单测与自建数据集列表复用） */
export function parseConfigText(text: string): Record<string, unknown> {
  if (text.startsWith('PK\x03\x04')) {
    throw new Error('[s3m] 配置文件是 ZIP/KMZ 压缩包，不是 S3M .scp 配置');
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('[s3m] 配置文件为空，不是有效的 S3M .scp 配置');
  }
  if (trimmed.startsWith('<')) {
    const tagVal = (tag: string): string | null => xmlTag(trimmed, tag) || null;
    const num = (tag: string): number => parseFloat(tagVal(tag) ?? '');
    // `<Position>` 里的 X/Y/Z 是成果原点。旧实现直接在整个文档里找 `<X>`：配置树里
    // 只要别处也有同名标签（`<Files><BoundingSphere><CenterX>` 不同名，但某些自建
    // 配置会把 `<X>` 塞进别的块），原点就被静默改掉，整片模型偏移。
    // 有 `<Position>` 块就只在块内找，找不到再退回全局（保持旧行为）。
    const posScope = xmlBlock(trimmed, 'Position');
    const numPos = (tag: string): number => {
      const scoped = posScope ? xmlTag(posScope, tag) : null;
      return parseFloat(scoped ?? tagVal(tag) ?? '');
    };
    const rawPosX = numPos('X');
    const rawPosY = numPos('Y');
    const posX = Number.isFinite(rawPosX) ? rawPosX : 0;
    const posY = Number.isFinite(rawPosY) ? rawPosY : 0;
    const posZ = Number.isFinite(numPos('Z')) ? numPos('Z') : 0;
    // 「原点是 0」是合法的（本初子午线与赤道交点）。旧实现用 `posX && posY` 判存在性，
    // 0 被当成「没给」—— 正好落在这两条线上的数据反算出的 geoBounds 会整片丢失。
    const hasPosition = Number.isFinite(rawPosX) && Number.isFinite(rawPosY);

    let left = num('Left');
    let right = num('Right');
    let top = num('Top');
    let bottom = num('Bottom');

    // SuperMapCache（OSGB 转出来的那类 XML）只给以 Position 为原点的局部 ENU 米制 BoundingBox，
    // 不反算的话 geoBounds 为全 0，会同时破坏 fitBounds 与 resolveAnchor。
    if (![left, right, top, bottom].every(Number.isFinite)) {
      const minX = num('MinX'), maxX = num('MaxX'), minY = num('MinY'), maxY = num('MaxY');
      if ([minX, maxX, minY, maxY].every(Number.isFinite) && hasPosition) {
        const kx = METERS_PER_DEG_LON_EQUATOR * Math.cos((posY * Math.PI) / 180);
        if (kx > 1e-6) {
          left = posX + minX / kx;
          right = posX + maxX / kx;
          bottom = posY + minY / METERS_PER_DEG_LAT;
          top = posY + maxY / METERS_PER_DEG_LAT;
        }
      }
    }

    // `<Files>` 块里 FileName 与 BoundingSphere 配对，保留包围球以支持 S3M 1.x 懒根加载。
    const tiles: Array<{
      url: string;
      boundingSphere?: { center: { x: number; y: number; z: number }; radius: number };
    }> = [];
    const seenTiles = new Set<string>();
    for (const body of xmlBlocks(trimmed, 'Files')) {
      const url = xmlTag(body, 'FileName');
      if (!isValidTileUrl(url) || seenTiles.has(url)) continue;
      seenTiles.add(url);

      const tile: (typeof tiles)[number] = { url };
      const bs = xmlBlock(body, 'BoundingSphere');
      if (bs) {
        const tagNum = (tag: string): number => parseFloat(xmlTag(bs, tag) ?? '');
        const cx = tagNum('CenterX'), cy = tagNum('CenterY'), cz = tagNum('CenterZ'), radius = tagNum('Radius');
        // CenterZ 是绝对高程，position.z 是成果原点高程，先归到数据集局部 ENU。
        if ([cx, cy, cz, radius].every(Number.isFinite) && radius > 0) {
          tile.boundingSphere = { center: { x: cx, y: cy, z: cz - posZ }, radius };
        }
      }
      tiles.push(tile);
    }

    // 兜底：不带 `<Files>` 包装的老格式只有裸 `<FileName>`，按原口径补进来
    for (const url of xmlAllTags(trimmed, 'FileName')) {
      if (!isValidTileUrl(url) || seenTiles.has(url)) continue;
      seenTiles.add(url);
      tiles.push({ url });
    }

    // SuperMapCache 用 MinHeight/MaxHeight 声明成果的高程范围（米）。
    // 不读出来的话 align: 'bottom' 无从计算 —— 这类 OSGB 数据的 z 是从 120m 起飞的，
    // 不贴地就会整片悬在地图上方，斜视下看起来像散在别处的碎片。
    const minH = num('MinHeight');
    const maxH = num('MaxHeight');

    return {
      fileType: tagVal('FileType') ?? undefined,
      // 地形/影像缓存的判别字段（见 classifyDatasetKind）：FileExtentName=Terrainz 是地形，
      // <sml:Type>Image</sml:Type> 是影像（影像的 FileExtentName 是 jpg_png 这种扩展名样式，不可靠）
      fileExtentName: tagVal('FileExtentName') ?? undefined,
      cacheType: tagVal('Type') ?? undefined,
      // 仅在 XML 确实给出 <Position>（或 <X>/<Y>）时才写入 position：
      // 缺省时硬填 (0,0) 会让 resolveAnchor 误以为声明了原点在几内亚湾，
      // 与正常 geoBounds 对比后刷大量「position 与 geoBounds 不一致」假警告。
      ...(hasPosition ? { position: { x: posX, y: posY, z: posZ, units: 'Degree' } } : {}),
      geoBounds: { left, right, top, bottom },
      // 单边缺失时用已知的那一边补齐：`{min: 120, max: NaN}` 会被
      // `computeAlignOffset` 的 `-(min+max)/2` 变成 NaN，整片模型高度变成 NaN
      // （变换矩阵里出现 NaN 后，这块网格直接被 GPU 丢弃）。单边声明本来就是
      // 「我只知道一端」，把另一端视作同一值是最小可用的解释。
      heightRange:
        Number.isFinite(minH) || Number.isFinite(maxH)
          ? {
              min: Number.isFinite(minH) ? minH : maxH,
              max: Number.isFinite(maxH) ? maxH : minH,
            }
          : undefined,
      rootTiles: tiles,
      tiles,
    };
  }
  return JSON.parse(trimmed) as Record<string, unknown>;
}

/**
 * 按 config 的类型标记识别数据集类别。
 *
 * 同一个 `…/datas/<名>/config` URL 底下可能是模型、地形、影像三种完全不同的缓存
 * （FORMAT-NOTES 第二章）。地形/影像是按 Level0 金字塔寻址的栅格缓存，**没有瓦片清单**，
 * 当模型加载只会一路走到「配置中缺少 root tile」，把「类型不支持」伪装成「配置缺字段」
 * （issue #7：混合服务第一个数据集 beijingdem 是 Terrainz 地形缓存）。
 *
 * 判别字段取自实测（supermapol 3D-OlympicGreen_Plan，2026-10-30）：
 *   地形 XML： FileExtentName = Terrainz
 *   影像 XML： FileExtentName = jpg_png（扩展名样式，不可靠）+ Type = Image
 *   模型 XML： FileType = OSGBFile / OSGBCacheFile，无 FileExtentName / Type
 *
 * 保守原则：只有认出确凿的非模型标记才判 terrain / imagery，其余（含 JSON 配置、
 * 无标记的 XML）一律 'model' —— 保证「认不出」时行为与旧版一致（不变式 ①）。
 */
export function classifyDatasetKind(config: Record<string, unknown> | null | undefined): DatasetKind {
  if (!config || typeof config !== 'object') return 'model';
  const ext = String(config.fileExtentName ?? '').trim().toLowerCase();
  const cacheType = String(config.cacheType ?? '').trim().toLowerCase();
  const fileType = String(config.fileType ?? '').trim().toLowerCase();
  if (ext === 'terrainz' || ext === 'terrain' || cacheType === 'dem' || fileType === 'osgbterrainfile') {
    return 'terrain';
  }
  if (cacheType === 'image') return 'imagery';
  return 'model';
}

/** 拼一句能区分 config 形态的上下文（FileExtentName / Type / fileType / dataType），供报错使用 */
export function configTypeHint(config: Record<string, unknown>): string {
  const parts: string[] = [];
  if (config.fileExtentName) parts.push(`FileExtentName=${config.fileExtentName}`);
  if (config.cacheType) parts.push(`Type=${config.cacheType}`);
  if (config.fileType) parts.push(`fileType=${config.fileType}`);
  if (config.dataType) parts.push(`dataType=${config.dataType}`);
  return parts.length ? parts.join(', ') : '无类型标记';
}

/**
 * 从 config 的 `extensions.attachFiles` 里挑出数据集级水面特效文件（`*.water`）。
 *
 * 实测形态（supermapol 3D-CBD-2 / datas/Lake@CBD）：
 * ```json
 * "extensions": { "attachFiles": [ { "attachFile": "955833.water" } ] }
 * ```
 *
 * 返回**文件名**而不是绝对 URL：URL 由调用方按 configUrl 解析（和 rootTiles 同一条规则），
 * 这样本函数保持纯函数、可单测。没有 .water 附件时返回 `null` —— 调用方据此完全不发请求。
 */
export function readWaterAttachFile(config: Record<string, unknown> | null | undefined): string | null {
  const ext = config?.extensions as { attachFiles?: unknown } | null | undefined;
  const files = ext?.attachFiles;
  if (!Array.isArray(files)) return null;
  for (const f of files) {
    if (!f || typeof f !== 'object') continue;
    const name = (f as { attachFile?: unknown }).attachFile;
    if (typeof name === 'string' && /\.water$/i.test(name.trim())) return name.trim();
  }
  return null;
}

/** 从 configUrl 里抠出数据集名（…/datas/<名>/config）；抠不出就原样返回，报错时能对上服务里的数据集 */
export function datasetNameOf(configUrl: string): string {
  const m = /\/datas\/([^/?#]+)/i.exec(configUrl);
  if (!m) return configUrl;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return m[1]!;
  }
}

/**
 * 定位锚点。规范里 position 是局部 ENU 坐标系原点，
 * 但实际数据里 position 偶尔是生产时的占位值（与 geoBounds 不符），
 * 所以这里做一次一致性检查，不一致就退回 geoBounds 中心。
 *
 * 前提是 geoBounds 真的可用：OSGB/SuperMapCache 这类配置只给米制局部包围盒，
 * 全 0 的退化框不能反过来否定一个正常的 position —— 那等于把模型甩到 (0,0)。
 */
export function resolveAnchor(config: Record<string, unknown>): Anchor {
  const raw = config.position as
    | {
        point3D?: { x: number; y: number; z?: number };
        x?: number;
        y?: number;
        z?: number;
        units?: string;
        unit?: string;
      }
    | undefined;
  const p = raw?.point3D ?? (raw as { x: number; y: number; z?: number } | undefined);
  const okP = !!p && Number.isFinite(p.x) && Number.isFinite(p.y);
  const b = usableGeoBounds(config.geoBounds);
  const centerLon = b ? (b.left + b.right) / 2 : undefined;
  const centerLat = b ? (b.bottom + b.top) / 2 : undefined;
  // ENU 原点在椭球面上，position.z 就是它的高度；用 heightRange.min 会引入垂直偏移
  const z = typeof p?.z === 'number' && Number.isFinite(p.z) ? p.z : 0;

  if (!okP) return { lon: centerLon ?? 0, lat: centerLat ?? 0, height: 0 };

  // 两种写法都得认：老数据是 position.units，v3.01 起改成了 position.unit。
  // 大小写不敏感：`Degree` / `degree` / `DEGREE` 在同一批数据里都出现过，
  // 旧实现按严格等于比较，后两种会被当成「米」—— 经纬度被原样当米算，位置全错。
  const units = String(raw?.units ?? raw?.unit ?? 'Degree').trim();
  if (units.toLowerCase() !== 'degree') return { lon: p!.x!, lat: p!.y!, height: z };

  const offLon = centerLon === undefined ? 0 : Math.abs(p!.x! - centerLon);
  const offLat = centerLat === undefined ? 0 : Math.abs(p!.y! - centerLat);
  if (offLon > 0.5 || offLat > 0.5) {
    console.warn('[s3m] position 与 geoBounds 不一致，改用 geoBounds 中心作为锚点', {
      position: p,
      geoBounds: b,
    });
    return { lon: centerLon!, lat: centerLat!, height: z };
  }
  return { lon: p!.x!, lat: p!.y!, height: z };
}

/**
 * 读 .scp 的空间参考字段。
 *
 * 只做记录与判别：库不引 proj4、不做 EPSG 反算——按超图官方 JS SDK 的口径，
 * 投影由生产端负责，运行时最多按 `position.unit` 决定「要不要再投一次」
 * （S3M_JS/S3M_module/S3MTiles/S3MTilesLayer.js:410-425）。这里把信息暴露出来，
 * 让上层能识别「这份数据不是经纬度」，而不是等模型被摆到大西洋才纳闷。
 */
export function readSpatialReference(config: Record<string, unknown>): SpatialReference {
  const rawCrs = config.crs;
  const crs =
    typeof rawCrs === 'string' && rawCrs.trim()
      ? rawCrs.trim()
      : typeof rawCrs === 'number' && Number.isFinite(rawCrs)
        ? `epsg:${rawCrs}`
        : null;

  let epsg: number | null = null;
  if (crs) {
    const m = /^epsg\s*:\s*(\d+)/i.exec(crs);
    if (m) epsg = Number(m[1]);
  }

  const pos = config.position as { units?: unknown; unit?: unknown } | null | undefined;
  const rawUnit = pos?.units ?? pos?.unit;
  const unit = typeof rawUnit === 'string' && rawUnit.trim() ? rawUnit.trim() : null;

  const ext = config.extensions as { crs?: unknown } | null | undefined;
  const wkt = ext && typeof ext === 'object' && typeof ext.crs === 'string' ? ext.crs : null;

  // 只有明确的米制单位才算非地理数据；缺字段按旧行为（经纬度）兜底
  const isGeographic = unit === null || !/^(meter|metre|m)s?$/i.test(unit);
  return { crs, epsg, unit, wkt, isGeographic };
}

function normalizeOverride(o: AnchorOverride): Required<AnchorOverride> {
  const lon = o?.lon;
  const lat = o?.lat;
  const height = o?.height;
  if (typeof lon !== 'number' || !Number.isFinite(lon) || Math.abs(lon) > 180) {
    throw new RangeError('[s3m] anchorOverride.lon 必须是 [-180, 180] 内的有限数（度）');
  }
  if (typeof lat !== 'number' || !Number.isFinite(lat) || Math.abs(lat) > 90) {
    throw new RangeError('[s3m] anchorOverride.lat 必须是 [-90, 90] 内的有限数（度）');
  }
  if (height !== undefined && (typeof height !== 'number' || !Number.isFinite(height))) {
    throw new RangeError('[s3m] anchorOverride.height 必须是有限数（米）');
  }
  return { lon, lat, height: height ?? 0 };
}

/**
 * 把「没有地理参考」的数据整体挂到指定经纬度上：改写 position，并把 geoBounds
 * 一起搬过去，否则 `getBounds()` / `fitBounds()` 仍会拿原始米值当经纬度、把镜头
 * 甩到几内亚湾。
 *
 * 顶点不动：它们本来就是相对 position 原点的局部 ENU 米，换原点后照常使用。
 * 不修改入参，返回新 config —— App 还能拿原始 config 做诊断。
 */
export function applyAnchorOverride(
  config: Record<string, unknown>,
  override: AnchorOverride
): Record<string, unknown> {
  const { lon, lat, height } = normalizeOverride(override);
  const ref = readSpatialReference(config);
  const src = resolveAnchor(config);
  // 这里必须用**形状**校验而不是 `usableGeoBounds`：平面数据的框是米，
  // 必然超出 ±180/±90，用后者门控等于「永远不转换」—— geoBounds 残留原始米值，
  // `getBounds()` / `fitBounds()` 把米当经纬度用，镜头直接飞到几内亚湾。
  const b = shapeValidBounds(config.geoBounds);

  let geoBounds: unknown = config.geoBounds;
  if (b) {
    // 平面数据的框是米：相对原点的偏移按等距圆柱近似换算成度，与 OSGB XML
    // 的 BoundingBox 反算用同一套系数。地理数据的框本来就是度：只平移不缩放，
    // 否则跨度会被当成米压扁。
    const kx = METERS_PER_DEG_LON_EQUATOR * Math.max(Math.cos((lat * Math.PI) / 180), 1e-6);
    const ky = METERS_PER_DEG_LAT;
    const toDeg = (v: number, horizontal: boolean) =>
      ref.isGeographic ? v : v / (horizontal ? kx : ky);
    const cx = (b.left + b.right) / 2 - src.lon;
    const cy = (b.bottom + b.top) / 2 - src.lat;
    const hw = (b.right - b.left) / 2;
    const hh = (b.top - b.bottom) / 2;
    geoBounds = {
      left: lon + toDeg(cx - hw, true),
      right: lon + toDeg(cx + hw, true),
      bottom: lat + toDeg(cy - hh, false),
      top: lat + toDeg(cy + hh, false),
    };
    // 换算结果仍要落在经度/纬度范围内，否则说明这份 config 的框根本不是地理数据
    // （例如「地理」标记 + 米值）。与其把一串越界数字交给 `getBounds()`，不如
    // 保留原值 —— 调用方至少能看出异常，而不是被一个看似合法的框骗过去。
    if (!usableGeoBounds(geoBounds)) geoBounds = config.geoBounds;
  }

  return {
    ...config,
    position: { point3D: { x: lon, y: lat, z: height }, unit: 'Degree' },
    geoBounds,
  };
}

/**
 * 若 `.scp` 声明了受支持的投影坐标系（如 Web Mercator / CGCS2000 高斯-克吕格 / UTM）
 * 且坐标单位为米，则将 `position` 与 `geoBounds` 自动反算为经纬度并返回一个新 config。
 * 无法反算或已是地理坐标系时返回 `null`（不修改入参）。
 */
export function reprojectConfigToGeographic(
  config: Record<string, unknown>
): Record<string, unknown> | null {
  const ref = readSpatialReference(config);
  if (ref.isGeographic || !isSupportedProjectedEpsg(ref.epsg)) return null;
  const epsg = ref.epsg!;

  const rawPos = config.position as
    | { point3D?: { x: number; y: number; z?: number }; x?: number; y?: number; z?: number }
    | undefined;
  const p = rawPos?.point3D ?? (rawPos as { x?: number; y?: number; z?: number } | undefined);
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;

  const projected = projectToLonLat(epsg, p.x!, p.y!);
  if (!projected) return null;

  const b = shapeValidBounds(config.geoBounds);
  let geoBounds: unknown = config.geoBounds;
  if (b) {
    const sw = projectToLonLat(epsg, b.left, b.bottom);
    const ne = projectToLonLat(epsg, b.right, b.top);
    if (sw && ne) {
      geoBounds = {
        left: Math.min(sw.lon, ne.lon),
        right: Math.max(sw.lon, ne.lon),
        bottom: Math.min(sw.lat, ne.lat),
        top: Math.max(sw.lat, ne.lat),
      };
    }
  }

  return {
    ...config,
    position: {
      point3D: {
        x: projected.lon,
        y: projected.lat,
        z: typeof p.z === 'number' && Number.isFinite(p.z) ? p.z : 0,
      },
      unit: 'Degree',
    },
    geoBounds,
  };
}
