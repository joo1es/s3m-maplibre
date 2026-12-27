/**
 * CITY STUDIO · 北京 CBD 城市数字孪生工作台
 *
 * 相比旧版「纯被动自动演出」的升级：
 * 1. 默认静止落位在「全景鸟瞰」，不乱飞乱转，帧率稳、LOD 不震荡；
 * 2. 所有引擎核心能力都变成可实时操控的工具：4 机位、3 套光照氛围、5 种着色模式、
 *    实时限高剖切滑块、6 类覆盖物/后处理开关、7 个数据集独立显隐、GPU 单体拾取；
 * 3. 左下角实时遥测直接展示 GPU 显存（geometry + texture）与 JS 堆占用；
 * 4. 释放程序化天空 CanvasTexture 避免显存泄漏，并为铺底数据集配更紧凑的 maxGroupCache。
 */
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import * as THREE from 'three';
import { S3MLayer, STYLE, perfSnapshot, resetPerf } from 's3m-maplibre';
import '../style.css';

import { DATASETS, configUrlOf, CAMERA_ENTRY, ATMOSPHERES, THEME } from './config.js';
import { Hud } from './hud.js';
import { Effects } from './effects.js';
import { Show } from './show.js';
import { WaterSurface } from './water.js';
import { CityFog } from './fog.js';
import { warmupCity } from './warmup.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

window.__s3mPerf = () => perfSnapshot();
window.__s3mPerfReset = () => resetPerf();

/**
 * 程序化等距柱状天空（256×128，PMREM 预滤波后与 1024×512 观感无差，显存占用仅 1/16）。
 * 调用方在 setEnvironment 完成后必须 dispose 源纹理（LightRig 不接管传入 Texture 的生命周期）。
 */
function makeSkyTexture(stops) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 128);
  for (const [offset, color] of stops) grad.addColorStop(offset, color);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 128);

  const sun = ctx.createRadialGradient(172, 44, 0, 172, 44, 42);
  sun.addColorStop(0.0, 'rgba(255,252,240,0.95)');
  sun.addColorStop(0.32, 'rgba(255,243,214,0.52)');
  sun.addColorStop(1.0, 'rgba(255,243,214,0)');
  ctx.fillStyle = sun;
  ctx.fillRect(0, 0, 256, 128);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.mapping = THREE.EquirectangularReflectionMapping;
  return tex;
}

/* ------------------------------------------------------------------ 状态 */

let hud;
let show;
let effects;
let water;
let fog;
let map;
let layer;

const qs = new URLSearchParams(location.search);
const warmEnabled = qs.get('warm') !== '0';
const warmBudgetMs = Number(qs.get('warmMs')) || undefined;
const warmReady = Number(qs.get('ready')) || undefined;

let stats = { tiles: 0, meshes: 0, triangles: 0, loading: 0, failed: 0 };
let loadedCount = 0;
let warmSkipped = false;
let warmReport = null;
let currentAtm = ATMOSPHERES[0];

const STYLE_TWEEN = { duration: 420, easing: 'easeInOutCubic' };

async function applyAtmosphere(id) {
  const atm = ATMOSPHERES.find((a) => a.id === id) ?? ATMOSPHERES[0];
  currentAtm = atm;
  hud.setAtmosphere(atm.id);
  const appEl = document.getElementById('app');
  if (appEl) appEl.dataset.theme = atm.basemap === 'light' ? 'light' : 'dark';

  if (map.isStyleLoaded()) {
    map.setPaintProperty('bg', 'background-color', atm.bg);
    if (map.getLayer('basemap-light')) {
      map.setLayoutProperty('basemap-light', 'visibility', atm.basemap === 'light' ? 'visible' : 'none');
    }
    if (map.getLayer('basemap-dark')) {
      map.setLayoutProperty('basemap-dark', 'visibility', atm.basemap === 'dark' ? 'visible' : 'none');
    }
    map.setSky(atm.sky);
  }
  layer.setLight(atm.light);

  const skyTex = makeSkyTexture(atm.skyStops);
  try {
    await layer.setEnvironment(skyTex, atm.envIntensity);
  } catch (e) {
    console.warn('[city] 环境贴图设置失败', e);
  } finally {
    skyTex.dispose();
  }
}

function applyShadingMode(id) {
  hud.setShadingMode(id);
  switch (id) {
    case 'texture':
      layer.setStyle({ mode: STYLE.TEXTURE, texMix: 0, ambientGain: 0.06 }, STYLE_TWEEN);
      break;
    case 'height':
      layer.setStyle({
        mode: STYLE.HEIGHT,
        colorA: '#38bdf8',
        colorB: '#fbbf24',
        colorC: '#e0f2fe',
        texMix: 0.62,
        ambientGain: 0.05,
      }, STYLE_TWEEN);
      break;
    case 'dynamic':
      layer.setStyle({
        mode: STYLE.DYNAMIC,
        colorA: '#1d4ed8',
        colorB: '#38bdf8',
        colorC: '#fbbf24',
        texMix: 0.5,
        ambientGain: 0.06,
      }, STYLE_TWEEN);
      break;
    case 'custom':
      layer.setStyle({
        mode: STYLE.CUSTOM,
        colorA: '#f2f7fd',
        colorB: '#7ea7cf',
        colorC: '#dce8f5',
        texMix: 0.44,
        ambientGain: 0.14,
      }, STYLE_TWEEN);
      break;
    case 'white':
      layer.setStyle({ mode: STYLE.WHITE, texMix: 0, ambientGain: 0.08 }, STYLE_TWEEN);
      break;
  }
}

