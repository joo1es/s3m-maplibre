import { For, createMemo, createSignal } from 'solid-js';
import { highlightCode } from '../lib/highlightTs';

interface SymptomCase {
  id: string;
  tag: string;
  title: string;
  anchor: string;
  cause: string;
  steps: string[];
  fixCode: string;
}

const SYMPTOMS: SymptomCase[] = [
  {
    id: 'load-406',
    tag: '加载报错',
    title: '报 HTTP 406 或“缺少 root tile”',
    anchor: '#1-模型加载不出来-http-406-报缺少-root-tile',
    cause: 'iServer config 误加了 .xml/.json 后缀，或把 datas 清单地址直接当 configUrl 传入。',
    steps: [
      '确认 URL 以 .../datas/<数据集名>/config 结尾，不带后缀',
      '确保先 map.addLayer(layer) 再调用 addDataset()',
      '打印 layer.getDiagnostics().datasets 查看具体 error 与 timedOut',
    ],
    fixCode: `console.table(layer.getDiagnostics().datasets);`,
  },
  {
    id: 'floating',
    tag: '坐标高程',
    title: '模型飘在高空或飞到几内亚湾',
    anchor: '#2-模型飘在百米高空飞到几内亚湾或与底图错位',
    cause: '倾斜摄影带绝对海拔需贴地；局部工程坐标（unit=Meter）需显式挂接经纬度锚点。',
    steps: [
      '绝对海拔模型传 align: "bottom"（地下地铁用 "top"）',
      '局部米制数据传 anchorOverride: { lon, lat, height }',
      '与底图整体偏 300~500m 时检查是否混用了 GCJ-02 火星底图',
    ],
    fixCode: `await layer.addDataset({
  id: 'model',
  configUrl,
  align: 'bottom',
  // 局部平面坐标系改为传 anchorOverride: { lon: 116.4581, lat: 39.9123, height: 0 }
});`,
  },
  {
    id: 'near-clip',
    tag: '画面裁切',
    title: '贴近建筑立面时墙面整片消失',
    anchor: '#3-相机贴近建筑立面或进室内漫游时墙面整片消失',
    cause: 'MapLibre 默认近裁剪面 nearZ = canvasHeight / 50（zoom 16.5 约 13 米），贴近即被裁空。',
    steps: [
      '构造时或进入室内漫游前调小 nearPlaneScale（推荐 0.05 ~ 0.2）',
      '避免设过小（如 0.0001）以免远处深度精度下降',
    ],
    fixCode: `layer.setNearPlaneScale(0.1); // 退出室内时 layer.setNearPlaneScale(1) 恢复`,
  },
  {
    id: 'mobile-oom',
    tag: '性能显存',
    title: '手机端卡顿、白屏或直接闪退',
    anchor: '#4-移动端或核显设备卡顿白屏或直接闪退oom',
    cause: '3x DPR 屏幕过度细化，且 iOS/部分安卓缺 S3TC 扩展导致 DXT 软解成 4 倍显存 RGBA。',
    steps: [
      '读取 layer.getDiagnostics().s3tcSupported 判断硬件压缩支持度',
      '开启 compressAttributes: true 并收紧 lodPixelRatioCap / maxMemory / maxTextureSize',
      '切后台或隐藏图层时调用 evictHidden() / trimMemory()',
    ],
    fixCode: `if (layer.getDiagnostics().s3tcSupported === false) {
  layer.setLodPixelRatioCap(1.5);
  layer.setMaxMemory(128 * 1024 * 1024);
  layer.setMaxTextureSize(1024);
  layer.setMaterialQuality('lambert');
}`,
  },
  {
    id: 'layer-order',
    tag: '图层遮挡',
    title: '2D 矢量底图线/面盖在三维建筑上面',
    anchor: '#5-矢量底图的道路面盖在三维建筑上面',
    cause: 'map.getStyle().layers 不含 custom 图层，导致插层时 beforeId 落空、2D 层排到 3D 层后面。',
    steps: [
      '改用 map.getLayersOrder() 查找 S3M 图层 id 位置',
      '将 2D 矢量层插在 S3M 图层之前',
    ],
    fixCode: `const order = map.getLayersOrder();
const beforeId = order.includes('s3m') ? 's3m' : undefined;
map.addLayer(my2DLayer, beforeId);`,
  },
  {
    id: 'pick-hover',
    tag: '拾取交互',
    title: '点击拾取偏移，或 hover 拾取掉帧',
    anchor: '#7-点击拾取偏移或高频-mousemove-悬停拾取掉帧',
    cause: '容器带 CSS transform 时裸 e.point 会偏位；无缓存高频 pick 会每帧同步 readPixels 阻塞 GPU。',
    steps: [
      '统一使用 layer.pickFromEvent(e) 自动反解容器 CSS 变换',
      '开启 layer.setPickCacheSize(32) 让局部区域内 hover O(1) 零停顿命中',
    ],
    fixCode: `layer.setPickCacheSize(32);
map.on('mousemove', (e) => {
  const hit = layer.pickFromEvent(e);
  map.getCanvas().style.cursor = hit ? 'pointer' : '';
});`,
  },
];

/** 交互式症状诊断台：左侧症状索引，右侧根因与最小修复代码 */
export default function TroubleshootWizard() {
  const [selectedId, setSelectedId] = createSignal(SYMPTOMS[0].id);
  const [copied, setCopied] = createSignal(false);
  const active = createMemo(() => SYMPTOMS.find((s) => s.id === selectedId()) ?? SYMPTOMS[0]);
  const highlightedFix = createMemo(() => highlightCode(active().fixCode));

  const copyFix = async () => {
    try {
      await navigator.clipboard.writeText(active().fixCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* noop */
    }
  };

  return (
    <div class="wizard-panel-shell">
      <div class="wizard-split">
        <div class="wizard-list" role="tablist" aria-label="常见症状">
          <For each={SYMPTOMS}>
            {(item) => (
              <button
                type="button"
                role="tab"
                aria-selected={selectedId() === item.id}
                class="wizard-item"
                classList={{ active: selectedId() === item.id }}
                onClick={() => setSelectedId(item.id)}
              >
                <span class="wizard-tag">{item.tag}</span>
                <span class="wizard-title">{item.title}</span>
              </button>
            )}
          </For>
        </div>

        <div class="wizard-detail" role="tabpanel">
          <div class="wizard-detail-body">
            <div class="wizard-cause">
              <strong>根因：</strong>
              <span>{active().cause}</span>
            </div>
            <ol class="wizard-steps">
              <For each={active().steps}>{(step) => <li>{step}</li>}</For>
            </ol>
          </div>

          <div class="live-code-inline">
            <div class="live-code-bar">
              <span>最小修复代码</span>
              <div class="wizard-bar-actions">
                <a class="live-mini-btn" href={active().anchor}>跳至完整章节 ↓</a>
                <button type="button" class="live-copy-btn" onClick={copyFix}>
                  {copied() ? '已复制' : '复制代码'}
                </button>
              </div>
            </div>
            <pre class="live-code-pre"><code innerHTML={highlightedFix()} /></pre>
          </div>
        </div>
      </div>
    </div>
  );
}
