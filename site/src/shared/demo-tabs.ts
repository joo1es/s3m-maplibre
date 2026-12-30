/**
 * 演示页的公共切换栏。
 *
 * 为什么不用 Solid 组件：三个演示页的技术形态不一样 ——
 *   · demo/index.html      Solid + SSR 的完整应用
 *   · demo/analysis.html   纯 TS，只加载 maplibre 和一个脚本
 *   · demo/three.html      手写静态页，连构建入口都没有
 * 共享成 Solid 组件等于给后两页各拖进一整套框架运行时。这里用原生 DOM，
 * 谁都能调一次 `mountDemoTabs('analysis')`。
 *
 * 加新演示时改这里一处就够了（three.html 那份是手写的，见文件底部说明）。
 */

export type DemoPageId = 'demo' | 'three' | 'analysis' | 'host';

interface DemoTab {
  id: DemoPageId;
  label: string;
  /** 产物里的文件名，三页同级 */
  file: string;
}

const TABS: DemoTab[] = [
  { id: 'demo', label: '数据集演示', file: 'index.html' },
  { id: 'host', label: '宿主切换', file: 'host.html' },
  { id: 'three', label: 'three.js', file: 'three.html' },
  { id: 'analysis', label: '空间分析', file: 'analysis.html' },
];

const DOCS_LABEL = '文档';

/**
 * 三个演示在产物里都在 demo/ 下，文档在 demo/ 的同级 docs/。
 *
 * dev 也照这个结构提供服务（见 vite.config 的 DEV_REDIRECTS），所以这里
 * 不需要判断「现在是 dev 还是产物」—— 那套判断以前要靠 import.meta.env.DEV，
 * 而这在静态页里取不到，判错就跳到一个 200 的文档站模板上，报「不是由 SSG 生成」。
 */
const DEMO_BASE = './';
const DOCS_HREF = '../docs/index.html';

const CSS = `
.demo-tabs {
  position: fixed;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 60;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border-radius: 999px;
  background: rgba(11, 21, 48, 0.84);
  border: 1px solid rgba(148, 175, 224, 0.24);
  box-shadow: 0 12px 32px -10px rgba(7, 32, 76, 0.45);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  font: 600 12.5px/1 "Manrope", "Inter", "MiSans", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
  white-space: nowrap;
}
.demo-tabs a {
  padding: 7px 14px;
  border-radius: 999px;
  color: #cbd8f0;
  text-decoration: none;
  transition: background 0.15s, color 0.15s;
}
.demo-tabs a:hover {
  color: #ffffff;
  background: rgba(59, 158, 255, 0.18);
}
.demo-tabs a.on {
  background: #0876fd;
  color: #ffffff;
  font-weight: 700;
  box-shadow: 0 4px 12px -2px rgba(8, 118, 253, 0.5);
}
/* 文档不是演示，用分隔线和弱一档的样式区分 */
.demo-tabs a.docs {
  margin-left: 4px;
  border-left: 1px solid rgba(148, 175, 224, 0.26);
  border-radius: 0 999px 999px 0;
  padding-left: 15px;
  color: #9cb2d9;
}
@media (prefers-color-scheme: light) {
  .demo-tabs {
    background: rgba(251, 252, 254, 0.9);
    border-color: rgba(7, 32, 76, 0.12);
    box-shadow: 0 10px 28px -10px rgba(7, 32, 76, 0.18);
  }
  .demo-tabs a { color: #3d4e75; }
  .demo-tabs a:hover { color: #07204c; background: #ecf3fe; }
  .demo-tabs a.on { color: #ffffff; background: #0876fd; }
  .demo-tabs a.docs { border-left-color: rgba(7, 32, 76, 0.12); color: #5a6b92; }
}
`;

/**
 * 在页面顶部挂一条切换栏。重复调用无副作用。
 *
 * 三页原本都没有横向入口：demo 页只有地图和面板，analysis 页连返回都没有，
 * three 页更是一进来就出不去。这条栏解决的就是「用户不知道还有别的演示」。
 */
