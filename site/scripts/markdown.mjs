/**
 * 多页渐进式文档站 Markdown 渲染引擎与站点目录（构建期在 Node 中运行）。
 *
 * 支持特性：
 * - Shiki 双主题代码高亮（亮/暗纯 CSS 切换）+ 语言/文件名标题栏 + 一键复制
 * - GitHub / VitePress 风格 Callout（> [!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION]）
 * - 代码标签页（::: code-group ... :::）
 * - 自动生成锚点、本页大纲（h2/h3）、预计阅读时长、上一篇/下一篇渐进链
 * - 全站跨页搜索索引（search-index.json）
 */
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import MarkdownIt from 'markdown-it';
import { createHighlighter } from 'shiki';
import { buildChangelogPage } from './changelog.mjs';
import { extractApiReference } from './extract-api.mjs';

export const SHIKI_THEMES = { light: 'github-dark', dark: 'github-dark' };

const HIGHLIGHT_LANGS = [
  'ts',
  'tsx',
  'js',
  'jsx',
  'bash',
  'sh',
  'json',
  'html',
  'css',
  'diff',
  'yaml',
  'sql',
  'xml',
  'glsl',
];

export const REPO_URL = 'https://github.com/joo1es/s3m-maplibre';

/** 顶栏主导航：每个大模块独立拥有自己的子菜单（Sidebar 按模块作用域过滤） */
export const TOP_NAV = [
  { label: '指南', href: './guide-introduction.html', section: '指南' },
  { label: '演示中心', href: './guide-demos.html', section: '实战演示' },
  { label: 'API 参考', href: './api-maplibre.html', section: 'API 参考' },
  { label: '智慧城市', href: './smart-city.html', section: '智慧城市' },
  { label: '更新日志', href: './changelog.html', section: '更新日志' },
];

