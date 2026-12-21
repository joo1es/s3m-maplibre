/**
 * 地理坐标适配器（宿主无关）
 *
 * S3M 顶点是数据集局部 ENU 米制坐标，最终要落到宿主的「世界坐标」体系里
 * （MapLibre 的 Web 墨卡托归一化坐标、纯 three 场景的局部坐标……）。
 * 这个文件只定义接口与默认实现，不依赖任何宿主：
 *
 *   - `GeoAdapter`       —— 宿主需要提供的两个转换函数
 *   - `mercatorFromLngLat` / `lngLatFromMercator` —— 标准 Web 墨卡托换算（WGS84 椭球）
 *   - `worldFromLngLat` / `lngLatFromWorld` —— 带兜底的封装：
 *       有 adapter 用 adapter（自动适配 MapLibre v5+ 任意 CRS / 自定义投影），
 *       没有就平滑回退到标准 Web 墨卡托。
 *   - `enuToLngLat` / `lngLatToEnu` —— WGS84 椭球高精度局部坐标互转
 *
 * MapLibre / Mapbox 的 adapter 实现见 s3m-maplibre 包的 MapLibreGeoAdapter.ts。
 */

/** WGS84 椭球长半轴 a（米） */
export const WGS84_A = 6378137.0;
/** WGS84 椭球扁率 f */
export const WGS84_F = 1 / 298.257223563;
/** WGS84 椭球短半轴 b（米） */
export const WGS84_B = WGS84_A * (1 - WGS84_F);
/** WGS84 椭球第一偏心率平方 e² = 2f - f² ≈ 0.0066943799901413165 */
export const WGS84_E2 = 2 * WGS84_F - WGS84_F * WGS84_F;

/**
 * 球面墨卡托（EPSG:3857）半径（米）。
 *
 * 宿主（MapLibre / Mapbox）算「1 米 = 多少世界单位」用的是**球面**这一个半径：
 * `pixelsPerMeter = mercatorZfromAltitude(1, lat) · worldSize`，而
 * `mercatorZfromAltitude(1, lat) = 1 / (2π · R · cosφ)`。
 * 换算成归一化世界单位就是 `pixelsPerMeter / worldSize = 1/(2πR·cosφ)`。
 */
export const MERCATOR_R = 6378137.0;

/** 保持向下兼容：EARTH_RADIUS 对应 WGS84 长半轴 */
export const EARTH_RADIUS = WGS84_A;

/**
 * 卯酉圈曲率半径 N(φ) = a / √(1 - e² sin²φ)（米）
 */
export function primeVerticalRadius(latRad: number): number {
  const sin = Math.sin(latRad);
  return WGS84_A / Math.sqrt(1 - WGS84_E2 * sin * sin);
}

/**
 * 子午圈曲率半径 M(φ) = a(1 - e²) / (1 - e² sin²φ)^(3/2)（米）
 */
export function meridianRadius(latRad: number): number {
  const sin = Math.sin(latRad);
  const w2 = 1 - WGS84_E2 * sin * sin;
  return (WGS84_A * (1 - WGS84_E2)) / (w2 * Math.sqrt(w2));
}

/**
 * 球面墨卡托的竖向尺度：1 米 = 多少归一化世界单位。
 *
 * **为什么竖向用球面、横向用椭球**：
 *
 * - 横向（x / 北向 y）由**经纬度网格**决定：底图瓦片按经纬度铺，模型顶点的经纬度由
 *   `enuToLngLat`（WGS84 椭球积分）算出，所以「ENU 米 → 墨卡托」这条捷径必须用同一套
 *   `N(φ)` / `M(φ)`，否则模型与底图错开 0.14%（东西）/ 0.26%（南北）。
 * - 竖向（高度）**没有**经纬度约束，它的口径由宿主定：宿主把 z 列乘 `pixelsPerMeter`，
 *   而 `pixelsPerMeter = mercatorZfromAltitude(1, lat) · worldSize` → 归一化后正是
 *   `1/(2π·R·cosφ)`，R 是**球面**半径 6378137。用椭球 N 会让楼高多出 0.138%。
 *
 * 39.9°N：球面 3.25323e-8，椭球 N 3.24875e-8。
 */
export function mercatorUnitPerMeterUp(latRad: number): number {
  return 1 / (2 * Math.PI * MERCATOR_R * Math.max(Math.abs(Math.cos(latRad)), 1e-12));
}

/**
 * Web 墨卡托的有效纬度上限（度）：`atan(sinh(π)) ≈ 85.0511287798`。
 *
 * 纬度取到 ±90° 时 `(1+sin)/(1-sin)` 是 `Infinity` / `0`，`log` 之后 y 直接变成
 * ±Infinity，整条瓦片链与相机定位一起崩。钳到这里就是墨卡托本身的定义域边界
 * （再往外地图本来就不画），不损失任何真实可显示的范围。
 */
export const MERCATOR_MAX_LAT = 85.0511287798;

