import { For, Show, createMemo, createSignal, onMount } from 'solid-js';

const isBrowser = typeof window !== 'undefined';

type DemoKey = 'workbench' | 'analysis' | 'three' | 'host';

interface DemoItem {
  id: DemoKey;
  label: string;
  desc: string;
  baseHref: string;
  presets?: Array<{ label: string; query: string }>;
}

/**
 * 文档站一体化交互演示舞台（挂载在 guide-demos.html）：
 * 把 4 个独立演示通过 ?inDocs=1 去掉各自浮动顶栏，无缝嵌入文档站单导航壳内，
 * 支持 Tab 即时切换、URL 调试参数快捷组合与独立全屏打开。
 */
export default function DemoTheater(props: {
  demoHref: string;
  analysisHref: string;
  threeDemoHref: string;
  smartCityHref: string;
}) {
  const hostHref = () => props.demoHref.replace(/index\.html$/, 'host.html');

  const demos = createMemo<DemoItem[]>(() => [
    {
      id: 'workbench',
      label: 'MapLibre 综合工作台',
      desc: '任意 S3M URL 加载、多数据集叠加、9 种着色、4 种棱线、可调光照、单体拾取、后处理与多底图切换。',
      baseHref: props.demoHref,
      presets: [
        { label: '默认 CBD', query: '' },
        { label: 'GPU 描边', query: 'edges=gpu' },
        { label: '全局正交', query: 'ortho=global' },
        { label: '顶点压缩 + 拾取缓存', query: 'compressAttrs=1&pickCache=32' },
      ],
    },
    {
      id: 'analysis',
      label: '空间分析与覆盖物',
      desc: '距离/面积量算、通视分析、动态剖切、天际线、可视域，以及飞线、范围罩等三维覆盖物实战。',
      baseHref: props.analysisHref,
    },
    {
      id: 'three',
      label: '纯 Three.js 无地图',
      desc: '零地图库依赖，仅用 s3m-three 的 S3MViewer 与 OrbitControls 驱动 S3M 瓦片树。',
      baseHref: props.threeDemoHref,
    },
    {
      id: 'host',
      label: '宿主切换 (MapLibre / Mapbox)',
      desc: '固定同一份 CBD 模型与机位，实时对比不同地图宿主与版本的渲染表现。',
      baseHref: hostHref(),
    },
  ]);

  const [activeId, setActiveId] = createSignal<DemoKey>('workbench');
  const [presetQuery, setPresetQuery] = createSignal('');

  if (isBrowser) {
    onMount(() => {
      const q = new URLSearchParams(window.location.search).get('demo');
      if (q === 'workbench' || q === 'analysis' || q === 'three' || q === 'host') {
        setActiveId(q);
      }
    });
  }

  const active = createMemo(() => demos().find((d) => d.id === activeId()) ?? demos()[0]!);

  const selectDemo = (id: DemoKey) => {
    setActiveId(id);
    setPresetQuery('');
    if (isBrowser) {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('demo', id);
        window.history.replaceState(null, '', url.toString());
      } catch {
        /* noop */
      }
    }
  };

  const iframeSrc = createMemo(() => {
    const base = active().baseHref;
    const extra = active().id === 'workbench' && presetQuery() ? `&${presetQuery()}` : '';
    return `${base}?inDocs=1${extra}`;
  });

  const standaloneHref = createMemo(() => {
    const base = active().baseHref;
    return active().id === 'workbench' && presetQuery() ? `${base}?${presetQuery()}` : base;
  });

  return (
    <div class="demo-theater">
      <div class="demo-theater-top">
        <div class="demo-theater-tabs" role="tablist" aria-label="交互演示切换">
          <For each={demos()}>
            {(item) => (
              <button
                type="button"
                role="tab"
                aria-selected={activeId() === item.id}
                class="demo-theater-tab"
                classList={{ active: activeId() === item.id }}
                onClick={() => selectDemo(item.id)}
              >
                {item.label}
              </button>
            )}
          </For>
        </div>

        <div class="demo-theater-links">
          <a class="live-mini-btn" href={props.smartCityHref} target="_blank" rel="noreferrer">
            智慧城市 Showcase ↗
          </a>
          <a class="live-mini-btn" href={standaloneHref()} target="_blank" rel="noreferrer">
            独立全屏 ↗
          </a>
        </div>
      </div>

      <div class="demo-theater-sub">
        <span class="demo-theater-desc">{active().desc}</span>
        <Show when={active().presets}>
          {(list) => (
            <div class="live-btn-group">
              <For each={list()}>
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
          )}
        </Show>
      </div>

      <div class="demo-theater-viewport">
        <iframe
          class="demo-theater-iframe"
          src={iframeSrc()}
          title={active().label}
          loading="eager"
        />
      </div>
    </div>
  );
}