/** 全站页面清单：按渐进阅读顺序排列 */
export const PAGES = [
  {
    entry: 'index.html',
    layout: 'home',
    section: '首页',
    md: null,
    title: 'S3M for MapLibre & Three.js — 原生浏览器三维瓦片渲染引擎',
    pageTitle: '首页',
    description:
      '浏览器原生解析 SuperMap S3M / S3MB / S3MBlock / 3DGS 三维瓦片，无需转换 3D Tiles，开箱支持 MapLibre、Mapbox 与纯 Three.js。',
  },
  // ── 起步 ──
  {
    entry: 'guide-introduction.html',
    layout: 'doc',
    section: '起步',
    md: 'site/docs/guide-introduction.md',
    title: '简介与技术选型',
    pageTitle: '简介与技术选型',
    description: '了解 s3m-maplibre 与 s3m-three 的设计定位、双包边界、数据格式支持与宿主版本矩阵。',
  },
  {
    entry: 'guide-getting-started.html',
    layout: 'doc',
    section: '起步',
    md: 'site/docs/guide-getting-started.md',
    title: '5 分钟快速开始',
    pageTitle: '5 分钟快速开始',
    description: '从安装到运行你的第一个 S3M 三维图层，覆盖 MapLibre、纯 Three.js 与无打包器浏览器直引。',
  },
  {
    entry: 'guide-three.html',
    layout: 'doc',
    section: '起步',
    md: 'site/docs/guide-three.md',
    title: '纯 Three.js 无地图接入',
    pageTitle: '纯 Three.js 无地图接入',
    description: '零地图引擎依赖，直接使用 s3m-three 的 S3MViewer 驱动瓦片树与 OrbitControls，含实时演示与 ENU/MVP 矩阵说明。',
  },
  // ── 核心概念 ──
  {
    entry: 'guide-datasources.html',
    layout: 'doc',
    section: '核心概念',
    md: 'site/docs/guide-datasources.md',
    title: '数据源与 S3M 服务形态',
    pageTitle: '数据源与 S3M 服务形态',
    description: '厘清 iServer Realspace 服务的四种数据形态、混合服务识别、非阻塞首帧初始化与服务鉴权。',
  },
  {
    entry: 'guide-hosts.html',
    layout: 'doc',
    section: '核心概念',
    md: 'site/docs/guide-hosts.md',
    title: '多宿主引擎对照',
    pageTitle: '多宿主引擎对照',
    description: '固定同一份 CBD 模型与机位，实时对比 MapLibre GL（v4/v5/v6）与 Mapbox GL（v2/v3）的差异与适配要点。',
  },
  {
    entry: 'guide-coordinates.html',
    layout: 'doc',
    section: '核心概念',
    md: 'site/docs/guide-coordinates.md',
    title: '坐标系、锚点与高程对齐',
    pageTitle: '坐标系、锚点与高程对齐',
    description: '深入 ENU 到 Web 墨卡托的坐标链路、单瓦片精放置、无地理参考锚点覆盖与贴地对齐策略。',
  },
  {
    entry: 'guide-lod-budget.html',
    layout: 'doc',
    section: '核心概念',
    md: 'site/docs/guide-lod-budget.md',
    title: '瓦片调度、LOD 与性能调优',
    pageTitle: '瓦片调度、LOD 与性能调优',
    description: '掌握按需根加载、无洞切换、三重显存预算、Web Worker 解码与移动端低配调优指南。',
  },
  // ── 进阶能力 ──
  {
    entry: 'guide-styling.html',
    layout: 'doc',
    section: '进阶能力',
    md: 'site/docs/guide-styling.md',
    title: '着色模式、棱线与光照',
    pageTitle: '着色模式、棱线与光照',
    description: '8 种着色模式、4 种棱线绘制算法、可调 PBR 光照、数据集独立样式与水面特效配置。',
  },
  {
    entry: 'guide-picking-features.html',
    layout: 'doc',
    section: '进阶能力',
    md: 'site/docs/guide-picking-features.md',
    title: '单体拾取与业务字段',
    pageTitle: '单体拾取与业务字段',
    description: '基于 GPU PickID 的零卡顿单体点选、跨瓦片高亮重放、单体显隐抬高与业务属性驱动着色。',
  },
  {
    entry: 'guide-animation.html',
    layout: 'doc',
    section: '进阶能力',
    md: 'site/docs/guide-animation.md',
    title: '动画、过渡与路径运动',
    pageTitle: '动画、过渡与路径运动',
    description: '样式与棱线平滑过渡、单体生长动画、CPU 路径跟随、万级 GPU 实例化路径动画与双纹理交叉淡化。',
  },
  {
    entry: 'guide-analysis-overlays.html',
    layout: 'doc',
    section: '进阶能力',
    md: 'site/docs/guide-analysis-overlays.md',
    title: '空间分析、覆盖物与后处理',
    pageTitle: '空间分析、覆盖物与后处理',
    description: '量算/通视/剖切/天际线/可视域分析、物理地表与基坑开挖、三维覆盖物挂接及自定义后处理上屏。',
  },
  {
    entry: 'guide-projection-camera.html',
    layout: 'doc',
    section: '进阶能力',
    md: 'site/docs/guide-projection-camera.md',
    title: '投影模式与相机协作',
    pageTitle: '投影模式与相机协作',
    description: '局部/全局正交投影、深度缓冲策略、近裁剪面防裁切与截图/自动化等待空闲接口。',
  },
  // ── 实战演示 ──
  {
    entry: 'guide-demos.html',
    layout: 'doc',
    section: '实战演示',
    md: 'site/docs/guide-demos.md',
    title: '交互演示与调试参数',
    pageTitle: '交互演示与调试参数',
    description: '四个在线交互演示的导览说明，以及常用 URL 调试参数（底图、预算、正交、棱线、压缩与拾取缓存）速查。',
  },
  {
    entry: 'guide-troubleshooting.html',
    layout: 'doc',
    section: '实战演示',
    md: 'site/docs/guide-troubleshooting.md',
    title: '常见问题与排错指南',
    pageTitle: '常见问题与排错',
    description: '按症状速查：模型不显示 / 406、悬空与偏移、贴近裁切、移动端闪退、底图遮挡、拾取偏位与 401 续期。',
  },
  // ── API 参考（直接复用包内权威 API.md，单一真相源） ──
  {
    entry: 'api-maplibre.html',
    layout: 'doc',
    section: 'API 参考',
    md: 'packages/s3m-maplibre/docs/API.md',
    badge: '图层',
    title: 's3m-maplibre API 参考',
    pageTitle: 's3m-maplibre API',
    description: 'S3MLayer 完整构造选项、数据集管理、样式、拾取、动画、覆盖物与正交投影 API 参考。',
  },
  {
    entry: 'three.html',
    layout: 'doc',
    section: 'API 参考',
    md: 'packages/s3m-three/docs/API.md',
    badge: '内核',
    title: 's3m-three API 参考',
    pageTitle: 's3m-three 内核 API',
    description: '宿主无关的 S3MViewer、parseS3MB、S3MTileset、空间分析、动画调度器与性能调优完整 API 参考。',
  },
  {
    entry: 'api-reference.html',
    layout: 'doc',
    kind: 'api-ref',
    section: 'API 参考',
    md: null,
    badge: 'TS',
    title: '源码符号与类型参考',
    pageTitle: '源码符号参考',
    description: '由 TypeScript 源码与 JSDoc 自动提取的双包完整导出清单、方法签名、接口字段与源码行号。',
  },
  // ── 智慧城市 Showcase（顶栏独立大模块，不占指南侧栏） ──
  {
    entry: 'smart-city.html',
    layout: 'doc',
    section: '智慧城市',
    md: null,
    kind: 'smart-city',
    title: '智慧城市 CBD Showcase · s3m-maplibre',
    pageTitle: '智慧城市',
    description: '北京 CBD 七数据集全量叠加、机位巡游、光照氛围、限高剖切与实时显存遥测 Showcase。',
  },
  // ── 更新日志（构建期从 Git Tag + Commit 自动生成） ──
  {
    entry: 'changelog.html',
    layout: 'doc',
    section: '更新日志',
    md: null,
    kind: 'changelog',
    title: '更新日志',
    pageTitle: '更新日志',
    description: '基于 Git Tag 与提交历史自动生成的正式发版变更记录，涵盖 s3m-maplibre 与 s3m-three 全量发布历史。',
  },
];

