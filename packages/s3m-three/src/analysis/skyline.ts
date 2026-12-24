/**
 * 天际线：从一张「从相机看出去」的深度图，按列抽出天际线曲线。
 *
 * 为什么是「按列」：天际线在屏幕上就是每列最上面那个几何像素的轮廓。
 * 所以不需要额外的几何体 —— 一次深度 pass + 一次逐列扫描就够了，
 * 结果直接是一串（方位角，仰角），画成 2D 曲线比生成 3D 多边形便宜得多。
 *
 * 只做数学，不碰 WebGL：深度图由 `render/analysis/DepthPass` 产出。
 */
import { azimuthElevation, pixelToNdc, unpackRGBADepth, unprojectNdc } from './depth.js';
import type { Vec3 } from './measure.js';

export interface SkylineArgs {
  /** RGBA8 深度图（three 的 RGBADepthPacking） */
  rgba: ArrayLike<number>;
  width: number;
  height: number;
  /** 视图投影矩阵的逆（列主序，与 `THREE.Matrix4.elements` 同序） */
  inverseViewProj: ArrayLike<number>;
  /** 相机在场景 ENU 里的位置 */
  cameraPos: Vec3;
  /**
   * 背景判定阈值：深度 >= 它的像素视为天空（默认 0.9999）。
   * 用 0.9999 而不是 1：远处地平线可能因为精度落在 0.99999 上。
   */
  skyDepth?: number;
  /** 每隔多少列取一次（默认 1，即逐列） */
  step?: number;
}

export interface SkylineResult {
  /** 方位角（度，0 = 正北，顺时针），长度 = ceil(width / step) */
  azimuths: Float32Array;
  /** 对应列的仰角（度，0 = 水平） */
  elevations: Float32Array;
  /** 整条天际线的最大仰角（度） */
  maxElevation: number;
  /** 最小仰角（度）；全是天空时为 0 */
  minElevation: number;
  /** 没有几何、直通天空的列占比（0~1）—— 开敞度的最粗口径 */
  openRatio: number;
  /**
   * 每列天际线在**屏幕上的位置**（归一化 0~1，左上角为原点），
   * 布局是 `[x0, y0, x1, y1, …]`，长度 = `cols * 2`。
   *
   * 这是画「地图上的天际线」最直接的输入：深度图本来就是屏幕空间的东西，
   * 换算成角度只是为了给人看，换算回去还会多一次投影误差。
   * 归一化是为了让调用方按自己的画布尺寸缩放（捕获分辨率可以比画布小）。
   */
  screen: Float32Array;
  /**
   * 每列是否有几何（1 = 有，0 = 纯天空）。
   *
   * 画线时要在这里断开：把纯天空的列也连进去，线会横穿天空，
   * 看起来像天际线突然掉到画面底部。
   */
  hasGeometry: Uint8Array;
}

/**
 * 逐列取「最上面的几何像素」，反投影成世界坐标后换算成仰角，
 * 同时记下该像素的归一化屏幕位置（给「在地图上描线」用）。
 *
 * 没有几何的列记 0°（地平线）并计入 `openRatio`，而不是记 -90°：
 * 天际线曲线在地平线处收口，画图时不会突然掉到画面底部。
 */
