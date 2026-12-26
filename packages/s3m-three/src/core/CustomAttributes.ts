import type { VertexAttribute, VertexPackage } from './types.js';

/**
 * LAS / ASPRS 标准点云分类色带（0~18，其余回退 0 号中性灰）。
 *
 * Draco 与 MeshOpt 点云分类服务（如 3D-PointCloudClassific / 3D-DianYunFenLei）
 * 常不含真实 RGB 顶点色（缺失或全黑占位 `[0, 0, 0, 255]`），颜色语义全在 `classification` /
 * `PointCloudClassCode` 中，由此单一色带统一烘成顶点色。
 */
export const POINT_CLOUD_CLASS_COLORS: ReadonlyArray<readonly [number, number, number]> = [
  [190, 190, 190], // 0 未分类
  [166, 166, 166], // 1 未分类（旧）
  [139, 119, 101], // 2 地面
  [35, 190, 35], // 3 低植被
  [60, 179, 60], // 4 中植被
  [30, 160, 30], // 5 高植被
  [255, 170, 60], // 6 建筑
  [255, 110, 190], // 7 低噪点
  [190, 190, 190], // 8 关键点
  [60, 120, 255], // 9 水面
  [255, 235, 80], // 10 铁轨
  [255, 200, 120], // 11 路面
  [200, 120, 255], // 12 保留
  [255, 120, 255], // 13 线缆
  [255, 235, 60], // 14 导线
  [255, 200, 40], // 15 输电塔
  [120, 200, 255], // 16 桥面
  [200, 160, 255], // 17 桥墩
  [255, 60, 60], // 18 高噪声
];

/**
 * 从 `classification` / `PointCloudClassCode` 原始顶点属性解码每个点的 ASPRS 分类码，
 * 并烘成 RGBA8 顶点色数组（供无色或全黑占位色点云兜底着色）。
 *
 * 兼容两类存储形态：
 * - MeshOpt `POINT_CLASSIFICATION`：4 字节 IEEE-754 float 打包为 `dtype='u8', components=4`；
 * - 标准 / Draco：1 分量 `f32` / `u8` / `u16` / `u32` / `i16` / `i32`。
 */
export function decodePointClassificationRgba8(attr: VertexAttribute, vertexCount: number): Uint8Array | null {
  const data = attr.data;
  if (!data || vertexCount <= 0) return null;
  const dtype: string = attr.dtype ?? 'f32';
  const comps = attr.components ?? 1;
  const bpe = dtype === 'u8' || dtype === 'i8' ? 1 : dtype === 'u16' || dtype === 'i16' ? 2 : dtype === 'f64' ? 8 : 4;
  const itemBytes = comps * bpe;
  const stride = attr.stride ?? itemBytes;
  const offset = attr.offsetInBytes ?? 0;
  if (stride <= 0 || data.byteLength < offset + (vertexCount - 1) * stride + itemBytes) return null;

  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = new Uint8Array(vertexCount * 4);
  const asFloat32Bytes = dtype === 'f32' || (dtype === 'u8' && comps === 4);
  let validCount = 0;

  for (let i = 0; i < vertexCount; i++) {
    const pos = offset + i * stride;
    let raw: number;
    if (asFloat32Bytes) raw = dv.getFloat32(pos, true);
    else if (dtype === 'u8') raw = dv.getUint8(pos);
    else if (dtype === 'i8') raw = dv.getInt8(pos);
    else if (dtype === 'u16') raw = dv.getUint16(pos, true);
    else if (dtype === 'i16') raw = dv.getInt16(pos, true);
    else if (dtype === 'u32') raw = dv.getUint32(pos, true);
    else if (dtype === 'i32') raw = dv.getInt32(pos, true);
    else raw = dv.getFloat64(pos, true);

    const code = Number.isFinite(raw) ? Math.round(raw) : 0;
    if (code >= 0 && code <= 255) validCount++;
    const rgb = POINT_CLOUD_CLASS_COLORS[code] ?? POINT_CLOUD_CLASS_COLORS[0]!;
    const o = i * 4;
    out[o] = rgb[0];
    out[o + 1] = rgb[1];
    out[o + 2] = rgb[2];
    out[o + 3] = 255;
  }

  return validCount > 0 ? out : null;
}

/**
 * 根据 descript（来自瓦片内嵌或 config.json 的 vertexAttributeDescript）
 * 将 custom 扩展属性槽（如 custom0, custom1...）重命名为实际的语义名（如 VertexWeight, TextureCoordMatrix）。
 */
export function applyCustomAttributeSemantics(
  vp: VertexPackage,
  extAttrs?: VertexAttribute[],
  configDescript?: unknown
): void {
  const attrsToRemap = extAttrs ?? vp.vertexAttributes.filter((a) => a.semantic.startsWith('custom'));
  if (attrsToRemap.length === 0) return;

  const descript = vp.customVertexAttribute ?? configDescript;

  for (let i = 0; i < attrsToRemap.length; i++) {
    const attr = attrsToRemap[i]!;
    if (!attr.semantic.startsWith('custom')) continue;
    const slotMatch = attr.semantic.match(/^custom(\d+)$/);
    const slot = slotMatch ? parseInt(slotMatch[1]!, 10) : i;

    let category: string | undefined;

    const resolveCategory = (source: unknown): string | undefined => {
      if (!source || typeof source !== 'object') return undefined;
      if (Array.isArray(source)) {
        const item = source[slot];
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof item.category === 'string') return item.category;
        return undefined;
      }
      for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
        if (v === slot) return k;
      }
      return undefined;
    };

    category = resolveCategory(descript);
    if (!category && configDescript && configDescript !== descript) {
      category = resolveCategory(configDescript);
    }

    if (category) {
      delete vp.attrLocation[attr.semantic];
      delete vp.attrLocation[`a${attr.semantic}`];
      attr.semantic = category;
      const idx = vp.vertexAttributes.indexOf(attr);
      vp.attrLocation[category] = idx;
      vp.attrLocation[`a${category}`] = idx;
    }
  }
}
