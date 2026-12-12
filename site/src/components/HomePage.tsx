import { For, Show, createSignal } from 'solid-js';
import type { PageData } from '../lib/types';

const LEARNING_STEPS = [
  {
    step: '01',
    tag: '起步 · 5 分钟',
    title: '安装与第一个三维图层',
    desc: '选择适合的包形态（MapLibre / 纯 Three.js / 无打包器直引），15 行代码把线上 S3M 模型挂进场景。',
    href: './guide-getting-started.html',
  },
  {
    step: '02',
    tag: '核心概念',
    title: '数据源、坐标与 LOD 预算',
    desc: '摸清 iServer 四种数据形态、ENU→墨卡托精放置、非阻塞首帧与显存三重软上限。',
    href: './guide-datasources.html',
  },
  {
    step: '03',
    tag: '进阶能力',
    title: '着色、拾取、分析与动画',
    desc: '8 种着色模式、4 种棱线、GPU 单体拾取、空间量算/通视/剖切、万级 GPU 路径动画与正交投影。',
    href: './guide-styling.html',
  },
  {
    step: '04',
    tag: '权威查询',
    title: '双包完整 API 参考',
    desc: '按模块整理的 s3m-maplibre 图层与 s3m-three 渲染内核全部类、方法、配置表与边界说明。',
    href: './api-maplibre.html',
  },
];

const FEATURES = [
  {
    icon: '⚡',
    title: '原生解析全版本 S3M',
    desc: '浏览器内直读 .s3mb (v2/v3/v3.01)、.s3m (S3M 1.x) 与 .s3mblock 图集分包，原生解码 MeshOpt、Draco、CRN、DXT 与 3D 高斯泼溅，无需转 3D Tiles。',
  },
  {
    icon: '🧩',
    title: '双包解耦 · 宿主无关',
    desc: 's3m-three 是零地图依赖的纯 three.js 渲染内核；s3m-maplibre 专注 MapLibre / Mapbox 逐帧投影协作，纯 3D 与 GIS 场景各取所需。',
  },
  {
    icon: '🎯',
    title: 'GPU 单体拾取与业务驱动',
    desc: '内置 PickID 离屏拾取与跨瓦片选中高亮重放，支持按 SMID 批量显隐、变色、抬高与业务属性着色，万级单体交互零掉帧。',
  },
  {
    icon: '📐',
    title: '三维空间分析与覆盖物',
    desc: '开箱提供距离/面积量算、通视、剖切、天际线、可视域、3D 物理地表基坑开挖，以及飞线/范围罩等三维覆盖物与后处理接管。',
  },
  {
    icon: '🧭',
    title: '高精度坐标与正交投影',
    desc: '内置逐瓦片 WGS84 椭球精放置、无地理参考锚点覆盖、多档贴地对齐，以及局部/全局正交投影与近裁剪面防裁切。',
  },
  {
    icon: '🚀',
    title: '生产级调度与显存控制',
    desc: '独立 Web Worker 解析组装、lazyRoots 按需加载、nonBlockingInit 非阻塞首帧、make-before-break 无洞切换与面数/显存预算刹车。',
  },
];

