import { For } from 'solid-js';
import ThemeToggle from './ThemeToggle';
import type { PageData } from '../lib/types';

export default function Header(props: {
  page: PageData;
  onOpenSearch: () => void;
  onToggleMobileNav: () => void;
  mobileNavOpen: boolean;
}) {
  return (
    <header class="site-header">
      <div class="header-inner">
        <div class="header-left">
          <button
            class="icon-btn mobile-nav-btn"
            type="button"
            onClick={props.onToggleMobileNav}
            aria-label="打开导航菜单"
            aria-expanded={props.mobileNavOpen}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <path d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          <a class="brand" href="./index.html">
            <span class="brand-mark">S3M</span>
            <span class="brand-name">s3m-maplibre</span>
            <span class="brand-version">v{props.page.version}</span>
          </a>
        </div>

        <nav class="top-nav" aria-label="主导航">
          <For each={props.page.topNav}>
            {(item) => (
              <a
                class="top-nav-link"
                classList={{ active: props.page.section === item.section }}
                href={item.href}
              >
                {item.label}
              </a>
            )}
          </For>
        </nav>

        <div class="header-tools">
          <button
            class="search-trigger"
            type="button"
            onClick={props.onOpenSearch}
            aria-label="全站搜索"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="7.5" />
              <path d="m20 20-3.8-3.8" />
            </svg>
            <span class="search-trigger-text">搜索文档</span>
            <kbd class="search-kbd">Ctrl K</kbd>
          </button>

          <ThemeToggle />

          <a class="icon-btn" href={props.page.demoHref} title="在线交互演示">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polygon points="6 3 20 12 6 21 6 3" />
            </svg>
          </a>

          <a class="icon-btn" href={props.page.repo} target="_blank" rel="noreferrer" title="GitHub 仓库">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 2C6.48 2 2 6.48 2 12.02c0 4.42 2.87 8.17 6.84 9.5.5.09.68-.22.68-.48 0-.24-.01-.87-.01-1.7-2.78.6-3.37-1.34-3.37-1.34-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.89 1.53 2.34 1.09 2.91.83.09-.65.35-1.09.63-1.34-2.22-.25-4.56-1.11-4.56-4.95 0-1.09.39-1.99 1.03-2.69-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.03A9.6 9.6 0 0 1 12 6.84c.85 0 1.71.11 2.51.34 1.91-1.3 2.75-1.03 2.75-1.03.55 1.38.2 2.4.1 2.65.64.7 1.03 1.6 1.03 2.69 0 3.85-2.34 4.7-4.57 4.95.36.31.68.92.68 1.85 0 1.34-.01 2.42-.01 2.75 0 .27.18.58.69.48A10.02 10.02 0 0 0 22 12.02C22 6.48 17.52 2 12 2z" />
            </svg>
          </a>
        </div>
      </div>
    </header>
  );
}
