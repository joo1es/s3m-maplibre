/**
 * 类型用例：这个文件不参与运行，只用来让 tsc 校验「源码即类型」的准确性。
 * 任何一处类型对不上，`npm run typecheck` 就会失败。
 */
import type { BufferGeometry } from 'three';
import {
  S3MLayer,
  STYLE,
  STYLE_LABELS,
  enableMapLibreOrtho,
  GlobalConcurrencyPool,
  IndexedDBTileCache,
  type PickResult,
  type S3MStyle,
  type Stats,
  type S3MDatasetEntry,
  type MapLike,
  type MapMouseEventLike,
  type ViewerDiagnostics,
  type WaitForIdleResult,
  type AuthenticateFn,
} from '../../packages/s3m-maplibre/src/index.js';
import {
  S3MTileset,
  S3MViewer,
  HostRenderer,
  parseS3MB,
  resolveFeature,
  measureSegments,
  buildAttributes,
  type HostFrame,
} from '../../packages/s3m-three/src/index.js';
import { distance3D, buildClipPlanes } from '../../packages/s3m-three/src/analysis/index.js';
import { Animator, Path, easing } from '../../packages/s3m-three/src/anim/index.js';
import { parseS3MB as parseCoreS3MB } from '../../packages/s3m-three/src/core/S3MBParser.js';

/* ---------------- 宿主适配：MapLibre / Mapbox 的结构化断言 ---------------- */

/** 模拟 maplibre-gl / mapbox-gl 的 Map 上我们用到的那部分 */
interface HostMap {
  getCanvas(): HTMLCanvasElement;
  triggerRepaint(): void;
  on(type: string, listener: (e: MapMouseEventLike) => void): unknown;
  off(type: string, listener: (e: MapMouseEventLike) => void): unknown;
  getBearing(): number;
  getFreeCameraOptions(): { position?: { x: number; y: number; z: number } | null } | null;
  transform: { fov: number };
}

