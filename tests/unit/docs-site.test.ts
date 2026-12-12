import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PAGES,
  TOP_NAV,
  buildNavSections,
  buildPageData,
  buildSearchIndex,
  createRenderer,
} from '../../site/scripts/markdown.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DOCS_DIR = path.join(ROOT, 'docs');

describe('文档站构建与完整性校验（docs/）', () => {
  test('PAGES 与侧栏导航树覆盖全部渐进式章节且入口唯一', () => {
    const entries = PAGES.map((p) => p.entry);
    expect(new Set(entries).size).toBe(entries.length);
    expect(entries).toContain('index.html');
    expect(entries).toContain('guide-introduction.html');
    expect(entries).toContain('guide-getting-started.html');
    expect(entries).toContain('api-maplibre.html');
    expect(entries).toContain('three.html');
    expect(entries).toContain('changelog.html');
    expect(TOP_NAV.some((item) => item.href === './changelog.html')).toBe(true);

    const nav = buildNavSections();
    expect(nav.map((g) => g.title)).toEqual(['起步', '核心概念', '进阶能力', '实战演示', 'API 参考', '更新日志']);
  });

  test('Markdown 引擎正确渲染 Callout 与 Code Group，无语法泄漏', async () => {
    const renderer = await createRenderer();
    const md = `
> [!TIP]
> 这是一条提示

::: code-group
\`\`\`bash [bun]
bun add s3m-maplibre
\`\`\`
\`\`\`bash [npm]
npm i s3m-maplibre
\`\`\`
:::
`;
    const { html } = (renderer as any).render(md);
    expect(html).toContain('class="callout callout-tip"');
    expect(html).toContain('class="code-group"');
    expect(html).toContain('data-cg-idx="0"');
    expect(html).toContain('data-cg-idx="1"');
    expect(html).not.toContain('[!TIP]');
    expect(html).not.toContain('::: code-group');
  });

  test('全部构建产物 docs/*.html 与 search-index.json 无死链、无断锚点、无未解析语法', () => {
    const htmlFiles = readdirSync(DOCS_DIR).filter((f) => f.endsWith('.html'));
    expect(htmlFiles.length).toBe(PAGES.length);

    const idsByFile = new Map<string, Set<string>>();
    const htmlByFile = new Map<string, string>();
    for (const f of htmlFiles) {
      const html = readFileSync(path.join(DOCS_DIR, f), 'utf8');
      htmlByFile.set(f, html);
      const ids = new Set<string>();
      for (const m of html.matchAll(/\sid="([^"]+)"/g)) ids.add(m[1]!);
      idsByFile.set(f, ids);
    }

    const broken: string[] = [];
    for (const [f, html] of htmlByFile) {
      const mainMatch = html.match(/<main class="doc-body"[^>]*>([\s\S]*?)<\/main>/);
      if (mainMatch) {
        const body = mainMatch[1]!;
        for (const leak of ['::: code-group', '[!TIP]', '[!NOTE]', '[!WARNING]', '[!IMPORTANT]', '[!CAUTION]', '\\varphi', '\\sqrt{']) {
          if (body.includes(leak)) broken.push(`${f}: 未解析语法残留 ${leak}`);
        }
      }

      const domPart = html.split('<script type="application/json"')[0]!;
      for (const m of domPart.matchAll(/href="([^"]+)"/g)) {
        const href = m[1]!;
        if (href.startsWith('http') || href.startsWith('mailto:') || href.startsWith('data:')) continue;
        if (href.startsWith('#')) {
          const id = decodeURIComponent(href.slice(1));
          if (id !== 'top' && !idsByFile.get(f)!.has(id)) {
            broken.push(`${f} -> ${href} (同页锚点不存在)`);
          }
          continue;
        }
        const [rawPath, hash] = href.split('#');
        const cleanPath = rawPath!.split('?')[0]!;
        if (!cleanPath) continue;
        const resolved = path.resolve(DOCS_DIR, cleanPath);
        if (!existsSync(resolved)) {
          if (!href.includes('smart-city/index.html')) {
            broken.push(`${f} -> ${href} (文件不存在)`);
          }
          continue;
        }
        if (hash && resolved.startsWith(DOCS_DIR)) {
          const target = path.basename(resolved);
          const id = decodeURIComponent(hash);
          if (idsByFile.has(target) && !idsByFile.get(target)!.has(id)) {
            broken.push(`${f} -> ${href} (跨页锚点 #${id} 不存在)`);
          }
        }
      }
    }

    const searchIdx = JSON.parse(readFileSync(path.join(DOCS_DIR, 'search-index.json'), 'utf8')) as Array<{
      href: string;
    }>;
    expect(searchIdx.length).toBeGreaterThan(100);
    for (const item of searchIdx) {
      const [rawPath, hash] = item.href.split('#');
      const target = path.basename(rawPath!);
      if (!idsByFile.has(target)) {
        broken.push(`search-index.json -> ${item.href} (页面不存在)`);
      } else if (hash && !idsByFile.get(target)!.has(decodeURIComponent(hash))) {
        broken.push(`search-index.json -> ${item.href} (锚点不存在)`);
      }
    }

    expect(broken).toEqual([]);

    // 回归守卫：Vite/LightningCSS 压缩不能裁掉标准 backdrop-filter（前缀写反时会导致 Chrome 顶栏失去毛玻璃）
    const indexHtml = htmlByFile.get('index.html')!;
    expect(indexHtml).toMatch(/\.site-header\{[^}]*[^-]backdrop-filter:blur\(/);
  });

  test('buildPageData 为所有文档页生成正确的 prev / next 渐进阅读链', async () => {
    const renderer = await createRenderer();
    const firstGuide = PAGES.find((p) => p.entry === 'guide-introduction.html')!;
    const secondGuide = PAGES.find((p) => p.entry === 'guide-getting-started.html')!;
    const lastApi = PAGES.find((p) => p.entry === 'three.html')!;

    const d1 = await buildPageData(firstGuide, renderer, ROOT);
    const d2 = await buildPageData(secondGuide, renderer, ROOT);
    const dLast = await buildPageData(lastApi, renderer, ROOT);

    expect(d1.prev).toBeUndefined();
    expect(d1.next?.href).toBe('./guide-getting-started.html');
    expect(d2.prev?.href).toBe('./guide-introduction.html');
    expect(dLast.next).toBeUndefined();

    const idx = await buildSearchIndex(renderer, ROOT);
    expect(idx.some((e) => e.href.includes('guide-lod-budget.html'))).toBe(true);
  });
});
