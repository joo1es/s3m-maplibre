/**
 * MapLibre / Mapbox 宿主适配
 *
 * 把宿主地图的「世界坐标」能力包装成 s3m-three 的 `GeoAdapter` 接口：
 * 1. 从 map.transform / painter / getProjection 里提取 WorldCoordinateHelper
 *    （自动适配 MapLibre v5+ CRS 体系与自定义投影、平面直角坐标系）；
 * 2. 提不到就回退到标准 Web 墨卡托（MapLibre v4 / Mapbox 的世界坐标就是墨卡托）。
 *
 * 这里只放 MapLibre 相关的东西：鸭子类型的 MapLike、鼠标事件、helper 提取。
 * 纯 three 宿主不需要这个文件 —— 直接用 GeoAdapter 的墨卡托兜底，
 * 或自己实现一个 GeoAdapter 即可。
 */
import { primeVerticalRadius, meridianRadius, mercatorUnitPerMeterUp, type GeoAdapter } from 's3m-three';

/** MapLibre 默认垂直视场角（弧度） */
export const DEFAULT_FOV = 0.6435011087932844;

/** 宿主地图 WorldCoordinateHelper 用到的子集（MapLibre v5+ / Mapbox） */
export interface WorldCoordinateHelperLike {
  name?: string;
  worldFromLngLat(lng: number, lat: number, altitude?: number): { x: number; y: number; z?: number };
  lngLatFromWorld(x: number, y: number): { lng: number; lat: number } | [number, number];
  metersPerWorldUnit?(x: number, y: number): number;
}

/** 宿主地图 transform 上本库读取的子集（MapLibre v5/v6 与 Mapbox 共用） */
interface MapTransformShape {
  /** 注意 fov 在 MapLibre v5 起是「度」，v4 / Mapbox 是「弧度」；弧度用 fovInRadians */
  fov?: number;
  fovInRadians?: number;
  _fov?: number;
  cameraToCenterDistance?: number;
  worldCoordinateHelper?: unknown;
  projection?: { worldCoordinateHelper?: unknown };
}

/** 宿主地图上我们真正用到的能力，MapLibre / Mapbox 的交集 */
export interface MapLike {
  getCanvas(): HTMLCanvasElement;
  triggerRepaint(): void;
  on(type: string, listener: (e: MapMouseEventLike) => void): unknown;
  off(type: string, listener: (e: MapMouseEventLike) => void): unknown;
  getBearing?(): number;
  getFreeCameraOptions?(): { position?: { x: number; y: number; z: number } | null } | null;
  /** MapLibre v6 将 transform 移到了 _camera.transform，v6.20+ 进一步拆出 _camera.projectedCamera */
  _camera?: { projectedCamera?: MapTransformShape; transform?: MapTransformShape };
  transform?: MapTransformShape;
  style?: { projection?: { worldCoordinateHelper?: unknown } };
  getProjection?(): unknown;
  /** 上下文恢复后用于把自定义图层重新加回地图（MapLibre / Mapbox 都有） */
  getLayer?(id: string): unknown;
  addLayer?(layer: unknown): unknown;
  removeLayer?(id: string): unknown;
}

export interface MapMouseEventLike {
  originalEvent?: { clientX: number; clientY: number };
  point?: { x: number; y: number };
}

/**
 * 从宿主地图中提取 WorldCoordinateHelper（自动适配 MapLibre v5+ CRS 体系与自定义投影）
 */
export function extractWorldCoordinateHelper(map: unknown): WorldCoordinateHelperLike | null {
  const m = map as Partial<MapLike> | null | undefined;
  const projectedCamera = m?._camera?.projectedCamera;
  const transform = m?._camera?.transform ?? m?.transform;

  // `map.getProjection()` 在 style 尚未就绪时（图层 onAdd 早于 style.load）会
  // 直接抛 TypeError（内部读 `this.style.projection`）。这里只是「试着找一下更强的
  // 投影描述」，拿不到就走墨卡托回退，绝不能把异常抛给调用方。
  let fromGetProjection: unknown = null;
  if (typeof m?.getProjection === 'function') {
    try {
      fromGetProjection =
        (m.getProjection() as { worldCoordinateHelper?: unknown } | null)?.worldCoordinateHelper ?? null;
    } catch {
      fromGetProjection = null;
    }
  }

  const helper = (
    projectedCamera?.worldCoordinateHelper ??
    projectedCamera?.projection?.worldCoordinateHelper ??
    transform?.worldCoordinateHelper ??
    transform?.projection?.worldCoordinateHelper ??
    m?.style?.projection?.worldCoordinateHelper ??
    fromGetProjection ??
    null
  ) as WorldCoordinateHelperLike | null;

  if (helper && typeof helper.worldFromLngLat === 'function' && typeof helper.lngLatFromWorld === 'function') {
    return helper;
  }
  return null;
}