export function skylineFromDepth(args: SkylineArgs): SkylineResult {
  const { rgba, width, height, inverseViewProj, cameraPos } = args;
  // 尺寸非法时 cols 会是 0/负数，Float32Array 抛 RangeError；截断的 rgba
  // 会让 unpackRGBADepth 读到 undefined → NaN 污染整张结果。宁可返回空结果。
  const w = Number.isFinite(width) ? Math.floor(width) : 0;
  const h = Number.isFinite(height) ? Math.floor(height) : 0;
  if (w <= 0 || h <= 0 || !Number.isFinite(args.step ?? 1)) {
    return {
      azimuths: new Float32Array(0),
      elevations: new Float32Array(0),
      maxElevation: -90,
      minElevation: 90,
      openRatio: 0,
      screen: new Float32Array(0),
      hasGeometry: new Uint8Array(0),
    };
  }
  const skyDepth = Number.isFinite(args.skyDepth) ? args.skyDepth! : 0.9999;
  const step = Math.max(1, Math.floor(args.step ?? 1));
  const cols = Math.ceil(w / step);
  // 只扫描确实有完整 4 字节像素的行/列
  const usableRows = Math.min(h, Math.floor(rgba.length / (w * 4)));
  const usableCols = Math.min(w, Math.floor(rgba.length / 4));

  const azimuths = new Float32Array(cols);
  const elevations = new Float32Array(cols);
  const screen = new Float32Array(cols * 2);
  const hasGeometry = new Uint8Array(cols);
  let maxElevation = -90;
  let minElevation = 90;
  let open = 0;

  // 行主序扫描：按行顺序访问连续内存，消除大分辨率深度图列主序跳跃导致的 CPU 缓存抖动，
  // 且所有有效列均找到首像素后立即早停。
  const foundRow = new Int32Array(cols).fill(-1);
  const foundDepth = new Float32Array(cols);
  let remaining = 0;
  for (let c = 0; c < cols; c++) {
    const x = Math.min(w - 1, c * step);
    if (x < usableCols) remaining++;
  }

  for (let y = 0; y < usableRows && remaining > 0; y++) {
    const rowBase = y * w;
    for (let c = 0; c < cols; c++) {
      if (foundRow[c] !== -1) continue;
      const x = Math.min(w - 1, c * step);
      if (x >= usableCols) continue;
      const depth = unpackRGBADepth(rgba, (rowBase + x) * 4);
      if (!Number.isFinite(depth) || depth >= skyDepth) continue;
      foundRow[c] = y;
      foundDepth[c] = depth;
      remaining--;
    }
  }

  for (let c = 0; c < cols; c++) {
    const x = Math.min(w - 1, c * step);
    screen[c * 2] = (x + 0.5) / w;
    const y = foundRow[c]!;
    if (y === -1) {
      open++;
      screen[c * 2 + 1] = 1; // 贴到画面底部，画线时按 hasGeometry 断开
      // 天空列的 0° 只是画图用的兜底，不是真实观测值：不能拿它去污染
      // min/maxElevation（否则有一列天空就把整幅图的范围拉成 0°）。
      elevations[c] = 0;
      continue;
    }
    const depth = foundDepth[c]!;
    const [ndcX, ndcY] = pixelToNdc(x, y, w, h);
    const targetPt = unprojectNdc(ndcX, ndcY, depth, inverseViewProj);
    // 统一从像素对应的近平面点（depth=0）指向目标点计算视线方向：
    // 透视投影下与 cameraPos → targetPt 严格共线；正交投影下则给出真实平行视线，避免中心针孔畸变。
    const originPt = depth > 1e-6 ? unprojectNdc(ndcX, ndcY, 0, inverseViewProj) : cameraPos;
    const res = azimuthElevation(originPt, targetPt);
    azimuths[c] = res.azimuth;
    const elevation = res.elevation;
    screen[c * 2 + 1] = (y + 0.5) / h;
    hasGeometry[c] = 1;
    elevations[c] = elevation;
    if (elevation > maxElevation) maxElevation = elevation;
    if (elevation < minElevation) minElevation = elevation;
  }

  // 全天空（一列几何都没有）时沿用旧契约：min/max 都是 0°（地平线），
  // 而不是 ±90 这种「无数据」哨兵 —— 画图与既有调用方都按 0 处理。
  const anyGeometry = hasGeometry.some((v) => v !== 0);

  return {
    azimuths,
    elevations,
    maxElevation: anyGeometry ? maxElevation : 0,
    minElevation: anyGeometry ? minElevation : 0,
    openRatio: cols > 0 ? open / cols : 0,
    screen,
    hasGeometry,
  };
}
