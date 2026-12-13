import { describe, expect, test } from 'bun:test';
import {
  OPENMAPTILES_GLYPHS,
  OPENMAPTILES_SPRITE,
  OPENMAPTILES_STYLE_URL,
  mountOpenMapTiles,
  prefixStyleSpec,
  setOpenMapTilesVisibility,
  unmountOpenMapTiles,
  type OpenMapTilesMapLike,
} from '../../site/src/shared/openmaptiles';

const SAMPLE_STYLE = {
  version: 8,
  glyphs: OPENMAPTILES_GLYPHS,
  sprite: OPENMAPTILES_SPRITE,
  sources: {
    openmaptiles: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
    ne2_shaded: {
      type: 'raster',
      tiles: ['https://tiles.openfreemap.org/natural_earth/ne2sr/{z}/{x}/{y}.png'],
      maxzoom: 6,
    },
  },
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#f2f3f0' } },
    {
      id: 'water',
      type: 'fill',
      source: 'openmaptiles',
      'source-layer': 'water',
      paint: { 'fill-color': '#c2d7e8' },
    },
    {
      id: 'road_label',
      type: 'symbol',
      source: 'openmaptiles',
      'source-layer': 'transportation_name',
      layout: { 'text-field': '{name}' },
    },
  ],
};

function createFakeMap(initialLayers: string[] = ['bg', 'terrainShade', 's3m']) {
  const sources = new Map<string, any>();
  const layers = new Map<string, { spec: any; visibility?: string }>();
  const order = [...initialLayers];
  for (const id of initialLayers) layers.set(id, { spec: { id } });

  const map: OpenMapTilesMapLike & {
    order: string[];
    sources: Map<string, any>;
    layers: Map<string, { spec: any; visibility?: string }>;
    failLayerId?: string;
  } = {
    order,
    sources,
    layers,
    getSource: (id: string) => sources.get(id),
    addSource: (id: string, spec: any) => {
      sources.set(id, spec);
    },
    removeSource: (id: string) => {
      sources.delete(id);
    },
    getLayer: (id: string) => layers.get(id),
    addLayer: (spec: any, beforeId?: string) => {
      if (map.failLayerId && spec.id === map.failLayerId) {
        throw new Error(`unsupported layer ${spec.id}`);
      }
      layers.set(spec.id, { spec, visibility: spec.layout?.visibility });
      const idx = beforeId ? order.indexOf(beforeId) : -1;
      if (idx >= 0) order.splice(idx, 0, spec.id);
      else order.push(spec.id);
    },
    removeLayer: (id: string) => {
      layers.delete(id);
      const idx = order.indexOf(id);
      if (idx >= 0) order.splice(idx, 1);
    },
    setLayoutProperty: (id: string, name: string, value: any) => {
      const entry = layers.get(id);
      if (entry && name === 'visibility') entry.visibility = value;
    },
  };
  return map;
}

describe('openmaptiles style helper', () => {
  test('默认常量指向 OpenFreeMap Positron 免 key 服务', () => {
    expect(OPENMAPTILES_STYLE_URL).toBe('https://tiles.openfreemap.org/styles/positron');
    expect(OPENMAPTILES_GLYPHS).toContain('tiles.openfreemap.org');
    expect(OPENMAPTILES_SPRITE).toContain('tiles.openfreemap.org');
  });

  test('prefixStyleSpec 给 sources 与非 background layers 加前缀并跳过 background', () => {
    const out = prefixStyleSpec(SAMPLE_STYLE, 'omt-');
    expect(Object.keys(out.sources)).toEqual(['omt-openmaptiles', 'omt-ne2_shaded']);
    expect(out.layers.map((l) => l.id)).toEqual(['omt-water', 'omt-road_label']);
    expect(out.layers[0].source).toBe('omt-openmaptiles');
    expect(out.layers[0]['source-layer']).toBe('water');
    expect(out.layers[1].layout).toEqual({ 'text-field': '{name}' });
  });

  test('prefixStyleSpec 对空或畸形输入安全兜底', () => {
    expect(prefixStyleSpec(null as any)).toEqual({ sources: {}, layers: [] });
    expect(prefixStyleSpec({} as any)).toEqual({ sources: {}, layers: [] });
  });

  test('mountOpenMapTiles 插在 beforeId 之前，并支持显隐切换与完整卸载', async () => {
    const map = createFakeMap(['bg', 'terrainShade', 's3m']);
    const mounted = await mountOpenMapTiles(map, {
      fetcher: async () => SAMPLE_STYLE,
      beforeId: () => 'terrainShade',
    });

    expect(mounted).not.toBeNull();
    expect(mounted!.sourceIds).toEqual(['omt-openmaptiles', 'omt-ne2_shaded']);
    expect(mounted!.layerIds).toEqual(['omt-water', 'omt-road_label']);
    // 必须插在 terrainShade 与 s3m 之前
    expect(map.order).toEqual(['bg', 'omt-water', 'omt-road_label', 'terrainShade', 's3m']);

    setOpenMapTilesVisibility(map, mounted, false);
    expect(map.layers.get('omt-water')?.visibility).toBe('none');
    expect(map.layers.get('omt-road_label')?.visibility).toBe('none');

    setOpenMapTilesVisibility(map, mounted, true);
    expect(map.layers.get('omt-water')?.visibility).toBe('visible');

    unmountOpenMapTiles(map, mounted);
    expect(map.order).toEqual(['bg', 'terrainShade', 's3m']);
    expect(map.sources.size).toBe(0);
  });

  test('hidden: true 时初始挂载即保持隐藏', async () => {
    const map = createFakeMap();
    const mounted = await mountOpenMapTiles(map, {
      fetcher: async () => SAMPLE_STYLE,
      hidden: true,
    });
    expect(mounted).not.toBeNull();
    expect(map.layers.get('omt-water')?.visibility).toBe('none');
    expect(map.layers.get('omt-road_label')?.visibility).toBe('none');
  });

  test('竞态取消：fetch 期间被取消时不向 map 写入任何源或层', async () => {
    const map = createFakeMap();
    const signal = { cancelled: false };
    const mounted = await mountOpenMapTiles(map, {
      signal,
      fetcher: async () => {
        signal.cancelled = true;
        return SAMPLE_STYLE;
      },
    });

    expect(mounted).toBeNull();
    expect(map.sources.size).toBe(0);
    expect(map.order).toEqual(['bg', 'terrainShade', 's3m']);
  });

  test('离线或单层不兼容时优雅降级', async () => {
    const mapOffline = createFakeMap();
    const resOffline = await mountOpenMapTiles(mapOffline, {
      fetcher: async () => {
        throw new Error('offline');
      },
    });
    expect(resOffline).toBeNull();
    expect(mapOffline.sources.size).toBe(0);

    const mapPartial = createFakeMap();
    mapPartial.failLayerId = 'omt-road_label';
    const resPartial = await mountOpenMapTiles(mapPartial, {
      fetcher: async () => SAMPLE_STYLE,
      beforeId: 'terrainShade',
    });
    expect(resPartial?.layerIds).toEqual(['omt-water']);
  });
});
