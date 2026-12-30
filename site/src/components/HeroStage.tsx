import { Show, createSignal, onCleanup, onMount } from 'solid-js';

export default function HeroStage(props: { demoHref: string }) {
  let canvasRef: HTMLCanvasElement | undefined;
  let containerRef: HTMLDivElement | undefined;
  let handle: { resetView(): void; dispose(): void } | undefined;
  let disposed = false;
  const [ready, setReady] = createSignal(false);

  onMount(() => {
    const demoHref = props.demoHref;
    const dataUrl = demoHref.replace(/index\.html(?:[?#].*)?$/, 'data/CBD/cbd.scp');

    // 只有首页加载 demo/hero.js；它内部再拉 s3m-three 浏览器直引包（单请求）。
    // 不依赖宿主 chunk 预先加载 SDK，缓存错配时也不会出现 globalThis.S3M undefined。
    const heroUrl = new URL('../demo/hero.js', document.baseURI).href;
    void import(/* @vite-ignore */ heroUrl)
      .then(({ mountWhiteModel }) => {
        if (disposed || !canvasRef || !containerRef) return undefined;
        return mountWhiteModel({
          canvas: canvasRef,
          container: containerRef,
          configUrl: dataUrl,
          onReady: () => setReady(true),
        });
      })
      .then((instance: { resetView(): void; dispose(): void } | undefined) => {
        if (!instance) return;
        if (disposed) instance.dispose();
        else handle = instance;
      })
      .catch((err) => {
        console.warn('[hero] white model load failed', err);
      });

    onCleanup(() => {
      disposed = true;
      handle?.dispose();
      handle = undefined;
    });
  });

  return (
    <div class="live-stage live-stage-hero">
      <div class="live-stage-canvas-col">
        <div class="live-viewport-wrap" ref={containerRef}>
          <canvas
            ref={canvasRef}
            class="live-hero-canvas"
            role="img"
            aria-label="北京 CBD 白膜实时三维预览，可拖拽旋转、滚轮缩放"
          />
          <Show when={!ready()}>
            <div class="live-hero-loading">正在加载白膜…</div>
          </Show>
          <div class="live-float-tools">
            <button
              type="button"
              class="live-float-btn"
              onClick={() => handle?.resetView()}
              title="重置视角"
            >
              重置
            </button>
            <a
              class="live-float-btn"
              href={props.demoHref}
              target="_blank"
              rel="noreferrer"
              title="打开完整演示"
            >
              ↗
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
