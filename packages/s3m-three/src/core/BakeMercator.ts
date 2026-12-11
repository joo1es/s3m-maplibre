/**
 * 全球大尺度精确 Web 墨卡托烘焙（issue #15）。
 *
 * ## 背景与原理
 *
 * S3M 场景通常只有一个切平面：`_enuMatrix` 用场景锚点纬度的常量 `meterInMercator`
 * 把整个场景缩放进 Web 墨卡托。但在跨度超过几十公里的全球或大区域场景中，
 * 墨卡托投影比例随纬度变化（k = 1 / cos(φ)）。
 * 即使有 `perTilePlacement`（issue #12）按瓦片重置了原点与缩放，瓦片内部仍然存在
 * 线性切平面与真实墨卡托投影之间的微小残差。
 *
 * 烘焙方案：
 * 1. 预先或在组装瓦片几何时，逐顶点计算其精确的 Web 墨卡托坐标；
 * 2. 减去瓦片中心的精确墨卡托坐标，得到相对于瓦片中心的相对偏移量 `aMercatorOffset`（float32）；
 * 3. 为什么是相对偏移：
 *    Web 墨卡托全局坐标在 0..1 之间，若直接用 float32（24 位尾数）存储绝对坐标，
 *    分辨率约为 40000000 / 2^24 ≈ 2.38 米；
 *    若改为相对瓦片中心（瓦片半径通常 <= 100 km），float32 尾数精度可达：
 *    100000 / 2^24 ≈ 0.0059 米（小于 6 毫米），常规 2 km 瓦片下更是达到 0.1 毫米以内。
 * 4. 着色器重构：
 *    顶点着色器在局部对象空间中还原出抵消瓦片尺度与中心平移后的坐标：
 *    `transformed = uTilePivot + vec3(aMercatorOffset.x, -aMercatorOffset.y, aMercatorOffset.z) * uInvTileScale;`
 *    其中 `uInvTileScale = 1 / (sScene * k) = 1 / sTile`。
 *    经过瓦片矩阵变换与 `_enuMatrix` 缩放平移后，刚好恒等于真实的世界墨卡托坐标，误差 < 1 cm。
 */

import {
  enuToLngLat as geoEnuToLngLat,
  mercatorFromLngLat,
  MERCATOR_R,
  WGS84_A,
  WGS84_E2,
  wrapLon,
} from '../render/GeoAdapter.js';

/** 超过此半径（米）的瓦片在未指定参数时自动开启墨卡托烘焙（25 km） */
export const AUTO_BAKE_RADIUS_THRESHOLD = 25000;

export interface TileAnchorLike {
  lon: number;
  lat: number;
  height?: number;
}

export interface TileCenterLike {
  x: number;
  y: number;
  z?: number;
}

/** Web 墨卡托的极限纬度：超过它 y = 0.5 - log((1+sin)/(1-sin))/4π 会变成 ±Infinity */
const MERCATOR_MAX_LAT = 85.051129;

/**
 * 纬度钳制到墨卡托可表示范围。
 *
 * `enuToLngLat` 对大跨度北向偏移会算出超过 90° 的纬度（极区场景、或者锚点本身就在
 * 高纬），`mercatorFromLngLat` 在 ±90° 处 `log((1+sin)/(1-sin))` 是 ±Infinity ——
 * 偏移量跟着变 Infinity，整块瓦片的顶点被送到无穷远（表现为「那块地整个消失」）。
 */
function clampMercatorLat(lat: number): number {
  if (!Number.isFinite(lat)) return 0;
  return Math.max(-MERCATOR_MAX_LAT, Math.min(MERCATOR_MAX_LAT, lat));
}

/**
 * 局部 ENU 偏移（东, 北 米）→ 经纬度（对接 GeoAdapter 的 WGS84 高精度模型）。
 */
export function enuToLngLat(anchor: TileAnchorLike, east: number, north: number): [number, number] {
  return geoEnuToLngLat(anchor.lon, anchor.lat, east, north);
}

/**
 * 逐顶点计算 Web 墨卡托相对于瓦片中心的偏移量。
 *
 * @param positions 顶点位置数组（x, y, z...）
 * @param vertexCount 顶点数
 * @param tileAnchor 数据集/瓦片地理锚点
 * @param tileCenter 瓦片中心在数据集局部 ENU 中的位置（米）
 * @param stride 每个顶点的分量数（默认为 3）
 * @param target 可选的复用 Float32Array
 * @returns 长度为 vertexCount * 3 的 Float32Array，存 [dx, dy, dz, ...]
 */
