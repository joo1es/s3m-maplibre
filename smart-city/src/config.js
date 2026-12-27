/**
 * 北京 CBD 城市数字孪生工作台 · 静态配置
 *
 * 设计原则：
 * - 不自动乱飞乱转：默认停在构图平衡的「全景鸟瞰」机位，由用户主动切换机位、
 *   开关图层、切换着色与限高剖切，或按需开启克制的「自动巡游」。
 * - 机位之间缩放跨度与方位角变化克制，尽量少触发大面积 LOD 重载，保证流畅度。
 */

export const SERVICE = 'https://www.supermapol.com/realspace/services/3D-CBD-2/rest/realspace/datas';

/**
 * 7 个城市要素数据集：按视觉重要度分配 LOD 细化门槛与缓存预算。
 * 建筑保持高精度，铺底/植被/水系适度放宽 lodRangeScale 并收紧 maxGroupCache，兼顾清晰度与低内存。
 */
export const DATASETS = [
  { id: 'Building@CBD', label: '建筑', accent: '#38bdf8', lodRangeScale: 1.15, tiles: 260, groupCache: 16, loadPriority: 100 },
  { id: 'Ground@CBD', label: '地面', accent: '#94a3b8', lodRangeScale: 1.6, tiles: 140, groupCache: 8, loadPriority: 40 },
  { id: 'Ground2@CBD', label: '铺装', accent: '#34d399', lodRangeScale: 2.3, tiles: 80, groupCache: 8, loadPriority: 25 },
  { id: 'Bridge@CBD', label: '桥梁', accent: '#f472b6', lodRangeScale: 1.9, tiles: 56, groupCache: 6, loadPriority: 35 },
  { id: 'Lake@CBD', label: '水系', accent: '#60a5fa', lodRangeScale: 2.5, tiles: 40, groupCache: 4, loadPriority: 20 },
  { id: 'Tree@CBD', label: '植被', accent: '#4ade80', lodRangeScale: 2.2, tiles: 96, groupCache: 8, loadPriority: 10 },
  { id: 'Xiaopin@CBD', label: '城市小品', accent: '#fbbf24', lodRangeScale: 1.9, tiles: 96, groupCache: 8, loadPriority: 5 },
];

export const configUrlOf = (name) => `${SERVICE}/${name}/config`;

export const CITY = {
  center: [116.4581104772965, 39.912298501230481],
  bounds: [
    [116.4444634480989, 39.902884646464152],
    [116.4717575064941, 39.921712355996803],
  ],
  maxHeight: 420,
};

export const THEME = {
  cyan: '#38bdf8',
  cyanSoft: '#7dd3fc',
  gold: '#fbbf24',
  magenta: '#f472b6',
  green: '#34d399',
};

/**
 * 四个精选建筑机位：
 * 默认首屏即「城市天际」—— 南侧低空仰视国贸中国尊 + 央视大楼天际线，天空自然占画幅上部；
 * 方位角与缩放跨度刻意收窄，避免剧烈甩镜头导致晕眩与 LOD 抖动。
 */
export const VIEWPOINTS = [
  {
    id: 'skyline',
    label: '城市天际',
    subtitle: '南侧低空仰视 · 中国尊与央视大楼天际线',
    camera: { center: [116.4612, 39.9088], zoom: 15.85, pitch: 81, bearing: -18 },
  },
  {
    id: 'overview',
    label: '全景鸟瞰',
    subtitle: 'CBD 全域空间格局 · 7 类城市要素',
    camera: { center: [116.4582, 39.9128], zoom: 15.65, pitch: 63, bearing: -20 },
  },
  {
    id: 'waterfront',
    label: '水岸廊桥',
    subtitle: '水系噪声波纹与立交桥结构',
    camera: { center: [116.4558, 39.9118], zoom: 16.05, pitch: 68, bearing: 10 },
  },
  {
    id: 'street',
    label: '低空街区',
    subtitle: '近景仰视 · 点击任意建筑读取单体属性',
    camera: { center: [116.4596, 39.9146], zoom: 16.65, pitch: 79, bearing: 20 },
  },
];

/** 首屏落位前轻微拉近的起势机位（与默认天际线仅差 0.3 级缩放，不触发 LOD 震荡） */
export const CAMERA_ENTRY = {
  center: [116.4612, 39.9088],
  zoom: 15.55,
  pitch: 78,
  bearing: -14,
};

