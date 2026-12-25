import { For, createMemo, createSignal } from 'solid-js';

interface ArchLayer {
  id: string;
  step: string;
  role: string;
  title: string;
  modules: string[];
  highlight: string;
  linkLabel: string;
  href: string;
}

const ARCH_LAYERS: ArchLayer[] = [
  {
    id: 'source',
    step: '01',
    role: '数据源',
    title: 'SuperMap S3M 服务与缓存',
    modules: ['parseConfigText', 'classifyDatasetKind', 'authFetch', 'IndexedDBTileCache'],
    highlight: '零转码直连现网 .scp / iServer /config、.s3mb / .s3m / .s3mblock 与 3DGS；自动拦截地形/影像误加载，双表 IDB 实现二次秒开。',
    linkLabel: '数据源说明 →',
    href: './guide-datasources.html',
  },
  {
    id: 'worker',
    step: '02',
    role: '解码管线',
    title: 'Web Worker & WASM 并行解码',
    modules: ['parseS3MB', 'S3MBlockParser', 'TileGeometry (compressAttributes)', 'TextureDecode'],
    highlight: 'MeshOpt / Draco / CRN / DXT 解码与同材质合批全部移出主线程，Transferable 零拷贝回传；顶点归一化压缩可省约 38% 显存。',
    linkLabel: '调度与显存优化 →',
    href: './guide-lod-budget.html',
  },
  {
    id: 'core',
    step: '03',
    role: '渲染内核',
    title: 's3m-three（宿主无关）',
    modules: ['S3MViewer', 'S3MTileset', 'TileBudget', 'Picker', 'StyleMaterial', 'Analysis'],
    highlight: '零地图依赖的纯 Three.js 引擎，提供 9 种着色、4 种棱线、GPU 拾取缓存、空间分析与 make-before-break 无洞切换。',
    linkLabel: 's3m-three API →',
    href: './three.html',
  },
  {
    id: 'adapter',
    step: '04',
    role: '地图适配',
    title: 's3m-maplibre（地图图层）',
    modules: ['S3MLayer', 'MapLibreGeoAdapter', 'enableMapLibreOrtho', 'canvasPointFromClient'],
    highlight: '兼容 MapLibre v4–v6 与 Mapbox v2–v3；负责 WGS84 椭球逐瓦精放置、全局正交、近裁剪面缩放与手势静默。',
    linkLabel: 's3m-maplibre API →',
    href: './api-maplibre.html',
  },
];

/**
 * 分层架构交互视图：左侧四层索引，右侧对应职责、模块与入口。
 */
export default function ArchDiagram() {
  const [activeId, setActiveId] = createSignal('core');
  const active = createMemo(() => ARCH_LAYERS.find((l) => l.id === activeId()) ?? ARCH_LAYERS[2]);

  return (
    <div class="arch-panel">
      <div class="arch-split">
        <div class="arch-list" role="tablist" aria-label="架构层级">
          <For each={ARCH_LAYERS}>
            {(layer) => (
              <button
                type="button"
                role="tab"
                aria-selected={activeId() === layer.id}
                class="arch-item"
                classList={{ active: activeId() === layer.id }}
                onClick={() => setActiveId(layer.id)}
              >
                <span class="arch-item-step">{layer.step}</span>
                <span class="arch-item-title">{layer.title}</span>
              </button>
            )}
          </For>
        </div>

        <div class="arch-detail" role="tabpanel">
          <div class="arch-detail-head">
            <h4>{active().title}</h4>
          </div>
          <p class="arch-detail-desc">{active().highlight}</p>
          <div class="arch-modules">
            <For each={active().modules}>{(m) => <code class="arch-mod-inline">{m}</code>}</For>
          </div>
          <div class="arch-detail-foot">
            <a class="arch-detail-link" href={active().href}>
              {active().linkLabel}
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
