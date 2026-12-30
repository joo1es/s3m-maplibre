/**
 * 多页渐进式文档站 SSG 构建：
 *   vite(client: 单入口 index.html) → vite(ssr) → Solid renderToString × N 页
 *   → 注入每页专属 title/description/pageData/内联样式 → 拷贝到仓库根 docs/
 *   → 同步生成全站跨页搜索索引 docs/search-index.json
 *
 * 所有文档页共用同一份客户端 JS bundle，且内联 CSS（零 FOUC、零额外样式请求），
 * 位于扁平目录 docs/*.html，在 GitHub Pages 子路径与 file:// 下均可零配置访问。
 */
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readFile, writeFile, rm, cp, stat, readdir } from 'node:fs/promises';
import { build } from 'vite';
import { PAGES, buildPageData, buildSearchIndex, createRenderer } from './markdown.mjs';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(SITE, '..');
const CONFIG = path.join(SITE, 'vite.config.ts');
const DIST = path.join(SITE, 'dist');
const SSR_OUT = path.join(SITE, 'dist-ssr');
const TARGET = path.join(ROOT, 'docs');
const OUTLET = '<!--ssr-outlet-->';
const DATA_OUTLET = '<!--s3m-page-data-->';
const HYDRATION_OUTLET = '<!--s3m-hydration-->';

const started = Date.now();
const kb = (n) => `${(n / 1024).toFixed(0)} KB`;

function escapeAttr(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function injectMeta(template, title, description) {
  return template
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeAttr(title)}</title>`)
    .replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/,
      `<meta name="description" content="${escapeAttr(description)}" />`,
    );
}

/** 把 vite 注入的本地 <link rel="stylesheet"> 换成内联 <style>，零 FOUC 且 file:// 可用（跳过外链字体） */
async function inlineStylesheet(html) {
  const re = /<link[^>]+rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g;
  for (const match of html.matchAll(re)) {
    const href = match[1];
    if (/^(https?:)?\/\//.test(href)) continue;
    const css = await readFile(path.join(DIST, href.replace(/^\.\//, '')), 'utf8');
    return html.replace(match[0], `<style>${css}</style>`);
  }
  return html;
}

async function main() {
  console.log('[docs] 构建前端资源…');
  await build({
    root: SITE,
    configFile: CONFIG,
    logLevel: 'warn',
    build: {
      outDir: DIST,
      emptyOutDir: true,
      rollupOptions: {
        input: { index: path.join(SITE, 'index.html') },
      },
    },
  });

  console.log('[docs] 构建 SSR 入口…');
  const entryServer = path.join(SITE, 'src', 'entry-server.tsx');
  await build({
    root: SITE,
    configFile: CONFIG,
    logLevel: 'warn',
    build: {
      ssr: entryServer,
      outDir: SSR_OUT,
      emptyOutDir: true,
      rollupOptions: { input: entryServer },
    },
  });

  const { render, hydrationScript } = await import(
    pathToFileURL(path.join(SSR_OUT, 'entry-server.js')).href,
  );
  const renderer = await createRenderer();

  // 以构建后的 dist/index.html 为模板，内联一次 CSS 后复用给所有页面
  const rawTemplate = await readFile(path.join(DIST, 'index.html'), 'utf8');
  for (const mark of [OUTLET, DATA_OUTLET, HYDRATION_OUTLET]) {
    if (!rawTemplate.includes(mark)) throw new Error(`site/index.html 缺少 ${mark} 占位`);
  }
  const baseTemplate = await inlineStylesheet(rawTemplate);

  for (const page of PAGES) {
    const data = await buildPageData(page, renderer, ROOT);
    const shell = render(data);
    const payload = JSON.stringify(data).replace(/</g, '\\u003c');

    const html = injectMeta(baseTemplate, data.title, data.description)
      .replace(HYDRATION_OUTLET, hydrationScript)
      .replace(OUTLET, shell)
      .replace(DATA_OUTLET, `<script type="application/json" id="s3m-page-data">${payload}</script>`);

    const outPath = path.join(DIST, page.entry);
    await writeFile(outPath, html, 'utf8');
    const size = (await stat(outPath)).size;
    console.log(
      `  ✓ ${page.section.padEnd(6)} ${page.entry.padEnd(28)} ${String(data.toc.length).padStart(3)} 节  ${kb(size)}`,
    );
  }

  // 生成全站跨页搜索索引
  const searchIndex = await buildSearchIndex(renderer, ROOT);
  const searchPath = path.join(DIST, 'search-index.json');
  await writeFile(searchPath, JSON.stringify(searchIndex), 'utf8');
  console.log(
    `  ✓ 搜索索引 search-index.json (${searchIndex.length} 条, ${kb((await stat(searchPath)).size)})`,
  );

  // 整体替换 docs/
  await rm(TARGET, { recursive: true, force: true });
  await cp(DIST, TARGET, { recursive: true });

  // 样式已内联进 html，清理无引用的独立 css 文件
  const assetsDir = path.join(TARGET, 'assets');
  for (const name of await readdir(assetsDir).catch(() => [])) {
    if (name.endsWith('.css')) await rm(path.join(assetsDir, name), { force: true });
  }

  for (const dir of [SSR_OUT, DIST]) {
    await rm(dir, { recursive: true, force: true }).catch((err) => {
      console.warn(`[docs] 清理 ${path.basename(dir)} 失败（可忽略）: ${err?.message ?? err}`);
    });
  }

  console.log(
    `[docs] 输出 docs/ （${PAGES.length} 页 + 搜索索引，${((Date.now() - started) / 1000).toFixed(1)}s）`,
  );
}

main().catch((err) => {
  console.error('[docs] 构建失败:', err);
  process.exit(1);
});
