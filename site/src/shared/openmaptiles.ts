/**
 * OpenMapTiles（OpenFreeMap 免 key 托管）矢量底图加载与挂载工具。
 *
 * 为什么不直接把样式 URL 传给 `new Map({ style })`：
 * 1. 远程 style JSON 请求失败或超时（离线 / 弱网）时会阻塞 `style.load` / `load`，
 *    导致 S3M 模型也无法启动加载；采用内联底座样式 + 异步挂载矢量层，模型先出、底图随后铺满，
 *    离线时优雅降级为纯底色。
 * 2. 主 demo 支持运行时在矢量底图、Esri 栅格、天地图、无底图之间无损切换，
 *    不调用 `map.setStyle()`，从而保留已挂载的 S3M custom layer 与地形/正交状态。
 */

export const OPENMAPTILES_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
export const OPENMAPTILES_GLYPHS = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';
export const OPENMAPTILES_SPRITE = 'https://tiles.openfreemap.org/sprites/ofm_f384/ofm';
export const OPENMAPTILES_ATTRIBUTION = '© OpenFreeMap · © OpenMapTiles · © OpenStreetMap contributors';

export interface OpenMapTilesMapLike {
  getSource(id: string): unknown;
  addSource(id: string, spec: any): void;
  removeSource(id: string): void;
  getLayer(id: string): any;
  addLayer(spec: any, beforeId?: string): void;
  removeLayer(id: string): void;
  setLayoutProperty(layerId: string, name: string, value: any): void;
  setPaintProperty?(layerId: string, name: string, value: any): void;
  getPaintProperty?(layerId: string, name: string): any;
}

export interface MountedOpenMapTiles {
  sourceIds: string[];
  layerIds: string[];
}

export interface MountOpenMapTilesOptions {
  styleUrl?: string;
  prefix?: string;
  /** 插在指定层之前（传函数可在异步 fetch 完成后再决定插入点，避免竞态） */
  beforeId?: string | (() => string | undefined);
  hidden?: boolean;
  /** 竞态取消标记：切换底图时将旧挂载请求的 cancelled 置为 true */
  signal?: { cancelled: boolean };
  /** 仅单测注入用，默认走浏览器 fetch 并按 URL 缓存 */
  fetcher?: (url: string) => Promise<any>;
}

const styleCache = new Map<string, Promise<any>>();