/** 把经度回绕到 [-180, 180]：`enuToLngLat` 在锚点靠近日界线时会算出 181° 这种值 */
export function wrapLon(lon: number): number {
  if (!Number.isFinite(lon)) return lon;
  if (lon >= -180 && lon <= 180) return lon;
  const w = ((((lon + 180) % 360) + 360) % 360) - 180;
  // -180 与 180 是同一条经线，统一落在 180 一侧，避免往返一次跳 360°
  return w === -180 ? 180 : w;
}

/**
 * 局部 ENU 米坐标 (east, north) → 经纬度 [lon, lat] (度)
 * 基于 WGS84 椭球中点曲率半径反解，在 100 km 范围内误差 < 1 cm。
 */
export function enuToLngLat(
  anchorLon: number,
  anchorLat: number,
  east: number,
  north: number
): [number, number] {
  const lat0 = (anchorLat * Math.PI) / 180;
  const M0 = meridianRadius(lat0);
  // 中点迭代一步：在数百公里尺度即可将纬度子午线积分误差压到亚毫米
  const dLatApprox = north / M0;
  const latMid = lat0 + dLatApprox * 0.5;
  const M_mid = meridianRadius(latMid);
  const HALF_PI = Math.PI * 0.5;
  const latRad = Math.max(-HALF_PI, Math.min(HALF_PI, lat0 + north / M_mid));

  const N_lat = primeVerticalRadius(latRad);
  const cosLat = Math.cos(latRad);
  const dLon = Math.abs(cosLat) < 1e-12 ? 0 : east / (N_lat * cosLat);

  return [wrapLon(anchorLon + (dLon * 180) / Math.PI), (latRad * 180) / Math.PI];
}

/**
 * 经纬度 (lon, lat) → 局部 ENU 米坐标 [east, north]
 * enuToLngLat 的逆运算。
 */
export function lngLatToEnu(
  anchorLon: number,
  anchorLat: number,
  lon: number,
  lat: number
): [number, number] {
  const lat0 = (anchorLat * Math.PI) / 180;
  const lat1 = (lat * Math.PI) / 180;
  const latMid = (lat0 + lat1) * 0.5;
  const north = (lat1 - lat0) * meridianRadius(latMid);

  const N_lat = primeVerticalRadius(lat1);
  const cosLat = Math.cos(lat1);
  // 跨日界线时 `lon - anchorLon` 会是 359° 这种值，直接乘半径等于绕地球一圈（4 万公里）。
  // 先回绕到 [-180, 180] 再换算。
  const dLon = (wrapLon(lon - anchorLon) * Math.PI) / 180;
  const east = dLon * N_lat * cosLat;

  return [east, north];
}

/** 坐标转换结果类型 */
export interface WorldCoordinateResult {
  x: number;
  y: number;
  z: number;
  /** 东向：1 米 = 多少世界单位 (Web Mercator 东西向尺度 1 / (2π N cosφ)) */
  meterInMercatorEast: number;
  /** 北向：1 米 = 多少世界单位 (Web Mercator 南北向尺度 1 / (2π M cosφ)) */
  meterInMercatorNorth: number;
  /** 竖向（高程）：1 米 = 多少世界单位（默认与宿主 pixelsPerMeter 同口径，走球面 3857：1 / (2π R cosφ)，R = 6378137） */
  meterInMercatorUp: number;
  /** 兼容旧代码：等同于 meterInMercatorEast。注意：从原先的正球近似更新为更精准的 WGS84 椭球东向尺度 */
  meterInMercator: number;
  altitude: number;
}

/** 宿主地理坐标系能力：S3M 渲染层用到的就只有这两个方向 */
export interface GeoAdapter {
  /** 经纬度 + 高程 → 归一化世界坐标，并给出「1 米 = 多少世界单位」（含各向异性 East / North） */
  worldFromLngLat(
    lng: number,
    lat: number,
    altitude?: number
  ): WorldCoordinateResult;
  /** 可选轻量版：仅求归一化世界坐标 {x, y}，跳过各向异性尺度差分（供每帧相机 ENU 反算用） */
  worldPointFromLngLat?(
    lng: number,
    lat: number,
    altitude?: number
  ): { x: number; y: number };
  /** 归一化世界坐标 → 经纬度 [lng, lat] */
  lngLatFromWorld(x: number, y: number): [number, number];
}

