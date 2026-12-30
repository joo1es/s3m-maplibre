import { For, createMemo, createSignal } from 'solid-js';

const PRESETS = [
  { label: '默认 CBD', query: '' },
  { label: 'GPU 描边', query: 'edges=gpu' },
  { label: '全局正交', query: 'ortho=global' },
  { label: '顶点压缩 + 拾取缓存', query: 'compressAttrs=1&pickCache=32' },
] as const;

const isBrowser = typeof window !== 'undefined';

/**
 * 演示中心（guide-demos.html）：聚焦完整的 MapLibre × S3M 综合工作台。
 * 空间分析、纯 Three.js 与宿主切换已分别拆回对应「指南」章节结合讲解；
 * 智慧城市 CBD 作为顶栏独立模块（smart-city.html）展示，避免重复堆叠。
 */
export default function DemoTheater(props: {
  demoHref: string;
  analysisHref: string;
  threeDemoHref: string;
  smartCityHref: string;
}) {
  const [presetQuery, setPresetQuery] = createSignal('');

  const iframeSrc = createMemo(() => {
    const theme =
      isBrowser && document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    const extra = presetQuery() ? `&${presetQuery()}` : '';
    return `${props.demoHref}?inDocs=1&theme=${theme}${extra}`;
  });

  const standaloneHref = createMemo(() =>
    presetQuery() ? `${props.demoHref}?${presetQuery()}` : props.demoHref,
  );

  return (
    <div class="demo-theater">
      <div class="demo-theater-top">
        <div class="demo-theater-tabs">
          <span class="demo-theater-tab active">MapLibre 综合工作台</span>
        </div>

        <div class="demo-theater-links">
          <a class="live-mini-btn" href="./guide-analysis-overlays.html">
            空间分析（指南）
          </a>
          <a class="live-mini-btn" href="./guide-three.html">
            纯 Three.js（指南）
          </a>
          <a class="live-mini-btn" href="./guide-hosts.html">
            宿主对照（指南）
          </a>
          <a class="live-mini-btn" href="./smart-city.html">
            智慧城市 →
          </a>
          <a class="live-mini-btn" href={standaloneHref()} target="_blank" rel="noreferrer">
            独立全屏 ↗
          </a>
        </div>
      </div>

      <div class="demo-theater-sub">
        <span class="demo-theater-desc">
          任意 S3M URL 加载、多数据集叠加、着色、4 种棱线、可调光照、单体拾取、后处理与多底图切换。
        </span>
        <div class="live-btn-group">
          <For each={PRESETS}>
            {(p) => (
              <button
                type="button"
                class="seg-btn"
                classList={{ active: presetQuery() === p.query }}
                onClick={() => setPresetQuery(p.query)}
              >
                {p.label}
              </button>
            )}
          </For>
        </div>
      </div>

      <div class="demo-theater-viewport">
        <iframe
          class="demo-theater-iframe"
          src={iframeSrc()}
          title="MapLibre 综合工作台"
          loading="eager"
        />
      </div>
    </div>
  );
}
