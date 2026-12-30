import { Show, createSignal, onCleanup, onMount } from 'solid-js';

export type EmbeddedDemoId = 'workbench' | 'analysis' | 'three' | 'host';

const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

const DEMO_LABELS: Record<EmbeddedDemoId, { badge: string; fallbackTitle: string; fallbackDesc: string }> = {
  workbench: {
    badge: 'MapLibre',
    fallbackTitle: '综合数据集工作台',
    fallbackDesc: '多数据集叠加、着色、棱线、单体拾取缓存与公有服务直连。',
  },
  analysis: {
    badge: 'Analysis',
    fallbackTitle: '空间分析与覆盖物',
    fallbackDesc: '点击工具栏实时体验量算、通视、剖切、天际线与 360° 可视域。',
  },
  three: {
    badge: 'Three.js',
    fallbackTitle: '纯 Three.js 无地图调用',
    fallbackDesc: '零地图依赖，直接用 S3MViewer 与 OrbitControls 驱动瓦片树。',
  },
  host: {
    badge: 'Host',
    fallbackTitle: '宿主切换实时对照',
    fallbackDesc: '固定同一份 CBD 模型与机位，对比 MapLibre GL 与 Mapbox GL 版本差异。',
  },
};

/**
 * 正文内嵌交互演示组件：
 * - 通过 `?inDocs=1` 隐藏演示页自身的浮动顶栏，与文档单壳无缝融合；
 * - 滚动进入视口（IntersectionObserver）后自动懒加载，避免一进页面同时起多个 WebGL 上下文；
 * - 未加载时也可一键手动启动，右上角随时独立全屏打开。
 */
export default function EmbeddedDemo(props: {
  id: EmbeddedDemoId;
  query?: string;
  title?: string;
  desc?: string;
  demoHref: string;
  analysisHref: string;
  threeDemoHref: string;
}) {
  const meta = () => DEMO_LABELS[props.id] ?? DEMO_LABELS.workbench;
  const baseHref = () => {
    if (props.id === 'analysis') return props.analysisHref;
    if (props.id === 'three') return props.threeDemoHref;
    if (props.id === 'host') return props.demoHref.replace(/index\.html$/, 'host.html');
    return props.demoHref;
  };
  const getTheme = () =>
    isBrowser && document.documentElement.classList.contains('dark') ? 'dark' : 'light';
  const extraQuery = () => (props.query ? `&${props.query.replace(/^[?&]/, '')}` : '');
  const iframeSrc = () => `${baseHref()}?inDocs=1&theme=${getTheme()}${extraQuery()}`;
  const standaloneHref = () => (props.query ? `${baseHref()}?${props.query.replace(/^[?&]/, '')}` : baseHref());

  const [mounted, setMounted] = createSignal(false);
  const [reloadKey, setReloadKey] = createSignal(0);
  let shellRef: HTMLDivElement | undefined;
  let frameRef: HTMLIFrameElement | undefined;

  if (isBrowser) {
    onMount(() => {
      const mo = new MutationObserver(() => {
        try {
          frameRef?.contentWindow?.postMessage({ type: 's3m:theme', theme: getTheme() }, '*');
        } catch {
          /* noop */
        }
      });
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

      if (!shellRef || typeof IntersectionObserver === 'undefined') {
        setMounted(true);
        onCleanup(() => mo.disconnect());
        return;
      }
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            setMounted(true);
            io.disconnect();
          }
        },
        { rootMargin: '220px 0px' },
      );
      io.observe(shellRef);
      onCleanup(() => {
        io.disconnect();
        mo.disconnect();
      });
    });
  }

  return (
    <div ref={shellRef} class={`embed-demo embed-demo-${props.id}`}>
      <div class="embed-demo-head">
        <div class="embed-demo-meta">
          <span class={`embed-demo-badge badge-${props.id}`}>{meta().badge}</span>
          <div class="embed-demo-titles">
            <div class="embed-demo-title">{props.title || meta().fallbackTitle}</div>
            <div class="embed-demo-desc">{props.desc || meta().fallbackDesc}</div>
          </div>
        </div>
        <div class="embed-demo-actions">
          <Show when={mounted()}>
            <button
              type="button"
              class="live-mini-btn"
              onClick={() => setReloadKey((k) => k + 1)}
              title="重新加载演示"
            >
              重载
            </button>
          </Show>
          <a class="live-mini-btn" href={standaloneHref()} target="_blank" rel="noreferrer">
            独立全屏 ↗
          </a>
        </div>
      </div>

      <div class="embed-demo-viewport">
        <Show
          when={mounted()}
          fallback={
            <div class="embed-demo-placeholder">
              <div class="embed-demo-ph-title">交互式 WebGL2 实时演示</div>
              <p class="embed-demo-ph-desc">{props.desc || meta().fallbackDesc}</p>
              <button type="button" class="embed-demo-launch" onClick={() => setMounted(true)}>
                启动实时演示
              </button>
            </div>
          }
        >
          <Show when={reloadKey() >= 0} keyed>
            <iframe
              ref={frameRef}
              class="embed-demo-iframe"
              src={reloadKey() === 0 ? iframeSrc() : `${iframeSrc()}&r=${reloadKey()}`}
              title={props.title || meta().fallbackTitle}
              loading="lazy"
            />
          </Show>
        </Show>
      </div>
    </div>
  );
}
