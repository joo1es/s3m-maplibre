import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { S3MLayer, STYLE, Path, MOTION_PRESETS, AttributeQuery, worldFromLngLat, enableMapLibreOrtho, parseConfigText, classifyDatasetKind } from 's3m-maplibre';
import pkg from 's3m-maplibre/package.json';
import { addModelCover, datasetBaseHeight } from '../examples/model-cover';
import { createPostPresenter } from '../examples/post-presenter';
import { addGlowCube } from '../examples/glow-cube';
import {
  OPENMAPTILES_ATTRIBUTION,
  OPENMAPTILES_GLYPHS,
  OPENMAPTILES_SPRITE,
  OPENMAPTILES_STYLE_URL,
  mountOpenMapTiles,
  setOpenMapTilesTheme,
  setOpenMapTilesVisibility,
  unmountOpenMapTiles,
} from '../shared/openmaptiles';



/** 迁移前的 main.js 逻辑原样收在一个初始化函数里。
 *  UI 结构此时已由 Solid 渲染完毕，这里只做「抓 DOM → 绑事件 → 驱动图层」，
 *  与迁移前的执行顺序一致，避免引入行为回归。
 *  @param {HTMLElement} host 地图容器
 *  @returns {() => void} 清理函数
 */
export function initDemo(host) {
const urlParams = new URLSearchParams(window.location.search);
const embedMode = urlParams.get('embed') === '1';
const transparentMode = urlParams.get('transparent') === '1';
const initialModeParam = urlParams.get('mode');
const embedZoom = (() => {
  const v = Number(urlParams.get('zoom'));
  return Number.isFinite(v) && v >= 10 && v <= 22 ? v : 15.5;
})();
const embedPadTop = (() => {
  const v = Number(urlParams.get('padTop'));
  return Number.isFinite(v) && v >= 0 && v <= 300 ? v : 136;
})();
const initialTheme = urlParams.get('theme') === 'dark' ? 'dark' : 'light';
let currentTheme = initialTheme;
const embedBgColor = (theme) => (theme === 'dark' ? '#060d1c' : '#f4f7fc');
if (transparentMode) {
  document.documentElement.classList.add('s3m-transparent');
  document.documentElement.style.background = 'transparent';
  document.documentElement.style.colorScheme = initialTheme;
  document.body.style.background = 'transparent';
}

/** 常用预设快捷方式 */
const PRESETS = [
  {
    id: 'cbd',
    name: '北京CBD (CCTV)',
    url: './data/CBD/cbd.scp',
    color: '#2563eb',
    tip: '北京 CBD 核心区 · CCTV总部大楼',
    align: 'origin',
    heightOffset: 0,
    underground: false,
    // cbd.scp 真实瓦片包围盒中心在 ENU (-40.2, +131.3)m → [116.45764, 39.91348]；
    // 嵌入小窗给 top padding 把地面锚点略下移，让 234m 高楼悬挑顶部留出舒适空间不裁顶。
    camera: {
      center: [116.4576, 39.9135],
      zoom: embedMode ? embedZoom : 16.2,
      pitch: 55,
      bearing: -30,
      padding: embedMode ? { top: embedPadTop, bottom: 0, left: 0, right: 0 } : undefined,
    },
  },
  {
    id: 'comModel',
    name: 'comModel (样例)',
    url: './data/comModel/comModel.scp',
    color: '#d97706',
    tip: '实例化单体白模样例 · 细构件需近景细化',
    align: 'origin',
    heightOffset: 0,
    underground: false,
    // 这份 .scp 声明的 geoBounds 约 99×144m，但真实几何仅位于西南角 (-31,-20)m 处约 10×24×6m 的实例化细构件，
    // 且 96% 面数在最细一级叶子瓦片；fitBounds 框住整片空地并卡在 maxZoom 16.6 时仅命中 20 面粗模（<1px），直接给近景。
    camera: { center: [114.356622, 36.16663], zoom: 19.8, pitch: 58, bearing: -25 },
  },
  {
    id: 'sculpture',
    name: '雕塑 (平面坐标系)',
    url: './data/sculpture/sculpture.scp',
    color: '#7c3aed',
    tip:
      '官方 3DGS 样例：crs=epsg:0、position.unit=Meter 的纯局部米数据，' +
      '没有经纬度；用 anchorOverride 显式挂到地图上',
    align: 'origin',
    heightOffset: 0,
    underground: false,
    // 这份 .scp 只有局部工程坐标，库不做 EPSG 反算，由 App 指定它该摆在哪。
    // 不传的话旧路径会把米当度，模型静默落到几内亚湾（init 里会告警）。
    anchorOverride: { lon: 116.4581, lat: 39.9123, height: 0 },
    // 雕塑只有约 1 米大，fitBounds 会被 maxZoom 16.6 挡住，直接给一个近景。
    camera: { center: [116.4581, 39.9123], zoom: 20.5, pitch: 45, bearing: -25 },
  },
  {
    id: 'subwayCrn',
    // 这份数据的纹理全走 CRN（v3.01，compressType=50000），用来肉眼验证 CRN 解码链路
    name: '地铁站 (CRN 纹理)',
    url:
      'https://www.supermapol.com/realspace/services/3D-local3DCache-SubwayStationCombined' +
      '/rest/realspace/datas/SubwayStationCombined/config',
    color: '#16a34a',
    tip: 'SuperMap Online 公有服务 · 智能顶面对齐地表并开启半透明地下透视',
    align: 'top', // 智能语义对齐：顶部对齐地表（下沉 28.5m）
    heightOffset: 3.5, // 微调：出入口站房露于地面约 3.5m（净下沉 25m）
    underground: true, // 默认开启半透明地下透视
    pitch: 68,
    bearing: -35,
  },
  {
    id: 'gs',
    // SuperMap 的 3DGaussianSplatting 服务：v3.01 + MeshOpt 多骨架，
    // 瓦片没有索引包（顶点即点），LOD 用的是规范枚举里没有的 rangeMode = 2
    name: '寿宁阁 (高斯泼溅)',
    url:
      'https://www.supermapol.com/realspace/services/3D-ShouNingGe' +
      '/rest/realspace/datas/寿宁阁/config',
    color: '#7c3aed',
    tip: 'SuperMap Online 公有服务 · 高斯泼溅按点渲染，底部贴地避免近景高俯仰钻入地板下方',
    align: 'bottom',
    heightOffset: 0,
    underground: false,
    pitch: 72,
    bearing: -20,
  },
  {
    id: 's3mv1',
    // S3M 1.x（SuperMapCache）容器：config 返回 XML，瓦片是 .s3m（魔数 s3m\0 + zlib）。
    // 成果高程从 119.84m 起，不对齐就会整片悬在空中，斜视下像散在别处的碎片。
    name: '索菲亚教堂 (S3M 1.x 倾斜摄影)',
    url:
      'https://www.supermapol.com/realspace/services/3D-suofeiya_church' +
      '/rest/realspace/datas/Config/config',
    color: '#0891b2',
    tip: 'SuperMap Online 公有服务 · .s3m 容器，底部贴地；粗模要靠近才逐层细化',
    align: 'bottom', // 按 heightRange.min（119.84m）落地
    heightOffset: 0,
    underground: false,
    pitch: 62,
    bearing: -20,
  },
];

const DEFAULT_URL = PRESETS[0].url; // 默认使用 CCTV CBD 模型

const MODES = [
  { key: 'top_side', value: STYLE.TOP_SIDE, label: '顶/侧分色' },
  { key: 'white', value: STYLE.WHITE, label: '白膜' },
  { key: 'texture', value: STYLE.TEXTURE, label: '原色' },
  { key: 'solid', value: STYLE.SOLID, label: '单色' },
  { key: 'height', value: STYLE.HEIGHT, label: '按高度' },
  { key: 'floors', value: STYLE.FLOORS, label: '按楼层' },
  { key: 'batch', value: STYLE.BATCH, label: '按单体' },
  { key: 'dynamic', value: STYLE.DYNAMIC, label: '动态扫描' },
  { key: 'custom', value: STYLE.CUSTOM, label: '自定义复合' },
];

const $ = (id) => document.getElementById(id);
const fmt = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : String(Math.round(n ?? 0)));
const num = (n, d = 1) => (n == null ? '—' : Number(n).toFixed(d));

/* ------------------------------------------------------------------ 地形 (Terrain) */

/**
 * 真实地形数据源：AWS elevation-tiles-prod 是公开的 terrarium 编码 DEM，
 * MapLibre 原生支持 `encoding: 'terrarium'`，且响应带 CORS 头，浏览器可直接拉。
 *
 * 关于高程基准：MapLibre 的 _viewProjMatrix 里含 translate(0,0,-elevation)，
 * 地形网格与 3D custom layer 共用同一个矩阵 ⇒ 两边都是「海拔 0」基准，
 * 深度测试天然可比，地形可以直接遮挡 S3M 建筑。
 * 唯一需要处理的是 S3M 模型自身按海拔 0 建模，而地面在海拔 G ⇒ 建筑要抬 G。
 */
const DEM_SOURCE = {
  type: 'raster-dem',
  tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
  encoding: 'terrarium',
  tileSize: 256,
  minzoom: 0,
  maxzoom: 15,
};

const terrainState = {
  enabled: false,
  exaggeration: 1,
  shade: true,
  snap: true,
  /** 当前已生效的自动贴地量（米） */
  groundOffset: 0,
};

/* ------------------------------------------------------------------ 底图源 */

/**
 * 可选底图。面板「底图」下拉切换，也能用 `?basemap=` 直接指定；
 * 默认 `openmaptiles`（OpenFreeMap 免 key 托管的 OpenMapTiles Positron 浅灰矢量底图）。
 *
 * 为什么默认不再用 OSM 官方站：
 *   ① tile.openstreetmap.org 的使用政策不欢迎大体量站点直连，demo 挂在 GitHub Pages 上
 *      天天被陌生人打开，正好是它明确劝阻的那类用法；
 *   ② 国内直连慢，而它又恰好卡在「模型什么时候出现」的路径上。
 *
 * 坐标系统一是硬约束：S3M 模型的经纬度是 WGS84，底图必须也是 WGS84/CGCS2000，
 * 否则整体偏 200~600 米、偏移量还随位置变化。所以**刻意没有高德 / 腾讯 / 百度**：
 * 它们用 GCJ-02 / BD-09，要用得先在渲染层做纠偏，那是另一件事。
 */
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';

/** 天地图 WMTS 的 URL 模板（MapLibre 不认 Leaflet 的 `{s}` 子域，只能把 8 个域名都列上） */
const tdtTiles = (layer, key) =>
  ['0', '1', '2', '3', '4', '5', '6', '7'].map(
    (s) =>
      `https://t${s}.tianditu.gov.cn/${layer}_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0` +
      `&LAYER=${layer}&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles` +
      `&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${encodeURIComponent(key)}`
  );

/**
 * 免 key 的底图。`maxzoom` 是服务端真实层级，超过之后 MapLibre 会放大父级瓦片
 * （Esri 浅灰只到 16，贴到楼跟前会略糊；OpenMapTiles 矢量底图任意缩放保持锐利）。
 */
const BASEMAPS = {
  openmaptiles: {
    label: 'OpenMapTiles',
    vectorStyleUrl: OPENMAPTILES_STYLE_URL,
    tiles: null,
    attribution: OPENMAPTILES_ATTRIBUTION,
    maxzoom: 19,
  },
  esri: {
    label: 'Esri 浅灰',
    tiles: [`${ESRI}/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`],
    attribution: '© Esri, HERE, Garmin, © OpenStreetMap contributors',
    maxzoom: 16,
  },
  esriStreet: {
    label: 'Esri 街道',
    tiles: [`${ESRI}/World_Street_Map/MapServer/tile/{z}/{y}/{x}`],
    attribution: '© Esri, HERE, Garmin, © OpenStreetMap contributors',
    maxzoom: 19,
  },
  esriImg: {
    label: 'Esri 影像',
    tiles: [`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`],
    attribution: '© Esri, Maxar, Earthstar Geographics',
    maxzoom: 19,
  },
  osm: {
    label: 'OpenStreetMap',
    tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
    attribution: '© OpenStreetMap contributors',
    maxzoom: 19,
  },
  none: { label: '无底图', tiles: null, attribution: '', maxzoom: 19 },
};

const DEFAULT_BASEMAP = 'openmaptiles';
const BASEMAP_STORE = 's3m.basemap';
const TDT_KEY_STORE = 's3m.tdtKey';

const basemapLabel = (id) => (id === 'tdt' ? '天地图' : (BASEMAPS[id]?.label ?? id));

/** 底图栅格层的公共画法（压暗、降饱和，免得抢模型的视觉重心） */
const RASTER_PAINT = {
  'raster-opacity': 0.82,
  'raster-saturation': -0.55,
  'raster-brightness-max': 0.94,
};

const readStore = (k) => {
  try {
    return window.localStorage.getItem(k) || '';
  } catch {
    return '';
  }
};

const writeStore = (k, v) => {
  try {
    window.localStorage.setItem(k, v);
  } catch {
    /* 隐私模式下 localStorage 会抛，退化成「本次会话有效」 */
  }
};

/** 按 id 造一个底图描述；天地图缺 key 时返回 null，由调用方决定怎么提示 */
function basemapById(id, key) {
  if (id === 'tdt') {
    const k = (key || '').trim();
    // 没 key 不装作能用：宁可回落，也不要像 CARTO 那样铺一屏「API KEY REQUIRED」水印图
    if (!k) return null;
    return {
      id: 'tdt',
      label: '天地图',
      tiles: tdtTiles('vec', k),
      annotation: tdtTiles('cva', k),
      attribution: '© 天地图',
      maxzoom: 18,
    };
  }
  const canonicalId = id === 'omt' ? 'openmaptiles' : id;
  const hit = BASEMAPS[canonicalId];
  if (!hit) return null;
  return {
    id: canonicalId,
    label: hit.label,
    tiles: hit.tiles ?? null,
    vectorStyleUrl: hit.vectorStyleUrl ?? null,
    annotation: null,
    attribution: hit.attribution,
    maxzoom: hit.maxzoom,
  };
}

/** 优先级：URL 参数 > 上次在面板里选的（localStorage）> 默认 CARTO */
function resolveBasemap() {
  const params = new URLSearchParams(window.location.search);
  const urlId = (params.get('basemap') || '').trim().toLowerCase();
  const urlKey = (params.get('tdtKey') || params.get('tk') || '').trim();
  const savedKey = readStore(TDT_KEY_STORE);

  if (urlId) {
    const bm = basemapById(urlId, urlKey || savedKey);
    if (bm) return bm;
    return {
      ...basemapById(DEFAULT_BASEMAP),
      notice: `?basemap=${urlId} 需要天地图 key（加 &tdtKey=你的key），已回落到 ${basemapLabel(DEFAULT_BASEMAP)}`,
    };
  }

  const savedId = (readStore(BASEMAP_STORE) || DEFAULT_BASEMAP).trim().toLowerCase();
  return basemapById(savedId, savedKey) ?? basemapById(DEFAULT_BASEMAP);
}

/** 面板上选中的是「用户的意愿」，哪怕天地图还没 key（此时 BASEMAP 先回落） */
let basemapPref = (() => {
  const params = new URLSearchParams(window.location.search);
  const urlId = (params.get('basemap') || '').trim().toLowerCase();
  if (urlId) return urlId;
  return (readStore(BASEMAP_STORE) || DEFAULT_BASEMAP).trim().toLowerCase();
})();

let BASEMAP = resolveBasemap();

function setStatus(text, kind) {
  $('statusText').textContent = text;
  $('dot').className = kind ?? '';
}

// 版本号在构建期从包 package.json 打进来（产物里不再依赖仓库根文件）
{
  const el = $('versionTag');
  if (el && pkg?.version) el.textContent = `v${pkg.version}`;
}