/** 构造侧栏分组树（不包含首页与独立全屏 Showcase） */
export function buildNavSections() {
  const map = new Map();
  for (const p of PAGES) {
    if (p.layout === 'home' || p.kind === 'smart-city') continue;
    if (!map.has(p.section)) map.set(p.section, []);
    map.get(p.section).push({
      title: p.pageTitle,
      href: `./${p.entry}`,
      ...(p.badge ? { badge: p.badge } : {}),
    });
  }
  return [...map.entries()].map(([title, items]) => ({ title, items }));
}

const LINK_REWRITES = [
  [/href="\.\.\/s3m-three\/docs\/API\.md/g, 'href="./three.html'],
  [/href="\.\.\/\.\.\/s3m-three\/docs\/API\.md/g, 'href="./three.html'],
  [/href="\.\.\/s3m-maplibre\/docs\/API\.md/g, 'href="./api-maplibre.html'],
  [/href="\.\.\/\.\.\/s3m-maplibre\/docs\/API\.md/g, 'href="./api-maplibre.html'],
  [/href="\.\/(guide-[a-z0-9-]+|api-maplibre|three)\.md/g, 'href="./$1.html'],
  // 兼容包内 API.md 里按 GitHub slug 写的双连字符跨页锚点与 FORMAT-NOTES 内部笔记链接
  [/href="\.\/three\.html#%E7%A7%BB%E5%8A%A8%E7%AB%AF--%E5%B7%AE%E8%AE%BE%E5%A4%87"/g, 'href="./three.html#%E7%A7%BB%E5%8A%A8%E7%AB%AF-%E5%B7%AE%E8%AE%BE%E5%A4%87"'],
  [/href="\.\/three\.html#%E4%B8%89%E7%BB%B4%E7%A9%BA%E9%97%B4%E5%88%86%E6%9E%90%E9%87%8F%E7%AE%97--%E9%80%9A%E8%A7%86--%E8%A3%81%E5%89%AA"/g, 'href="./three.html#%E4%B8%89%E7%BB%B4%E7%A9%BA%E9%97%B4%E5%88%86%E6%9E%90%E9%87%8F%E7%AE%97-%E9%80%9A%E8%A7%86-%E8%A3%81%E5%89%AA"'],
  [/href="\.\/FORMAT-NOTES\.md[^"]*"/g, 'href="./guide-datasources.html"'],
];

const CALLOUT_META = {
  NOTE: { cls: 'note', title: '说明' },
  TIP: { cls: 'tip', title: '提示' },
  IMPORTANT: { cls: 'important', title: '重要' },
  WARNING: { cls: 'warning', title: '注意' },
  CAUTION: { cls: 'caution', title: '警告' },
};

/** 兼容旧 slug 规则，保证 md 内手写锚点全部有效 */
export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function plainTextOf(inline) {
  if (!inline) return '';
  if (!inline.children) return (inline.content ?? '').trim();
  let out = '';
  for (const child of inline.children) {
    if (child.type === 'text' || child.type === 'code_inline') out += child.content;
  }
  return out.trim();
}

function escapeHtml(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 估算阅读分钟数 */
function estimateReadMinutes(mdText) {
  const codeBlocks = mdText.match(/```[\s\S]*?```/g) || [];
  const codeLines = codeBlocks.reduce((s, b) => s + b.split('\n').length, 0);
  const prose = mdText.replace(/```[\s\S]*?```/g, '');
  const cnChars = (prose.match(/[\u4e00-\u9fa5]/g) || []).length;
  const enWords = (prose.replace(/[\u4e00-\u9fa5]/g, ' ').match(/[A-Za-z0-9_]+/g) || []).length;
  const mins = Math.ceil((cnChars / 360) + (enWords / 220) + (codeLines / 45));
  return Math.max(1, mins);
}

/**
 * 预处理 `::: code-group ... :::` 容器为自定义 HTML 占位，
 * 交给 markdown-it 的 fence 渲染后再组装成可切换标签页。
 */
function preprocessCodeGroups(source, renderFence) {
  const re = /^::: ?code-group\s*\r?\n([\s\S]*?)^:::\s*$/gm;
  return source.replace(re, (_, body) => {
    const blocks = [];
    const fenceRe = /```([^\r\n]*)\r?\n([\s\S]*?)```/g;
    let m;
    while ((m = fenceRe.exec(body)) !== null) {
      const info = m[1].trim();
      const code = m[2];
      const titleMatch = info.match(/\[([^\]]+)\]/);
      const lang = info.replace(/\[[^\]]+\]/, '').trim().split(/\s+/)[0] || '';
      const label = titleMatch ? titleMatch[1] : (lang || `Tab ${blocks.length + 1}`);
      blocks.push({ lang, label, code });
    }
    if (!blocks.length) return body;

    const tabs = blocks
      .map(
        (b, i) =>
          `<button type="button" class="cg-tab${i === 0 ? ' active' : ''}" data-cg-idx="${i}">${escapeHtml(b.label)}</button>`,
      )
      .join('');
    const panels = blocks
      .map(
        (b, i) =>
          `<div class="cg-panel${i === 0 ? ' active' : ''}" data-cg-idx="${i}">${renderFence(b.lang, b.code, '')}</div>`,
      )
      .join('');

    return `\n<div class="code-group"><div class="cg-tabs" role="tablist">${tabs}</div><div class="cg-panels">${panels}</div></div>\n`;
  });
}

/** 将 Markdown 渲染后的 GitHub Alert blockquote 升级为美观的 Callout */
function upgradeCallouts(html) {
  return html.replace(
    /<blockquote>\s*<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:<br\s*\/?>|\r?\n)?\s*([\s\S]*?)<\/blockquote>/g,
    (_, kind, rest) => {
      const meta = CALLOUT_META[kind] ?? CALLOUT_META.NOTE;
      // 如果第一段在 [!KIND] 后面紧跟了内容，保持为 <p>...</p>；如果空了则去掉空 <p></p>
      const cleaned = rest.replace(/^<\/p>\s*/, '');
      const body = cleaned.startsWith('<p>') || cleaned.startsWith('<ul>') || cleaned.startsWith('<ol>')
        ? cleaned
        : `<p>${cleaned}`;
      return (
        `<div class="callout callout-${meta.cls}">` +
        `<div class="callout-title"><span class="callout-dot" aria-hidden="true"></span>${meta.title}</div>` +
        `<div class="callout-body">${body}</div>` +
        `</div>`
      );
    },
  );
}

/** 将行内 LaTeX ($...$) 转为零依赖的语义数学 HTML，避免 API 文档出现原始 $ 与反斜杠 */
function renderInlineMathHtml(expr) {
  let s = escapeHtml(expr.trim());
  // 常见希腊字母与运算符
  s = s
    .replace(/\\varphi/g, 'φ')
    .replace(/\\phi/g, 'φ')
    .replace(/\\pi/g, 'π')
    .replace(/\\Delta/g, 'Δ')
    .replace(/\\theta/g, 'θ')
    .replace(/\\alpha/g, 'α')
    .replace(/\\beta/g, 'β')
    .replace(/\\cdot/g, '·')
    .replace(/\\times/g, '×')
    .replace(/\\approx/g, '≈')
    .replace(/\\le/g, '≤')
    .replace(/\\ge/g, '≥')
    .replace(/\\pm/g, '±')
    .replace(/\\infty/g, '∞')
    .replace(/\\(sin|cos|tan|log|ln|max|min)/g, '$1')
    .replace(/\\sqrt\{([^{}]+)\}/g, '√($1)')
    .replace(/\^\{([^{}]+)\}/g, '<sup>$1</sup>')
    .replace(/\^([A-Za-z0-9-]+)/g, '<sup>$1</sup>')
    .replace(/_\{([^{}]+)\}/g, '<sub>$1</sub>')
    .replace(/_([A-Za-z0-9])/g, '<sub>$1</sub>');
  return `<span class="math-inline">${s}</span>`;
}

/** 仅在非 <pre>/<code> 区域替换行内 $...$ 公式，不误伤代码块里的 $ 符号 */
function upgradeInlineMath(html) {
  return html
    .split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>)/g)
    .map((chunk, i) => {
      if (i % 2 === 1) return chunk;
      return chunk.replace(/\$([^$\n<>]+?)\$/g, (_, expr) => {
        // 避免误匹配金额（纯数字开头如 $100）
        if (/^\d/.test(expr.trim()) && !/[=^_\\/]/.test(expr)) return `$${expr}$`;
        return renderInlineMathHtml(expr);
      });
    })
    .join('');
}

/** 预处理 `::: demo <id>[?query] [标题] | 说明` 内嵌实时演示占位，由客户端 app.tsx 挂载 EmbeddedDemo */
function preprocessDemoEmbeds(source) {
  return source.replace(
    /^::: ?demo\s+(workbench|analysis|three|host)(?:\?([^\s\[]+))?(?:\s+\[([^\]]+)\])?(?:\s*\|\s*([^\r\n]+))?\s*$/gm,
    (_, id, query = '', title = '', desc = '') =>
      `\n<div class="doc-demo-slot" data-demo-id="${escapeHtml(id)}" data-demo-query="${escapeHtml(query.trim())}" data-demo-title="${escapeHtml(title.trim())}" data-demo-desc="${escapeHtml(desc.trim())}"></div>\n`,
  );
}

/** 纯文本摘要（用于搜索索引，剔除代码块与其标题栏/复制按钮） */
function stripHtmlToText(html) {
  return html
    .replace(/<div class="code-head">[\s\S]*?<\/div>/g, ' ')
    .replace(/<button[\s\S]*?<\/button>/g, ' ')
    .replace(/<pre[\s\S]*?<\/pre>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** 修复 CommonMark 在中文字符紧贴全角标点时左右边界加粗（`字**「……」**` / `**……）**字`）解析失效的问题 */
function fixCjkBold(source) {
  return source
    .split(/(```[\s\S]*?```|`[^`\n]+`)/g)
    .map((chunk, i) => {
      if (i % 2 === 1) return chunk;
      return chunk
        .replace(
          /(?<=[\u4e00-\u9fa5A-Za-z0-9])\*\*([（【「『“‘][^*\n]+?)\*\*/g,
          '<strong>$1</strong>',
        )
        .replace(
          /\*\*([^*\n]+?[）】」』”’、。！？；：])\*\*(?=[\u4e00-\u9fa5A-Za-z0-9])/g,
          '<strong>$1</strong>',
        );
    })
    .join('');
}

/** 从章节 HTML 中提取配置项名、API 方法名与行内代码标识符，供全站搜索精准命中 */
function extractSectionKeywords(sectionHtml) {
  const found = new Set();
  const addToken = (raw) => {
    const t = raw.trim();
    if (!t || t.length < 3 || t.length > 44) return;
    if (/^(true|false|null|undefined|string|number|boolean|void|const|let|var|new|async|await|import|from|return|export|interface|type|default|function|class|console|window|document|http|https)$/.test(t)) return;
    found.add(t);
  };

  // 1. 行内 <code> 里的标识符（涵盖所有 API 选项表第一列与正文提及的方法名）
  for (const m of sectionHtml.matchAll(/<code(?:\s[^>]*)?>([^<]{2,64})<\/code>/g)) {
    const raw = m[1]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    for (const id of raw.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{2,39}\b/g)) {
      addToken(id[0]);
    }
  }

  // 2. <pre> 代码块中的方法签名（如 setPickCacheSize(...) / layer.flyToFeature(...) / STYLE.HEIGHT）
  for (const pre of sectionHtml.matchAll(/<pre[\s\S]*?<\/pre>/g)) {
    const plain = pre[0].replace(/<[^>]+>/g, '');
    for (const m of plain.matchAll(/(?:^|\n|\.)\s*([a-zA-Z_][a-zA-Z0-9_]{2,35})\s*\(/gm)) {
      addToken(m[1]);
    }
    for (const m of plain.matchAll(/\b(STYLE\.[A-Z_]+|SELECT_MODE\.[A-Z_]+|S3M[A-Za-z0-9_]+)\b/g)) {
      addToken(m[1]);
    }
  }

  return [...found].slice(0, 48);
}

const HERO_SAMPLE_CODE = `import maplibregl from 'maplibre-gl';
import { S3MLayer, STYLE } from 's3m-maplibre';

const SERVICE =
  'https://www.supermapol.com/realspace/services/3D-CBD-2';

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://demotiles.maplibre.org/style.json',
  center: [116.458, 39.912],
  zoom: 15.5,
  pitch: 58,
});

map.on('load', async () => {
  const layer = new S3MLayer({
    id: 'cbd',
    style: { mode: STYLE.TEXTURE, shading: 'flat' },
  });
  map.addLayer(layer);

  await layer.addDataset({
    id: 'building',
    configUrl: \`\${SERVICE}/rest/realspace/datas/Building@CBD/config\`,
    nonBlockingInit: true,
  });
});`;

export async function createRenderer() {
  const highlighter = await createHighlighter({
    themes: [SHIKI_THEMES.light, SHIKI_THEMES.dark],
    langs: HIGHLIGHT_LANGS,
  });
  const loaded = new Set(highlighter.getLoadedLanguages());

  const md = new MarkdownIt({ html: true, linkify: false, typographer: false });

  let headings = [];
  let seen = new Map();

  md.core.ruler.push('s3m_anchors', (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      const open = tokens[i];
      if (open.type !== 'heading_open') continue;

      const depth = Number(open.tag.slice(1));
      const inline = tokens[i + 1];
      const text = plainTextOf(inline);
      const base = slugify(text) || `section-${i}`;
      const times = seen.get(base) ?? 0;
      seen.set(base, times + 1);
      const id = times === 0 ? base : `${base}-${times}`;

      open.attrSet('id', id);

      if (depth === 2 || depth === 3) {
        open.attrSet('data-heading', '');
        headings.push({ id, text, depth });
      }

      if (depth >= 2 && inline?.children) {
        const link = new state.Token('link_open', 'a', 1);
        link.attrSet('class', 'anchor');
        link.attrSet('href', `#${id}`);
        link.attrSet('aria-hidden', 'true');
        link.attrSet('tabindex', '-1');
        const hash = new state.Token('text', '', 0);
        hash.content = '#';
        const close = new state.Token('link_close', 'a', -1);
        inline.children.unshift(link, hash, close);
      }
    }
  });

  function renderFence(lang, code, filename) {
    const normalized = lang === 'sh' ? 'bash' : lang;
    const body =
      normalized && loaded.has(normalized)
        ? highlighter.codeToHtml(code, {
            lang: normalized,
            themes: SHIKI_THEMES,
            defaultColor: false,
          })
        : `<pre class="shiki"><code>${escapeHtml(code)}</code></pre>`;

    const label = filename || normalized || '';
    const header = label
      ? `<div class="code-head"><span class="code-lang">${escapeHtml(label)}</span><button class="copy-btn" type="button" aria-label="复制代码"><span class="copy-label">复制</span></button></div>`
      : `<button class="copy-btn floating" type="button" aria-label="复制代码"><span class="copy-label">复制</span></button>`;

    return `<div class="code-block${label ? ' has-head' : ''}">${header}${body}</div>\n`;
  }

  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const info = token.info.trim();
    const fileMatch = info.match(/\[([^\]]+)\]/);
    const filename = fileMatch ? fileMatch[1] : '';
    const lang = info.replace(/\[[^\]]+\]/, '').trim().split(/\s+/)[0] || '';
    return renderFence(lang, token.content, filename);
  };

  md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';

  function render(source) {
    headings = [];
    seen = new Map();
    const withDemos = preprocessDemoEmbeds(fixCjkBold(source));
    const withGroups = preprocessCodeGroups(withDemos, renderFence);
    let html = md.render(withGroups);
    html = upgradeCallouts(html);
    html = upgradeInlineMath(html);
    for (const [pattern, replacement] of LINK_REWRITES) {
      html = html.replace(pattern, replacement);
    }
    return { html, toc: headings.slice() };
  }

  function highlightCode(lang, code) {
    return highlighter.codeToHtml(code, {
      lang,
      themes: SHIKI_THEMES,
      defaultColor: false,
    });
  }

  return { render, highlightCode, highlighter };
}

/** 构造全站搜索索引（覆盖所有文档页标题与 h2/h3 章节 + 正文摘要） */
export async function buildSearchIndex(renderer, rootDir) {
  const entries = [];
  for (const page of PAGES) {
    if (page.layout === 'home') continue;
    let html = '';
    let toc = [];
    if (page.kind === 'changelog') {
      const cl = await getChangelogCached(renderer, rootDir);
      html = cl.html;
      toc = cl.toc;
    } else if (page.kind === 'smart-city') {
      continue;
    } else if (page.kind === 'api-ref') {
      const ref = getApiRefCached(renderer, rootDir);
      entries.push({
        pageTitle: page.pageTitle,
        section: page.section,
        heading: page.title,
        href: `./${page.entry}`,
        snippet: page.description,
      });
      for (const sym of ref.symbols) {
        const kws = [sym.name, ...(sym.members ?? []).slice(0, 60).map((m) => m.name)];
        entries.push({
          pageTitle: page.pageTitle,
          section: page.section,
          heading: `${sym.name}（${sym.pkg}）`,
          href: `./${page.entry}#${sym.id}`,
          snippet: sym.doc || sym.signature || `${sym.pkg} 导出 ${sym.kind}`,
          keywords: kws,
        });
      }
      continue;
    } else if (page.md) {
      const source = await readFile(path.resolve(rootDir, page.md), 'utf8');
      const rendered = renderer.render(source);
      html = rendered.html;
      toc = rendered.toc;
    } else {
      continue;
    }

    entries.push({
      pageTitle: page.pageTitle,
      section: page.section,
      heading: page.title,
      href: `./${page.entry}`,
      snippet: page.description,
    });

    // 按 h2/h3 id 切出每节摘要与 API 关键词
    const parts = html.split(/(?=<h[23]\s+id="[^"]+")/);
    const snippetById = new Map();
    const keywordsById = new Map();
    for (const part of parts) {
      const m = part.match(/^<h[23]\s+id="([^"]+)"[^>]*>[\s\S]*?<\/h[23]>([\s\S]*)$/);
      if (m) {
        const body = m[2];
        const text = stripHtmlToText(body).slice(0, 180);
        snippetById.set(m[1], text);
        const kws = extractSectionKeywords(body);
        if (kws.length > 0) keywordsById.set(m[1], kws);
      }
    }

    for (const item of toc) {
      const kws = keywordsById.get(item.id);
      entries.push({
        pageTitle: page.pageTitle,
        section: page.section,
        heading: item.text,
        href: `./${page.entry}#${item.id}`,
        snippet: snippetById.get(item.id) || page.description,
        ...(kws ? { keywords: kws } : {}),
      });
    }
  }
  return entries;
}

/** 同一 renderer 周期内复用更新日志解析结果，避免 buildPageData 与 buildSearchIndex 重复执行 git log */
const changelogCache = new WeakMap();
async function getChangelogCached(renderer, rootDir, pkgVersions) {
  if (renderer && typeof renderer === 'object' && changelogCache.has(renderer)) {
    return changelogCache.get(renderer);
  }
  const result = await buildChangelogPage(rootDir, {
    repoUrl: REPO_URL,
    ...(pkgVersions
      ? {
          pendingRelease: {
            maplibre: pkgVersions.maplibre,
            three: pkgVersions.three,
            date: new Date().toISOString().slice(0, 10),
          },
        }
      : {}),
  });
  if (renderer && typeof renderer === 'object') {
    changelogCache.set(renderer, result);
  }
  return result;
}

const apiRefCache = new WeakMap();
function getApiRefCached(renderer, rootDir) {
  if (renderer && typeof renderer === 'object' && apiRefCache.has(renderer)) {
    return apiRefCache.get(renderer);
  }
  const result = extractApiReference(rootDir);
  if (renderer && typeof renderer === 'object') {
    apiRefCache.set(renderer, result);
  }
  return result;
}

/** 构造单页数据（序列化后客户端原样取回） */
export async function buildPageData(page, renderer, rootDir) {
  const [maplibrePkg, threePkg] = await Promise.all([
    readFile(path.resolve(rootDir, 'packages/s3m-maplibre/package.json'), 'utf8').then(JSON.parse),
    readFile(path.resolve(rootDir, 'packages/s3m-three/package.json'), 'utf8').then(JSON.parse),
  ]);

  const nav = buildNavSections();
  const docPages = PAGES.filter((p) => p.layout === 'doc');
  // 渐进阅读翻页链不包含独立的更新日志页、自动生成的源码符号索引页与全屏智慧城市 Showcase
  const readingPages = docPages.filter((p) => p.kind !== 'changelog' && p.kind !== 'api-ref' && p.kind !== 'smart-city');
  const idx = readingPages.findIndex((p) => p.entry === page.entry);
  const prevPage = idx > 0 ? readingPages[idx - 1] : null;
  const nextPage = idx >= 0 && idx < readingPages.length - 1 ? readingPages[idx + 1] : null;

  const fallbackSearch = docPages.map((p) => ({
    pageTitle: p.pageTitle,
    section: p.section,
    heading: p.title,
    href: `./${p.entry}`,
    snippet: p.description,
  }));

  if (page.layout === 'home') {
    return {
      layout: 'home',
      entry: page.entry,
      section: page.section,
      brand: 's3m-maplibre',
      version: maplibrePkg.version,
      threeVersion: threePkg.version,
      title: page.title,
      pageTitle: page.pageTitle,
      description: page.description,
      readMinutes: 1,
      contentHtml: '',
      toc: [],
      nav,
      topNav: TOP_NAV,
      repo: REPO_URL,
      demoHref: '../demo/index.html',
      analysisHref: '../demo/analysis.html',
      threeDemoHref: '../demo/three.html',
      smartCityHref: '../demo/smart-city/index.html',
      fallbackSearch,
      home: {
        heroCode: {
          filename: 'quick-start.ts',
          html: renderer.highlightCode('ts', HERO_SAMPLE_CODE),
          raw: HERO_SAMPLE_CODE,
        },
        installTabs: [
          { label: 'bun', cmd: 'bun add s3m-maplibre maplibre-gl three' },
          { label: 'npm', cmd: 'npm install s3m-maplibre maplibre-gl three' },
          { label: 'pnpm', cmd: 'pnpm add s3m-maplibre maplibre-gl three' },
        ],
      },
    };
  }

  if (page.kind === 'smart-city') {
    return {
      layout: 'doc',
      entry: page.entry,
      section: page.section,
      brand: 's3m-maplibre',
      version: maplibrePkg.version,
      threeVersion: threePkg.version,
      title: page.title,
      pageTitle: page.pageTitle,
      description: page.description,
      readMinutes: 1,
      contentHtml: '',
      toc: [],
      nav,
      topNav: TOP_NAV,
      repo: REPO_URL,
      demoHref: '../demo/index.html',
      analysisHref: '../demo/analysis.html',
      threeDemoHref: '../demo/three.html',
      smartCityHref: '../demo/smart-city/index.html',
      fallbackSearch,
    };
  }

  if (page.kind === 'changelog') {
    const cl = await getChangelogCached(renderer, rootDir, {
      maplibre: maplibrePkg.version,
      three: threePkg.version,
    });
    return {
      layout: 'doc',
      entry: page.entry,
      section: page.section,
      brand: 's3m-maplibre',
      version: maplibrePkg.version,
      threeVersion: threePkg.version,
      title: `${page.title} · s3m-maplibre`,
      pageTitle: page.pageTitle,
      description: page.description,
      readMinutes: cl.readMinutes,
      contentHtml: cl.html,
      toc: cl.toc,
      nav,
      topNav: TOP_NAV,
      repo: REPO_URL,
      demoHref: '../demo/index.html',
      analysisHref: '../demo/analysis.html',
      threeDemoHref: '../demo/three.html',
      smartCityHref: '../demo/smart-city/index.html',
      fallbackSearch,
    };
  }

  if (page.kind === 'api-ref') {
    const apiRef = getApiRefCached(renderer, rootDir);
    const introHtml = `<h1 id="源码符号与类型参考" data-heading>源码符号与类型参考</h1><p>以下全部导出由构建脚本直接通过 TypeScript Compiler API 从 <code>packages/s3m-maplibre/src/index.ts</code> 与 <code>packages/s3m-three/src/index.ts</code> 及其 JSDoc 注释自动提取，与当前代码 100% 同步。想看场景配方与设计原理，请结合手写的 <a href="./api-maplibre.html">s3m-maplibre API</a> 与 <a href="./three.html">s3m-three 内核 API</a> 阅读。</p>`;
    return {
      layout: 'doc',
      entry: page.entry,
      section: page.section,
      brand: 's3m-maplibre',
      version: maplibrePkg.version,
      threeVersion: threePkg.version,
      title: `${page.title} · s3m-maplibre`,
      pageTitle: page.pageTitle,
      description: page.description,
      readMinutes: 1,
      contentHtml: introHtml,
      toc: [],
      nav,
      topNav: TOP_NAV,
      repo: REPO_URL,
      demoHref: '../demo/index.html',
      analysisHref: '../demo/analysis.html',
      threeDemoHref: '../demo/three.html',
      smartCityHref: '../demo/smart-city/index.html',
      apiRef,
      fallbackSearch,
    };
  }

  const source = await readFile(path.resolve(rootDir, page.md), 'utf8');
  const { html, toc } = renderer.render(source);

  return {
    layout: 'doc',
    entry: page.entry,
    section: page.section,
    brand: 's3m-maplibre',
    version: maplibrePkg.version,
    threeVersion: threePkg.version,
    title: `${page.title} · s3m-maplibre`,
    pageTitle: page.pageTitle,
    description: page.description,
    readMinutes: estimateReadMinutes(source),
    contentHtml: html,
    toc,
    nav,
    topNav: TOP_NAV,
    ...(prevPage
      ? { prev: { title: prevPage.pageTitle, section: prevPage.section, href: `./${prevPage.entry}` } }
      : {}),
    ...(nextPage
      ? { next: { title: nextPage.pageTitle, section: nextPage.section, href: `./${nextPage.entry}` } }
      : {}),
    repo: REPO_URL,
    demoHref: '../demo/index.html',
    analysisHref: '../demo/analysis.html',
    threeDemoHref: '../demo/three.html',
    smartCityHref: '../demo/smart-city/index.html',
    sourcePath: page.md,
    fallbackSearch,
  };
}