function applyOverlayToggle(id, on) {
  switch (id) {
    case 'edges':
      layer.setEdges(on ? 'gpu' : false, { duration: 350 });
      layer.setStyle({ edgeColor: THEME.cyanSoft, edgeWidth: 1.25, edgeOpacity: on ? 0.42 : 0 });
      break;
    case 'flows':
      if (on) effects.addFlows();
      else effects.removeFlows();
      break;
    case 'beacons':
      if (on) effects.addBeacons();
      else effects.removeBeacons();
      break;
    case 'cube':
      if (on) effects.addCube();
      else effects.removeCube();
      break;
    case 'bloom':
      if (on) effects.enableBloom();
      else effects.disableBloom();
      break;
    case 'fog':
      if (on) fog.start();
      else fog.dispose();
      break;
  }
}

function readMemoryMB() {
  let vramBytes = 0;
  const ds = layer.viewer?.datasets ?? layer.datasets;
  if (ds) {
    for (const entry of ds.values()) {
      vramBytes += entry.tileset?.residentMemory?.() ?? 0;
    }
  }
  const heap = performance.memory?.usedJSHeapSize;
  return {
    vramMB: vramBytes > 0 ? vramBytes / 1048576 : 0,
    heapMB: typeof heap === 'number' ? heap / 1048576 : null,
  };
}

async function settleFirstPaint(maxMs = 1600) {
  const t0 = performance.now();
  let calm = 0;
  while (performance.now() - t0 < maxMs) {
    const f0 = performance.now();
    map.triggerRepaint();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    calm = performance.now() - f0 < 40 ? calm + 1 : 0;
    if (calm >= 2) break;
  }
}

window.addEventListener('keydown', (e) => { if (e.key === 'Escape') warmSkipped = true; });
document.getElementById('loading')?.addEventListener('click', () => { warmSkipped = true; }, { once: true });

/* ------------------------------------------------------------------ 地图 */

const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';

map = new maplibregl.Map({
  container: 'map',
  style: {
    version: 8,
    sources: {
      'esri-light': {
        type: 'raster',
        tiles: [`${ESRI}/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`],
        tileSize: 256,
        maxzoom: 16,
      },
      'esri-dark': {
        type: 'raster',
        tiles: [`${ESRI}/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`],
        tileSize: 256,
        maxzoom: 16,
      },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': currentAtm.bg } },
      {
        id: 'basemap-light',
        type: 'raster',
        source: 'esri-light',
        layout: { visibility: currentAtm.basemap === 'light' ? 'visible' : 'none' },
        paint: { 'raster-opacity': 0.92 },
      },
      {
        id: 'basemap-dark',
        type: 'raster',
        source: 'esri-dark',
        layout: { visibility: currentAtm.basemap === 'dark' ? 'visible' : 'none' },
        paint: { 'raster-opacity': 0.9 },
      },
    ],
    sky: currentAtm.sky,
  },
  center: CAMERA_ENTRY.center,
  zoom: CAMERA_ENTRY.zoom,
  pitch: CAMERA_ENTRY.pitch,
  bearing: CAMERA_ENTRY.bearing,
  maxPitch: 85,
  antialias: true,
  attributionControl: false,
});

/* ------------------------------------------------------------------ S3M 图层 */

layer = new S3MLayer({
  id: 's3m',
  maxTiles: 384,
  lodRangeScale: 1.15,
  maxConcurrent: 6,
  maxGlobalConcurrent: 8,
  cullRefine: true,
  lodPixelRatioCap: 1.5,
  nearPlaneScale: 0.25,
  lodTransition: 'incremental',
  calmWhileInteracting: true,
  adaptiveInteraction: qs.get('adaptive') !== '0',
  movingSliceBudgetMs: 2,
  maxEnqueuePerFrame: 4,
  style: {
    mode: STYLE.CUSTOM,
    colorA: '#f2f7fd',
    colorB: '#7ea7cf',
    colorC: '#dce8f5',
    texMix: 0.44,
    ambientGain: 0.14,
    selectColor: THEME.cyan,
    outline: true,
    outlineStyle: 'edges',
    outlineWidthPx: 2.6,
    edgeColor: THEME.cyanSoft,
    edgeWidth: 1.25,
    edgeOpacity: 0,
    dimOthers: false,
    fadeIn: 200, // Bayer 4×4 屏幕空间抖动交叉过渡（不透明通道，手势期间自动跳过）
    opacity: 1,
  },
  onStats: (s) => {
    stats = s;
    if (s.loading > 4) hud?.setStatus(`加载瓦片 · ${s.loading}`, 'busy');
    else if (s.failed > 0) hud?.setStatus(`就绪 · ${s.failed} 块失败`, 'err');
    else hud?.setStatus('实时渲染', '');
  },
  onError: (e) => {
    console.warn('[city] S3M error', e);
    hud?.setStatus('加载异常', 'err');
  },
});