function baseStyle() {
  const tiles = BASEMAP.tiles;
  const noBasemap = !tiles;

  const sources = {
    // 地形 DEM 源（AWS Terrarium，公开免 key）
    dem: {
      ...DEM_SOURCE,
      attribution: 'Elevation: AWS Terrain Tiles',
    },
  };
  const layers = transparentMode
    ? []
    : [
        { id: 'bg', type: 'background', paint: { 'background-color': embedMode ? embedBgColor(initialTheme) : '#e9edf2' } },
      ];

  if (!noBasemap) {
    sources.osm = {
      type: 'raster',
      tiles,
      tileSize: 256,
      maxzoom: BASEMAP.maxzoom ?? 19,
      attribution: BASEMAP.attribution,
    };
    // 地形表面纹理源：地形网格的贴图来自 RTT 栈（raster/hillshade/background 等层
    // 渲染进 FBO 的结果），所以必须有一个 raster 层为它供图。
    // 独立于 osm 源 ⇒ 「隐藏地图底图」时地形仍能出图。
    sources.terrainTex = {
      type: 'raster',
      tiles,
      tileSize: 256,
      maxzoom: BASEMAP.maxzoom ?? 19,
    };

    layers.push({
      id: 'osm',
      type: 'raster',
      source: 'osm',
      paint: RASTER_PAINT,
    });
    layers.push({
      // 地形纹理层：只在地形开启时可见，视觉上盖在 osm 之上给地形面供图
      id: 'terrainTex',
      type: 'raster',
      source: 'terrainTex',
      layout: { visibility: 'none' },
      paint: RASTER_PAINT,
    });
  }

  layers.push({
    id: 'terrainShade',
    type: 'hillshade',
    source: 'dem',
    layout: { visibility: 'none' },
    paint: {
      'hillshade-shadow-color': '#0b1220',
      'hillshade-highlight-color': '#8fb6d8',
      'hillshade-accent-color': '#4a6fa5',
      'hillshade-exaggeration': 0.4,
      'hillshade-illumination-direction': 335,
    },
  });

  // 天地图的注记是独立一层（cva）。只接 vec 会是一张「哑图」：路网有、地名没有
  if (BASEMAP.annotation) {
    sources.tdtAnno = {
      type: 'raster',
      tiles: BASEMAP.annotation,
      tileSize: 256,
      maxzoom: BASEMAP.maxzoom ?? 18,
    };
    layers.push({ id: 'tdtAnno', type: 'raster', source: 'tdtAnno' });
  }

  return {
    version: 8,
    // 预声明 glyphs / sprite 供 OpenMapTiles 矢量底图运行时挂载 symbol 层；
    // 它们仅在渲染实际符号图层时按需请求，不会阻塞内联 style.load。
    glyphs: OPENMAPTILES_GLYPHS,
    sprite: OPENMAPTILES_SPRITE,
    sources,
    layers,
    /**
     * 天空。
     *
     * pitch 一压大，地平线以上就**没有任何图层覆盖**了 —— 那块在 canvas 里只剩
     * renderer 的清屏色（黑），看起来像天上破了个洞。这不是 bug 而是缺配置：
     * background 层只铺地面平面，天空得由 sky 单独填。
     *
     * 少了这一段，任何「抬头看」的视角（maxPitch 是 85）都会撞上它，和场景里有没有
     * 覆盖物完全无关 —— 排查时先取消勾选覆盖物看一眼，就能把两者分开。
     */
    sky: {
      'sky-color': '#b9cfe4',
      'sky-horizon-blend': 0.6,
      'horizon-color': '#f0f4f8',
      'horizon-fog-blend': 0.5,
      'fog-color': '#f7f9fb',
      'fog-ground-blend': 0.2,
    },
  };
}

/* ---------------------------------------------------------------- 底图运行时切换 */

/** 底图占的栅格图层 / 源 id，切换时按这个顺序拆（先层后源） */
const BASEMAP_LAYERS = ['tdtAnno', 'terrainTex', 'osm'];

/** 已动态挂载的 OpenMapTiles 矢量底图句柄与竞态取消令牌 */
let mountedVectorBasemap = null;
let vectorBasemapSignal = null;

function clearVectorBasemap() {
  if (vectorBasemapSignal) {
    vectorBasemapSignal.cancelled = true;
    vectorBasemapSignal = null;
  }
  if (mountedVectorBasemap) {
    unmountOpenMapTiles(map, mountedVectorBasemap);
    mountedVectorBasemap = null;
  }
}

async function mountVectorBasemap(bm) {
  clearVectorBasemap();
  if (!bm?.vectorStyleUrl) return;
  const signal = { cancelled: false };
  vectorBasemapSignal = signal;
  const hide = !!$('optHideBasemap')?.checked || orthoMode === 'local';
  const mounted = await mountOpenMapTiles(map, {
    styleUrl: bm.vectorStyleUrl,
    beforeId: () =>
      map.getLayer('terrainShade')
        ? 'terrainShade'
        : map.getLayersOrder().includes(layer.id)
          ? layer.id
          : undefined,
    hidden: hide,
    signal,
  });
  if (!mounted || signal.cancelled) return;
  mountedVectorBasemap = mounted;
  if (currentTheme === 'dark') setOpenMapTilesTheme(map, mounted, 'dark');
  updateBasemapVisibility();
}

/** 面板下拉与 key 输入框跟着当前状态走 */
function syncBasemapUI() {
  const sel = $('optBasemap');
  if (sel) sel.value = basemapPref;
  const row = $('tdtKeyRow');
  if (row) row.style.display = basemapPref === 'tdt' ? '' : 'none';
  const input = $('tdtKey');
  if (input && !input.value) input.value = readStore(TDT_KEY_STORE);
}

/**
 * 运行时换底图：拆掉旧的栅格层 / 源，按新描述重建。
 *
 * 不走 `map.setStyle()` —— 那会连着把 S3M 这个 custom layer（以及地形、正交接管
 * 这些运行时状态）一起清掉。这里只碰 `baseStyle()` 里的那三个栅格层，插在
 * `terrainShade` 之前，保证底图永远压在模型和地形阴影之下。
 */
function applyBasemap(id) {
  basemapPref = id;
  writeStore(BASEMAP_STORE, id);

  const next = basemapById(id, readStore(TDT_KEY_STORE));
  syncBasemapUI();
  if (!next) {
    // 天地图还没 key：底图保持原样，把 key 输入框亮出来等人填
    setStatus('天地图需要 key：填在「底图」下面那个输入框，回车生效', 'err');
    return;
  }
  BASEMAP = next;

  clearVectorBasemap();
  for (const layerId of BASEMAP_LAYERS) if (map.getLayer(layerId)) map.removeLayer(layerId);
  for (const srcId of BASEMAP_LAYERS) if (map.getSource(srcId)) map.removeSource(srcId);

  if (BASEMAP.vectorStyleUrl) {
    void mountVectorBasemap(BASEMAP);
  } else if (BASEMAP.tiles) {
    const before = map.getLayer('terrainShade') ? 'terrainShade' : undefined;
    map.addSource('osm', {
      type: 'raster',
      tiles: BASEMAP.tiles,
      tileSize: 256,
      maxzoom: BASEMAP.maxzoom ?? 19,
      attribution: BASEMAP.attribution,
    });
    map.addLayer({ id: 'osm', type: 'raster', source: 'osm', paint: RASTER_PAINT }, before);

    map.addSource('terrainTex', {
      type: 'raster',
      tiles: BASEMAP.tiles,
      tileSize: 256,
      maxzoom: BASEMAP.maxzoom ?? 19,
    });
    map.addLayer(
      { id: 'terrainTex', type: 'raster', source: 'terrainTex', layout: { visibility: 'none' }, paint: RASTER_PAINT },
      before
    );

    // 天地图的注记层要压在地形阴影之上、模型之下
    if (BASEMAP.annotation) {
      map.addSource('tdtAnno', {
        type: 'raster',
        tiles: BASEMAP.annotation,
        tileSize: 256,
        maxzoom: BASEMAP.maxzoom ?? 18,
      });
      map.addLayer({ id: 'tdtAnno', type: 'raster', source: 'tdtAnno' }, map.getLayer('s3m') ? 's3m' : undefined);
    }
  }

  updateBasemapVisibility();
  setStatus(BASEMAP.tiles || BASEMAP.vectorStyleUrl ? `底图：${BASEMAP.label}` : '已关掉底图，只显示模型', 'ok');
}

function initBasemapControls() {
  syncBasemapUI();

  const sel = $('optBasemap');
  if (sel) sel.addEventListener('change', (e) => applyBasemap(e.target.value));

  const input = $('tdtKey');
  if (input) {
    const commit = () => {
      writeStore(TDT_KEY_STORE, input.value.trim());
      if (basemapPref === 'tdt') applyBasemap('tdt');
    };
    input.addEventListener('change', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commit();
    });
  }
}

/* ---------------------------------------------------------------- 地图与图层初始化 */

const map = new maplibregl.Map({
  container: host,
  style: baseStyle(),
  center: [116.4576, 39.9135],
  zoom: embedMode ? embedZoom : 16.2,
  pitch: 55,
  bearing: -30,
  maxPitch: 85,
  canvasContextAttributes: { antialias: true, alpha: transparentMode },
  attributionControl: embedMode ? false : { compact: true },
});
if (embedMode) map.setPadding({ top: embedPadTop, bottom: 0, left: 0, right: 0 });
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');

/**
 * 用户是否手动动过镜头。
 *
 * 数据集是异步加载的，`loadSource` 里的 fitLayerBounds 要等所有数据集 await 完才执行；
 * 大服务（几十张瓦片）能拖到好几秒。没有这个标记的话，用户刚把镜头怼到某栋楼，
 * 加载队列一收尾就被 fitBounds 拽回全局视角——特写根本停不住。
 * 只有真实手势（拖拽 / 滚轮 / 双指 / 键盘）会置位，程序触发的 fitBounds 不带 originalEvent。
 */
let userMovedCamera = false;
map.on('movestart', (e) => {
  if (e.originalEvent) userMovedCamera = true;
});

// ?poffset=1 拉近 / ?poffset=-1 推远：跨单体共面重复面的摩尔纹调试（面板里也能切）
const poffsetParam = new URLSearchParams(window.location.search).get('poffset');
const layerPolygonOffset =
  poffsetParam === '1' ? { factor: -1, units: -2 } : poffsetParam === '-1' ? { factor: 1, units: 2 } : undefined;

// ?water=0 关掉数据集级水面特效配置（config 的 *.water 附件）。默认读，用来对照两种水面。
// 只有 config 真的声明了 .water 的数据集才多一次请求，其余零开销。
const waterEffectOn = new URLSearchParams(window.location.search).get('water') !== '0';

// ?maxTiles=Infinity | 64 | 0：瓦片预算调试。默认 4096（要装得下近处所有可见瓦片）。
// 注意这里只能在**构造时**生效 —— 图层没有 setMaxTiles / maxTiles 访问器，
// 运行时 `layer.maxTiles = ...` 只会挂一个内核不读的野字段。
const maxTilesParam = new URLSearchParams(window.location.search).get('maxTiles');
const compressAttrsOn = new URLSearchParams(window.location.search).get('compressAttrs') === '1';
const pickCacheParam = Number(new URLSearchParams(window.location.search).get('pickCache') ?? 0);
const pickCacheSize = Number.isFinite(pickCacheParam) && pickCacheParam >= 2 ? Math.floor(pickCacheParam) : 0;
const layerMaxTiles = (() => {
  if (maxTilesParam === null || maxTilesParam === '') return 4096;
  if (/^infinity$/i.test(maxTilesParam.trim())) return Infinity;
  const n = Number(maxTilesParam);
  return Number.isFinite(n) && n >= 0 ? n : 4096;
})();

const layer = new S3MLayer({
  id: 's3m',
  polygonOffset: layerPolygonOffset,
  compressAttributes: compressAttrsOn,
  pickCacheSize,
  // 预算要能装下「近处所有可见瓦片」。这个数据集光是根瓦片就有 79 块，
  // 预算给 64 时每帧都在淘汰-重下-再淘汰，子瓦片永远挤不进显示，纹理就永远停在
  // 最粗一级的雪碧图（一栋楼只剩十几像素、再被 uv 平铺几十遍）。
  // ?maxTiles=Infinity 可关掉淘汰，用来区分「消失是淘汰还是渲染」。
  maxTiles: layerMaxTiles,
  // 6 = 浏览器对同一 origin 的并发连接上限（HTTP/1.1）。给 4 时每一波都会空出两个
  // 连接槽白等；大服务（几十块根瓦片）首屏能明显看到「一波一波」地来。
  maxConcurrent: 6,
  // 近平面缩放到 0.05：MapLibre 写死 nearZ = canvasHeight / 50，贴近建筑或寿宁阁等小尺度模型时会直接切穿消失。
  nearPlaneScale: 0.05,
  // 大范围城市白膜/倾斜摄影场景（如 43km 跨度、117 块根瓦片的重庆白膜）必须开启视锥细化剔除与
  // 增量细化：视锥外跳过细化，子瓦就绪一块显示一块不被最慢兄弟阻塞，DPR 封顶 2 避免高分屏过度细化。
  cullRefine: true,
  lodTransition: 'incremental',
  lodPixelRatioCap: 2,
  movingSliceBudgetMs: 2,
  style: {
    mode: initialModeParam === 'white' ? STYLE.WHITE : STYLE.TEXTURE,
    colorA:
      initialModeParam === 'white'
        ? initialTheme === 'dark'
          ? '#d6e2f7'
          : '#f6f8fd'
        : '#ffffff',
    colorB:
      initialModeParam === 'white'
        ? initialTheme === 'dark'
          ? '#6f8ec2'
          : '#c9d7ee'
        : '#1d4ed8',
    colorC: '#fbbf24', // 扫描金黄
    selectColor: '#22d3ee',
    outline: initialModeParam === 'white' ? false : true,
    outlineStyle: 'edges', // 'edges' 单体棱线 | 'hull' 外扩轮廓
    outlineColor: '#22d3ee',
    outlineWidthPx: 3, // 选中棱线粗细（像素）
    outlineWidth: 0.9, // 外扩轮廓粗细（米）
    dimOthers: true,
    edgeColor:
      initialModeParam === 'white'
        ? initialTheme === 'dark'
          ? '#7ec8ff'
          : '#133168'
        : undefined,
    edgeWidth: initialModeParam === 'white' ? 1.35 : 1.2, // 全局棱线粗细（像素）
    edgeOpacity: initialModeParam === 'white' ? (initialTheme === 'dark' ? 0.78 : 0.72) : 0.45,
    edgeThreshold: initialModeParam === 'white' ? 28 : 55,
    fadeIn: 200, // Bayer 4×4 屏幕空间抖动交叉过渡（不透明通道，无露白闪烁）
  },
  onStats: (s) => {
    // 第一次出统计时回显内核真实预算，用来确认 ?maxTiles= 有没有生效
    if (!window.__s3mBudgetLogged) {
      const ts = [...layer.datasets.values()][0]?.tileset;
      if (ts) {
        window.__s3mBudgetLogged = true;
        console.log('[s3m] budget', { maxTiles: ts.maxTiles, hardCap: ts.hardCap, nodes: ts.nodes.size });
      }
    }
    $('stTiles').textContent = s.tiles;
    $('stMeshes').textContent = s.meshes;
    $('stTris').textContent = fmt(s.triangles);
    if (s.loading > 0) setStatus(`加载中 · 队列 ${s.loading}`, 'busy');
    else if (s.failed > 0) setStatus(`就绪 · ${s.failed} 个瓦片失败`, 'err');
    else setStatus('就绪', 'ok');
  },
  onError: (e) => {
    console.warn('[s3m error]', e);
    setStatus('加载异常', 'err');
  },
});

/* ---------------------------------------------------------------- URL 与数据集解析 */

function getQueryUrl() {
  const params = new URLSearchParams(window.location.search);
  const q = params.get('url');
  return q ? decodeURIComponent(q.trim()) : null;
}

function updateBrowserUrl(url) {
  const u = new URL(window.location.href);
  if (!url || url === DEFAULT_URL) {
    u.searchParams.delete('url');
  } else {
    u.searchParams.set('url', url);
  }
  window.history.replaceState(null, '', u.toString());
}

/**
 * 解析用户输入的任意 URL，兼容：
 * 1. 预设快捷词（如 "cbd", "shenyin", "comModel"）
 * 2. 直接的 .scp 或 .s3mb 路径（相对路径 / 绝对路径）
 * 3. SuperMap iServer REST 服务根地址 /realspace 或 /datas
 * 4. 指向特定数据集的目录，如 .../datas/cheng
 *
 * 满足需求："如果只有没有指定数据集 就列出所有数据集默认勾选第一个"
 */
