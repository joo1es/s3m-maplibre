import { For, Show, createSignal } from 'solid-js';
import type { PageData } from '../lib/types';
import LiveStage from './LiveStage';
import ConfigStudio from './ConfigStudio';

const QUICK_ROUTES = [
  {
    index: '01',
    label: '快速开始',
    desc: 'MapLibre、纯 Three.js 与无打包器 CDN 三种接入方式。',
    href: './guide-getting-started.html',
  },
  {
    index: '02',
    label: '排错手册',
    desc: '406、模型悬空、近裁剪面裁切与移动端闪退定位。',
    href: './guide-troubleshooting.html',
  },
  {
    index: '03',
    label: '性能预算',
    desc: '顶点压缩、Hover 拾取缓存与四套场景推荐参数。',
    href: './guide-lod-budget.html#3-四大场景生产配方即抄即用',
  },
  {
    index: '04',
    label: 'API 参考',
    desc: '按领域筛选，或按 Ctrl+K 直搜任意配置项与方法。',
    href: './api-maplibre.html',
  },
];

export default function HomePage(props: { page: PageData }) {
  const tabs = () => props.page.home?.installTabs ?? [];
  const [tabIdx, setTabIdx] = createSignal(0);
  const [copiedCmd, setCopiedCmd] = createSignal(false);

  const activeCmd = () => tabs()[tabIdx()]?.cmd ?? 'npm install s3m-maplibre maplibre-gl three';

  const copyText = async (text: string, setter: (v: boolean) => void) => {
    try {
      await navigator.clipboard.writeText(text);
      setter(true);
      setTimeout(() => setter(false), 1600);
    } catch {
      /* 忽略无权限场景 */
    }
  };

  return (
    <div class="home-page">
      {/* Hero */}
      <section class="hero">
        <div class="hero-inner">
          <div class="hero-copy">
            <h1 class="hero-title">
              浏览器原生渲染
              <br />
              SuperMap S3M
            </h1>

            <p class="hero-desc">
              无需转 3D Tiles，直接在 MapLibre、Mapbox 或 Three.js 中解析渲染{' '}
              <code>.s3mb</code> / <code>.s3m</code> / <code>.s3mblock</code> 与 3D 高斯泼溅，内置拾取、着色、分析与 LOD 调度。
            </p>

            <div class="hero-actions">
              <a class="btn btn-primary" href="./guide-getting-started.html">
                快速开始
              </a>
              <a class="btn btn-secondary" href="./guide-demos.html">
                演示中心
              </a>
              <a class="btn btn-secondary" href="./smart-city.html">
                智慧城市
              </a>
              <a class="btn btn-ghost" href="./changelog.html">
                v{props.page.version}
              </a>
            </div>

            <Show when={tabs().length > 0}>
              <div class="install-box">
                <div class="install-tabs" role="tablist">
                  <For each={tabs()}>
                    {(t, i) => (
                      <button
                        type="button"
                        class="install-tab"
                        classList={{ active: tabIdx() === i() }}
                        onClick={() => setTabIdx(i())}
                      >
                        {t.label}
                      </button>
                    )}
                  </For>
                </div>
                <div class="install-cmd-row">
                  <code>
                    <span class="cmd-prompt">$</span> {activeCmd()}
                  </code>
                  <button
                    type="button"
                    class="install-copy"
                    classList={{ copied: copiedCmd() }}
                    onClick={() => copyText(activeCmd(), setCopiedCmd)}
                  >
                    {copiedCmd() ? '已复制' : '复制'}
                  </button>
                </div>
              </div>
            </Show>
          </div>

          <LiveStage preset="hero" demoHref={props.page.demoHref} />
        </div>
      </section>

      {/* Quick Directory Strip */}
      <section class="home-directory">
        <div class="home-container">
          <div class="intent-grid">
            <For each={QUICK_ROUTES}>
              {(item) => (
                <a class="intent-card" href={item.href}>
                  <div class="intent-meta">
                    <span class="intent-num">{item.index}</span>
                    <h3>{item.label}</h3>
                  </div>
                  <p>{item.desc}</p>
                </a>
              )}
            </For>
          </div>
        </div>
      </section>

      {/* Interactive Config Studio */}
      <section class="home-section home-section-alt">
        <div class="home-container">
          <div class="section-head">
            <h2>配置生成器</h2>
            <p>按运行宿主、数据形态与设备档位组合，直接生成可运行初始化代码。</p>
          </div>
          <ConfigStudio />
        </div>
      </section>

      {/* Packages + Demos */}
      <section class="home-section">
        <div class="home-container">
          <div class="section-head">
            <h2>双包架构与在线演示</h2>
            <p>内核与地图适配分离；以下演示均直连公开 S3M 服务。</p>
          </div>

          <div class="pkg-grid">
            <div class="pkg-card">
              <div class="pkg-head">
                <code>s3m-maplibre</code>
                <span class="pkg-ver">v{props.page.version}</span>
              </div>
              <p class="pkg-summary">
                MapLibre GL / Mapbox GL 原生自定义图层，负责椭球放置、相机同步、正交投影与近裁剪面自适应。
              </p>
              <div class="pkg-links">
                <a href="./guide-getting-started.html">快速开始 →</a>
                <a href="./api-maplibre.html">API 参考</a>
              </div>
            </div>

            <div class="pkg-card">
              <div class="pkg-head">
                <code>s3m-three</code>
                <span class="pkg-ver">v{props.page.threeVersion}</span>
              </div>
              <p class="pkg-summary">
                宿主无关的 Three.js 渲染与解析内核，提供 <code>S3MViewer</code>、<code>S3MTileset</code> 与底层解析器。
              </p>
              <div class="pkg-links">
                <a href="./guide-introduction.html#双包分界与选型">架构分界 →</a>
                <a href="./three.html">内核 API</a>
              </div>
            </div>
          </div>

          <div class="demo-grid">
            <a class="demo-card" href="./guide-demos.html">
              <span class="demo-card-badge">演示中心</span>
              <h3>综合数据集工作台</h3>
              <p>多数据集叠加、着色、棱线、单体拾取缓存与任意公有服务直连。</p>
            </a>

            <a class="demo-card" href="./guide-analysis-overlays.html">
              <span class="demo-card-badge">指南 · 分析</span>
              <h3>空间分析与覆盖物</h3>
              <p>逐项讲解量算、通视、剖切、天际线、可视域及飞线/范围罩。</p>
            </a>

            <a class="demo-card" href="./guide-three.html">
              <span class="demo-card-badge">指南 · Three.js</span>
              <h3>纯 Three.js 无地图</h3>
              <p>直接用 <code>S3MViewer</code> 驱动瓦片树，无地图引擎依赖。</p>
            </a>

            <a class="demo-card" href="./smart-city.html">
              <span class="demo-card-badge">Showcase</span>
              <h3>智慧城市 CBD</h3>
              <p>7 图层全量叠加、机位巡游、限高剖切与实时显存遥测。</p>
            </a>
          </div>
        </div>
      </section>

      <footer class="home-footer">
        <div class="home-container home-footer-inner">
          <span>© 2026 s3m-maplibre · Apache-2.0</span>
          <div class="home-footer-links">
            <a href="./guide-introduction.html">文档</a>
            <a href="./api-maplibre.html">MapLibre API</a>
            <a href="./three.html">Three API</a>
            <a href={props.page.repo} target="_blank" rel="noreferrer">GitHub</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