layer.onPick = (f) => {
  if (f) hud?.showFeature(f);
  else hud?.hideFeature();
};

if (qs.get('quality') === 'lambert') layer.setMaterialQuality('lambert');

/* ------------------------------------------------------------------ HUD 与控制器 */

hud = new Hud({
  onViewpoint: (id) => show?.goTo(id),
  onTourToggle: () => show?.toggleTour(),
  onAtmosphere: (id) => applyAtmosphere(id),
  onShadingMode: (id) => applyShadingMode(id),
  onHeightFilter: (h) => {
    if (h == null) layer.clearFilter();
    else layer.setFilter({ maxHeight: Math.max(0.5, h) });
  },
  onOverlayToggle: (id, on) => applyOverlayToggle(id, on),
  onDatasetToggle: (id, visible) => layer.setDatasetVisible(id, visible),
  onClearPick: () => layer.clearSelection?.(),
});
hud.setLoading('连接 SuperMap iServer 三维服务…', 6);

effects = new Effects(layer);
water = new WaterSurface({ layer, map });
fog = new CityFog({ layer });
show = new Show({ map, hud });

setInterval(() => {
  const gpu = layer.stats ?? {};
  const mem = readMemoryMB();
  const diag = layer.getDiagnostics?.();
  const heldCommits = diag?.datasets?.reduce((acc, d) => acc + (d.heldCommits ?? 0), 0) ?? 0;
  hud.setStats({
    tiles: stats.tiles,
    meshes: stats.meshes,
    triangles: stats.triangles,
    fps: layer.fps,
    drawCalls: gpu.drawCalls,
    programs: gpu.programs,
    textures: gpu.textures,
    vramMB: mem.vramMB,
    heapMB: mem.heapMB,
    frameCostMs: diag?.frameCostMs,
    p95FrameCostMs: diag?.cpuGuard?.p95FrameCostMs,
    softCommits: diag?.cpuGuard?.softCommits,
    heldCommits,
    backoffActive: diag?.cpuGuard?.backoffActive,
    backoffCount: diag?.cpuGuard?.backoffCount,
  });
  hud.pushFps(layer.fps || 0);
}, 500);

/* ------------------------------------------------------------------ 加载流程 */

async function loadCity() {
  applyAtmosphere(currentAtm.id);
  hud.setLoading('解析 7 个城市要素配置…', 10);

  const tasks = DATASETS.map(async (d) => {
    try {
      await layer.addDataset({
        id: d.id,
        name: d.label,
        configUrl: configUrlOf(d.id),
        lodRangeScale: d.lodRangeScale,
        maxTiles: d.tiles,
        maxGroupCache: d.groupCache,
        loadPriority: d.loadPriority,
        waterEffect: true,
      });
      loadedCount += 1;
      hud.setLoading(
        `加载要素 ${loadedCount}/${DATASETS.length} · ${d.label}`,
        10 + (loadedCount / DATASETS.length) * 52,
      );
      return true;
    } catch (e) {
      console.warn(`[city] 数据集 ${d.id} 加载失败`, e);
      return false;
    }
  });

  const results = await Promise.all(tasks);
  const ok = results.filter(Boolean).length;

  if (!ok) {
    hud.setLoading('数据服务未响应', 100, '请确认能访问 www.supermapol.com，界面仍可交互。');
    await sleep(1000);
  } else {
    hud.setLoading('编译基础着色程序…', 64);
    try {
      await layer.prewarmShading?.();
    } catch (e) {
      console.warn('[city] 着色预热失败', e);
    }

    if (warmEnabled) {
      warmReport = await warmupCity({
        map,
        layer,
        hud,
        isSkipped: () => warmSkipped,
        budgetMs: warmBudgetMs,
        readyTiles: warmReady,
        initialPct: 64,
      });
    } else {
      warmReport = { skipped: true, timedOut: false, ms: 0, tiles: stats.tiles, views: [] };
    }

    hud.setLoading(`就绪 · 已载入 ${warmReport.tiles} 块瓦片`, 100);
    await settleFirstPaint();
  }

  hud.hideLoading();
  hud.setStatus(ok ? '实时渲染' : '数据源不可用', ok ? '' : 'err');
  water.start();
  show.enterOverview();
  if (!ok) hud.toast('三维服务未连通，检查网络后刷新页面', 4500);
}

map.once('style.load', () => {
  map.addLayer(layer);
  loadCity().catch((e) => {
    console.error('[city] 初始化失败', e);
    hud.setLoading('初始化失败', 100, String(e?.message ?? e));
  });
});

window.__city = {
  map, layer, show, effects, water, fog, hud,
  get stats() { return stats; },
  get warmup() { return warmReport; },
  diagnostics: () => layer.getDiagnostics?.(),
  memory: readMemoryMB,
};