async function resolveUrlToDatasets(rawUrl) {
  let url = (rawUrl || '').trim();
  if (!url) url = DEFAULT_URL;

  // 1. 匹配预设 ID
  const matchedPreset = PRESETS.find((p) => p.id.toLowerCase() === url.toLowerCase());
  if (matchedPreset) url = matchedPreset.url;

  try {
    url = decodeURIComponent(url);
  } catch {}

  // 2. 指向具体的 .scp 或 .s3mb 文件
  if (/\.(scp|s3mb)(\?.*)?$/i.test(url)) {
    const filename = url.split('/').pop().split('?')[0].replace(/\.(scp|s3mb)$/i, '');
    const isCBD = /cbd/i.test(filename) || /cbd/i.test(url);
    return [
      {
        id: filename || 'default',
        name: isCBD ? '北京CBD (CCTV总部大楼)' : (filename || '三维模型'),
        configUrl: url,
        checked: true,
        color: '#2563eb',
      },
    ];
  }

  // 3. iServer REST realspace 服务的兼容探测
  const cleanUrl = url.replace(/\/+$/, '');

  // 直接给了某个数据集的 config：`.../datas/<名>/config`。
  // 必须在下面的 datas.json 探测之前认出来 —— iServer 的 config **不带后缀**，
  // 落到探测逻辑里会拼成 `config.json` 并返回 406（当前资源不支持请求体中的媒体类型）。
  const cfgMatch = /\/datas\/([^\/\?#]+)\/config$/i.exec(cleanUrl);
  if (cfgMatch) {
    const dsName = cfgMatch[1];
    return [
      {
        id: dsName,
        name: dsName,
        configUrl: cleanUrl,
        checked: true,
        color: '#2563eb',
      },
    ];
  }

  // 若指向具体数据集，例如 .../datas/cheng
  const subDsMatch = /\/datas\/([^\/\?#]+)$/i.exec(cleanUrl);
  if (subDsMatch && subDsMatch[1] !== 'datas') {
    const dsName = subDsMatch[1];
    return [
      {
        id: dsName,
        name: dsName,
        configUrl: `${cleanUrl}/config`,
        checked: true,
        color: '#2563eb',
      },
    ];
  }

  // 探测数据集列表 JSON（realspace/datas.json 或 datas.json）
  let listUrl = cleanUrl;
  if (cleanUrl.endsWith('/realspace')) {
    listUrl = `${cleanUrl}/datas.json`;
  } else if (!cleanUrl.endsWith('.json')) {
    listUrl = `${cleanUrl}.json`;
  }

  try {
    setStatus('查询数据集列表中…', 'busy');
    const res = await fetch(listUrl);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0 && data[0].name) {
        // 这是 iServer datas 集合！
        // 关键："如果只有没有指定数据集 就列出所有数据集默认勾选第一个"
        const colors = ['#2563eb', '#8b95a3', '#059669', '#d97706', '#7c3aed', '#ec4899', '#06b6d4'];
        const list = data.map((item, index) => {
          const cfgUrl = item.path.startsWith('http')
            ? `${item.path}/config`
            : new URL(`${item.path}/config`, cleanUrl).href;
          return {
            id: item.name,
            name: item.name === 'zhoubian' ? '周边底模' : item.name,
            configUrl: cfgUrl,
            checked: false, // 探测完类型再定（见下）
            color: colors[index % colors.length],
            kind: 'model',
          };
        });

        // 混合服务（模型 + 地形 + 影像共存）里第一个数据集可能是地形（如 3D-OlympicGreen_Plan
        // 的 beijingdem），当模型加载只会报错。逐个拉 config 认一下类型：列表上标注出来，
        // 默认勾选优先第一个「模型类」数据集；探测失败按模型兜底（与旧版行为一致）。
        await Promise.all(
          list.map(async (d) => {
            try {
              const r = await fetch(d.configUrl);
              if (!r.ok) return;
              d.kind = classifyDatasetKind(parseConfigText(await r.text()));
            } catch {
              /* 探测失败不影响列表展示，按模型走 */
            }
          })
        );
        const firstModel = list.findIndex((d) => d.kind === 'model');
        list[firstModel === -1 ? 0 : firstModel].checked = true;
        return list;
      }
    }
  } catch (err) {
    console.warn('[s3m] 探测数据集列表未果，尝试作为直接配置文件读取:', err);
  }

  // 4. 退化作为单个配置
  return [
    {
      id: 'default',
      name: '三维图层',
      configUrl: cleanUrl.endsWith('/config') ? cleanUrl : cleanUrl,
      checked: true,
      color: '#2563eb',
    },
  ];
}

/* ---------------------------------------------------------------- 加载数据源 */

let currentDatasets = [];

async function loadSource(rawUrl) {
  const url = rawUrl || DEFAULT_URL;
  $('urlInput').value = url;
  updateBrowserUrl(url);

  const lowerUrl = String(url).trim().toLowerCase();
  const matchedPreset = PRESETS.find(
    (p) => p.url === url || p.id.toLowerCase() === lowerUrl || (url === DEFAULT_URL && p.id === 'cbd')
  );
  // 预设高亮状态
  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.classList.toggle('active', matchedPreset ? btn.dataset.id === matchedPreset.id : btn.dataset.url === url);
  });
  const presetAlign = matchedPreset?.align ?? 'origin';
  const presetHeightOffset = matchedPreset?.heightOffset ?? 0;
  const isUnderground = matchedPreset?.underground ?? false;

  if ($('optAlign')) $('optAlign').value = presetAlign;
  if ($('optUnderground')) $('optUnderground').checked = isUnderground;
  layer.setGroundMode(isUnderground ? 'translucent' : 'none');
  updateBasemapVisibility();

  setStatus('正在解析数据源…', 'busy');
  layer.clearDatasets();
  // 切换数据源是明确意图，允许重新取景（否则用户手动动过一次镜头后就再也不会自动对齐新数据）
  userMovedCamera = false;

  currentDatasets = await resolveUrlToDatasets(url);
  // ?all=1：把该服务下的所有数据集全部勾选（官方场景是 6 层：鸟巢/水/树/路/地面/建筑，
  // 只加载 Building 一层做出来的画面根本没法跟官方对照）
  if (new URLSearchParams(window.location.search).get('all') === '1') {
    for (const d of currentDatasets) d.checked = true;
  }
  renderDatasetUI();

  // 添加默认勾选的数据集
  const checkedList = currentDatasets.filter((d) => d.checked);
  for (const d of checkedList) {
    try {
      await layer.addDataset({
        id: d.id,
        name: d.name,
        configUrl: d.configUrl,
        align: presetAlign,
        heightOffset: presetHeightOffset,
        // 数据集级水面特效（config 的 *.water 附件）：用配置里的水色/亮度替代内置常量色
        waterEffect: waterEffectOn,
        // 拿到 config 立即飞向目标区域，首块根瓦片异步流式落地，避免大白膜在慢网下干等
        nonBlockingInit: true,
        // 预设指定的锚点覆盖（只有平面坐标系那类数据会带，其余为 undefined）
        ...(matchedPreset?.anchorOverride ? { anchorOverride: matchedPreset.anchorOverride } : {}),
      });
      updateDatasetTag(d.id);
    } catch (e) {
      console.warn(`[s3m] 加载数据集 ${d.name} 失败:`, e);
    }
  }

  // 同步实际生效的高程到 UI 控制器
  const effectiveHeight = layer.getDatasetHeight();
  $('optHeightOffset').value = effectiveHeight;
  $('heightOffsetVal').textContent = `${effectiveHeight > 0 ? '+' : ''}${effectiveHeight.toFixed(1)}m`;

  // 定位镜头到图层范围（如预设指定了推荐倾角/偏航则应用）。
  // sculpture 这类「约 1 米」的局部坐标数据不能走 fitBounds：maxZoom 会把它挡在
  //  16.6，出来只有一两个像素；预设直接给近景镜头。
  if (!userMovedCamera && matchedPreset?.camera) {
    const c = matchedPreset.camera;
    map.jumpTo({
      center: c.center,
      zoom: c.zoom,
      pitch: c.pitch ?? 58,
      bearing: c.bearing ?? -25,
      ...(c.padding ? { padding: c.padding } : {}),
    });
  } else {
    fitLayerBounds(matchedPreset ? { pitch: matchedPreset.pitch ?? 58, bearing: matchedPreset.bearing ?? -25 } : undefined);
  }

  // 数据集换了，罩子的包围盒也要跟着换
  refreshAllOverlays();
}

function updateDatasetTag(id) {
  const entry = layer.datasets.get(id);
  const b = entry?.tileset?.config?.geoBounds;
  const tagEl = $(`tag-${id}`);
  if (tagEl && b) {
    const w = ((b.right - b.left) * 111320 * Math.cos((b.top * Math.PI) / 180)) | 0;
    const h = ((b.top - b.bottom) * 110540) | 0;
    tagEl.textContent = `${w}×${h}m`;
  }
}

function fitLayerBounds(customOptions, force = false) {
  // 用户已经自己取景 ⇒ 不再抢镜头（force 用于「切换数据源」这类明确意图）
  if (userMovedCamera && !force) return;
  const bounds = layer.getBounds();
  if (bounds) {
    // 城市级大范围切片限制 maxZoom 16.6 避免扎进局部空地；单栋 BIM / 小构件（对角跨度 < 300m）
    // 卡在 16.6（约 860m 视距）会停在 <1px 的粗层占位块，按范围跨度放开到 19.2 触发细化。
    const [[minLon, minLat], [maxLon, maxLat]] = bounds;
    const midLat = ((minLat + maxLat) * 0.5 * Math.PI) / 180;
    const spanM = Math.hypot(
      (maxLon - minLon) * 111320 * Math.cos(midLat),
      (maxLat - minLat) * 110540
    );
    const autoMaxZoom = spanM > 0 && spanM < 300 ? 19.2 : 16.6;
    const opts = Object.assign(
      { padding: 80, pitch: 58, bearing: -25, maxZoom: autoMaxZoom, duration: 900 },
      customOptions
    );
    map.fitBounds(bounds, opts);
  }
}

function renderDatasetUI() {
  const host = $('datasets');
  host.innerHTML = '';

  for (const d of currentDatasets) {
    const label = document.createElement('label');
    label.className = 'ds';
    label.innerHTML = `
      <input type="checkbox" ${d.checked ? 'checked' : ''} data-ds="${d.id}" />
      <span class="sw" style="background:${d.color}"></span>
      <span class="nm" title="${d.name}">${d.name}</span>
      ${d.kind && d.kind !== 'model' ? `<span class="tag kind" title="本层仅支持模型类 S3M 数据集，勾选会明确报错">${d.kind === 'terrain' ? '地形' : '影像'}</span>` : ''}
      <span class="tag" id="tag-${d.id}">${d.checked ? '加载中' : '未加载'}</span>`;
    host.appendChild(label);
  }

  host.querySelectorAll('input[data-ds]').forEach((el) => {
    el.addEventListener('change', async () => {
      const id = el.dataset.ds;
      const d = currentDatasets.find((item) => item.id === id);
      if (!d) return;

      d.checked = el.checked;
      if (el.checked) {
        if (layer.datasets.has(id)) {
          layer.setDatasetVisible(id, true);
        } else {
          setStatus(`加载数据集 ${d.name}…`, 'busy');
          $(`tag-${id}`).textContent = '加载中';
          try {
            await layer.addDataset({
              id: d.id,
              name: d.name,
              configUrl: d.configUrl,
              waterEffect: waterEffectOn,
              nonBlockingInit: true,
            });
            updateDatasetTag(id);
            fitLayerBounds();
            refreshAllOverlays();
          } catch (e) {
            $(`tag-${id}`).textContent = '失败';
            console.error(e);
          }
        }
      } else {
        layer.setDatasetVisible(id, false);
        refreshAllOverlays();
      }
    });
  });
}

/* ---------------------------------------------------------------- 预设与输入绑定 */

function initSourceControls() {
  const presetsHost = $('presets');
  presetsHost.innerHTML = '';
  for (const p of PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset-btn';
    btn.dataset.id = p.id;
    btn.dataset.url = p.url;
    btn.textContent = p.name;
    btn.title = p.tip;
    btn.addEventListener('click', () => loadSource(p.url));
    presetsHost.appendChild(btn);
  }

  $('btnLoad').addEventListener('click', () => {
    const val = $('urlInput').value.trim();
    if (val) loadSource(val);
  });

  $('urlInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const val = $('urlInput').value.trim();
      if (val) loadSource(val);
    }
  });
}

/* ---------------------------------------------------------------- 地形 (Terrain) */

/**
 * 开关地形。
 * - dem 源在初始 style 里已建好，terrainShade(hillshade) 层引用它 ⇒ 不能 removeSource
 * - setTerrain 开关真正的高程网格（带 DEM 的地形面）
 */
function applyTerrain() {
  if (terrainState.enabled) {
    map.setTerrain({ source: 'dem', exaggeration: terrainState.exaggeration });
  } else {
    map.setTerrain(null);
  }

  // 地形网格的贴图来自 RTT 栈 ⇒ 必须有 raster 层供图，否则地形面空白
  if (map.getLayer('terrainTex')) {
    map.setLayoutProperty('terrainTex', 'visibility', terrainState.enabled ? 'visible' : 'none');
  }

  // hillshade 层跟着开关走
  if (map.getLayer('terrainShade')) {
    map.setLayoutProperty(
      'terrainShade',
      'visibility',
      terrainState.enabled && terrainState.shade ? 'visible' : 'none'
    );
  }

  map.triggerRepaint();
  updateTerrainInfo();
}

/**
 * 建筑贴地：S3M 模型的 z 基准是海拔 0，而真实 DEM 地面在海拔 G（北京 CBD 约 40m）。
 * MapLibre 的 _viewProjMatrix 含 translate(0,0,-elevation)，地形与 custom layer 共用
 * 同一个矩阵 ⇒ 两边同为海拔 0 基准，深度测试天然可比，地形能直接挡住建筑。
 * 这里只需把数据集整体抬到地面高程。
 *
 * setDatasetHeight 的语义是「在 align 基准之上再抬升」，
 * 所以 align='top'（顶部对齐地表并下沉）的数据集贴地后仍然是「顶部落在地面高度」。
 *
 * 注意：queryTerrainElevation 返回的是「含 exaggeration」的地面高程，
 * 所以夸张倍数变化后必须重新贴地。
 */