/** 拉取并缓存 OpenMapTiles 样式 JSON（失败时不缓存，允许下次重试） */
export function fetchOpenMapTilesStyle(styleUrl: string = OPENMAPTILES_STYLE_URL): Promise<any> {
  const cached = styleCache.get(styleUrl);
  if (cached) return cached;
  const req = fetch(styleUrl).then((res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status} (${styleUrl})`);
    return res.json();
  });
  styleCache.set(styleUrl, req);
  req.catch(() => {
    if (styleCache.get(styleUrl) === req) styleCache.delete(styleUrl);
  });
  return req;
}

/**
 * 给远程 style JSON 的 sources 与非 background layers 统一加前缀，
 * 避免与宿主的 `bg` / `dem` / `osm` / `ofm` / `s3m` 等既有 ID 冲突。
 */
export function prefixStyleSpec(
  rawStyle: any,
  prefix: string = 'omt-'
): { sources: Record<string, any>; layers: any[] } {
  const sources: Record<string, any> = {};
  const layers: any[] = [];
  if (!rawStyle || typeof rawStyle !== 'object') return { sources, layers };

  const rawSources = rawStyle.sources;
  if (rawSources && typeof rawSources === 'object') {
    for (const [id, spec] of Object.entries(rawSources)) {
      if (!spec || typeof spec !== 'object') continue;
      sources[`${prefix}${id}`] = { ...(spec as Record<string, unknown>) };
    }
  }

  const rawLayers = rawStyle.layers;
  if (Array.isArray(rawLayers)) {
    for (const layer of rawLayers) {
      if (!layer || typeof layer !== 'object' || !layer.id) continue;
      // 跳过远程 background 层：宿主自带 `bg`，且地下模式会动态改 `bg` 底色
      if (layer.type === 'background') continue;
      const cloned: any = { ...layer, id: `${prefix}${layer.id}` };
      if (typeof layer.source === 'string' && layer.source) {
        cloned.source = `${prefix}${layer.source}`;
      }
      if (layer.layout && typeof layer.layout === 'object') {
        cloned.layout = { ...layer.layout };
      }
      if (layer.paint && typeof layer.paint === 'object') {
        cloned.paint = { ...layer.paint };
      }
      layers.push(cloned);
    }
  }

  return { sources, layers };
}

/**
 * 异步拉取并挂载 OpenMapTiles 矢量样式图层到 `beforeId` 之前。
 * 离线、请求失败或挂载期间被取消时返回 null，不抛出未捕获异常。
 */
export async function mountOpenMapTiles(
  map: OpenMapTilesMapLike,
  options: MountOpenMapTilesOptions = {}
): Promise<MountedOpenMapTiles | null> {
  const styleUrl = options.styleUrl ?? OPENMAPTILES_STYLE_URL;
  const prefix = options.prefix ?? 'omt-';
  const load = options.fetcher ?? fetchOpenMapTilesStyle;

  let rawStyle: any;
  try {
    rawStyle = await load(styleUrl);
  } catch (err) {
    console.warn('[basemap] OpenMapTiles 样式加载失败，保持纯底色:', err);
    return null;
  }

  if (options.signal?.cancelled) return null;

  const { sources, layers } = prefixStyleSpec(rawStyle, prefix);
  const sourceIds: string[] = [];
  const layerIds: string[] = [];

  for (const [id, spec] of Object.entries(sources)) {
    if (options.signal?.cancelled) {
      unmountOpenMapTiles(map, { sourceIds, layerIds });
      return null;
    }
    try {
      if (!map.getSource(id)) {
        map.addSource(id, spec);
        sourceIds.push(id);
      }
    } catch (err) {
      console.warn(`[basemap] addSource(${id}) 跳过:`, err);
    }
  }

  const beforeId =
    typeof options.beforeId === 'function' ? options.beforeId() : options.beforeId;

  for (const layer of layers) {
    if (options.signal?.cancelled) {
      unmountOpenMapTiles(map, { sourceIds, layerIds });
      return null;
    }
    if (map.getLayer(layer.id)) continue;
    const spec = options.hidden
      ? { ...layer, layout: { ...(layer.layout ?? {}), visibility: 'none' } }
      : layer;
    try {
      map.addLayer(spec, beforeId);
      layerIds.push(layer.id);
    } catch (err) {
      // 跨引擎（如 Mapbox 旧版）遇到不识别的样式表达式时单层跳过，不阻断其余图层
      console.warn(`[basemap] addLayer(${layer.id}) 跳过:`, err);
    }
  }

  return { sourceIds, layerIds };
}

/** 统一切换已挂载 OpenMapTiles 图层的可见性 */
export function setOpenMapTilesVisibility(
  map: OpenMapTilesMapLike,
  mounted: MountedOpenMapTiles | null | undefined,
  visible: boolean
): void {
  if (!mounted) return;
  const vis = visible ? 'visible' : 'none';
  for (const id of mounted.layerIds) {
    if (map.getLayer(id)) {
      map.setLayoutProperty(id, 'visibility', vis);
    }
  }
}

/** 缓存每个已挂载 OpenMapTiles 集合的原始浅色 paint，以便明暗切换无损往返 */
const originalPaintCache = new WeakMap<
  MountedOpenMapTiles,
  Map<string, Record<string, any>>
>();

function darkPaintForLayer(id: string, type: string): Record<string, any> {
  const name = id.toLowerCase();
  if (type === 'fill') {
    if (name.includes('water')) return { 'fill-color': '#0d2447' };
    if (name.includes('building')) {
      return { 'fill-color': '#18284a', 'fill-outline-color': '#243a68' };
    }
    if (
      name.includes('park') ||
      name.includes('grass') ||
      name.includes('wood') ||
      name.includes('forest') ||
      name.includes('landcover')
    ) {
      return { 'fill-color': '#0f1f3a' };
    }
    if (name.includes('landuse') || name.includes('residential') || name.includes('commercial') || name.includes('industrial')) {
      return { 'fill-color': '#0c1730' };
    }
    return { 'fill-color': '#101d38' };
  }
  if (type === 'line') {
    if (name.includes('water')) return { 'line-color': '#14335e' };
    if (name.includes('boundary')) return { 'line-color': '#273d66' };
    if (name.includes('motorway') || name.includes('trunk') || name.includes('primary')) {
      return { 'line-color': '#2a4373' };
    }
    if (name.includes('road') || name.includes('highway') || name.includes('street') || name.includes('bridge') || name.includes('tunnel')) {
      return { 'line-color': '#1e3259' };
    }
    return { 'line-color': '#1a2c4f' };
  }
  if (type === 'symbol') {
    return {
      'text-color': '#8ca3cc',
      'text-halo-color': '#060d1c',
    };
  }
  return {};
}

/**
 * 动态切换已挂载 OpenMapTiles 矢量底图的明暗主题（零网络请求、保留 S3M 图层与正交状态）。
 * 防止深色模式下底图地块/道路/椭球面仍保持高亮白色刺眼对比。
 */
export function setOpenMapTilesTheme(
  map: OpenMapTilesMapLike,
  mounted: MountedOpenMapTiles | null | undefined,
  theme: 'light' | 'dark'
): void {
  if (!mounted || typeof map.setPaintProperty !== 'function') return;

  let saved = originalPaintCache.get(mounted);
  if (!saved) {
    saved = new Map();
    originalPaintCache.set(mounted, saved);
  }

  for (const id of mounted.layerIds) {
    const layer = map.getLayer(id);
    if (!layer || !layer.type) continue;
    const darkProps = darkPaintForLayer(id, layer.type);
    const keys = Object.keys(darkProps);
    if (!keys.length) continue;

    if (theme === 'dark') {
      if (!saved.has(id)) {
        const orig: Record<string, any> = {};
        for (const k of keys) {
          try {
            const raw =
              typeof map.getPaintProperty === 'function' ? map.getPaintProperty(id, k) : undefined;
            // 显式记录 undefined，切回浅色时用 MapLibre 默认值或浅色回退值精确还原
            orig[k] = raw;
          } catch {
            orig[k] = undefined;
          }
        }
        saved.set(id, orig);
      }
      for (const [k, v] of Object.entries(darkProps)) {
        try {
          map.setPaintProperty(id, k, v);
        } catch {
          /* 部分图层不支持 outline 等属性时静默跳过 */
        }
      }
    } else {
      const orig = saved.get(id);
      if (!orig) continue;
      for (const k of keys) {
        try {
          const prev = orig[k];
          if (prev !== undefined) {
            map.setPaintProperty(id, k, prev);
          } else if (k === 'text-color') {
            map.setPaintProperty(id, k, '#4a5568');
          } else if (k === 'text-halo-color') {
            map.setPaintProperty(id, k, '#ffffff');
          } else {
            map.setPaintProperty(id, k, undefined);
          }
        } catch {
          /* noop */
        }
      }
    }
  }
}

/** 卸载已挂载的 OpenMapTiles 图层与数据源（先逆序删层，再删源） */
export function unmountOpenMapTiles(
  map: OpenMapTilesMapLike,
  mounted: MountedOpenMapTiles | null | undefined
): void {
  if (!mounted) return;
  for (let i = mounted.layerIds.length - 1; i >= 0; i--) {
    const id = mounted.layerIds[i]!;
    if (map.getLayer(id)) map.removeLayer(id);
  }
  for (const id of mounted.sourceIds) {
    if (map.getSource(id)) map.removeSource(id);
  }
}