export default function HomePage(props: { page: PageData }) {
  const tabs = () => props.page.home?.installTabs ?? [];
  const [tabIdx, setTabIdx] = createSignal(0);
  const [copiedCmd, setCopiedCmd] = createSignal(false);
  const [copiedCode, setCopiedCode] = createSignal(false);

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
      {/* Hero Section */}
      <section class="hero">
        <div class="hero-bg" aria-hidden="true" />
        <div class="hero-inner">
          <div class="hero-copy">
            <a class="hero-pill" href="./guide-introduction.html">
              <span class="hero-pill-dot" />
              <span>v{props.page.version} · 已通过全网 800+ 公开 S3M 数据集实测</span>
              <span aria-hidden="true">→</span>
            </a>

            <h1 class="hero-title">
              浏览器原生渲染
              <span class="hero-title-accent">SuperMap S3M</span>
              三维场景
            </h1>

            <p class="hero-desc">
              无需预处理转换 3D Tiles，直接在 MapLibre、Mapbox 或纯 Three.js 中解析并流畅渲染
              <code>.s3mb</code> / <code>.s3m</code> / <code>.s3mblock</code> 与 3D 高斯泼溅，内置单体拾取、着色、空间分析与完整 LOD 调度。
            </p>

            <div class="hero-actions">
              <a class="btn btn-primary" href="./guide-getting-started.html">
                <span>5 分钟快速开始</span>
                <span aria-hidden="true">→</span>
              </a>
              <a class="btn btn-secondary" href="./guide-introduction.html">
                阅读渐进指南
              </a>
              <a class="btn btn-ghost" href={props.page.demoHref}>
                在线交互演示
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

          <Show when={props.page.home?.heroCode}>
            {(heroCode) => (
              <div class="hero-code-card">
                <div class="hero-code-head">
                  <div class="window-dots" aria-hidden="true">
                    <span /><span /><span />
                  </div>
                  <span class="hero-code-file">{heroCode().filename}</span>
                  <button
                    type="button"
                    class="copy-btn hero-copy-btn"
                    classList={{ copied: copiedCode() }}
                    onClick={() => copyText(heroCode().raw, setCopiedCode)}
                  >
                    {copiedCode() ? '已复制' : '复制'}
                  </button>
                </div>
                <div class="hero-code-body" innerHTML={heroCode().html} />
              </div>
            )}
          </Show>
        </div>
      </section>

      {/* Progressive Learning Path */}
      <section class="home-section">
        <div class="home-container">
          <div class="section-head">
            <span class="section-eyebrow">PROGRESSIVE LEARNING PATH</span>
            <h2>按渐进路线阅读，从零跑通到生产调优</h2>
            <p>不再一上来被上千行 API 参数淹没——按顺序读完前两步，即可掌握 90% 日常开发场景。</p>
          </div>

          <div class="path-grid">
            <For each={LEARNING_STEPS}>
              {(item) => (
                <a class="path-card" href={item.href}>
                  <div class="path-card-top">
                    <span class="path-step">{item.step}</span>
                    <span class="path-tag">{item.tag}</span>
                  </div>
                  <h3>{item.title}</h3>
                  <p>{item.desc}</p>
                  <span class="path-more">进入阅读 →</span>
                </a>
              )}
            </For>
          </div>
        </div>
      </section>

      {/* Capabilities Matrix */}
      <section class="home-section home-section-alt">
        <div class="home-container">
          <div class="section-head">
            <span class="section-eyebrow">CAPABILITIES</span>
            <h2>为真实工程场景打磨的全套三维能力</h2>
            <p>覆盖从二进制解析、坐标投影到业务可视化分析的完整链路，全部开源可控。</p>
          </div>

          <div class="feature-grid">
            <For each={FEATURES}>
              {(f) => (
                <div class="feature-card">
                  <div class="feature-icon" aria-hidden="true">{f.icon}</div>
                  <h3>{f.title}</h3>
                  <p>{f.desc}</p>
                </div>
              )}
            </For>
          </div>
        </div>
      </section>

      {/* Architecture: Two Packages */}
      <section class="home-section">
        <div class="home-container">
          <div class="section-head">
            <span class="section-eyebrow">ARCHITECTURE</span>
            <h2>清晰的双包架构：按需选型</h2>
            <p>底层内核与地图适配彻底解耦，既可以作为 MapLibre 图层，也可以直接放进纯 Three.js 场景。</p>
          </div>

          <div class="pkg-grid">
            <div class="pkg-card pkg-card-accent">
              <div class="pkg-head">
                <code>s3m-maplibre</code>
                <span class="pkg-ver">v{props.page.version}</span>
              </div>
              <p class="pkg-summary">
                <strong>MapLibre GL JS / Mapbox GL JS 原生自定义图层。</strong>
                封装墨卡托投影换算、逐帧相机协作、多数据集地理配准、全局正交投影与近裁剪面自适应。
              </p>
              <ul class="pkg-list">
                <li>开箱对接 MapLibre v4 / v5 与 Mapbox GL v2 / v3</li>
                <li>自动读取地图坐标与相机，零矩阵手算</li>
                <li>内置 <code>S3MLayer</code> 完整透传内核能力</li>
              </ul>
              <div class="pkg-links">
                <a href="./guide-getting-started.html">快速开始 →</a>
                <a href="./api-maplibre.html">查看 API 参考</a>
              </div>
            </div>

            <div class="pkg-card">
              <div class="pkg-head">
                <code>s3m-three</code>
                <span class="pkg-ver">v{props.page.threeVersion}</span>
              </div>
              <p class="pkg-summary">
                <strong>宿主无关的 Three.js S3M 渲染与解析内核。</strong>
                不依赖任何地图库，提供 <code>S3MViewer</code>、<code>S3MTileset</code> 与底层 <code>parseS3MB</code> 解析器。
              </p>
              <ul class="pkg-list">
                <li>独立用于纯 Three.js / React Three Fiber / 数字孪生场景</li>
                <li>直接调用底层 <code>parseS3MB</code> / <code>parseS3M1</code> / <code>parseS3MBlock</code></li>
                <li>支持自定义 <code>GeoAdapter</code> 接入任意地图引擎</li>
              </ul>
              <div class="pkg-links">
                <a href="./guide-introduction.html#双包分界与选型">了解架构分界 →</a>
                <a href="./three.html">查看内核 API</a>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Demos Showcase */}
      <section class="home-section home-section-alt">
        <div class="home-container">
          <div class="section-head">
            <span class="section-eyebrow">INTERACTIVE DEMOS</span>
            <h2>在线交互演示中心</h2>
            <p>全部演示直接连接公开 S3M 服务，可在浏览器中实时切换着色、拾取、正交与空间分析。</p>
          </div>

          <div class="demo-grid">
            <a class="demo-card" href={props.page.demoHref}>
              <div class="demo-card-badge">MapLibre</div>
              <h3>综合数据集工作台</h3>
              <p>多数据集叠加、8 种着色模式、4 种棱线、单体拾取、可调光照、天地图底图与任意公有服务 URL 直连。</p>
              <span class="demo-card-cta">打开演示 →</span>
            </a>

            <a class="demo-card" href={props.page.analysisHref}>
              <div class="demo-card-badge">Analysis</div>
              <h3>空间分析与三维覆盖物</h3>
              <p>距离/面积量算、通视、剖切、天际线、可视域，以及飞线、范围罩、自定义发光体等覆盖物实战。</p>
              <span class="demo-card-cta">打开演示 →</span>
            </a>

            <a class="demo-card" href={props.page.threeDemoHref}>
              <div class="demo-card-badge">Three.js</div>
              <h3>纯 Three.js 无地图场景</h3>
              <p>不引入任何地图引擎，直接用 <code>s3m-three</code> 的 <code>S3MViewer</code> 驱动瓦片树与 OrbitControls。</p>
              <span class="demo-card-cta">打开演示 →</span>
            </a>

            <a class="demo-card demo-card-highlight" href={props.page.smartCityHref}>
              <div class="demo-card-badge">Showcase</div>
              <h3>智慧城市数字孪生</h3>
              <p>北京 CBD 七数据集全量叠加、五幕自动镜头巡游、水面反射质感、体积雾与辉光后处理完整范例。</p>
              <span class="demo-card-cta">进入 Showcase →</span>
            </a>
          </div>
        </div>
      </section>

      <footer class="home-footer">
        <div class="home-container home-footer-inner">
          <span>© 2026 s3m-maplibre · Apache-2.0 开源协议</span>
          <div class="home-footer-links">
            <a href="./guide-introduction.html">文档指南</a>
            <a href="./api-maplibre.html">MapLibre API</a>
            <a href="./three.html">Three 内核 API</a>
            <a href={props.page.repo} target="_blank" rel="noreferrer">GitHub</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