function snapDatasetsToTerrain() {
  if (!terrainState.enabled || !terrainState.snap) return;

  const b = layer.getBounds();
  if (!b) return;
  const center = [(b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2];

  let elev = null;
  try {
    elev = map.queryTerrainElevation(center);
  } catch (e) {
    console.warn('[terrain] queryTerrainElevation 失败', e);
  }

  if (typeof elev !== 'number' || !Number.isFinite(elev)) {
    updateTerrainInfo('贴地：高程未就绪（DEM 瓦片仍在加载）');
    return;
  }

  // S3M 原始基准是海拔 0 ⇒ 抬到地面高程（不覆盖 align 基准）
  for (const id of layer.datasets.keys()) {
    layer.setDatasetHeight(id, elev);
  }
  terrainState.groundOffset = elev;

  const el = $('optHeightOffset');
  if (el) {
    el.value = Math.max(Number(el.min), Math.min(Number(el.max), elev));
    $('heightOffsetVal').textContent = `${elev > 0 ? '+' : ''}${elev.toFixed(1)}m`;
  }
  updateTerrainInfo(`地面海拔 ${elev.toFixed(1)}m · 已贴地`);
}

/** 关闭贴地时把附加偏移还回 0（align 基准不受影响） */
function clearTerrainSnap() {
  terrainState.groundOffset = 0;
  for (const id of layer.datasets.keys()) layer.setDatasetHeight(id, 0);
  const el = $('optHeightOffset');
  if (el) {
    el.value = 0;
    $('heightOffsetVal').textContent = '0m';
  }
}

/* ---------------------------------------------------------------- 模型遮罩 */

/**
 * 整模型遮罩：按 geoBounds 套一个方罩，尺寸与高程跟着数据集走。
 *
 * 用 `layer.getBounds()` 而不是遍历网格算 Box3 —— 后者拿到的是「已加载瓦片」的
 * 包围盒，LOD 一变尺寸就跟着变，罩子会抖；geoBounds 来自数据集配置，稳定。
 */
let modelCover = null;

function refreshCover() {
  modelCover?.handle.remove();
  modelCover = null;
  if ($('optCover')?.checked) {
    modelCover = addModelCover(layer, {
      height: Number($('optCoverHeight')?.value ?? 200),
      opacity: Number($('optCoverOpacity')?.value ?? 16) / 100,
    });
  }
  updateCoverInfo();
}

function updateCoverInfo() {
  const el = $('coverInfo');
  if (!el) return;
  if (!modelCover) {
    el.textContent = $('optCover')?.checked ? '没有可罩的数据集' : '未开启';
    return;
  }
  const { width, depth } = modelCover.size;
  el.textContent = `底面 ${width.toFixed(0)}×${depth.toFixed(0)}m · 高 ${$('optCoverHeight').value}m`;
}

$('optCover')?.addEventListener('change', () => refreshCover());

$('optCoverHeight')?.addEventListener('input', (e) => {
  const h = Number(e.target.value);
  $('coverHeightVal').textContent = `${h}m`;
  modelCover?.setHeight(h);
  updateCoverInfo();
});

$('optCoverOpacity')?.addEventListener('input', (e) => {
  const o = Number(e.target.value);
  $('coverOpacityVal').textContent = `${o}%`;
  modelCover?.setOpacity(o / 100);
});

/* ---------------------------------------------------------------- 发光线框 */

/**
 * 发光线框立方体：和罩子一样按 geoBounds 建，数据集换了要重建。
 *
 * 参数全走 setter，不重建覆盖物 —— 几何是按单位高度建的，四层材质共享同一批
 * { value } uniform，拖滑块只改一个数字，不会产生新的 BufferGeometry / ShaderMaterial。
 * 实现见 site/src/examples/glow-cube.ts。
 */
let glowCube = null;

function refreshGlowCube() {
  glowCube?.handle.remove();
  glowCube = null;
  if ($('optGlowCube')?.checked) {
    glowCube = addGlowCube(layer, {
      height: Number($('optGlowHeight')?.value ?? 450),
      color: $('optGlowColor')?.value ?? '#4ad8ff',
      glow: Number($('optGlowStrength')?.value ?? 45) / 100,
      haloWidth: Number($('optGlowHalo')?.value ?? 14),
      speed: Number($('optGlowSpeed')?.value ?? 8) / 100,
      chroma: Number($('optGlowChroma')?.value ?? 60) / 100,
      // 这两层是构造时决定的（几何 / 材质要不要建），改开关得重建覆盖物
      pool: $('optGlowPool')?.checked ?? true,
      shell: $('optGlowShell')?.checked ?? true,
    });
  }
  updateGlowCubeInfo();
}

function updateGlowCubeInfo() {
  const el = $('glowCubeInfo');
  if (!el) return;
  if (!glowCube) {
    el.textContent = $('optGlowCube')?.checked ? '没有可套的数据集' : '未开启';
    return;
  }
  const { width, depth, height } = glowCube.size;
  el.textContent = `${width.toFixed(0)}×${depth.toFixed(0)}×${height.toFixed(0)}m · 4 个 draw call`;
}

/**
 * 数据集增删 / 切预设 / 换对齐基准时，所有按 geoBounds 建的覆盖物一起重算。
 * 只重建「当前勾着」的那些，没开的覆盖物不产生对象也不产生 dispose。
 */
function refreshAllOverlays() {
  if ($('optCover')?.checked) refreshCover();
  if ($('optGlowCube')?.checked) refreshGlowCube();
}

$('optGlowCube')?.addEventListener('change', () => refreshGlowCube());
$('optGlowPool')?.addEventListener('change', () => refreshGlowCube());
$('optGlowShell')?.addEventListener('change', () => refreshGlowCube());

$('optGlowColor')?.addEventListener('input', (e) => {
  $('glowColorVal').textContent = e.target.value;
  glowCube?.setColor(e.target.value);
});

$('optGlowHeight')?.addEventListener('input', (e) => {
  const h = Number(e.target.value);
  $('glowHeightVal').textContent = `${h}m`;
  glowCube?.setHeight(h);
  updateGlowCubeInfo();
});

$('optGlowStrength')?.addEventListener('input', (e) => {
  const v = Number(e.target.value) / 100;
  $('glowStrengthVal').textContent = v.toFixed(2);
  glowCube?.setGlow(v);
});

$('optGlowHalo')?.addEventListener('input', (e) => {
  const px = Number(e.target.value);
  $('glowHaloVal').textContent = `${px}px`;
  glowCube?.setHaloWidth(px);
});

$('optGlowSpeed')?.addEventListener('input', (e) => {
  const v = Number(e.target.value) / 100;
  $('glowSpeedVal').textContent = v.toFixed(2);
  glowCube?.setSpeed(v);
});

$('optGlowChroma')?.addEventListener('input', (e) => {
  const v = Number(e.target.value) / 100;
  $('glowChromaVal').textContent = v.toFixed(2);
  glowCube?.setChroma(v);
});

/* ---------------------------------------------------------------- 运动模糊 */

/**
 * 运动模糊是纯后处理，默认关闭。两种模式各有各的旋钮：
 * afterimage 用 damp（上一帧保留比例），velocity 用 maxOffset（屏宽百分比）。
 *
 * 静止时两种都不产生拖影 —— 残影会收敛到当前帧，速度向量会趋近 0。
 * 所以这个开关的效果只有在**动相机**的时候才看得出来。
 */
function applyMotionBlur() {
  const mode = $('optBlurMode')?.value ?? 'off';
  // 运动模糊和后处理都要接管「场景→屏幕」，内核里 presenter 优先。
  // 这里先把后处理关掉，面板上不留一个「选了却没生效」的值
  if (mode !== 'off' && postEffect) {
    if ($('optPostMode')) $('optPostMode').value = 'off';
    applyPost();
  }
  $('wrapBlurDamp').style.display = mode === 'afterimage' ? '' : 'none';
  $('wrapBlurOffset').style.display = mode === 'velocity' ? '' : 'none';

  if (mode === 'off') {
    layer.setMotionBlur(null);
    $('blurInfo').textContent = '关闭';
    return;
  }

  if (mode === 'velocity') {
    const maxOffset = Number($('optBlurMaxOffset').value) / 100;
    layer.setMotionBlur({ mode: 'velocity', maxOffset });
    $('blurInfo').textContent = `velocity · 拖影上限 ${Math.round(maxOffset * 100)}%（动相机才看得见）`;
    return;
  }

  const auto = $('optBlurAuto').checked;
  const damp = auto ? 'auto' : Number($('optBlurDamp').value) / 100;
  layer.setMotionBlur({ mode: 'afterimage', damp });
  $('blurInfo').textContent = auto
    ? 'afterimage · 拖尾随帧率自适应（动相机才看得见）'
    : `afterimage · 拖尾 ${damp.toFixed(2)}（动相机才看得见）`;
}

$('optBlurMode')?.addEventListener('change', applyMotionBlur);

$('optBlurDamp')?.addEventListener('input', (e) => {
  $('blurDampVal').textContent = (Number(e.target.value) / 100).toFixed(2);
  // 拖了手动值就取消自适应，否则滑块推了没反应 —— 这类「拖了不动」最容易被当成 bug
  $('optBlurAuto').checked = false;
  applyMotionBlur();
});

$('optBlurAuto')?.addEventListener('change', applyMotionBlur);

$('optBlurMaxOffset')?.addEventListener('input', (e) => {
  $('blurMaxOffsetVal').textContent = `${e.target.value}%`;
  applyMotionBlur();
});

/**
 * 后处理示例：用 `layer.setPresenter()` 接管「场景 → 屏幕」。
 *
 * 和运动模糊的区别是这层是使用者自己写的：场景先渲进 RT，颜色与**深度**纹理交出来，
 * 之后画几趟、怎么合成全由示例决定。
 *
 * - 高斯模糊：横一趟 + 竖一趟可分离卷积
 * - 辉光：亮部提取 → 两趟模糊 → 原图 + 辉光叠加
 *
 * 底图不在这张 RT 里，所以只有 S3M 模型被处理，地图和标注保持清晰 —— 这正是
 * 「拷整张画布再后处理」做不到的。
 */
let postEffect = null;
let postMode = null;
// 两个效果的合适半径不一样：模糊 6px 已经很明显，辉光要 10px 光晕才铺得开
const postRadiusByMode = { blur: 6, glow: 10 };

function applyPost() {
  const mode = $('optPostMode')?.value ?? 'off';
  $('wrapPostRadius').style.display = mode === 'blur' ? '' : 'none';
  $('wrapPostGlow').style.display = mode === 'glow' ? '' : 'none';

  const radius = Number($('optPostRadius')?.value ?? 6);
  // 滑块用整数，这里换成实际量纲：强度 0~3.0、阈值 0~1.5
  const strength = Number($('optPostStrength')?.value ?? 14) / 10;
  const threshold = Number($('optPostThreshold')?.value ?? 70) / 100;
  $('postRadiusVal').textContent = `${radius}px`;
  $('postStrengthVal').textContent = strength.toFixed(2);
  $('postThresholdVal').textContent = threshold.toFixed(2);

  if (mode === 'off') {
    layer.setPresenter(null);
    postEffect?.dispose();
    postEffect = null;
    postMode = null;
    $('postInfo').textContent = '关闭';
    return;
  }

  // 两者互斥，开这个就把运动模糊关掉，UI 跟着走
  if ($('optBlurMode').value !== 'off') {
    $('optBlurMode').value = 'off';
    applyMotionBlur();
  }

  // 换效果要重建：shader 与 uniform 面不一样，没必要做一个通用壳
  if (!postEffect || postMode !== mode) {
    layer.setPresenter(null);
    postEffect?.dispose();
    postEffect = createPostPresenter(layer, { mode, radius, strength, threshold });
    layer.setPresenter(postEffect.presenter);
    postMode = mode;
  } else {
    postEffect.setRadius(radius);
    postEffect.setStrength(strength);
    postEffect.setThreshold(threshold);
  }

  $('postInfo').textContent =
    mode === 'blur'
      ? `高斯模糊 · 半径 ${radius}px（只作用于 S3M，底图保持清晰）`
      : `辉光 · 强度 ${strength.toFixed(2)}、阈值 ${threshold.toFixed(2)}（只作用于 S3M）`;
}

$('optPostMode')?.addEventListener('change', () => {
  const mode = $('optPostMode').value;
  // 换效果时把半径切回该效果自己的默认值，两个效果的「合适半径」不是一回事
  if (mode !== 'off') $('optPostRadius').value = postRadiusByMode[mode];
  applyPost();
});
$('optPostRadius')?.addEventListener('input', () => {
  const mode = $('optPostMode').value;
  if (mode !== 'off') postRadiusByMode[mode] = Number($('optPostRadius').value);
  applyPost();
});
$('optPostStrength')?.addEventListener('input', applyPost);
$('optPostThreshold')?.addEventListener('input', applyPost);

function updateTerrainInfo(note) {
  const el = $('terrainInfo');
  if (!el) return;
  if (!terrainState.enabled) {
    el.textContent = '未开启';
    return;
  }
  const base = `AWS Terrarium · 夸张 ${terrainState.exaggeration}×`;
  el.textContent = note ? `${base} · ${note}` : base;
}

$('optTerrain')?.addEventListener('change', (e) => {
  terrainState.enabled = e.target.checked;
  applyTerrain();
  if (terrainState.enabled) {
    setStatus('地形已开启', 'ok');
    // DEM 瓦片异步加载，分多次尝试贴地
    setTimeout(snapDatasetsToTerrain, 1000);
    setTimeout(snapDatasetsToTerrain, 2500);
    setTimeout(snapDatasetsToTerrain, 5000);
  } else {
    clearTerrainSnap();
    setStatus('地形已关闭');
  }
});

$('optExagg')?.addEventListener('input', (e) => {
  terrainState.exaggeration = Number(e.target.value);
  $('exaggVal').textContent = `${terrainState.exaggeration}×`;
  if (terrainState.enabled) {
    map.setTerrain({ source: 'dem', exaggeration: terrainState.exaggeration });
    map.triggerRepaint();
    // 高程含 exaggeration ⇒ 贴地量也要跟着变
    setTimeout(snapDatasetsToTerrain, 600);
  }
  updateTerrainInfo();
});

$('optTerrainShade')?.addEventListener('change', (e) => {
  terrainState.shade = e.target.checked;
  if (map.getLayer('terrainShade')) {
    map.setLayoutProperty(
      'terrainShade',
      'visibility',
      terrainState.enabled && terrainState.shade ? 'visible' : 'none'
    );
  }
});

$('optTerrainSnap')?.addEventListener('change', (e) => {
  terrainState.snap = e.target.checked;
  if (terrainState.snap) snapDatasetsToTerrain();
  else clearTerrainSnap();
});

/* ---------------------------------------------------------------- 底图与正交投影 */

// 三个开关的状态提前声明：updateBasemapVisibility 会读它们，而它可能在任何时机被调
let orthoMode = 'none'; // 'none' | 'local' | 'global'
let orthoPatch = null;
let vectorOn = false;

function updateBasemapVisibility() {
  // 「仅模型」正交时，底图仍是透视，和正交的模型差一个楼高/相机距，只能退掉；
  // 「全局」正交下 MapLibre 自己也是正交，底图照常显示。
  const hide = !!$('optHideBasemap')?.checked || orthoMode === 'local';
  const isUnderground = !!$('optUnderground')?.checked;

  for (const id of ['bg', 'osm', 'tdtAnno']) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', hide ? 'none' : 'visible');
  }
  setOpenMapTilesVisibility(map, mountedVectorBasemap, !hide);

  // 地形开启时，terrainTex 是地形的贴图来源：
  // 隐藏底图时它也得跟着隐藏（否则地形上会浮着第二层底图）；
  // 不隐藏时它与 osm 重叠，靠 terrainTex 在图层顺序上位于 osm 之后、覆盖其上。
  if (map.getLayer('terrainTex')) {
    map.setLayoutProperty(
      'terrainTex',
      'visibility',
      terrainState.enabled && !hide ? 'visible' : 'none'
    );
  }

  if (!hide) {
    // 矢量底图叠在栅格之上：栅格压暗当底衬，既不会因为 MVT 没下完而白屏，
    // 又能看清 fill-extrusion 的建筑体量。
    const opacity = vectorOn ? 0.3 : isUnderground ? 0.22 : 0.82;
    if (map.getLayer('osm')) {
      map.setPaintProperty('osm', 'raster-opacity', opacity);
    }
    if (map.getLayer('terrainTex')) {
      map.setPaintProperty('terrainTex', 'raster-opacity', opacity);
    }
    if (map.getLayer('bg')) {
      map.setPaintProperty('bg', 'background-color', isUnderground ? '#0f172a' : '#e9edf2');
    }
  }
}

$('optUnderground')?.addEventListener('change', (e) => {
  const on = e.target.checked;
  layer.setGroundMode(on ? 'translucent' : 'none');
  updateBasemapVisibility();
  setStatus(on ? '3D 物理地表与地下透视已开启' : '已恢复标准地表模式');
});

/* ---------------------------------------------------------------- 地表遮挡（独立开关）

   深度缓冲是共用的：谁写了更近的深度，谁就遮挡。MapLibre terrain 是一个来源（需要 DEM），
   物理地表那块平面是另一个来源 —— 开启后地面以下的几何被真正切掉，不需要任何 DEM。
   「切掉」由 s3m-three 里一块 colorWrite=false 的纯深度代理完成，半透明覆盖网格本身不参与。
   与「地下透视」互相独立：不开透视时它就是一块不显示的隐形地面，纯粹把地面以下切掉。 */

$('optGroundOcclude')?.addEventListener('change', (e) => {
  const on = e.target.checked;
  layer.setGroundOcclude(on);
  // 遮挡开启时把地表钉在 z=0：高程滑杆只动模型不动切割面，
  // 变成直观的「控制埋深 / 切掉多少」；关闭后恢复跟随（贴地工作流不受影响）
  const gm = layer.groundManager;
  gm.trackHeight = !on;
  gm.setGroundHeight(on ? 0 : layer.getDatasetHeight());
  setStatus(on ? '地表遮挡已开启：地面以下被切掉（地表钉在 z=0，高程滑杆控制埋深）' : '地表遮挡已关闭：地下几何恢复显示');
});

/* ---------------------------------------------------------------- 矢量底图（MVT）

   用 OpenFreeMap 的全球矢量瓦片（OpenMapTiles 规范，免 key），把 building 层画成
   fill-extrusion —— 这样能直接看「3D 矢量建筑 + S3M 精模」同屏：
   · 透视正常时，MVT 建筑会近大远小，S3M 精模也是；
   · 切到「正交 · 全局」后两者会一起变成无灭点的平行投影，说明它们确实共用一个相机。

   注意：瓦片源在境外，网络不通时会提示失败，不影响其它功能。*/