export function bakeMercatorOffsets(
  positions: ArrayLike<number>,
  vertexCount: number,
  tileAnchor: TileAnchorLike,
  tileCenter: TileCenterLike,
  stride = 3,
  target?: Float32Array
): Float32Array {
  // `positions` 长度必须够：不够时 `positions[idx]` 是 undefined，
  // 后面 `undefined - x` 会把整段偏移写成 NaN（顶点全部飞到 NaN 位置）。
  if (vertexCount <= 0) return new Float32Array(0);
  if (!Number.isInteger(stride) || stride < 3) {
    throw new Error(`[s3m] bakeMercatorOffsets: 非法 stride=${stride}（必须为 >= 3 的整数）`);
  }
  const need = (vertexCount - 1) * stride + 3;
  if (positions.length < need) {
    throw new Error(
      `[s3m] bakeMercatorOffsets: positions 长度不足（需要 ${need}，实际 ${positions.length}，stride=${stride}）`
    );
  }

  const out = target && target.length >= vertexCount * 3 ? target : new Float32Array(vertexCount * 3);

  const anchorLon = tileAnchor.lon;
  const anchorLat = tileAnchor.lat;
  const anchorHeight = tileAnchor.height ?? 0;

  const centerAlt = anchorHeight + (tileCenter.z ?? 0);
  const [centerLon, centerLat] = enuToLngLat(tileAnchor, tileCenter.x, tileCenter.y);
  const cMerc = mercatorFromLngLat(centerLon, clampMercatorLat(centerLat), centerAlt);
  const cx = cMerc.x;
  const cy = cMerc.y;
  const cz = cMerc.z;

  // 提纯循环不变量并标量内联 enuToLngLat + mercatorFromLngLat(x, y, z)，
  // 消除每顶点 [lon, lat] + 9 字段对象分配与 4 次冗余曲率半径计算
  const DEG2RAD = Math.PI / 180;
  const RAD2DEG = 180 / Math.PI;
  const INV_360 = 1 / 360;
  const QUART_INV_PI = 0.25 / Math.PI;
  const INV_2PI_R = 1 / (2 * Math.PI * MERCATOR_R);
  const A_ONE_MINUS_E2 = WGS84_A * (1 - WGS84_E2);
  const MAX_LAT_RAD = MERCATOR_MAX_LAT * DEG2RAD;

  const lat0 = anchorLat * DEG2RAD;
  const sin0 = Math.sin(lat0);
  const w0 = 1 - WGS84_E2 * sin0 * sin0;
  const invM0 = (w0 * Math.sqrt(w0)) / A_ONE_MINUS_E2;

  for (let i = 0; i < vertexCount; i++) {
    const idx = i * stride;
    const vx = positions[idx];
    const vy = positions[idx + 1];
    const vz = positions[idx + 2] ?? 0;

    // 1. enuToLngLat（WGS84 椭球中点迭代）
    const latMid = lat0 + vy * invM0 * 0.5;
    const sinMid = Math.sin(latMid);
    const wMid = 1 - WGS84_E2 * sinMid * sinMid;
    const M_mid = A_ONE_MINUS_E2 / (wMid * Math.sqrt(wMid));
    const latRad = lat0 + vy / M_mid;

    const sinLat = Math.sin(latRad);
    const cosLat = Math.cos(latRad);
    const N_lat = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    const dLon = Math.abs(cosLat) < 1e-12 ? 0 : vx / (N_lat * cosLat);
    let lon = anchorLon + dLon * RAD2DEG;
    if (lon < -180 || lon > 180) lon = wrapLon(lon);

    // 2. clampMercatorLat + mercatorFromLngLat (x, y, z)
    let clampedRad: number;
    if (!Number.isFinite(latRad)) clampedRad = 0;
    else if (latRad > MAX_LAT_RAD) clampedRad = MAX_LAT_RAD;
    else if (latRad < -MAX_LAT_RAD) clampedRad = -MAX_LAT_RAD;
    else clampedRad = latRad;

    const sinClamped = clampedRad === latRad ? sinLat : Math.sin(clampedRad);
    const cosClamped = clampedRad === latRad ? cosLat : Math.cos(clampedRad);
    const safeCos = Math.max(Math.abs(cosClamped), 1e-12);

    const mx = (180 + lon) * INV_360;
    const my = 0.5 - Math.log((1 + sinClamped) / (1 - sinClamped)) * QUART_INV_PI;
    const mz = (anchorHeight + vz) * (INV_2PI_R / safeCos);

    const o = i * 3;
    out[o] = mx - cx;
    out[o + 1] = my - cy;
    out[o + 2] = mz - cz;
  }

  return out;
}
