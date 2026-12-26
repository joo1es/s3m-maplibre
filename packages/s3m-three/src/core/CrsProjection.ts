/**
 * 常用投影坐标系（EPSG）→ 经纬度（WGS84 / CGCS2000）零依赖精确反算
 *
 * 覆盖国内 GIS 与国际工程三维最常见投影：
 *   - Web Mercator：`EPSG:3857` / `EPSG:900913`
 *   - CGCS2000 高斯-克吕格 3°带（带带号 `4513..4533`，无带号 `4534..4554`）
 *   - CGCS2000 高斯-克吕格 6°带（带带号 `4491..4501`，无带号 `4502..4512`）
 *   - Xian 1980 高斯-克吕格 3°带（`2349..2390`）与 6°带（`2327..2348`）
 *   - Beijing 1954 高斯-克吕格 3°带（`2401..2442`）
 *   - WGS84 UTM 北半球（`32601..32660`）与南半球（`32701..32760`）
 *   - 自定义扩展：`registerCrsConverter(epsg, fn)` 支持挂载 proj4 或业务局部坐标系转换
 */

export type CrsConverterFn = (x: number, y: number) => { lon: number; lat: number } | null;

const customConverters = new Map<number, CrsConverterFn>();

/** 注册自定义 EPSG → 经纬度反算函数；传 null 注销 */
export function registerCrsConverter(epsg: number, fn: CrsConverterFn | null): void {
  if (fn === null) customConverters.delete(epsg);
  else customConverters.set(epsg, fn);
}

interface TransverseMercatorParams {
  a: number;
  invF: number;
  lon0Deg: number;
  k0: number;
  falseEasting: number;
  falseNorthing: number;
}

const ELLIPSOID_CGCS2000 = { a: 6378137.0, invF: 298.257222101 };
const ELLIPSOID_WGS84 = { a: 6378137.0, invF: 298.257223563 };
const ELLIPSOID_XIAN80 = { a: 6378140.0, invF: 298.257 };
const ELLIPSOID_BJ54 = { a: 6378245.0, invF: 298.3 };

function resolveTMParams(epsg: number): TransverseMercatorParams | null {
  // CGCS2000 3°带（带带号 25..45 → 中央经线 75°..135°）
  if (epsg >= 4513 && epsg <= 4533) {
    const zone = 25 + (epsg - 4513);
    return { ...ELLIPSOID_CGCS2000, lon0Deg: zone * 3, k0: 1.0, falseEasting: zone * 1_000_000 + 500_000, falseNorthing: 0 };
  }
  // CGCS2000 3°带（无带号 CM 75°E..135°E）
  if (epsg >= 4534 && epsg <= 4554) {
    const lon0Deg = 75 + (epsg - 4534) * 3;
    return { ...ELLIPSOID_CGCS2000, lon0Deg, k0: 1.0, falseEasting: 500_000, falseNorthing: 0 };
  }
  // CGCS2000 6°带（带带号 13..23 → 中央经线 75°..135°）
  if (epsg >= 4491 && epsg <= 4501) {
    const zone = 13 + (epsg - 4491);
    return { ...ELLIPSOID_CGCS2000, lon0Deg: zone * 6 - 3, k0: 1.0, falseEasting: zone * 1_000_000 + 500_000, falseNorthing: 0 };
  }
  // CGCS2000 6°带（无带号 13..23）
  if (epsg >= 4502 && epsg <= 4512) {
    const zone = 13 + (epsg - 4502);
    return { ...ELLIPSOID_CGCS2000, lon0Deg: zone * 6 - 3, k0: 1.0, falseEasting: 500_000, falseNorthing: 0 };
  }
  // Xian 1980 6°带（带带号 2327..2337 / 无带号 2338..2348）
  if (epsg >= 2327 && epsg <= 2337) {
    const zone = 13 + (epsg - 2327);
    return { ...ELLIPSOID_XIAN80, lon0Deg: zone * 6 - 3, k0: 1.0, falseEasting: zone * 1_000_000 + 500_000, falseNorthing: 0 };
  }
  if (epsg >= 2338 && epsg <= 2348) {
    const zone = 13 + (epsg - 2338);
    return { ...ELLIPSOID_XIAN80, lon0Deg: zone * 6 - 3, k0: 1.0, falseEasting: 500_000, falseNorthing: 0 };
  }
  // Xian 1980 3°带（带带号 2349..2369 / 无带号 2370..2390）
  if (epsg >= 2349 && epsg <= 2369) {
    const zone = 25 + (epsg - 2349);
    return { ...ELLIPSOID_XIAN80, lon0Deg: zone * 3, k0: 1.0, falseEasting: zone * 1_000_000 + 500_000, falseNorthing: 0 };
  }
  if (epsg >= 2370 && epsg <= 2390) {
    const lon0Deg = 75 + (epsg - 2370) * 3;
    return { ...ELLIPSOID_XIAN80, lon0Deg, k0: 1.0, falseEasting: 500_000, falseNorthing: 0 };
  }
  // Beijing 1954 3°带（带带号 2401..2421 / 无带号 2422..2442）
  if (epsg >= 2401 && epsg <= 2421) {
    const zone = 25 + (epsg - 2401);
    return { ...ELLIPSOID_BJ54, lon0Deg: zone * 3, k0: 1.0, falseEasting: zone * 1_000_000 + 500_000, falseNorthing: 0 };
  }
  if (epsg >= 2422 && epsg <= 2442) {
    const lon0Deg = 75 + (epsg - 2422) * 3;
    return { ...ELLIPSOID_BJ54, lon0Deg, k0: 1.0, falseEasting: 500_000, falseNorthing: 0 };
  }
  // WGS84 UTM 北半球（32601..32660）与南半球（32701..32760）
  if (epsg >= 32601 && epsg <= 32660) {
    const zone = epsg - 32600;
    return { ...ELLIPSOID_WGS84, lon0Deg: zone * 6 - 183, k0: 0.9996, falseEasting: 500_000, falseNorthing: 0 };
  }
  if (epsg >= 32701 && epsg <= 32760) {
    const zone = epsg - 32700;
    return { ...ELLIPSOID_WGS84, lon0Deg: zone * 6 - 183, k0: 0.9996, falseEasting: 500_000, falseNorthing: 10_000_000 };
  }
  return null;
}