const DEFAULT_MVT = 'https://tiles.openfreemap.org/planet';
/** 当前用的源签名：源一变就得把图层和 source 拆了重建 */
let vectorSourceSig = '';

/** 支持两种写法：TileJSON 地址，或者直接的 `{z}/{x}/{y}` 瓦片模板 */
function currentMvtSource() {
  const raw = ($('optVectorUrl')?.value || '').trim() || DEFAULT_MVT;
  if (raw.includes('{z}') || raw.includes('{x}')) {
    return { type: 'vector', tiles: [raw], minzoom: 0, maxzoom: 14 };
  }
  return { type: 'vector', url: raw };
}

function dropVectorLayers() {
  for (const id of ['ofm-bldg', 'ofm-road', 'ofm-water']) {
    if (map.getLayer(id)) map.removeLayer(id);
  }
  if (map.getSource('ofm')) map.removeSource('ofm');
  vectorSourceSig = '';
}

function hideVectorLayers(hide) {
  for (const id of ['ofm-water', 'ofm-road', 'ofm-bldg']) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', hide ? 'none' : 'visible');
  }
}

function setVectorBasemap(on) {
  vectorOn = on;
  if (!on) {
    // 只隐藏不销毁：再打开时不用重新下载瓦片
    hideVectorLayers(true);
    updateBasemapVisibility();
    setStatus('已关闭矢量底图');
    return;
  }
  try {
    const src = currentMvtSource();
    const sig = JSON.stringify(src);
    if (map.getSource('ofm') && vectorSourceSig !== sig) dropVectorLayers();
    if (!map.getSource('ofm')) {
      map.addSource('ofm', src);
      vectorSourceSig = sig;
    }
    // 插在 S3M 自定义层之前：矢量底图在下，模型在上。
    // 不能用 map.getStyle().layers 找 type === 'custom'：序列化样式时 custom 层会被跳过
    // （Style._serializedAllLayers 里只有 type !== 'custom' 才 serialize，custom 层自己的
    // serialize() 直接抛错），那里永远查不到。查不到就等于 beforeId 是 undefined，
    // 矢量层被追加到模型之后；而 cutoff 正好落在 S3M 上（它是第一个 3D 层），
    // 排在它之后的 2D 层 getDepthModeForSublayer 直接返回 DepthMode.disabled，
    // 于是道路/水面不做深度测试、平铺盖在模型上。getLayersOrder() 才是含 custom 层的。
    const s3mLayerId = map.getLayersOrder().includes(layer.id) ? layer.id : undefined;

    if (!map.getLayer('ofm-water')) {
      map.addLayer(
        {
          id: 'ofm-water',
          type: 'fill',
          source: 'ofm',
          'source-layer': 'water',
          paint: { 'fill-color': '#9ec5e8', 'fill-opacity': 0.95 },
        },
        s3mLayerId
      );
      map.addLayer(
        {
          id: 'ofm-road',
          type: 'line',
          source: 'ofm',
          'source-layer': 'transportation',
          paint: {
            'line-color': '#ffffff',
            'line-opacity': 0.9,
            'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.5, 14, 1.5, 18, 7],
          },
        },
        s3mLayerId
      );
      // 3D 建筑：OpenMapTiles 的 building 层带 render_height / render_min_height
      map.addLayer(
        {
          id: 'ofm-bldg',
          type: 'fill-extrusion',
          source: 'ofm',
          'source-layer': 'building',
          paint: {
            'fill-extrusion-color': [
              'interpolate',
              ['linear'],
              ['coalesce', ['get', 'render_height'], ['get', 'height'], 12],
              0,
              '#cfd6e2',
              60,
              '#b0b9c9',
              200,
              '#8d97a9',
            ],
            // 没有高度字段时给 12m 兜底，否则整个 building 层会退化成平面
            'fill-extrusion-height': [
              'coalesce',
              ['get', 'render_height'],
              ['get', 'height'],
              12,
            ],
            'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
            'fill-extrusion-opacity': 0.92,
          },
        },
        s3mLayerId
      );
    } else {
      hideVectorLayers(false);
    }
    updateBasemapVisibility();
    setStatus('矢量底图已加载：building 画成 fill-extrusion，可和 S3M 精模对比');


  } catch (err) {
    vectorOn = false;
    if ($('optVector')) $('optVector').checked = false;
    updateBasemapVisibility();
    setStatus(`矢量底图加载失败：${err && err.message ? err.message : err}`);
  }
}

$('optVector')?.addEventListener('change', (e) => setVectorBasemap(e.target.checked));

$('optHideBasemap').addEventListener('change', (e) => {
  updateBasemapVisibility();
  setStatus(e.target.checked ? '已隐藏地图底图' : '已恢复地图底图');
});

/* 正交有两种，互斥：

   1) 仅模型（local）—— layer.setProjection('orthographic')。只换 S3M 层的 MVP，
      底图仍走 MapLibre 的透视投影，两者差 ≈ 楼高/相机距，所以要把底图退掉。
      好处是完全不碰 MapLibre，最稳。

   2) 全局（global）—— enableMapLibreOrtho(map)。接管 MapLibre 的投影矩阵，
      底图 / 地形 / 标记与模型共用同一个正交相机，底图不用退，也不会错位。
      beta：依赖 maplibre-gl@5 的内部字段，视角本身也不自然（没有灭点）。 */

function applyOrthoMode(mode) {
  orthoMode = mode;
  if ($('optOrtho')) $('optOrtho').checked = mode === 'local';
  if ($('optOrthoGlobal')) $('optOrthoGlobal').checked = mode === 'global';

  orthoPatch ??= enableMapLibreOrtho(map, { enabled: false });
  orthoPatch.setEnabled(mode === 'global');
  layer.setProjection(mode === 'local' ? 'orthographic' : 'perspective');
  updateBasemapVisibility();

  setStatus(
    mode === 'local'
      ? '正交（仅模型）：底图退出，S3M 层单独正交'
      : mode === 'global'
        ? '正交（全局）：底图与模型共用同一正交相机'
        : '已切回透视投影'
  );

  // ?orthoDebug=1：核对接管是否真的生效。正交的标志是 viewProj 的 w 行 = (0,0,0,1)，
  // 仍是透视则是 (0,0,-1,0)。结果同时写到 data-ortho-w 与控制台。
  if (new URLSearchParams(window.location.search).get('orthoDebug') === '1') {
    const tr = map._camera?.transform ?? map.transform;
    const w = tr?._viewProjMatrix ?? tr?._projection?.currentTransform?._viewProjMatrix;
    if (w) {
      const row = [w[3], w[7], w[11], w[15]].map((v) => Number(v).toFixed(3)).join(',');
      document.body.dataset.orthoW = row;
      console.info('[s3m] viewProj w 行 =', row, '（正交应为 0,0,0,1）');
    }
  }
}

$('optOrtho')?.addEventListener('change', (e) => {
  applyOrthoMode(e.target.checked ? 'local' : 'none');
});

$('optOrthoGlobal')?.addEventListener('change', (e) => {
  applyOrthoMode(e.target.checked ? 'global' : 'none');
});

/* ---------------------------------------------------------------- 着色 UI */

let currentMode = 'texture';
const modeHost = $('modes');
for (const m of MODES) {
  const btn = document.createElement('button');
  btn.textContent = m.label;
  btn.dataset.mode = m.key;
  if (m.key === currentMode) btn.classList.add('on');
  btn.addEventListener('click', () => {
    currentMode = m.key;
    modeHost.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m.key));
    layer.setStyle({ mode: m.value });
    syncSwatches();
    updateLegend();
  });
  modeHost.appendChild(btn);
}

function syncSwatches() {
  const show = ['top_side', 'solid', 'height', 'floors', 'dynamic', 'custom'].includes(currentMode);
  $('swatches').classList.toggle('hide', !show);
  if (!show) return;

  const wrapCA = $('wrapCA');
  const wrapCB = $('wrapCB');
  const wrapCC = $('wrapCC');
  const lblCA = $('lblCA');
  const lblCB = $('lblCB');
  const lblCC = $('lblCC');

  wrapCA.style.display = '';
  wrapCB.style.display = '';
  wrapCC.style.display = 'none';

  if (currentMode === 'top_side') {
    lblCA.textContent = '顶面色';
    lblCB.textContent = '侧面色';
  } else if (currentMode === 'solid') {
    lblCA.textContent = '单色';
    wrapCB.style.display = 'none';
  } else if (currentMode === 'height' || currentMode === 'floors') {
    lblCA.textContent = '底高色';
    lblCB.textContent = '顶高色';
  } else if (currentMode === 'dynamic') {
    lblCA.textContent = '底高色';
    lblCB.textContent = '顶高色';
    lblCC.textContent = '扫描色';
    wrapCC.style.display = '';
  } else if (currentMode === 'custom') {
    lblCA.textContent = '顶面色';
    lblCB.textContent = '侧底色';
    lblCC.textContent = '侧顶色';
    wrapCC.style.display = '';
  }
}

function updateLegend() {
  const el = $('legend');
  const useRamp = ['height', 'floors'].includes(currentMode);
  el.classList.toggle('hide', !useRamp);
  if (!useRamp) return;
  const min = layer.uniforms.uHeightMin.value;
  const max = layer.uniforms.uHeightMax.value;
  const s = layer.getStyle();
  el.innerHTML = `
    <div class="bar" style="background:linear-gradient(90deg, ${s.colorA}, ${s.colorB})"></div>
    <div class="lab"><span>${num(min, 0)} m</span><span>${num(max, 0)} m</span></div>`;
}

for (const [id, key] of [['cA', 'colorA'], ['cB', 'colorB'], ['cC', 'colorC']]) {
  $(id).addEventListener('input', (e) => {
    layer.setStyle({ [key]: e.target.value });
    updateLegend();
  });
}

// 控件事件绑定
$('optAlign')?.addEventListener('change', (e) => {
  const align = e.target.value;
  layer.setDatasetAlign(align);
  // align 只换基准，手动偏移原样保留
  const currentTotal = layer.getDatasetHeight();
  $('optHeightOffset').value = currentTotal;
  $('heightOffsetVal').textContent = `${currentTotal > 0 ? '+' : ''}${currentTotal.toFixed(1)}m`;
  setStatus(`垂直对齐已设为：${align}`);
  // 对齐换了基准，模型整体位移了，罩子得跟着重算
  refreshAllOverlays();
});

$('optHeightOffset').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  $('heightOffsetVal').textContent = `${v > 0 ? '+' : ''}${v}m`;
  layer.setDatasetHeight(v);
  // 高程滑块是连续的 input 事件，这里只平移覆盖物不重建几何。
  // 读 heightOffset 而不是 v：它是「对齐基准 + 手动偏移」的和，直接拿 v 会漏掉基准
  const baseZ = datasetBaseHeight(layer);
  modelCover?.setBaseHeight(baseZ);
  glowCube?.setBaseHeight(baseZ);
});

$('optSelMode').addEventListener('change', (e) => {
  const mode = e.target.value;
  layer.setStyle({ selectMode: mode });
  $('wrapSelOpacity').style.display = mode === 'glowOnly' ? 'none' : '';
});

$('optSelColor').addEventListener('input', (e) => {
  layer.setStyle({ selectColor: e.target.value });
});

$('optSelOpacity').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  $('selOpacityVal').textContent = `${val}%`;
  layer.setStyle({ selectOpacity: val / 100 });
});

$('optSelElevation').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  $('selElevationVal').textContent = `${val}m`;
  layer.setStyle({ selectElevation: val });
});

$('optOutline').addEventListener('change', (e) => {
  const on = e.target.checked;
  layer.setStyle({ outline: on });
  $('wrapOutlineOpts').style.display = on ? '' : 'none';
});

$('optOutlineStyle').addEventListener('change', (e) => {
  const style = e.target.value;
  layer.setStyle({ outlineStyle: style });
  // 棱线按像素算粗细，外扩轮廓按米算，两种画法各给一个滑块
  $('wrapOutlineWidthPx').style.display = style === 'edges' ? '' : 'none';
  $('wrapOutlineWidth').style.display = style === 'hull' ? '' : 'none';
});

$('optOutlineColor').addEventListener('input', (e) => {
  layer.setStyle({ outlineColor: e.target.value });
});

$('optOutlineWidthPx').addEventListener('input', (e) => {
  const v = Number(e.target.value) / 10;
  $('outlineWidthPxVal').textContent = `${v.toFixed(1)}px`;
  layer.setStyle({ outlineWidthPx: v });
});

$('optOutlineWidth').addEventListener('input', (e) => {
  const v = Number(e.target.value) / 10;
  $('outlineWidthVal').textContent = `${v.toFixed(1)}m`;
  layer.setStyle({ outlineWidth: v });
});
$('optDim').addEventListener('change', (e) => layer.setStyle({ dimOthers: e.target.checked }));
$('optSelectTransition')?.addEventListener('change', (e) => {
  layer.setStyle({ selectTransition: e.target.checked ? 260 : 0 });
});

/** 下拉里的「折边线 + 外扩」要变成数组，其余单值直接透传 */
function currentEdgeOption() {
  const v = $('optEdgeStyle').value;
  return v === 'line+hull' ? ['line', 'hull'] : v;
}

/** 棱线子面板的显隐：外推 / 外扩各自的滑块只在对应画法下露出来 */
function syncEdgeSubPanels() {
  const on = $('optEdges').checked;
  const style = $('optEdgeStyle').value;
  $('wrapEdgeStyle').style.display = on ? '' : 'none';
  $('wrapEdgeOpacity').style.display = on ? '' : 'none';
  // 线宽对折边线 / 外推 / gpu 都有效（gpu 里它是采样偏移，线宽≈2×），只有外扩轮廓按米算
  $('wrapEdgeWidth').style.display = on && style !== 'hull' ? '' : 'none';
  $('wrapEdgeThreshold').style.display = on && style !== 'hull' ? '' : 'none';
  $('wrapEdgeOffset').style.display = on && style === 'offset' ? '' : 'none';
  $('wrapEdgeHullWidth').style.display = on && style.includes('hull') ? '' : 'none';
}

/**
 * 把 `?edges=` 的值落到面板 + 图层，方便直接甩链接复现某种画法。
 * 支持 `1` / `line` / `offset` / `hull` / `gpu`，以及 `line+hull`、`gpu+line` 这种叠加。
 */
function applyEdgesOption(raw) {
  if (!raw) return;
  const parts = raw === '1' || raw === 'true' ? ['line'] : raw.split('+');
  const allowed = parts.filter((p) => ['line', 'offset', 'hull', 'gpu'].includes(p));
  if (allowed.length === 0) return;

  $('optEdges').checked = true;
  // 下拉只表达单值 / line+hull 两种组合，其余组合（如 gpu+line）仅作用到图层
  const preset = allowed.includes('line') && allowed.includes('hull') ? 'line+hull' : allowed[0];
  const select = $('optEdgeStyle');
  if ([...select.options].some((o) => o.value === preset)) select.value = preset;

  layer.setEdges(allowed.length > 1 ? allowed : allowed[0]);
  syncEdgeSubPanels();
}

$('optEdges').addEventListener('change', (e) => {
  layer.setEdges(e.target.checked ? currentEdgeOption() : false);
  syncEdgeSubPanels();
});

$('optEdgeStyle').addEventListener('change', () => {
  // 换画法会拆旧装饰再重建，只在棱线开着时才有意义
  if ($('optEdges').checked) layer.setEdges(currentEdgeOption());
  syncEdgeSubPanels();
});

$('optForceCpuEdges').addEventListener('change', (e) =>
  layer.setStyle({ forceCpuEdges: e.target.checked })
);

$('optEdgeOffset').addEventListener('input', (e) => {
  const v = Number(e.target.value) / 100;
  $('edgeOffsetVal').textContent = `${v.toFixed(2)}m`;
  layer.setStyle({ edgeOffset: v });
});

$('optEdgeHullWidth').addEventListener('input', (e) => {
  const v = Number(e.target.value) / 10;
  $('edgeHullWidthVal').textContent = `${v.toFixed(1)}m`;
  layer.setStyle({ edgeHullWidth: v });
});

$('optEdgeThreshold').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  $('edgeThresholdVal').textContent = `${v}°`;
  // 会重建 CPU 棱线（EdgesGeometry 参数变了），分片建，拖快了也只是慢一点
  layer.setStyle({ edgeThreshold: v });
});