/**
 * 把宿主地图包装成 s3m-three 的 GeoAdapter。
 * 拿不到 WorldCoordinateHelper 时返回 null，由渲染层回退到标准 Web 墨卡托。
 */
export function createMapLibreGeoAdapter(map: MapLike | null): GeoAdapter | null {
  const helper = extractWorldCoordinateHelper(map);
  if (!helper) return null;
  return {
    worldPointFromLngLat(lng: number, lat: number, altitude = 0) {
      return helper.worldFromLngLat(lng, lat, altitude);
    },
    worldFromLngLat(lng: number, lat: number, altitude = 0) {
      const coord = helper.worldFromLngLat(lng, lat, altitude);
      // 极点钳制：±90° 时 cos 为 0，dLon1m 变 Infinity，差分点直接非法。
      const latSafe = Math.max(-89.9999, Math.min(89.9999, lat));
      const latRad = (latSafe * Math.PI) / 180;
      const N = primeVerticalRadius(latRad);
      const M = meridianRadius(latRad);
      const cosLat = Math.max(Math.abs(Math.cos(latRad)), 1e-12);

      // 差分步长：东向与北向各 1 米对应的经纬度增量（度）
      const dLon1m = (1 / (N * cosLat)) * (180 / Math.PI);
      const dLat1m = (1 / M) * (180 / Math.PI);

      let sEast = 0;
      let sNorth = 0;

      // 1. 优先尝试从宿主 metersPerWorldUnit 提取基准尺度
      if (typeof helper.metersPerWorldUnit === 'function') {
        const mpw = helper.metersPerWorldUnit(coord.x, coord.y);
        if (Number.isFinite(mpw) && mpw > 0) {
          sEast = 1 / mpw;
          const isPlanar = helper.name?.includes('planar');
          sNorth = isPlanar ? sEast : sEast * (N / M);
        }
      }

      // 2. 若未提供 metersPerWorldUnit，通过宿主 worldFromLngLat 差分 1 米反推真实世界单位尺度
      if (sEast === 0 || sNorth === 0) {
        try {
          // 日界线（±180°）附近要往**界内**差分：东邻点越界后被宿主回绕到另一侧，
          // 世界坐标差一下子变成「绕地球一圈」（约 4e7 倍），sEast 直接爆掉，
          // 之后所有瓦片距离全错。1 米的步子东西向等长，取界内那一侧即可。
          const lngProbe = Math.abs(lng + dLon1m) <= 180 ? lng + dLon1m : lng - dLon1m;
          const cEast = helper.worldFromLngLat(lngProbe, lat, altitude);
          const de = Math.hypot(cEast.x - coord.x, cEast.y - coord.y);
          if (Number.isFinite(de) && de > 0 && sEast === 0) sEast = de;

          // 极点同理：超出 ±90° 的纬度是非法输入，退回朝赤道那一侧差分
          const latProbe = Math.abs(lat + dLat1m) <= 90 ? lat + dLat1m : lat - dLat1m;
          const cNorth = helper.worldFromLngLat(lng, latProbe, altitude);
          const dn = Math.hypot(cNorth.x - coord.x, cNorth.y - coord.y);
          if (Number.isFinite(dn) && dn > 0 && sNorth === 0) sNorth = dn;
        } catch {
          // 差分失败时继续下移
        }
      }

      // 3. 兜底退回理论 WGS84 墨卡托尺度
      if (sEast === 0) sEast = 1 / (2 * Math.PI * N * cosLat);
      if (sNorth === 0) sNorth = 1 / (2 * Math.PI * M * cosLat);

      // 竖向优先用宿主自己的高程换算（差分 1 米反推），拿不到就退回**球面** 3857 口径 ——
      // 宿主的 pixelsPerMeter 用的就是球面半径，退回椭球 N 会让楼高多出 0.138%。
      let sUp = mercatorUnitPerMeterUp(latRad);
      try {
        const c1 = helper.worldFromLngLat(lng, lat, altitude + 1);
        const dz = Math.abs((c1.z ?? 0) - (coord.z ?? 0));
        // 必须校验有限性：Infinity > 0 为真，会把 sUp 写成 Infinity，
        // 之后所有高度（含相机位置）一起变 Infinity/NaN。
        if (Number.isFinite(dz) && dz > 0) sUp = dz;
      } catch {
        // 保持球面口径
      }

      return {
        x: coord.x,
        y: coord.y,
        z: coord.z ?? altitude * sUp,
        meterInMercatorEast: sEast,
        meterInMercatorNorth: sNorth,
        meterInMercatorUp: sUp,
        meterInMercator: sEast,
        altitude,
      };
    },
    lngLatFromWorld(x: number, y: number): [number, number] {
      const res = helper.lngLatFromWorld(x, y);
      if (Array.isArray(res)) return [res[0], res[1]];
      if (res && typeof res.lng === 'number' && typeof res.lat === 'number') {
        return [res.lng, res.lat];
      }
      return [0, 0];
    },
  };
}
