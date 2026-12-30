import { Show, createSignal, onCleanup, onMount } from 'solid-js';

/**
 * 首页 Hero 白膜舞台：直接挂 canvas 用 s3m-three 渲染，不再 iframe 嵌入完整
 * MapLibre 工作台。模型解析脚本走动态 import（仅首页加载）。
 */
export default function HeroStage(props: { demoHref: string }) {
  let canvasRef: HTMLCanvasElement | undefined;
  let containerRef: HTMLDivElement | undefined;
  let handle: { resetView(): void; dispose(): void } | undefined;
  let disposed = false;
  const [ready, setReady] = createSignal(false);

  onMount(() => {
    const demoHref = props.demoHref;
    const dataUrl = demoHref.replace(/index\.html(?:[?#].*)?$/, 'data/CBD/cbd.scp');

    // 复用仓库静态 demo/hero.js（与 demo/three.js 同一套 importmap 相对路径），
    // 不走 Vite 打包：首页只加载这一份轻量脚本与 three/s3m-three，不引入 MapLibre 与完整工作台。
    const heroUrl = new URL('../demo/hero.js', document.baseURI).href;
    void import(/* @vite-ignore */ heroUrl)
      .then(({ mountWhiteModel }) => {
        if (disposed || !canvasRef || !containerRef) return;
        handle = mountWhiteModel({
          canvas: canvasRef,
          container: containerRef,
          configUrl: dataUrl,
          onReady: () => setReady(true),
        });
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