export function mountDemoTabs(current: DemoPageId): void {
  if (typeof document === 'undefined') return;
  // 嵌入文档站时隐藏独立顶栏，把面板上移对齐并跟随文档站明暗主题，消除双层导航与割裂感
  if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('inDocs') === '1') {
    const params = new URLSearchParams(window.location.search);
    const applyDocsTheme = (t: string | null | undefined) => {
      const light = t === 'light';
      document.documentElement.classList.toggle('s3m-docs-light', light);
      document.documentElement.classList.toggle('s3m-docs-dark', !light);
    };
    document.documentElement.classList.add('s3m-in-docs');
    applyDocsTheme(params.get('theme') ?? 'light');
    window.addEventListener('message', (ev) => {
      if (ev.data && typeof ev.data === 'object' && ev.data.type === 's3m:theme') {
        applyDocsTheme(ev.data.theme);
      }
    });
    if (!document.getElementById('demo-indocs-style')) {
      const style = document.createElement('style');
      style.id = 'demo-indocs-style';
      style.textContent = `
        html.s3m-in-docs .demo-tabs { display: none !important; }
        html.s3m-in-docs #panel,
        html.s3m-in-docs .panel,
        html.s3m-in-docs #toolbar,
        html.s3m-in-docs #bar,
        html.s3m-in-docs #sky { top: 14px !important; }
        html.s3m-in-docs #toolbar { max-width: calc(100% - 74px) !important; }
        html.s3m-in-docs #panel,
        html.s3m-in-docs .panel { max-height: calc(100% - 28px) !important; }
        html.s3m-in-docs #hint { display: none !important; }
        html.s3m-in-docs.s3m-docs-light #toolbar,
        html.s3m-in-docs.s3m-docs-light #hud,
        html.s3m-in-docs.s3m-docs-light #bar,
        html.s3m-in-docs.s3m-docs-light #sky,
        html.s3m-in-docs.s3m-docs-light .card {
          background: rgba(255, 255, 255, 0.92) !important;
          border-color: #e6eaf2 !important;
          color: #1a2748 !important;
          box-shadow: 0 8px 24px -10px rgba(7, 32, 76, 0.14) !important;
        }
        html.s3m-in-docs.s3m-docs-light #toolbar button {
          background: #f5f8fe !important;
          border-color: #dce4f2 !important;
          color: #1a2748 !important;
        }
        html.s3m-in-docs.s3m-docs-light #toolbar button.on {
          background: #0876fd !important;
          border-color: #0876fd !important;
          color: #ffffff !important;
        }
        html.s3m-in-docs.s3m-docs-light #bar h1,
        html.s3m-in-docs.s3m-docs-light #hud b { color: #0758b8 !important; }
        html.s3m-in-docs.s3m-docs-light #bar select,
        html.s3m-in-docs.s3m-docs-light #bar input {
          background: #ffffff !important;
          border-color: #dce4f2 !important;
          color: #07204c !important;
        }
        html.s3m-in-docs.s3m-docs-light #bar .presets button {
          background: #f5f8fe !important;
          border-color: #dce4f2 !important;
          color: #3d4e75 !important;
        }
        html.s3m-in-docs.s3m-docs-light #bar .presets button.active {
          background: #0876fd !important;
          border-color: #0876fd !important;
          color: #ffffff !important;
        }
      `;
      document.head.appendChild(style);
    }
    return;
  }
  if (document.querySelector('.demo-tabs')) return;

  if (!document.getElementById('demo-tabs-style')) {
    const style = document.createElement('style');
    style.id = 'demo-tabs-style';
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  const nav = document.createElement('nav');
  nav.className = 'demo-tabs';
  nav.setAttribute('aria-label', '演示切换');
  nav.innerHTML = [
    ...TABS.map((tab) => {
      const on = tab.id === current;
      return `<a href="${DEMO_BASE}${tab.file}"${on ? ' class="on" aria-current="page"' : ''}>${tab.label}</a>`;
    }),
    `<a class="docs" href="${DOCS_HREF}">${DOCS_LABEL}</a>`,
  ].join('');
  document.body.appendChild(nav);
}
