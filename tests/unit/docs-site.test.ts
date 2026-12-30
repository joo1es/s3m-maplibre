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
import { extractApiReference } from '../../site/scripts/extract-api.mjs';
import { S3MLayer } from '../../packages/s3m-maplibre/src/S3MLayer';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DOCS_DIR = path.join(ROOT, 'docs');

describe('文档站构建与完整性校验（docs/）', () => {
  test('PAGES 与侧栏导航树覆盖全部渐进式章节且入口唯一', () => {
    const entries = PAGES.map((p) => p.entry);
    expect(new Set(entries).size).toBe(entries.length);
    expect(entries).toContain('index.html');
    expect(entries).toContain('guide-introduction.html');
    expect(entries).toContain('guide-getting-started.html');
    expect(entries).toContain('guide-troubleshooting.html');
    expect(entries).toContain('api-maplibre.html');
    expect(entries).toContain('three.html');
    expect(entries).toContain('api-reference.html');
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
        // 正文非代码区域不能残留未解析的 Markdown 加粗标记（如 CommonMark 全角标点紧接中文导致 ** 泄漏）
        const proseOnly = body
          .replace(/<pre[\s\S]*?<\/pre>/g, '')
          .replace(/<code[\s\S]*?<\/code>/g, '');
        if (/\*\*[^*<\n]{2,80}\*\*/.test(proseOnly)) {
          const hit = proseOnly.match(/\*\*[^*<\n]{2,80}\*\*/)?.[0] ?? '**';
          broken.push(`${f}: 未解析加粗标记残留 ${hit}`);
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
    // 搜索索引必须能通过 keywords 精准搜到关键 API 配置项与方法名（不再被 140 字摘要截断或代码块剔除）
    const mustSearchable = [
      'compressAttributes',
      'pickCacheSize',
      'setPickCacheSize',
      'invalidatePickCache',
      'nearPlaneScale',
      'flyToFeature',
      'enableMapLibreOrtho',
      'tileCache',
      's3tcSupported',
    ];
    for (const kw of mustSearchable) {
      const hit = idx.some(
        (e: { heading: string; snippet: string; keywords?: string[] }) =>
          e.heading.includes(kw) ||
          e.snippet.includes(kw) ||
          (e.keywords ?? []).some((k) => k === kw || k.includes(kw)),
      );
      expect(hit).toBe(true);
    }
  }, 15000);

  test('所有 site/docs/*.md 代码示例中的 layer.* / viewer.* 方法调用必须真实存在于公开 API（防文档 API 漂移）', () => {
    const collectMembers = (ctor: Function, inst: object): Set<string> => {
      const set = new Set<string>();
      for (const k of Object.keys(inst)) set.add(k);
      let proto: object | null = ctor.prototype;
      while (proto && proto !== Object.prototype) {
        for (const k of Object.getOwnPropertyNames(proto)) set.add(k);
        proto = Object.getPrototypeOf(proto);
      }
      return set;
    };
    const layerMembers = collectMembers(S3MLayer, new S3MLayer({ id: 'docs-check' }));
    const viewerMembers = collectMembers(S3MViewer, new S3MViewer());

    const docsSrcDir = path.join(ROOT, 'site/docs');
    const mdFiles = readdirSync(docsSrcDir).filter((f) => f.endsWith('.md'));
    const badCalls: string[] = [];

    for (const file of mdFiles) {
      const text = readFileSync(path.join(docsSrcDir, file), 'utf8');
      for (const block of text.matchAll(/```(?:ts|js|tsx|jsx)[^\r\n]*\r?\n([\s\S]*?)```/g)) {
        const code = block[1]!;
        for (const m of code.matchAll(/\blayer\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g)) {
          if (!layerMembers.has(m[1]!)) badCalls.push(`${file}: layer.${m[1]}() 不存在`);
        }
        for (const m of code.matchAll(/\bviewer\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g)) {
          if (!viewerMembers.has(m[1]!)) badCalls.push(`${file}: viewer.${m[1]}() 不存在`);
        }
      }
    }
    expect(badCalls).toEqual([]);
  });

  test('TypeScript 源码自动提取器准确覆盖双包核心类、选项与 JSDoc', () => {
    const ref = extractApiReference(ROOT);
    expect(ref.stats.maplibre).toBeGreaterThanOrEqual(5);
    expect(ref.stats.three).toBeGreaterThanOrEqual(100);

    const layerSym = ref.symbols.find((s: { name: string }) => s.name === 'S3MLayer');
    const viewerSym = ref.symbols.find((s: { name: string }) => s.name === 'S3MViewer');
    const blendSym = ref.symbols.find((s: { name: string }) => s.name === 'buildBlendedMVP');

    expect(layerSym?.pkg).toBe('s3m-maplibre');
    expect(layerSym?.kind).toBe('class');
    expect(layerSym?.members?.some((m: { name: string }) => m.name === 'setProjection')).toBe(true);
    expect(layerSym?.members?.some((m: { name: string }) => m.name === 'setPickCacheSize')).toBe(true);
    expect(layerSym?.source.file).toBe('packages/s3m-maplibre/src/S3MLayer.ts');

    expect(viewerSym?.pkg).toBe('s3m-three');
    expect(viewerSym?.doc).toContain('渲染内核');
    expect(viewerSym?.members?.length).toBeGreaterThan(50);

    expect(blendSym?.kind).toBe('function');
    expect(blendSym?.doc).toContain('平滑过渡');
  });
});