/** 模拟两家的 CustomLayerInterface 交集（v4 的 array 矩阵 / v5 的 options 对象 / Mapbox 的 mat4） */
interface HostCustomLayer {
  id: string;
  type: 'custom';
  renderingMode?: '2d' | '3d';
  onAdd(map: HostMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void;
  render(gl: WebGLRenderingContext | WebGL2RenderingContext, matrix: number[]): void;
  onRemove(map: HostMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void;
}

declare const map: HostMap;
declare const gl: WebGL2RenderingContext;

/* ---------------- 构造 ---------------- */

const layer = new S3MLayer({
  id: 's3m',
  datasets: [
    { id: 'jingmo', name: '精模', configUrl: 'https://host/jingmo.scp' },
    { id: 'zhoubian', configUrl: 'https://host/zhoubian.scp', visible: false, maxTiles: 24 },
  ],
  maxTiles: 48,
  maxConcurrent: 3,
  style: {
    mode: STYLE.WHITE,
    opacity: 0.9,
    shading: 'flat',
    floorHeight: 3.3,
    // 棱线相关：构造时就要能配，且 edgeThreshold / roofThreshold 必须在类型里
    edges: true,
    edgeWidth: 1.5,
    edgeOpacity: 0.6,
    edgeColor: '#334155',
    edgeThreshold: 40,
    roofThreshold: 0.65,
    // 瓦片淡入时长（毫秒，0 = 关闭）
    fadeIn: 500,
  },
  onStats: (s: Stats) => s.triangles.toFixed(0),
  onReady: (e: S3MDatasetEntry) => e.offset[0],
  onPick: (f: PickResult | null) => {
    if (f) {
      // 单体属性字段都应该是可选的
      const h: number | undefined = f.height;
      const c: [number, number] | null = f.centerLngLat;
      const smid: number | null = f.smid;
      return [h, c, smid];
    }
    return null;
  },
  onError: (e: unknown) => console.error(e),
});

/* ---------------- 宿主兼容：可当 CustomLayerInterface 用 ---------------- */

const asHostLayer: HostCustomLayer = layer;
const asMapLike: MapLike = map;
void asHostLayer;
void asMapLike;

/* ---------------- 生命周期 ---------------- */

layer.onAdd(map, gl);
layer.render(gl, new Float32Array(16));
layer.render(gl, { defaultProjectionData: { mainMatrix: new Float64Array(16) } });
layer.onRemove();

/* ---------------- 数据集 ---------------- */

void layer.addDataset({ id: 'cheng', configUrl: 'https://host/cheng.scp' }).then((e) => e.tileset?.stats.tiles);
layer.setDatasetVisible('cheng', false);
layer.removeDataset('cheng');
layer.datasets.get('jingmo')?.root.visible;

/* ---------------- 样式 ---------------- */

const patch: Partial<S3MStyle> = { mode: STYLE.HEIGHT, colorA: '#fff', colorB: '#0369a1' };
layer.setStyle(patch);
const label: string = layer.getStyle().modeLabel;
const modeLabel: string = STYLE_LABELS[STYLE.BATCH];
layer.setEdges(true);

/* ---------------- 拾取 ---------------- */

const hit: PickResult | null = layer.pick(120, 300);
if (hit) {
  hit.batchId.toFixed(0);
  hit.mesh.visible = false;
  layer.select(hit);
}
layer.select(null, { silent: true });

const bounds: [[number, number], [number, number]] | null = layer.getBounds();
const fps: number = layer.fps;
const stats: Stats = layer.stats;

/* ---------------- 瓦片集 ---------------- */

const tileset = new S3MTileset({
  configUrl: 'https://host/x.scp',
  onTile: (node) => node.childUrl?.length,
});
void tileset.init().then((ts) => ts.anchor.lon);
tileset.update([0, 0, 400], 0.64, 900);
tileset.dispose();

/* ---------------- 解析层 ---------------- */

declare const buffer: ArrayBuffer;
declare const geometry: BufferGeometry;
void parseS3MB(buffer).then((tile) => {
  const name = Object.keys(tile.geoPackage)[0];
  const geo = tile.geoPackage[name];
  const { smid, segments } = resolveFeature(geo, 3);
  const box = measureSegments(geometry, segments);
  return buildAttributes({ smid, box, triangles: 12, floorHeight: 3.2 }).height;
});

/* ---------------- 0.4.x 进阶能力与子路径类型契约 ---------------- */

const auth: AuthenticateFn = (url, kind, ctx) => ({
  url: `${url}?token=demo&kind=${kind}&attempt=${ctx?.attempt ?? 0}`,
  headers: { Authorization: 'Bearer demo' },
});
const sharedPool = new GlobalConcurrencyPool(6);
const idbCache = new IndexedDBTileCache({ maxBytes: 128 * 1024 * 1024 });

const advLayer = new S3MLayer({
  id: 's3m-adv',
  configUrl: 'https://host/city.scp',
  lightingPreset: 'supermap',
  compressAttributes: true,
  pickCacheSize: 32,
  maxGlobalConcurrent: 6,
  concurrencyPool: sharedPool,
  tileTimeoutMs: 8000,
  tileCache: idbCache,
  authenticate: auth,
  lodPixelRatioCap: 2,
  maxMemory: 512 * 1024 * 1024,
  maxTriangles: 2_000_000,
  anisotropyCap: 8,
  maxTextureSize: 1024,
  polygonOffset: { factor: -1, units: -2 },
});
advLayer.setPickCacheSize(64);
const _pickCacheSize: number = advLayer.pickCacheSize;
advLayer.invalidatePickCache();
advLayer.setTileTimeoutMs(6000);
advLayer.setMaxGlobalConcurrent(8);
const _evicted: number = advLayer.evictHidden();
const _trimmed: number = advLayer.trimMemory({ includeVisible: false, keepRoots: true });
const _diag: ViewerDiagnostics = advLayer.getDiagnostics();
const _s3tc: boolean | null = _diag.s3tcSupported;
const _idle: boolean = advLayer.isIdle();
const _idleWait: Promise<WaitForIdleResult> = advLayer.waitForIdle({ timeout: 5000, onInteract: 'abort' });
const _orthoHandle = enableMapLibreOrtho(map as unknown as Parameters<typeof enableMapLibreOrtho>[0]);
_orthoHandle.setEnabled(false);
_orthoHandle.dispose();

class CustomHost extends HostRenderer {
  protected requestRepaint(): void {}
  step(frame: HostFrame): boolean {
    return this.driveFrame(frame);
  }
}
const customViewer = new S3MViewer({ compressAttributes: true, pickCacheSize: 32 });
const customHost = new CustomHost({ viewer: customViewer });
const _dist = distance3D([0, 0, 0], [10, 20, 30]);
const _planes = buildClipPlanes({ type: 'plane', point: [0, 0, 0], normal: [0, 0, 1] });
const _anim = new Animator();
const _path = new Path([[0, 0, 0], [10, 0, 0]]);
const _eased: number = easing('easeInOutCubic')(0.5);
void parseCoreS3MB;
void customHost;
void [_pickCacheSize, _evicted, _trimmed, _s3tc, _idle, _idleWait, _dist, _planes, _anim, _path, _eased];

export { label, modeLabel, bounds, fps, stats };