/** 横轴墨卡托（Snyder / EPSG Guidance Note 7-2 级数展开）精确反算，精度 < 1mm */
function inverseTransverseMercator(x: number, y: number, p: TransverseMercatorParams): { lon: number; lat: number } {
  const f = 1 / p.invF;
  const e2 = 2 * f - f * f;
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  const ep2 = e2 / (1 - e2);

  const dx = x - p.falseEasting;
  const dy = y - p.falseNorthing;
  const M = dy / p.k0;

  const mu = M / (p.a * (1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const e1_2 = e1 * e1;
  const e1_3 = e1_2 * e1;
  const e1_4 = e1_3 * e1;

  // 底点纬度 φ1
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1_3) / 32) * Math.sin(2 * mu) +
    ((21 * e1_2) / 16 - (55 * e1_4) / 32) * Math.sin(4 * mu) +
    ((151 * e1_3) / 96) * Math.sin(6 * mu) +
    ((1097 * e1_4) / 512) * Math.sin(8 * mu);

  const sinP = Math.sin(phi1);
  const cosP = Math.cos(phi1);
  const tanP = Math.tan(phi1);

  const C1 = ep2 * cosP * cosP;
  const T1 = tanP * tanP;
  const sin2 = sinP * sinP;
  const N1 = p.a / Math.sqrt(1 - e2 * sin2);
  const R1 = (p.a * (1 - e2)) / Math.pow(1 - e2 * sin2, 1.5);
  const D = dx / (N1 * p.k0);

  const D2 = D * D;
  const D3 = D2 * D;
  const D4 = D3 * D;
  const D5 = D4 * D;
  const D6 = D5 * D;

  const latRad =
    phi1 -
    ((N1 * tanP) / R1) *
      (D2 / 2 -
        ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D4) / 24 +
        ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * D6) / 720);

  const lonRad =
    (p.lon0Deg * Math.PI) / 180 +
    (D -
      ((1 + 2 * T1 + C1) * D3) / 6 +
      ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * D5) / 120) /
      cosP;

  return {
    lon: (lonRad * 180) / Math.PI,
    lat: (latRad * 180) / Math.PI,
  };
}

/** 是否为内置或已注册的投影 EPSG 代码 */
export function isSupportedProjectedEpsg(epsg: number | null | undefined): boolean {
  if (typeof epsg !== 'number' || !Number.isInteger(epsg)) return false;
  if (customConverters.has(epsg)) return true;
  if (epsg === 3857 || epsg === 900913) return true;
  return resolveTMParams(epsg) !== null;
}

/** 将投影坐标 (x, y)（米）反算为经纬度 (lon, lat)（度）；不支持的 EPSG 返回 null */
export function projectToLonLat(epsg: number, x: number, y: number): { lon: number; lat: number } | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const custom = customConverters.get(epsg);
  if (custom) return custom(x, y);

  if (epsg === 3857 || epsg === 900913) {
    const R = 6378137.0;
    const lon = ((x / R) * 180) / Math.PI;
    const lat = ((2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * 180) / Math.PI;
    if (Math.abs(lon) > 180 || Math.abs(lat) > 90) return null;
    return { lon, lat };
  }

  const tm = resolveTMParams(epsg);
  if (!tm) return null;
  const res = inverseTransverseMercator(x, y, tm);
  if (!Number.isFinite(res.lon) || !Number.isFinite(res.lat)) return null;
  if (Math.abs(res.lon) > 180 || Math.abs(res.lat) > 90) return null;
  return res;
}