$('optEdgeWidth').addEventListener('input', (e) => {
  const v = Number(e.target.value) / 10;
  $('edgeWidthVal').textContent = `${v.toFixed(1)}px`;
  layer.setStyle({ edgeWidth: v });
});

$('optEdgeOpacity').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  $('edgeOpacityVal').textContent = `${val}%`;
  layer.setStyle({ edgeOpacity: val / 100 });
});

$('optOpacity').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  $('opacityVal').textContent = `${v}%`;
  layer.setStyle({ opacity: v / 100 });
});

$('optFadeIn').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  $('fadeInVal').textContent = v > 0 ? `${v}ms` : '关闭';
  // 只影响之后新加载的瓦片；想立刻看到效果可以转动视角触发 LOD 换瓦
  layer.setStyle({ fadeIn: v });
});
$('optFlat').addEventListener('change', (e) => layer.setStyle({ shading: e.target.checked ? 'flat' : 'smooth' }));
// 材质模型运行时切换：原位重建材质（不重拉瓦片），切换后「着色程序」数会 +1 档
$('optQuality').addEventListener('change', (e) => layer.setMaterialQuality(e.target.value));

$('optBlendTex').addEventListener('change', (e) => {
  const on = e.target.checked;
  $('wrapTexMix').style.display = on ? '' : 'none';
  const val = on ? Number($('optTexMix').value) / 100 : 0;
  layer.setStyle({ texMix: val });
});

$('optTexMix').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  $('texMixVal').textContent = `${val}%`;
  layer.setStyle({ texMix: val / 100 });
});

$('optOccludeBack').addEventListener('change', (e) => {
  layer.setStyle({ depthWrite: e.target.checked });
});

/* ---------------------------------------------------------------- 光照调节 */

if ($('optLightPreset')) {
  $('optLightPreset').addEventListener('change', (e) => {
    layer.setLightingPreset(e.target.value);
    syncLightSliders();
  });
}
/**
 * 切预设后，主光 / 环境光滑块要跟着走 —— 不跟着走的话界面显示 0.90 / 0.80，
 * 实际渲染却是 1.95 / 0.12，之后再拖一次滑块才"跳"回来，很容易误判。
 */
function syncLightSliders() {
  const l = layer.getLight();
  const set = (id, valId, v) => {
    const el = $(id);
    if (el) el.value = String(Math.round(v * 100));
    const b = $(valId);
    if (b) b.textContent = v.toFixed(2);
  };
  set('optLightMain', 'lightMainVal', l.keyLightIntensity ?? 1);
  set('optLightAmbient', 'lightAmbientVal', l.ambientIntensity ?? 0.4);
}
if ($('optLightMode')) {
  $('optLightMode').addEventListener('change', (e) => {
    layer.setLight({ mode: e.target.value });
  });
}
if ($('optLightMain')) {
  $('optLightMain').addEventListener('input', (e) => {
    const v = Number(e.target.value) / 100;
    $('lightMainVal').textContent = v.toFixed(2);
    layer.setLight({ mainIntensity: v });
  });
}
if ($('optLightAmbient')) {
  $('optLightAmbient').addEventListener('input', (e) => {
    const v = Number(e.target.value) / 100;
    $('lightAmbientVal').textContent = v.toFixed(2);
    layer.setLight({ ambientIntensity: v });
  });
}
if ($('optLightAltitude')) {
  $('optLightAltitude').addEventListener('input', (e) => {
    const deg = Number(e.target.value);
    $('lightAltitudeVal').textContent = `${deg}°`;
    layer.setLight({ altitude: deg });
  });
}
if ($('optLightAzimuth')) {
  $('optLightAzimuth').addEventListener('input', (e) => {
    const deg = Number(e.target.value);
    $('lightAzimuthVal').textContent = `${deg}°`;
    layer.setLight({ azimuth: deg });
  });
}
if ($('optLightMainColor')) {
  $('optLightMainColor').addEventListener('input', (e) => {
    layer.setLight({ mainColor: e.target.value });
  });
}
if ($('optLightAmbientColor')) {
  $('optLightAmbientColor').addEventListener('input', (e) => {
    layer.setLight({ ambientColor: e.target.value });
  });
}
/* ---------------------------------------------------------------- 金属质感 */

/**
 * 内置环境贴图：现场画一张 2:1 的天空渐变（canvas → dataURL），不依赖外部 HDR。
 *
 * 金属度靠的是环境反射：只有平行光时 metalness 一高就整片发黑，只剩两个高光点，
 * 所以 demo 里用一张离线可生成的等距柱状图当 environment，顶部天空、地平线亮带、
 * 底部地面，再加一个明确的太阳亮点，金属表面能看出方向感。
 */
function skyEnvDataUrl() {
  const w = 512;
  const h = 256;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d');

  const sky = g.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, '#0d1524');
  sky.addColorStop(0.32, '#3b6ea5');
  sky.addColorStop(0.48, '#9fc4e8');
  sky.addColorStop(0.52, '#e8eef5');
  sky.addColorStop(0.56, '#7d8894');
  sky.addColorStop(1, '#232830');
  g.fillStyle = sky;
  g.fillRect(0, 0, w, h);

  // 太阳：金属上的高光条就是它反射出来的
  const sun = g.createRadialGradient(w * 0.62, h * 0.26, 0, w * 0.62, h * 0.26, 40);
  sun.addColorStop(0, 'rgba(255,255,255,1)');
  sun.addColorStop(0.25, 'rgba(255,247,222,0.9)');
  sun.addColorStop(1, 'rgba(255,240,200,0)');
  g.fillStyle = sun;
  g.fillRect(0, 0, w, h);

  return canvas.toDataURL('image/png');
}

if ($('optPbrSurface')) {
  const wrap = $('wrapPbrSurface');
  const envToggle = $('optEnv');
  const metalInput = $('optMetalness');
  const roughInput = $('optRoughness');
  const metalVal = $('metalnessVal');
  const roughVal = $('roughnessVal');

  const applyMetalness = (v) => {
    metalVal.textContent = v.toFixed(2);
    layer.setStyle({ metalness: v });
  };
  const enableEnv = () => {
    envToggle.checked = true;
    layer.setEnvironment(skyEnvDataUrl(), 1);
  };

  $('optPbrSurface').addEventListener('change', (e) => {
    wrap.style.display = e.target.checked ? '' : 'none';
    if (e.target.checked) return;
    // 收起面板 = 回到数据自身的口径（metalness 0 / roughness 由 shininess 映射）
    metalInput.value = '0';
    roughInput.value = '95';
    metalVal.textContent = '0.00';
    roughVal.textContent = '0.95';
    envToggle.checked = false;
    layer.setStyle({ metalness: undefined, roughness: undefined });
    layer.setEnvironment(null);
  });

  envToggle.addEventListener('change', (e) => {
    if (e.target.checked) {
      enableEnv();
      // 环境图就位但金属度还是 0 的话什么变化都看不到，顺手给个默认值
      if (Number(metalInput.value) === 0) {
        metalInput.value = '85';
        applyMetalness(0.85);
      }
    } else {
      // 没有 environment 时金属度 > 0 只会发黑，一起退回 0
      layer.setEnvironment(null);
      metalInput.value = '0';
      applyMetalness(0);
    }
  });

  metalInput.addEventListener('input', (e) => {
    const v = Number(e.target.value) / 100;
    applyMetalness(v);
    // 第一次上金属度就自动挂环境图，否则用户只会看到「变黑了」
    if (v > 0 && !envToggle.checked) enableEnv();
  });

  roughInput.addEventListener('input', (e) => {
    const v = Math.max(0.04, Number(e.target.value) / 100);
    roughVal.textContent = v.toFixed(2);
    layer.setStyle({ roughness: v });
  });
}

/* ---------------------------------------------------------------- 过滤与单体定制 */

let hiddenSmids = new Set();
let isolateSmid = null;
let maxHeightFilter = null;
let currentFeature = null;

function applyFilters() {
  const filter = {};
  if (isolateSmid != null) {
    filter.include = [isolateSmid];
  } else if (hiddenSmids.size > 0) {
    filter.exclude = Array.from(hiddenSmids);
  }
  if (maxHeightFilter != null) {
    filter.maxHeight = maxHeightFilter;
  }
  layer.setFilter(Object.keys(filter).length > 0 ? filter : null);
  updateFilterStatus();
}

function updateFilterStatus() {
  const el = $('filterStatus');
  if (!el) return;
  const parts = [];
  const customCount = layer.getFeatureStyles().size;
  if (customCount > 0) parts.push(`已定制 <b>${customCount}</b> 栋单体`);
  if (isolateSmid != null) parts.push(`独显 SMID <b>${isolateSmid}</b>`);
  else if (hiddenSmids.size > 0) parts.push(`已隐藏 <b>${hiddenSmids.size}</b> 栋`);
  if (maxHeightFilter != null) parts.push(`限高 ≤ <b>${maxHeightFilter}m</b>`);
  el.innerHTML = parts.length > 0 ? parts.join(' · ') : '显示全量模型';
}

$('btnFilterIsolate').addEventListener('click', () => {
  if (currentFeature?.smid != null) {
    isolateSmid = currentFeature.smid;
    applyFilters();
  } else {
    alert('请先在地图上点击选中一栋建筑');
  }
});

$('btnFilterHide').addEventListener('click', () => {
  if (currentFeature?.smid != null) {
    hiddenSmids.add(currentFeature.smid);
    layer.select(null);
    applyFilters();
  } else {
    alert('请先在地图上点击选中一栋建筑');
  }
});

$('btnFilterReset').addEventListener('click', () => {
  isolateSmid = null;
  hiddenSmids.clear();
  maxHeightFilter = null;
  $('optFilterMaxH').value = 250;
  $('filterMaxHVal').textContent = '全部';
  layer.clearFilter();
  updateFilterStatus();
});

/* ---------------------------------------------------------------- 单体动画演示 */

const animStatus = (msg) => {
  const el = $('animStatus');
  if (el) el.textContent = msg;
};

$('btnOrbit').addEventListener('click', () => {
  const smid = currentFeature?.smid;
  if (smid == null) {
    alert('请先在地图上点击选中一栋建筑');
    return;
  }
  // 半径 40m 的圆：translation 是相对原位的偏移，所以看起来是绕自己转圈
  const points = [];
  const R = 40;
  const N = 48;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2;
    points.push([Math.cos(a) * R, Math.sin(a) * R, 0]);
  }
  const smooth = !!$('optSmoothPath')?.checked;
  layer.followPath(smid, points, { duration: 8000, loop: true, closed: true, smooth });
  animStatus(`SMID ${smid} 绕圈中（${smooth ? '向心样条弧线' : '折线'} · 恒速）`);
});

$('btnOrbitStop').addEventListener('click', () => {
  const smid = currentFeature?.smid;
  if (smid == null) return;
  layer.stopPath(smid);
  animStatus('已停止（停在当前位置）');
});

/* ---------------------------------------------------------------- 拐弯路线（验自动朝向） */

let turnSmid = null;
let turnPathId = null;
/** 上一次量好的数据集局部 ENU 基准点，重复点同一栋楼时直接复用 */
let turnBase = null;

/**
 * 单体 → 数据集局部 ENU 坐标（米，XY）。
 *
 * GPU 路径的坐标是**数据集局部 ENU**：它在顶点着色器里直接叠加到局部顶点上，
 * 所以路线必须以单体自身位置为原点来铺，否则一绑定就把楼搬到数据集原点去。
 *
 * 取点按可靠性分三层退让，任一层成功即可：
 *   1. 拾取结果的 `point` —— 已经是场景 ENU 米制坐标，最准
 *   2. 拾取结果的 `lngLat` / `centerLngLat` —— 用与渲染同一个 worldFromLngLat 反算
 *   3. `getFeatureBounds` 的包围盒中心 —— 兜底
 *
 * 注意这里**不能**先判断 `viewer.geo`：MapLibre 上 `createMapLibreGeoAdapter()` 拿不到
 * `WorldCoordinateHelper` 就返回 null（5.24 的 dist 里根本没这个成员），`viewer.geo`
 * 因此常年是 null，而渲染层本来就走标准 Web 墨卡托兜底。加了判断只会把能用的路径挡掉。
 */
const featureEnu = (feat) => {
  const v = layer.viewer;
  const anchor = v?.sceneAnchor;
  if (!feat || !anchor) return null;
  const s = anchor.meterInMercator;
  // 数据集根节点自带 offset（root.position），路径是叠在它内部的局部空间里的，
  // 不减掉就会整体偏一个数据集偏移。
  const off = layer.datasets.get(feat.datasetId)?.offset ?? [0, 0, 0];
  // 拾取点里含了当前 translation（绕圈跑过之后不为 0），扣掉才是「原始位置」
  const tr = (feat.smid != null ? layer.getFeatureStyle(feat.smid)?.translation : null) ?? [0, 0, 0];

  if (feat.point) {
    return [feat.point[0] - off[0] - tr[0], feat.point[1] - off[1] - tr[1]];
  }

  const toEnu = (lng, lat) => {
    const w = worldFromLngLat(v.geo ?? null, lng, lat);
    return [(w.x - anchor.x) / s - off[0] - tr[0], -(w.y - anchor.y) / s - off[1] - tr[1]];
  };

  const ll = feat.lngLat ?? feat.centerLngLat;
  if (ll) return toEnu(ll[0], ll[1]);

  const b = feat.smid != null ? layer.getFeatureBounds(feat.smid) : null;
  if (b) return toEnu((b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2);

  return null;
};

const stopTurn = () => {
  if (turnSmid == null) return;
  layer.unbindGPUPath(turnSmid);
  // 只要路径库非空 renderFrame 就一直返回 true，必须把路径本身也注销掉
  if (turnPathId != null) layer.unregisterGPUPath(turnPathId);
  turnSmid = null;
  turnPathId = null;
};

$('btnTurn').addEventListener('click', () => {
  const feat = currentFeature;
  if (feat?.smid == null) {
    alert('请先在地图上点击选中一栋建筑');
    return;
  }
  // 同一个单体重复点：直接复用上一次量好的基准点。路径跑起来之后单体已经不在原位，
  // 这时候再拿拾取点算 base 会累积偏移。
  const reuse = turnSmid === feat.smid ? turnBase : null;
  stopTurn();
  const base = reuse ?? featureEnu(feat);
  if (!base) {
    animStatus('拿不到单体位置（场景锚点还没就绪），稍后再试');
    return;
  }

  // 120m 见方的方形回路：四个直角弯。直线看不出朝向对不对，拐弯才看得出来。
  const R = 120;
  const route = [
    [0, 0],
    [R, 0],
    [R, R],
    [0, R],
    [0, 0],
  ].map(([x, y]) => [base[0] + x, base[1] + y, 0]);

  // 绕自己转：pivot 取单体自己的位置，否则会绕数据集原点甩出去
  layer.setFeatureStyle(feat.smid, {
    ...(layer.getFeatureStyle(feat.smid) ?? {}),
    pivot: [base[0], base[1], 0],
  });
  const smooth = !!$('optSmoothPath')?.checked;
  const pathId = layer.registerGPUPath(route, { closed: true, smooth });
  turnSmid = feat.smid;
  turnBase = base;
  turnPathId = layer.bindGPUPath(feat.smid, pathId, {
    speed: 0.06,
    phase: 0,
    loop: 'loop',
    autoHeading: true,
  });
  animStatus(
    `SMID ${feat.smid} 走方形回路（${smooth ? 'Catmull-Rom 平滑过弯' : '4 个直角弯'} · 自动朝向）`,
  );
});

$('btnTurnStop').addEventListener('click', () => {
  if (turnSmid == null) {
    animStatus('没有正在跑的回路');
    return;
  }
  const smid = turnSmid;
  stopTurn();
  animStatus(`SMID ${smid} 已解绑（回到原位）`);
});

$('btnRaise').addEventListener('click', () => {
  const smid = currentFeature?.smid;
  if (smid == null) {
    alert('请先在地图上点击选中一栋建筑');
    return;
  }
  const cur = layer.getFeatureStyle(smid)?.elevation ?? 0;
  const next = cur > 0 ? 0 : 100;
  layer.animateFeature(smid, { elevation: next }, { duration: 700, easing: 'easeOutCubic' });
  animStatus(`抬高 → ${next}m`);
});

$('btnFadeOut').addEventListener('click', () => {
  const smid = currentFeature?.smid;
  if (smid == null) {
    alert('请先在地图上点击选中一栋建筑');
    return;
  }
  const cur = layer.getFeatureStyle(smid)?.opacity ?? 1;
  const next = cur < 0.9 ? 1 : 0.15;
  layer.animateFeature(smid, { opacity: next }, { duration: 600 });
  animStatus(`透明度 → ${next}`);
});

let activeTimeline = null;
$('btnTimelineDemo')?.addEventListener('click', async () => {
  activeTimeline?.cancel();
  const baseOpacity = layer.getStyle().opacity ?? 1;
  animStatus('时间线运行中：压暗预备 → 透明度重叠过渡 → 亮回…');
  activeTimeline = layer.animation.timeline([
    { key: 'style.fade', to: 0.45, transition: { duration: 220, easing: 'easeInOutQuad' } },
    { key: 'style.opacity', to: 0.55, at: '<', offset: 60, transition: MOTION_PRESETS.micro },
    { call: () => animStatus('时间线运行中：中段回弹恢复…') },
    { key: 'style.opacity', to: baseOpacity, transition: MOTION_PRESETS.scene },
    { key: 'style.fade', to: 1, at: '<', offset: 80, transition: { duration: 260, easing: 'easeOutCubic' } },
  ]);
  await activeTimeline.finished;
  animStatus('时间线演示完成（已回落静止态）');
});

$('optFilterMaxH').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  if (val >= 250) {
    maxHeightFilter = null;
    $('filterMaxHVal').textContent = '全部';
  } else {
    maxHeightFilter = val;
    $('filterMaxHVal').textContent = `≤${val}m`;
  }
  applyFilters();
});

