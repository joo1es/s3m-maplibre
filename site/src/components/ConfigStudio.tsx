import { createMemo, createSignal } from 'solid-js';
import { highlightCode } from '../lib/highlightTs';

type HostKind = 'maplibre' | 'mapbox' | 'three' | 'cdn';
type DataKind = 'bim' | 'oblique' | 'underground' | 'splat' | 'localCrs';
type DeviceKind = 'desktop' | 'mobile' | 'wan';

/**
 * 交互式场景配置生成器（Config Studio）：
 * 让开发者按「宿主引擎 × 数据形态 × 运行环境 × 增强能力」自由组合，
 * 实时生成 100% 合法可复制的初始化代码。
 */
export default function ConfigStudio(props: { compact?: boolean }) {
  const [host, setHost] = createSignal<HostKind>('maplibre');
  const [dataKind, setDataKind] = createSignal<DataKind>('bim');
  const [device, setDevice] = createSignal<DeviceKind>('desktop');
  const [compressAttrs, setCompressAttrs] = createSignal(true);
  const [hoverPick, setHoverPick] = createSignal(true);
  const [idbCache, setIdbCache] = createSignal(false);
  const [auth401, setAuth401] = createSignal(false);
  const [cullRefine, setCullRefine] = createSignal(false);
  const [copied, setCopied] = createSignal(false);

  const summaryNote = createMemo(() => {
    const out: string[] = [];
    if (compressAttrs()) out.push('几何显存约省 38%');
    if (hoverPick()) out.push('Hover 区域缓存');
    if (device() === 'mobile') out.push('128 MB 显存上限');
    if (device() === 'wan') out.push('8s 超时熔断');
    if (idbCache()) out.push('IDB 持久化缓存');
    if (auth401()) out.push('401 自动续期');
    return out.join(' · ');
  });

  const code = createMemo(() => {
    const h = host();
    const d = dataKind();
    const dev = device();

    const layerOpts: string[] = [];
    if (h !== 'three') layerOpts.push(`  id: 's3m',`);

    if (dev === 'mobile') {
      layerOpts.push(`  lodPixelRatioCap: 1.5,          // 截断 3x 手机屏超采样`);
      layerOpts.push(`  maxTextureSize: 1024,           // 单贴图封顶 1024px，显存降 75%`);
      layerOpts.push(`  anisotropyCap: 4,`);
      layerOpts.push(`  materialQuality: 'lambert',     // 移动端省电光照模型`);
      layerOpts.push(`  maxTiles: 64,`);
      layerOpts.push(`  maxTriangles: 500_000,`);
      layerOpts.push(`  maxMemory: 128 * 1024 * 1024,   // 128 MB 显存上限，防无 S3TC 设备闪退`);
      layerOpts.push(`  maxGlobalConcurrent: 4,`);
    } else if (dev === 'wan') {
      layerOpts.push(`  tileTimeoutMs: 8000,            // 弱网半开连接 8s 熔断重试`);
      layerOpts.push(`  maxGlobalConcurrent: 6,         // 防止打满同域连接池拖垮底图`);
      layerOpts.push(`  maxEnqueuePerFrame: 4,          // 停稳瞬间平滑放流`);
      layerOpts.push(`  movingSliceBudgetMs: 2,`);
    } else {
      layerOpts.push(`  maxTiles: 256,`);
      layerOpts.push(`  maxGlobalConcurrent: 6,`);
    }

    if (compressAttrs()) layerOpts.push(`  compressAttributes: true,       // 硬件归一化压缩（几何显存 -38%）`);
    if (hoverPick()) layerOpts.push(`  pickCacheSize: 32,              // 32×32 Hover 区域缓存，零 readPixels 停顿`);
    if (cullRefine() || dev === 'wan') layerOpts.push(`  cullRefine: true,               // 视野外瓦片不细化`);
    if (idbCache()) layerOpts.push(`  tileCache: true,                // 双表 IndexedDB + Worker 异步落盘`);

    if (d === 'oblique') {
      layerOpts.push(`  depthMode: 'clear',             // 贴地倾斜摄影消除与底图共面 Z-fighting`);
    } else if (d === 'underground') {
      layerOpts.push(`  nearPlaneScale: 0.1,            // 贴近地下空间防近裁剪面裁切`);
      layerOpts.push(`  ground: { mode: 'translucent', opacity: 0.55 },`);
    }

    if (auth401()) {
      layerOpts.push(`  authenticate: async (url, _kind, ctx) => ({`);
      layerOpts.push(`    url,`);
      layerOpts.push(`    headers: { Authorization: \`Bearer \${await getToken(ctx?.lastStatus === 401)}\` },`);
      layerOpts.push(`  }),`);
    }

    const dsLines: string[] = [
      `  id: '${d}',`,
      d === 'splat'
        ? `  configUrl: 'https://www.supermapol.com/realspace/services/3D-ShouNingGe/rest/realspace/datas/寿宁阁/config',`
        : d === 'oblique'
          ? `  configUrl: 'https://www.supermapol.com/realspace/services/3D-suofeiya_church/rest/realspace/datas/Config/config',`
          : d === 'underground'
            ? `  configUrl: 'https://www.supermapol.com/realspace/services/3D-local3DCache-SubwayStationCombined/rest/realspace/datas/SubwayStationCombined/config',`
            : d === 'localCrs'
              ? `  configUrl: './data/sculpture/sculpture.scp',`
              : `  configUrl: 'https://www.supermapol.com/realspace/services/3D-CBD-2/rest/realspace/datas/Building@CBD/config',`,
      `  nonBlockingInit: true,`,
    ];
    if (d === 'oblique') dsLines.push(`  align: 'bottom',                // 绝对海拔倾斜摄影一键贴地`);
    if (d === 'underground') {
      dsLines.push(`  align: 'top',                   // 顶面对齐地表并自然下沉`);
      dsLines.push(`  heightOffset: 3.5,              // 留出地面出入口`);
    }
    if (d === 'localCrs') {
      dsLines.push(`  anchorOverride: { lon: 116.4581, lat: 39.9123, height: 0 },`);
    }

    if (h === 'cdn') {
      return `<script src="https://unpkg.com/maplibre-gl@5/dist/maplibre-gl.js"></script>
<script src="https://unpkg.com/s3m-maplibre/dist/browser/s3m-maplibre.iife.js"></script>
<script>
  const { S3MLayer } = window.S3MMapLibre;
  const map = new maplibregl.Map({ container: 'map', style: 'https://demotiles.maplibre.org/style.json', pitch: 58 });
  map.on('load', async () => {
    const layer = new S3MLayer({
${layerOpts.map((l) => '    ' + l).join('\n')}
    });
    map.addLayer(layer);
    await layer.addDataset({
${dsLines.map((l) => '    ' + l).join('\n')}
    });
    const b = layer.getBounds();
    if (b) map.fitBounds(b, { padding: 60, pitch: 58 });
  });
</script>`;
    }

    if (h === 'three') {
      return `import { S3MViewer } from 's3m-three';

const gl = canvas.getContext('webgl2', { antialias: true })!;
const viewer = new S3MViewer({
${layerOpts.join('\n')}
});
viewer.mount(canvas, gl);

await viewer.addDataset({
${dsLines.join('\n')}
});`;
    }

    const hostImport = h === 'mapbox'
      ? `import mapboxgl from 'mapbox-gl';\nimport { S3MLayer } from 's3m-maplibre';`
      : `import maplibregl from 'maplibre-gl';\nimport { S3MLayer } from 's3m-maplibre';`;

    return `${hostImport}

// 在 map.on('load', async () => { ... }) 内挂载：
const layer = new S3MLayer({
${layerOpts.join('\n')}
});
map.addLayer(layer);

await layer.addDataset({
${dsLines.join('\n')}
});

const bounds = layer.getBounds();
if (bounds) map.fitBounds(bounds, { padding: 60, pitch: 58, duration: 800 });`;
  });

  const highlightedHtml = createMemo(() => highlightCode(code()));

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(code());
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* noop */
    }
  };

  return (
    <div class="studio-panel" classList={{ compact: !!props.compact }}>
      <div class="studio-bar">
        <span class="studio-bar-title">配置生成器</span>
        <span class="studio-bar-note">{summaryNote()}</span>
      </div>

      <div class="studio-body">
        <div class="studio-controls">
          <div class="studio-group">
            <div class="studio-label">运行宿主</div>
            <div class="live-btn-group">
              {(
                [
                  ['maplibre', 'MapLibre GL'],
                  ['mapbox', 'Mapbox GL'],
                  ['three', '纯 Three.js'],
                  ['cdn', '无打包器 CDN'],
                ] as const
              ).map(([k, label]) => (
                <button
                  type="button"
                  class="seg-btn"
                  classList={{ active: host() === k }}
                  onClick={() => setHost(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div class="studio-group">
            <div class="studio-label">数据形态</div>
            <div class="live-btn-group">
              {(
                [
                  ['bim', 'BIM / 精细城市'],
                  ['oblique', '倾斜摄影（贴地）'],
                  ['underground', '地下地铁 / 管网'],
                  ['splat', '3D 高斯泼溅'],
                  ['localCrs', '局部平面坐标'],
                ] as const
              ).map(([k, label]) => (
                <button
                  type="button"
                  class="seg-btn"
                  classList={{ active: dataKind() === k }}
                  onClick={() => setDataKind(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div class="studio-group">
            <div class="studio-label">设备与网络档位</div>
            <div class="live-btn-group">
              {(
                [
                  ['desktop', '桌面高画质'],
                  ['mobile', '移动端防闪退'],
                  ['wan', '弱网公网 iServer'],
                ] as const
              ).map(([k, label]) => (
                <button
                  type="button"
                  class="seg-btn"
                  classList={{ active: device() === k }}
                  onClick={() => setDevice(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div class="studio-group">
            <div class="studio-label">可选优化项</div>
            <div class="studio-checks">
              <label class="studio-check">
                <input type="checkbox" checked={compressAttrs()} onChange={(e) => setCompressAttrs(e.currentTarget.checked)} />
                <span>硬件顶点压缩（显存 -38%）</span>
              </label>
              <label class="studio-check">
                <input type="checkbox" checked={hoverPick()} onChange={(e) => setHoverPick(e.currentTarget.checked)} />
                <span>Hover 拾取区域缓存</span>
              </label>
              <label class="studio-check">
                <input type="checkbox" checked={idbCache()} onChange={(e) => setIdbCache(e.currentTarget.checked)} />
                <span>IndexedDB 持久化缓存</span>
              </label>
              <label class="studio-check">
                <input type="checkbox" checked={cullRefine()} onChange={(e) => setCullRefine(e.currentTarget.checked)} />
                <span>视锥剔除细化</span>
              </label>
              <label class="studio-check">
                <input type="checkbox" checked={auth401()} onChange={(e) => setAuth401(e.currentTarget.checked)} />
                <span>内网 401 自动续期鉴权</span>
              </label>
            </div>
          </div>
        </div>

        <div class="studio-output">
          <div class="live-code-bar">
            <span>{host() === 'cdn' ? 'index.html' : 's3m-setup.ts'}</span>
            <button type="button" class="live-copy-btn" onClick={copyCode}>
              {copied() ? '已复制' : '复制代码'}
            </button>
          </div>
          <pre class="live-code-pre studio-pre"><code innerHTML={highlightedHtml()} /></pre>
        </div>
      </div>
    </div>
  );
}