/** 三套真实光照、底图与天空氛围预设 */
export const ATMOSPHERES = [
  {
    id: 'day',
    label: '晴日',
    bg: '#dce4ec',
    basemap: 'light',
    sky: {
      'sky-color': '#4b86c8',
      'sky-horizon-blend': 0.58,
      'horizon-color': '#d8e7f5',
      'horizon-fog-blend': 0.72,
      'fog-color': '#dfe8f0',
      'fog-ground-blend': 0.65,
    },
    light: {
      mode: 'fixed',
      mainIntensity: 1.48,
      ambientIntensity: 0.90,
      mainColor: '#fff6e8',
      ambientColor: '#a8c4e0',
      altitude: 50,
      azimuth: 132,
    },
    envIntensity: 0.9,
    skyStops: [
      [0.0, '#4f8bd4'],
      [0.42, '#a7ccf0'],
      [0.52, '#f5ecd9'],
      [0.64, '#88a4c2'],
      [1.0, '#22364d'],
    ],
  },
  {
    id: 'dusk',
    label: '暮光',
    bg: '#242736',
    basemap: 'dark',
    sky: {
      'sky-color': '#23365e',
      'sky-horizon-blend': 0.65,
      'horizon-color': '#e28d62',
      'horizon-fog-blend': 0.75,
      'fog-color': '#524b63',
      'fog-ground-blend': 0.65,
    },
    light: {
      mode: 'fixed',
      mainIntensity: 1.48,
      ambientIntensity: 0.74,
      mainColor: '#ffc896',
      ambientColor: '#7b8db8',
      altitude: 22,
      azimuth: 248,
    },
    envIntensity: 0.8,
    skyStops: [
      [0.0, '#1e3058'],
      [0.36, '#5c5980'],
      [0.5, '#e89d6b'],
      [0.62, '#4a415c'],
      [1.0, '#131724'],
    ],
  },
  {
    id: 'night',
    label: '蓝调',
    bg: '#111b2a',
    basemap: 'dark',
    sky: {
      'sky-color': '#10294a',
      'sky-horizon-blend': 0.68,
      'horizon-color': '#2e5c8a',
      'horizon-fog-blend': 0.72,
      'fog-color': '#17304d',
      'fog-ground-blend': 0.65,
    },
    light: {
      mode: 'fixed',
      mainIntensity: 1.25,
      ambientIntensity: 0.82,
      mainColor: '#d9ecff',
      ambientColor: '#6f94bd',
      altitude: 44,
      azimuth: 128,
    },
    envIntensity: 0.78,
    skyStops: [
      [0.0, '#2c5482'],
      [0.4, '#5a87b3'],
      [0.5, '#a8c4db'],
      [0.62, '#3d5875'],
      [1.0, '#0d1b2c'],
    ],
  },
];

/** 着色模式（全部走内核 uniform 热切换，零重载；默认顶侧分色） */
export const SHADING_MODES = [
  { id: 'custom', label: '顶侧分色' },
  { id: 'texture', label: '真实贴图' },
  { id: 'height', label: '高度渐变' },
  { id: 'dynamic', label: '动态扫描' },
  { id: 'white', label: '建筑白模' },
];

/** 覆盖物与后处理开关 */
export const OVERLAY_TOGGLES = [
  { id: 'edges', label: 'GPU 棱线' },
  { id: 'flows', label: '数据飞线' },
  { id: 'beacons', label: '重点光柱' },
  { id: 'cube', label: '区域光框' },
  { id: 'bloom', label: '亮部辉光' },
  { id: 'fog', label: '低空雾带' },
];

/**
 * 轻量首屏预热：只预热默认的「全景鸟瞰」机位，不再一次扫 5 个机位把 5 套视锥塞满内存。
 * 进场时间直接减半，其余机位在用户点击切换时按需增量细化。
 */
export const WARMUP = {
  readyTiles: 65,
  quietMs: 320,
  pollMs: 100,
  busyThreshold: 4,
  growthTolerance: 1,
  minWarmMs: 500,
  minViewMs: 300,
  totalBudgetMs: 3800,
  viewTimeoutMs: 3200,
  startPct: 64,
  endPct: 100,
  views: [{ id: 'skyline', label: '城市天际' }],
};

/** 兼容 warmup.js 的机位查询表 */
export const CAMERA = Object.fromEntries(VIEWPOINTS.map((v) => [v.id, v.camera]));