syncSwatches();

/* ---------------------------------------------------------------- 按业务字段着色 */

/** 当前 AttributeQuery 对应的数据源，变了才重建（重建会丢整行缓存） */
let attrSourceKey = '';

/** 数据源没变就别重建 —— 否则换字段时整行缓存白丢，又得重新查一遍 */
function applyAttrSource(source) {
  const key = `${source.dataServiceUrl}|${source.datasetName}`;
  if (key === attrSourceKey) return layer.attributeQuery;
  layer.setAttributeSource(source);
  attrSourceKey = key;
  return layer.attributeQuery;
}

function setAttrStatus(text) {
  $('attrStatus').textContent = text;
}

/** 上一次填的数据源记在本地，刷新页面不用重填 */
function readAttrSource() {
  const dataServiceUrl = $('optAttrUrl').value.trim();
  const datasetName = $('optAttrDataset').value.trim();
  if (!dataServiceUrl || !datasetName) return null;
  localStorage.setItem('s3m.attr.url', dataServiceUrl);
  localStorage.setItem('s3m.attr.dataset', datasetName);
  return { dataServiceUrl, datasetName };
}

$('optAttrUrl').value = localStorage.getItem('s3m.attr.url') ?? '';
$('optAttrDataset').value = localStorage.getItem('s3m.attr.dataset') ?? '';

function renderAttrLegend(result) {
  const host = $('attrLegend');
  if (!result.legend.length) {
    host.innerHTML = '';
    return;
  }
  const rows = result.legend.slice(0, 12).map(
    (e) => `<div style="display:flex; align-items:center; gap:6px; margin-top:4px;">
        <span style="width:10px; height:10px; border-radius:2px; flex:none; background:${e.color};"></span>
        <span style="flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${e.label}">${e.label}</span>
        ${e.count ? `<span style="color:#9ca3af; flex:none;">${e.count}</span>` : ''}
      </div>`
  );
  if (result.legend.length > 12) {
    rows.push(`<div style="color:#9ca3af; margin-top:4px;">…共 ${result.legend.length} 类</div>`);
  }
  host.innerHTML = rows.join('');
}

$('btnAttrFields').addEventListener('click', async () => {
  const source = readAttrSource();
  if (!source) {
    setAttrStatus('先填数据服务地址和数据集');
    return;
  }
  setAttrStatus('读取字段表…');
  try {
    const query = applyAttrSource(source) ?? new AttributeQuery(source);
    const schema = await query.loadSchema();
    const select = $('optAttrField');
    select.innerHTML = '';
    for (const f of schema) {
      if (['SmGeometry', 'SmIndexKey', 'SmUserID'].includes(f.name)) continue;
      const opt = document.createElement('option');
      opt.value = f.name;
      opt.textContent = f.name;
      select.appendChild(opt);
    }
    // 优先选看起来像业务字段的
    const preferred = ['KEYID', 'ENTITYID', 'NOTE', 'SmMaxZ', 'SmMinZ'];
    const hit = preferred.find((name) => schema.some((f) => f.name === name));
    if (hit) select.value = hit;
    setAttrStatus(`共 ${schema.length} 个字段`);
  } catch (e) {
    setAttrStatus(String(e?.message ?? e));
    console.error(e);
  }
});

$('btnAttrApply').addEventListener('click', async () => {
  const source = readAttrSource();
  if (!source) {
    setAttrStatus('先填数据服务地址和数据集');
    return;
  }
  const field = $('optAttrField').value;
  if (!field) {
    setAttrStatus('先点「读字段」选择字段');
    return;
  }
  const type = $('optAttrType').value;
  applyAttrSource(source);
  setAttrStatus(`查询 ${field}…`);
  try {
    const query = layer.attributeQuery;
    const before = query ? { ...query.stats } : null;
    const t0 = performance.now();
    const result = await layer.colorByField({ field, type });
    renderAttrLegend(result);
    const cost = Math.round(performance.now() - t0);
    const after = query ? query.stats : null;
    const reqs = before && after ? after.requests - before.requests : 0;
    const kb = before && after ? Math.round((after.bytes - before.bytes) / 1024) : 0;
    const many = type === 'category' && result.legend.length > 20;
    setAttrStatus(
      `${result.field} · 上色 ${result.matched} 栋 · 缺属性 ${result.missing} · ${cost}ms · ` +
        (reqs ? `${reqs} 次请求 ${kb}KB` : '缓存命中，0 请求') +
        (many ? ` · 该字段有 ${result.legend.length} 个取值，建议改用「渐变 / 分级」` : '')
    );
  } catch (e) {
    setAttrStatus(String(e?.message ?? e));
    console.error(e);
  }
});

$('btnAttrClear').addEventListener('click', () => {
  layer.clearThematic();
  $('attrLegend').innerHTML = '';
  setAttrStatus('已清除专题色');
});

/** 过滤 / 抬高共用：取当前字段，没有就提示 */
function currentAttrField() {
  const field = $('optAttrField').value;
  if (!field) setAttrStatus('先点「读字段」选择字段');
  return field;
}

$('btnAttrFilter').addEventListener('click', async () => {
  const source = readAttrSource();
  if (!source) return setAttrStatus('先填数据服务地址和数据集');
  const field = currentAttrField();
  if (!field) return;
  applyAttrSource(source);

  const minText = $('optAttrMin').value.trim();
  const maxText = $('optAttrMax').value.trim();
  setAttrStatus(`按 ${field} 过滤…`);
  try {
    const t0 = performance.now();
    const result = await layer.filterByField({
      field,
      mode: $('optAttrFilterMode').value,
      min: minText === '' ? undefined : Number(minText),
      max: maxText === '' ? undefined : Number(maxText),
    });
    const cost = Math.round(performance.now() - t0);
    if (result.matched === 0) {
      // 分类字段没有区间可言，命中 0 栋时不要把所有楼都藏掉
      layer.clearFieldFilter();
      setAttrStatus(`${field} 没有单体命中（区间过滤只对数值字段有效），已保持原样`);
      return;
    }
    setAttrStatus(
      `过滤 ${result.field} · 命中 ${result.matched}/${result.total} · 隐藏 ${result.hidden.length} 栋` +
        (result.missing ? ` · 缺属性 ${result.missing}` : '') +
        ` · ${cost}ms`
    );
  } catch (e) {
    setAttrStatus(String(e?.message ?? e));
    console.error(e);
  }
});

$('btnAttrFilterClear').addEventListener('click', () => {
  layer.clearFieldFilter();
  setAttrStatus('已清除字段过滤');
});

$('btnAttrElevate').addEventListener('click', async () => {
  const source = readAttrSource();
  if (!source) return setAttrStatus('先填数据服务地址和数据集');
  const field = currentAttrField();
  if (!field) return;
  applyAttrSource(source);

  const scale = Number($('optAttrElev').value);
  if (!Number.isFinite(scale) || scale === 0) return setAttrStatus('抬高倍率填个非 0 数字');
  setAttrStatus(`按 ${field} 抬高…`);
  try {
    const t0 = performance.now();
    const result = await layer.elevateByField({ field, scale });
    const cost = Math.round(performance.now() - t0);
    if (result.matched === 0) {
      setAttrStatus(`${field} 不是数值字段或全为 0，没有单体被抬高`);
      return;
    }
    setAttrStatus(
      `抬高 ${result.field} ×${scale} · ${result.matched} 栋 · 最大 ${result.appliedMax.toFixed(1)}m` +
        ` · 字段范围 ${result.min.toFixed(1)}~${result.max.toFixed(1)} · ${cost}ms`
    );
  } catch (e) {
    setAttrStatus(String(e?.message ?? e));
    console.error(e);
  }
});

$('btnAttrElevReset').addEventListener('click', () => {
  layer.clearThematicElevation();
  setAttrStatus('已复位抬高');
});

/* ---------------------------------------------------------------- 属性卡展示 */

function renderFeature(f) {
  currentFeature = f;
  const el = $('feature');
  if (!f) {
    el.classList.remove('on');
    return;
  }
  const coord = f.centerLngLat ? `${f.centerLngLat[0].toFixed(6)}, ${f.centerLngLat[1].toFixed(6)}` : '—';
  const size = f.size ? `${num(f.size[0])} × ${num(f.size[1])} m` : '—';
  const custom = f.smid != null ? layer.getFeatureStyle(f.smid) : null;

  let customHtml = '';
  if (f.smid != null) {
    const isPinned = !!custom;
    customHtml = `
      <div class="feat-custom">
        <div class="feat-custom-hd">
          <span>单体独立定制</span>
          <span style="font-size: 10.5px; color: ${isPinned ? '#34d399' : '#64748b'};">${isPinned ? '● 已固定' : '默认样式'}</span>
        </div>
        <div class="feat-row">
          <span style="font-size: 11px; color: #94a3b8;">颜色</span>
          <input type="color" id="featColor" value="${custom?.color ?? '#ef4444'}" style="width: 26px; height: 22px; border: 1px solid rgba(255,255,255,0.14); border-radius: 4px; padding: 0; cursor: pointer; background: transparent;" />
          <label class="rng" style="margin: 0; flex: 1;">
            <span style="color: #94a3b8;">拔高</span>
            <input type="range" id="featElevation" min="0" max="40" step="1" value="${custom?.elevation ?? 0}" style="flex: 1;" />
            <b id="featElevationVal" style="width: 26px; text-align: right; color: #f8fafc; font-family: ui-monospace, monospace;">${custom?.elevation ?? 0}m</b>
          </label>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 5px; margin-top: 4px;">
          <button id="btnPinFeature" class="btn btn-primary" style="padding: 4px 6px; font-size: 11px;">固定样式</button>
          <button id="btnResetFeature" class="btn" style="padding: 4px 6px; font-size: 11px;">重置</button>
          <button id="btnHideFeature" class="btn btn-danger" style="padding: 4px 6px; font-size: 11px;">隐藏</button>
        </div>
      </div>
    `;
  }

  el.innerHTML = `
    <div class="hd">
      <b>SMID ${f.smid ?? '—'}</b>
      <span class="close" id="closeFeature">×</span>
    </div>
    <div class="kv"><span>数据集</span><span>${f.datasetName}</span></div>
    <div class="kv"><span>高度</span><span>${num(f.height)} m</span></div>
    <div class="kv"><span>楼层（估算）</span><span>${f.floors ?? '—'} 层</span></div>
    <div class="kv"><span>基底高程</span><span>${num(f.baseElevation)} m</span></div>
    <div class="kv"><span>外接盒</span><span>${size}</span></div>
    <div class="kv"><span>底面积（外接盒）</span><span>${fmt(f.bboxArea ?? 0)} ㎡</span></div>
    <div class="kv"><span>三角面 / 顶点</span><span>${fmt(f.triangles ?? 0)} / ${fmt(f.vertices ?? 0)}</span></div>
    <div class="kv"><span>中心坐标</span><span>${coord}</span></div>
    ${customHtml}
    <div id="featAttrs"></div>
    <div class="note">SMID 取自 S3M 单体化信息；独立定制后点击其他建筑仍持久保留。</div>`;

  el.classList.add('on');

  // 配了业务数据服务才有：按 SmID 把业务字段补进属性卡
  if (f.smid != null && layer.attributeQuery) {
    const attrsHost = $('featAttrs');
    attrsHost.innerHTML = '<div class="kv"><span>业务属性</span><span>查询中…</span></div>';
    layer.attributeQuery
      .queryBySmids([f.smid])
      .then((rows) => {
        if (currentFeature?.smid !== f.smid) return;
        const row = rows.get(f.smid);
        if (!row) {
          attrsHost.innerHTML = '<div class="note">数据服务里查不到这个 SmID</div>';
          return;
        }
        attrsHost.innerHTML = Object.entries(row)
          .filter(([key]) => !key.startsWith('SmGeo') && key !== 'SmIndexKey' && key !== 'SmUserID')
          .map(([key, value]) => {
            const text = String(value ?? '');
            const shown = text.length > 34 ? `${text.slice(0, 34)}…` : text || '—';
            return `<div class="kv"><span>${key}</span><span title="${text}">${shown}</span></div>`;
          })
          .join('');
      })
      .catch((e) => {
        if (currentFeature?.smid !== f.smid) return;
        attrsHost.innerHTML = `<div class="note">业务属性查询失败：${String(e?.message ?? e)}</div>`;
      });
  }
  $('closeFeature').addEventListener('click', () => {
    layer.select(null);
    el.classList.remove('on');
  });

  if (f.smid != null) {
    $('featElevation').addEventListener('input', (e) => {
      const val = Number(e.target.value);
      $('featElevationVal').textContent = `${val}m`;
      if (layer.getFeatureStyle(f.smid)) {
        layer.setFeatureStyle(f.smid, {
          color: $('featColor').value,
          elevation: val,
        });
      }
    });
    $('featColor').addEventListener('input', (e) => {
      if (layer.getFeatureStyle(f.smid)) {
        layer.setFeatureStyle(f.smid, {
          color: e.target.value,
          elevation: Number($('featElevation').value),
        });
      }
    });
    $('btnPinFeature').addEventListener('click', () => {
      layer.setFeatureStyle(f.smid, {
        color: $('featColor').value,
        elevation: Number($('featElevation').value),
      });
      updateFilterStatus();
      renderFeature(f);
    });
    $('btnResetFeature').addEventListener('click', () => {
      layer.removeFeatureStyle(f.smid);
      updateFilterStatus();
      renderFeature(f);
    });
    $('btnHideFeature').addEventListener('click', () => {
      hiddenSmids.add(f.smid);
      layer.select(null);
      applyFilters();
    });
  }
}

const postEmbed = (payload) => {
  if (embedMode && window.parent && window.parent !== window) {
    window.parent.postMessage(payload, '*');
  }
};

let embedOrbitRaf = 0;
let embedLastPick = null;
const stopEmbedOrbit = () => {
  if (embedOrbitRaf) {
    cancelAnimationFrame(embedOrbitRaf);
    embedOrbitRaf = 0;
  }
};
if (embedMode) {
  map.on('mousedown', stopEmbedOrbit);
  map.on('touchstart', stopEmbedOrbit);
  map.on('wheel', stopEmbedOrbit);
}

const resolveSampleSmid = () => {
  if (embedLastPick?.smid != null) return embedLastPick.smid;
  const canvas = map.getCanvas();
  const w = canvas.clientWidth || 400;
  const h = canvas.clientHeight || 300;
  for (const [rx, ry] of [[0.5, 0.52], [0.5, 0.42], [0.46, 0.55], [0.55, 0.48], [0.5, 0.62]]) {
    const hit = layer.pick(w * rx, h * ry);
    if (hit?.smid != null) {
      embedLastPick = hit;
      postEmbed({
        type: 's3m:pick',
        hit: { smid: hit.smid, height: hit.height ?? null, floors: hit.floors ?? null, triangles: hit.triangles ?? null },
      });
      return hit.smid;
    }
  }
  return null;
};

