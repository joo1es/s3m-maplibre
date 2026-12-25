import { Show, createSignal, onCleanup, onMount } from 'solid-js';
import type { PageData } from './lib/types';
import Header from './components/Header';
import Sidebar from './components/Sidebar';
import Toc from './components/Toc';
import SearchModal from './components/SearchModal';
import HomePage from './components/HomePage';
import LiveStage from './components/LiveStage';
import ArchDiagram from './components/ArchDiagram';
import TroubleshootWizard from './components/TroubleshootWizard';
import DemoTheater from './components/DemoTheater';
import ApiReferenceView from './components/ApiReferenceView';

const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

export default function DocApp(props: { page: PageData }) {
  const [activeId, setActiveId] = createSignal('');
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [mobileNavOpen, setMobileNavOpen] = createSignal(false);

  // 将正文拆成「标题+导语」与「剩余章节」，让页面标题始终居首，交互组件自然嵌在导语下方
  const splitContent = () => {
    const html = props.page.contentHtml;
    const m = html.match(/^([\s\S]*?<\/h1>(?:\s*<p>[\s\S]*?<\/p>)?)/);
    if (!m) return { lead: '', rest: html };
    return { lead: m[1]!, rest: html.slice(m[1]!.length) };
  };

  if (isBrowser) {
    // 滚动高亮右侧本页大纲
    onMount(() => {
      if (props.page.layout !== 'doc') return;
      const headings = Array.from(document.querySelectorAll<HTMLElement>('[data-heading]'));
      if (headings.length === 0) return;

      const sync = () => {
        const line = window.scrollY + 110;
        let current = headings[0].id;
        for (const h of headings) {
          if (h.getBoundingClientRect().top + window.scrollY <= line) current = h.id;
        }
        if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 4) {
          current = headings[headings.length - 1].id;
        }
        setActiveId(current);
      };

      window.addEventListener('scroll', sync, { passive: true });
      window.addEventListener('resize', sync);
      sync();
      onCleanup(() => {
        window.removeEventListener('scroll', sync);
        window.removeEventListener('resize', sync);
      });
    });

    // 全局事件：代码块复制 + Code Group 标签页切换 + Ctrl/Cmd+K 或 / 呼出搜索
    onMount(() => {
      const onDocClick = async (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (!target) return;

        // 1. Code Group 切换
        const cgTab = target.closest<HTMLButtonElement>('.cg-tab');
        if (cgTab) {
          const group = cgTab.closest('.code-group');
          const idx = cgTab.dataset.cgIdx;
          if (group && idx !== undefined) {
            group.querySelectorAll<HTMLElement>('.cg-tab').forEach((el) => {
              el.classList.toggle('active', el.dataset.cgIdx === idx);
            });
            group.querySelectorAll<HTMLElement>('.cg-panel').forEach((el) => {
              el.classList.toggle('active', el.dataset.cgIdx === idx);
            });
          }
          return;
        }

        // 2. 代码块复制（正文内）
        const btn = target.closest<HTMLButtonElement>('.code-block .copy-btn');
        if (btn) {
          const code = btn.closest('.code-block')?.querySelector('pre')?.textContent ?? '';
          try {
            await navigator.clipboard.writeText(code);
            const label = btn.querySelector('.copy-label') ?? btn;
            const original = label.textContent ?? '复制';
            label.textContent = '已复制';
            btn.classList.add('copied');
            setTimeout(() => {
              label.textContent = original;
              btn.classList.remove('copied');
            }, 1600);
          } catch {
            /* 剪贴板不可用时静默 */
          }
        }
      };

      const onKeydown = (e: KeyboardEvent) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          setSearchOpen((v) => !v);
          return;
        }
        if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
          const tag = (document.activeElement as HTMLElement | null)?.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA') return;
          e.preventDefault();
          setSearchOpen(true);
        }
      };

      document.addEventListener('click', onDocClick);
      window.addEventListener('keydown', onKeydown);
      onCleanup(() => {
        document.removeEventListener('click', onDocClick);
        window.removeEventListener('keydown', onKeydown);
      });
    });
  }

  return (
    <div id="top">
      <Header
        page={props.page}
        onOpenSearch={() => setSearchOpen(true)}
        onToggleMobileNav={() => setMobileNavOpen((v) => !v)}
        mobileNavOpen={mobileNavOpen()}
      />

      <Show
        when={props.page.layout === 'doc'}
        fallback={
          <>
            <div class="home-mobile-drawer">
              <Sidebar
                sections={props.page.nav}
                currentEntry={props.page.entry}
                mobileOpen={mobileNavOpen()}
                onCloseMobile={() => setMobileNavOpen(false)}
              />
            </div>
            <HomePage page={props.page} />
          </>
        }
      >
        <div
          class="layout"
          classList={{ 'layout-wide': props.page.entry === 'guide-demos.html' || props.page.entry === 'api-reference.html' }}
        >
          <Sidebar
            sections={props.page.nav}
            currentEntry={props.page.entry}
            mobileOpen={mobileNavOpen()}
            onCloseMobile={() => setMobileNavOpen(false)}
          />

          <div class="content-col">
            <div class="doc-meta-bar">
              <span class="doc-crumb-section">{props.page.section}</span>
              <span class="doc-crumb-sep">/</span>
              <span class="doc-crumb-current">{props.page.pageTitle}</span>
            </div>

            <main class="doc-body">
              <Show when={splitContent().lead}>
                <div innerHTML={splitContent().lead} />
              </Show>

              {/* 全部 5 篇进阶能力页与简介/排错/演示中心各自匹配对应实时交互模块 */}
              <Show when={props.page.entry === 'guide-introduction.html'}>
                <ArchDiagram />
              </Show>
              <Show when={props.page.entry === 'guide-styling.html'}>
                <LiveStage preset="styling" demoHref={props.page.demoHref} />
              </Show>
              <Show when={props.page.entry === 'guide-picking-features.html'}>
                <LiveStage preset="picking" demoHref={props.page.demoHref} />
              </Show>
              <Show when={props.page.entry === 'guide-animation.html'}>
                <LiveStage preset="animation" demoHref={props.page.demoHref} />
              </Show>
              <Show when={props.page.entry === 'guide-analysis-overlays.html'}>
                <LiveStage preset="analysis" demoHref={props.page.demoHref} />
              </Show>
              <Show when={props.page.entry === 'guide-projection-camera.html'}>
                <LiveStage preset="projection" demoHref={props.page.demoHref} />
              </Show>
              <Show when={props.page.entry === 'guide-demos.html'}>
                <DemoTheater
                  demoHref={props.page.demoHref}
                  analysisHref={props.page.analysisHref}
                  threeDemoHref={props.page.threeDemoHref}
                  smartCityHref={props.page.smartCityHref}
                />
              </Show>
              <Show when={props.page.entry === 'guide-troubleshooting.html'}>
                <TroubleshootWizard />
              </Show>
              <Show when={props.page.apiRef}>
                {(ref) => <ApiReferenceView data={ref()} repo={props.page.repo} />}
              </Show>

              <div innerHTML={splitContent().rest} />
            </main>

            {/* 上一篇 / 下一篇 渐进阅读导航 */}
            <Show when={props.page.prev || props.page.next}>
              <nav class="pager" aria-label="翻页导航">
                <Show when={props.page.prev} fallback={<div />}>
                  {(prev) => (
                    <a class="pager-card pager-prev" href={prev().href}>
                      <span class="pager-dir">← 上一篇 · {prev().section}</span>
                      <span class="pager-title">{prev().title}</span>
                    </a>
                  )}
                </Show>
                <Show when={props.page.next} fallback={<div />}>
                  {(next) => (
                    <a class="pager-card pager-next" href={next().href}>
                      <span class="pager-dir">{next().section} · 下一篇 →</span>
                      <span class="pager-title">{next().title}</span>
                    </a>
                  )}
                </Show>
              </nav>
            </Show>

            <footer class="doc-footer">
              <p>© 2026 s3m-maplibre · Apache-2.0 开源协议</p>
              <p class="doc-footer-links">
                <Show when={props.page.sourcePath}>
                  {(src) => (
                    <>
                      <a
                        href={`${props.page.repo}/blob/main/${src()}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        在 GitHub 查看本页源码
                      </a>
                      <span>·</span>
                    </>
                  )}
                </Show>
                <a href={props.page.demoHref}>在线演示</a>
                <span>·</span>
                <a href={props.page.repo} target="_blank" rel="noreferrer">GitHub</a>
              </p>
            </footer>
          </div>

          <Show when={props.page.entry !== 'guide-demos.html' && props.page.entry !== 'api-reference.html'}>
            <Toc items={props.page.toc} activeId={activeId()} />
          </Show>
        </div>
      </Show>

      <SearchModal
        open={searchOpen()}
        fallback={props.page.fallbackSearch}
        onClose={() => setSearchOpen(false)}
      />
    </div>
  );
}