/** 经纬度 → 墨卡托归一化坐标（世界为 1×1）—— 默认墨卡托兜底（WGS84 椭球曲率半径与各向异性尺度） */
export function mercatorFromLngLat(
  lon: number,
  lat: number,
  altitude = 0
): WorldCoordinateResult {
  // 曲率半径与各向异性尺度仍按**原始纬度**算（口径不变，>85° 的高纬度区也要给出
  // 正确的米制换算），只有 y 坐标需要钳制：极点处 (1+sin)/(1-sin) 是 Infinity / 0，
  // log 之后 y 直接 ±Infinity，整条瓦片链与相机定位一起崩。
  const latRad = (Number.isFinite(lat) ? lat : 0) * (Math.PI / 180);
  const clampedLat = Number.isFinite(lat)
    ? Math.max(-MERCATOR_MAX_LAT, Math.min(MERCATOR_MAX_LAT, lat))
    : 0;
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const safeCosLat = Math.max(Math.abs(cosLat), 1e-12);
  const sinClamped = Math.sin((clampedLat * Math.PI) / 180);

  // 经度回绕：190° 与 -170° 是同一条经线，不回绕的话 x 会跑到 1.028，
  // 跨日界线的场景直接偏出世界范围
  const x = (180 + wrapLon(lon)) / 360;
  const y = 0.5 - (0.25 * Math.log((1 + sinClamped) / (1 - sinClamped))) / Math.PI;

  const N = primeVerticalRadius(latRad);
  const M = meridianRadius(latRad);

  const meterInMercatorEast = 1 / (2 * Math.PI * N * safeCosLat);
  const meterInMercatorNorth = 1 / (2 * Math.PI * M * safeCosLat);
  // 竖向跟宿主口径（球面 3857），横向跟经纬度网格（椭球）。理由见 mercatorUnitPerMeterUp。
  const meterInMercatorUp = mercatorUnitPerMeterUp(latRad);

  return {
    x,
    y,
    z: altitude * meterInMercatorUp,
    meterInMercatorEast,
    meterInMercatorNorth,
    meterInMercatorUp,
    meterInMercator: meterInMercatorEast,
    altitude,
  };
}

/** 墨卡托归一化坐标 → 经纬度 —— 默认墨卡托兜底 */
export function lngLatFromMercator(x: number, y: number): [number, number] {
  // 故意不回绕经度：调用方（MapLibreGeoAdapter 的差分反推、锚点平移补偿）依赖
  // 「x 连续 → lon 连续」，回绕会把世界之外的点突然折回 ±180°，差分出一个假位移
  const lon = x * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
  return [lon, lat];
}

/**
 * 经纬度 + 高程 → 归一化世界坐标与尺度换算。
 * 优先使用宿主 adapter（自动适配 MapLibre v5+ 任意 CRS），
 * 若宿主未就绪或为老版本则平滑回退至标准 Web 墨卡托。
 */
export function worldFromLngLat(
  adapter: GeoAdapter | null,
  lon: number,
  lat: number,
  altitude = 0
): WorldCoordinateResult {
  if (adapter) {
    const res = adapter.worldFromLngLat(lon, lat, altitude);
    const east = res.meterInMercatorEast ?? res.meterInMercator;
    const north = res.meterInMercatorNorth ?? res.meterInMercator ?? east;
    const up = res.meterInMercatorUp ?? east;
    const legacy = res.meterInMercator ?? east;
    return {
      x: res.x,
      y: res.y,
      z: res.z,
      meterInMercatorEast: east,
      meterInMercatorNorth: north,
      meterInMercatorUp: up,
      meterInMercator: legacy,
      altitude: res.altitude,
    };
  }
  return mercatorFromLngLat(lon, lat, altitude);
}

/**
 * 归一化世界坐标 → 经纬度 [lng, lat]
 */
export function lngLatFromWorld(adapter: GeoAdapter | null, x: number, y: number): [number, number] {
  if (adapter) return adapter.lngLatFromWorld(x, y);
  return lngLatFromMercator(x, y);
}

/**
 * 两个世界坐标点之间的场景 ENU 偏移（米）：`[east, north, up]`。
 *
 * 收口全仓唯一的世界坐标差分口径（`tilePlacement`、`DatasetManager.layoutDataset`、`S3MViewer.lngLatToPoint` 共用）：
 * - Web Mercator `[0, 1)` 坐标系跨 ±180° 日界线时自动做 `[-0.5, 0.5]` 最短弧折叠；
 * - 自定义米制平面 CRS（`sEast >= 1e-4`）不触发模 1 折叠，保持原米制位移。
 */
export function worldOffsetToEnu(
  adapter: GeoAdapter | null,
  anchor: {
    x: number;
    y: number;
    z: number;
    meterInMercator: number;
    meterInMercatorEast?: number;
    meterInMercatorNorth?: number;
    meterInMercatorUp?: number;
  },
  target: { x: number; y: number; z: number }
): [number, number, number] {
  const sEast = anchor.meterInMercatorEast ?? anchor.meterInMercator;
  const sNorth = anchor.meterInMercatorNorth ?? anchor.meterInMercator;
  const sUp = anchor.meterInMercatorUp ?? sEast;
  let dx = target.x - anchor.x;
  if ((!adapter || sEast < 1e-4) && Math.abs(dx) > 0.5) {
    dx -= Math.round(dx);
  }
  return [dx / sEast, -(target.y - anchor.y) / sNorth, (target.z - anchor.z) / sUp];
}