layer.onPick = (f) => {
  embedLastPick = f ?? null;
  renderFeature(f);
  postEmbed({
    type: 's3m:pick',
    hit: f
      ? {
          smid: f.smid ?? null,
          height: f.height ?? null,
          floors: f.floors ?? null,
          triangles: f.triangles ?? null,
          datasetId: f.datasetId ?? '',
        }
      : null,
  });
};

const onEmbedMessage = (ev) => {
  const msg = ev.data;
  if (!msg || msg.type !== 's3m:cmd') return;
  try {
    if (msg.cmd === 'setStyle' && msg.patch) {
      layer.setStyle(msg.patch, msg.transition);
    } else if (msg.cmd === 'setMode' && typeof msg.mode === 'number') {
      void layer.setMode(msg.mode, msg.opts);
    } else if (msg.cmd === 'setEdges') {
      layer.setEdges(msg.edges, msg.transition);
    } else if (msg.cmd === 'setProjection') {
      layer.setProjection(msg.projection, msg.transition);
    } else if (msg.cmd === 'setLight' && msg.light) {
      layer.setLight(msg.light);
    } else if (msg.cmd === 'setPickCacheSize' && typeof msg.size === 'number') {
      layer.setPickCacheSize(msg.size);
    } else if (msg.cmd === 'setNearPlaneScale' && typeof msg.scale === 'number') {
      layer.setNearPlaneScale(msg.scale);
    } else if (msg.cmd === 'setDepthMode' && typeof msg.mode === 'string') {
      layer.setDepthMode(msg.mode);
    } else if (msg.cmd === 'setClip') {
      if (typeof msg.height === 'number' && Number.isFinite(msg.height)) {
        layer.setClipping({ type: 'plane', point: [0, 0, msg.height], normal: [0, 0, -1] });
      } else {
        layer.setClipping(null);
      }
    } else if (msg.cmd === 'setPost') {
      const mode = msg.mode ?? 'off';
      if (mode === 'off') {
        layer.setPresenter(null);
        postEffect?.dispose();
        postEffect = null;
        postMode = null;
      } else {
        const radius = msg.radius ?? (mode === 'blur' ? 5 : 8);
        const strength = msg.strength ?? 1.5;
        const threshold = msg.threshold ?? 0.55;
        if (!postEffect || postMode !== mode) {
          layer.setPresenter(null);
          postEffect?.dispose();
          postEffect = createPostPresenter(layer, { mode, radius, strength, threshold });
          layer.setPresenter(postEffect.presenter);
          postMode = mode;
        } else {
          postEffect.setRadius(radius);
          postEffect.setStrength(strength);
          postEffect.setThreshold(threshold);
        }
      }
    } else if (msg.cmd === 'setOverlay') {
      if (typeof msg.cover === 'boolean') {
        modelCover?.handle.remove();
        modelCover = null;
        if (msg.cover) {
          modelCover = addModelCover(layer, {
            center: [116.4580, 39.9133, 0],
            size: [340, 340],
            height: 270,
            opacity: 0.22,
          });
        }
      }
      if (typeof msg.glow === 'boolean') {
        glowCube?.handle.remove();
        glowCube = null;
        if (msg.glow) {
          glowCube = addGlowCube(layer, {
            center: [116.4580, 39.9133, 0],
            size: [360, 360],
            height: 290,
            color: '#2563eb',
            glow: 0.85,
            haloWidth: 16,
            speed: 0.12,
            chroma: 0.55,
            pool: true,
            shell: true,
          });
        }
      }
    } else if (msg.cmd === 'setOrbit') {
      stopEmbedOrbit();
      if (msg.enabled) {
        let lastTs = performance.now();
        const step = (ts) => {
          const dt = Math.min(0.05, (ts - lastTs) / 1000);
          lastTs = ts;
          map.setBearing(map.getBearing() + dt * 16);
          embedOrbitRaf = requestAnimationFrame(step);
        };
        embedOrbitRaf = requestAnimationFrame(step);
      }
    } else if (msg.cmd === 'animateSampleFeature') {
      const smid = msg.smid ?? resolveSampleSmid();
      if (smid != null) {
        if (msg.elevated) {
          layer.animateFeature(
            smid,
            { elevation: 32, color: '#2563eb' },
            { spring: { stiffness: 180, damping: 16 } },
          );
        } else {
          layer.animateFeature(smid, { elevation: 0 }, { duration: 420, easing: 'easeOutCubic' });
          setTimeout(() => layer.removeFeatureStyle(smid), 440);
        }
      }
    } else if (msg.cmd === 'styleFeature') {
      if (msg.reset) {
        layer.clearFeatureStyles();
      } else {
        const smid = msg.smid ?? resolveSampleSmid();
        if (smid != null) layer.setFeatureStyle(smid, msg.style ?? {});
      }
    } else if (msg.cmd === 'flyCloseUp') {
      stopEmbedOrbit();
      const cbdCam = PRESETS[0].camera;
      if (msg.close) {
        map.easeTo({
          center: [116.4581, 39.9136],
          zoom: 17.5,
          pitch: 72,
          bearing: -26,
          padding: { top: 40, bottom: 0, left: 0, right: 0 },
          duration: 600,
        });
      } else if (cbdCam) {
        map.easeTo({
          center: cbdCam.center,
          zoom: cbdCam.zoom,
          pitch: cbdCam.pitch,
          bearing: cbdCam.bearing,
          ...(cbdCam.padding ? { padding: cbdCam.padding } : {}),
          duration: 500,
        });
      }
    } else if (msg.cmd === 'setTheme' && (msg.theme === 'dark' || msg.theme === 'light')) {
      currentTheme = msg.theme;
      if (transparentMode) {
        document.documentElement.style.colorScheme = msg.theme;
        document.documentElement.style.background = 'transparent';
        document.body.style.background = 'transparent';
        if (initialModeParam === 'white') {
          layer.setStyle(
            msg.theme === 'dark'
              ? {
                  mode: STYLE.WHITE,
                  colorA: '#d6e2f7',
                  colorB: '#6f8ec2',
                  colorC: '#7dd3fc',
                  edgeColor: '#7ec8ff',
                  edgeWidth: 1.35,
                  edgeOpacity: 0.78,
                  edgeThreshold: 28,
                }
              : {
                  mode: STYLE.WHITE,
                  colorA: '#f6f8fd',
                  colorB: '#c9d7ee',
                  colorC: '#60a5fa',
                  edgeColor: '#133168',
                  edgeWidth: 1.35,
                  edgeOpacity: 0.72,
                  edgeThreshold: 28,
                },
          );
          layer.setLight(
            msg.theme === 'dark'
              ? { mode: 'fixed', mainIntensity: 1.55, ambientIntensity: 0.95, mainColor: '#e0eeff', ambientColor: '#5a78b0', altitude: 48, azimuth: 138 }
              : { mode: 'fixed', mainIntensity: 1.45, ambientIntensity: 0.92, mainColor: '#ffffff', ambientColor: '#a6bee0', altitude: 48, azimuth: 138 },
          );
        }
        return;
      }
      const col = embedBgColor(msg.theme);
      if (map.getLayer('bg')) map.setPaintProperty('bg', 'background-color', col);
      setOpenMapTilesTheme(map, mountedVectorBasemap, msg.theme);
      document.documentElement.style.background = col;
      document.body.style.background = col;
    } else if (msg.cmd === 'setPreset' && typeof msg.id === 'string') {
      stopEmbedOrbit();
      const target = PRESETS.find((p) => p.id === msg.id);
      if (target) loadSource(target.url);
    } else if (msg.cmd === 'resetCamera') {
      stopEmbedOrbit();
      const cbdCam = PRESETS[0].camera;
      if (cbdCam) {
        map.easeTo({
          center: cbdCam.center,
          zoom: cbdCam.zoom,
          pitch: cbdCam.pitch,
          bearing: cbdCam.bearing,
          ...(cbdCam.padding ? { padding: cbdCam.padding } : {}),
          duration: 480,
        });
      } else {
        const b = layer.getBounds();
        if (b) map.fitBounds(b, { padding: 24, pitch: 62, bearing: -32, duration: 480, maxZoom: 17.2 });
      }
    }
  } catch {
    /* 嵌入式演示指令异常不污染宿主 */
  }
};
if (embedMode) window.addEventListener('message', onEmbedMessage);

/* ---------------------------------------------------------------- 地图加载入口 */

/**
 * 为什么是 `style.load` 而不是 `load`。
 *
 * `load` 的语义是「样式 + 首屏资源全部到位、首帧也画完了」，其中「首屏资源」包含
 * 底图的每一张栅格瓦片。挂在 `load` 上意味着：底图没下完之前 `addLayer` 根本不会执行，
 * S3M 连 `.scp` 都不会请求。实测（本地回环、网络极好）白等 0.7s；国内直连 OSM 时
 * 这段没有上限，底图拉不到模型就一直不出现。
 *
 * `style.load` 只等样式解析完（本 demo 的样式是内联对象，几乎立刻触发），
 * 于是 S3M 的配置/瓦片请求可以和底图瓦片并行跑。底图仍是异步补上来的，
 * 视觉上就是「模型先出来、底图随后铺满」。
 */
map.once('style.load', async () => {
  // ?nos3m=1：只留 MapLibre 底图，用来隔离「正交接管」与「S3M 层」各自的问题
  const nos3m = new URLSearchParams(window.location.search).get('nos3m') === '1';
  if (!nos3m) map.addLayer(layer);
  initSourceControls();
  initBasemapControls();
  if (BASEMAP.vectorStyleUrl) void mountVectorBasemap(BASEMAP);
  // 参数写错时不静默：状态栏每秒都被 onStats 覆盖，这条提示放到底部 hint 上才留得住
  if (BASEMAP.notice) {
    console.warn('[basemap]', BASEMAP.notice);
    if ($('hint')) $('hint').textContent = BASEMAP.notice;
  }

  // ?ortho=local 只把模型换正交；?ortho=global 接管整个 MapLibre（=1 等同 local）
  const orthoParam = new URLSearchParams(window.location.search).get('ortho');
  if (orthoParam) applyOrthoMode(orthoParam === 'global' ? 'global' : 'local');

  // ?edges=gpu|line|offset|hull|line+hull 直接打开某种棱线画法（调试 / 分享用）
  applyEdgesOption(new URLSearchParams(window.location.search).get('edges'));

  // ?lighting=supermap 切官方观感光照预设（与面板「光照预设」等价，方便分享链接复现）
  const lightingParam = new URLSearchParams(window.location.search).get('lighting');
  if (lightingParam) {
    layer.setLightingPreset(lightingParam);
    if ($('optLightPreset')) $('optLightPreset').value = lightingParam;
    syncLightSliders();
  }

  // ?mvt=<TileJSON|模板> 指定矢量源
  const mvtParam = new URLSearchParams(window.location.search).get('mvt');
  if (mvtParam && $('optVectorUrl')) $('optVectorUrl').value = mvtParam;

  // ?vector=1 直接叠加矢量底图（MVT）+ 3D 建筑
  if (new URLSearchParams(window.location.search).get('vector') === '1') {
    if ($('optVector')) $('optVector').checked = true;
    setVectorBasemap(true);
  }

  // ?poffset=1 启用深度偏移（-1,-2），?poffset=-1 推远（1,2）——共面摩尔纹调试用
  if ($('optPolygonOffset')) {
    const sel = $('optPolygonOffset');
    if (layerPolygonOffset) sel.value = layerPolygonOffset.factor < 0 ? 'near' : 'far';
    sel.addEventListener('change', (e) => {
      // polygonOffset 是构建期材质属性，切了要重载瓦片；写进 URL 刷新生效
      const v = e.target.value;
      const u = new URL(window.location.href);
      if (v === 'off') u.searchParams.delete('poffset');
      else u.searchParams.set('poffset', v === 'near' ? '1' : '-1');
      window.location.href = u.toString();
    });
  }

  // 从 URL query ?url= 获取，若无则使用默认的 CCTV CBD 模型
  const initialUrl = getQueryUrl() || DEFAULT_URL;
  if (!nos3m) await loadSource(initialUrl);
});

/* ---------------------------------------------------------------- 等待空闲截图 */

let captureController = null;

/**
 * 在下一帧渲染完成时同步导出 PNG，无需全局常开 preserveDrawingBuffer（避免每帧额外显存拷贝）。
 */
function captureCanvasNextFrame() {
  return new Promise((resolve, reject) => {
    map.once('render', () => {
      try {
        resolve(map.getCanvas().toDataURL('image/png'));
      } catch (e) {
        reject(e);
      }
    });
    map.triggerRepaint();
  });
}

async function captureScreenshot(opts = {}) {
  const btn = $('btnCapture');
  const statusEl = $('captureStatus');
  const previewWrap = $('capturePreviewWrap');
  const previewImg = $('capturePreview');

  // 正在等时再次点击 = 主动取消（演示 AbortSignal）
  if (captureController) {
    captureController.abort();
    return { status: 'aborted' };
  }

  const onInteract = opts.onInteract ?? $('optCaptureInteract')?.value ?? 'reset';
  const ac = new AbortController();
  captureController = ac;

  if (btn) {
    btn.textContent = '等待瓦片加载…（点击取消）';
    btn.classList.remove('btn-primary');
    btn.classList.add('btn-danger');
  }
  if (statusEl) {
    statusEl.textContent =
      onInteract === 'abort'
        ? '等待瓦片就绪中…（此时拖拽将立刻中止）'
        : '等待瓦片就绪中…（此时拖拽会重置等待，松手后继续）';
  }

  try {
    const res = await layer.waitForIdle({
      settleMs: opts.settleMs ?? 300,
      timeout: opts.timeout ?? 15000,
      onInteract,
      signal: ac.signal,
    });
    const ms = Math.round(res.elapsedMs);

    if (res.status !== 'idle') {
      const reasonMap = {
        interrupted: `已中止：等待期间用户拖拽了地图（${ms}ms）`,
        aborted: `已手动取消（${ms}ms）`,
        timeout: `等待超时（${ms}ms），未截屏`,
        disposed: '图层已卸载',
      };
      if (statusEl) statusEl.textContent = reasonMap[res.status] ?? `未截屏（${res.status}）`;
      return res;
    }

    const dataUrl = await captureCanvasNextFrame();
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `s3m-capture-${ts}.png`;

    if (previewImg && previewWrap) {
      previewImg.src = dataUrl;
      previewWrap.href = dataUrl;
      previewWrap.download = filename;
      previewWrap.style.display = 'block';
    }
    // 自动触发一次下载
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    a.click();

    if (statusEl) {
      statusEl.textContent = `已截图（${ms}ms${res.interacted ? ' · 期间有拖拽，已等新视口载完' : ''}）`;
    }
    return { ...res, dataUrl };
  } catch (err) {
    if (statusEl) statusEl.textContent = `截图失败：${err?.message ?? err}`;
    return { status: 'error', error: err };
  } finally {
    if (captureController === ac) captureController = null;
    if (btn) {
      btn.textContent = '等待瓦片就绪并截图';
      btn.classList.remove('btn-danger');
      btn.classList.add('btn-primary');
    }
  }
}

$('btnCapture')?.addEventListener('click', () => {
  void captureScreenshot();
});

/* ---------------------------------------------------------------- 状态轮询 */

const statsTimer = setInterval(() => {
  $('stFps').textContent = layer.fps || '—';
  // GPU 侧观测（renderer.info）：切换平面/平滑着色时「着色程序」不涨 = 零重编译
  const s = layer.stats;
  if (s) {
    $('stDraws').textContent = s.drawCalls;
    $('stPrograms').textContent = s.programs;
    $('stTex').textContent = s.textures;
    $('stGeo').textContent = s.geometries;
    postEmbed({
      type: 's3m:stats',
      stats: {
        tiles: s.tiles,
        triangles: s.triangles,
        drawCalls: s.drawCalls,
        fps: layer.fps || 0,
      },
    });
  }
  if (currentDatasets.length > 0) updateLegend();
}, 600);

window.__s3m = { map, layer, Path, MOTION_PRESETS, renderFeature, loadSource, captureScreenshot };
if (embedMode) postEmbed({ type: 's3m:ready' });

return () => {
  if (embedMode) window.removeEventListener('message', onEmbedMessage);
  captureController?.abort();
  clearInterval(statsTimer);
  // 先摘掉自己的覆盖物，触发 onRemove 释放几何与材质；map.remove() 之后底座就没了
  glowCube?.handle.remove();
  try {
    map.remove();
  } catch {
    /* 已经移除过 */
  }
};

}
