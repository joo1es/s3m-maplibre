import { For, Show, createEffect, createMemo, createSignal } from 'solid-js';
import type { SearchEntry } from '../lib/types';

const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

let cachedIndex: SearchEntry[] | null = null;

const QUICK_QUERIES = [
  '406',
  '悬空',
  '移动端',
  'compressAttributes',
  'pickCacheSize',
  'enableMapLibreOrtho',
  'authenticate',
  'tileCache',
];

/** 全站跨页即时搜索弹窗（Ctrl+K / / 唤起，支持 API 配置项/方法名精准匹配与键盘导航） */
export default function SearchModal(props: {
  open: boolean;
  fallback: SearchEntry[];
  onClose: () => void;
}) {
  const [query, setQuery] = createSignal('');
  const [entries, setEntries] = createSignal<SearchEntry[]>(props.fallback);
  const [selected, setSelected] = createSignal(0);
  let inputRef: HTMLInputElement | undefined;

  if (isBrowser) {
    createEffect(() => {
      if (!props.open) return;
      setSelected(0);
      requestAnimationFrame(() => inputRef?.focus());

      if (cachedIndex) {
        setEntries(cachedIndex);
        return;
      }
      fetch('./search-index.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((data: SearchEntry[] | null) => {
          if (Array.isArray(data) && data.length > 0) {
            cachedIndex = data;
            setEntries(data);
          }
        })
        .catch(() => {
          /* file:// 离线场景保留 fallback 页面级索引 */
        });
    });
  }

  const results = createMemo(() => {
    const q = query().trim().toLowerCase();
    const list = entries();
    if (!q) {
      // 未输入时展示所有顶层文档页，便于快速跳转
      return props.fallback.slice(0, 12).map((entry) => ({ entry, matchedKw: '' }));
    }
    const terms = q.split(/\s+/).filter(Boolean);
    const scored: Array<{ entry: SearchEntry; score: number; matchedKw: string }> = [];
    for (const e of list) {
      const h = e.heading.toLowerCase();
      const p = e.pageTitle.toLowerCase();
      const s = e.snippet.toLowerCase();
      const sec = e.section.toLowerCase();
      const kws = e.keywords ?? [];
      let score = 0;
      let matchedAll = true;
      let matchedKw = '';
      for (const t of terms) {
        if (h.includes(t)) {
          score += h === t ? 24 : 12;
        } else {
          const exactKw = kws.find((k) => k.toLowerCase() === t);
          const subKw = exactKw ?? kws.find((k) => k.toLowerCase().includes(t));
          if (subKw) {
            score += exactKw ? 20 : 11;
            if (!matchedKw) matchedKw = subKw;
          } else if (p.includes(t)) {
            score += 6;
          } else if (sec.includes(t)) {
            score += 4;
          } else if (s.includes(t)) {
            score += 3;
          } else {
            matchedAll = false;
            break;
          }
        }
      }
      if (matchedAll && score > 0) scored.push({ entry: e, score, matchedKw });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 16);
  });

  const navigateTo = (href: string) => {
    props.onClose();
    if (isBrowser) window.location.href = href;
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const list = results();
    if (e.key === 'Escape') {
      e.preventDefault();
      props.onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (list.length) setSelected((i) => (i + 1) % list.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.length) setSelected((i) => (i - 1 + list.length) % list.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = list[selected()];
      if (item) navigateTo(item.entry.href);
    }
  };

  return (
    <Show when={props.open}>
      <div class="search-overlay" onClick={props.onClose} role="dialog" aria-modal="true" aria-label="全站文档搜索">
        <div class="search-dialog" onClick={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
          <div class="search-input-row">
            <svg class="search-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="7.5" />
              <path d="m20 20-3.8-3.8" />
            </svg>
            <input
              ref={inputRef}
              class="search-modal-input"
              type="search"
              placeholder="搜索症状、API 方法名或选项（如 pickCacheSize / 悬空 / 406）…"
              value={query()}
              onInput={(e) => {
                setQuery(e.currentTarget.value);
                setSelected(0);
              }}
            />
            <button type="button" class="search-esc" onClick={props.onClose}>ESC</button>
          </div>

          <Show when={!query().trim()}>
            <div class="search-quick-bar">
              <span class="search-quick-label">快捷直搜：</span>
              <div class="search-quick-tags">
                <For each={QUICK_QUERIES}>
                  {(tag) => (
                    <button
                      type="button"
                      class="search-quick-tag"
                      onClick={() => {
                        setQuery(tag);
                        setSelected(0);
                        inputRef?.focus();
                      }}
                    >
                      {tag}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <div class="search-results">
            <Show
              when={results().length > 0}
              fallback={<div class="search-empty">没有找到与 “{query()}” 匹配的文档内容，试试搜索方法名或故障关键词</div>}
            >
              <For each={results()}>
                {(hit, idx) => (
                  <a
                    href={hit.entry.href}
                    class="search-hit"
                    classList={{ selected: selected() === idx() }}
                    onMouseEnter={() => setSelected(idx())}
                    onClick={(e) => {
                      e.preventDefault();
                      navigateTo(hit.entry.href);
                    }}
                  >
                    <div class="search-hit-top">
                      <span class="search-hit-section">{hit.entry.section}</span>
                      <span class="search-hit-sep">/</span>
                      <span class="search-hit-page">{hit.entry.pageTitle}</span>
                      <Show when={hit.matchedKw}>
                        <code class="search-hit-kw">{hit.matchedKw}</code>
                      </Show>
                    </div>
                    <div class="search-hit-heading">{hit.entry.heading}</div>
                    <Show when={hit.entry.snippet}>
                      <div class="search-hit-snippet">{hit.entry.snippet}</div>
                    </Show>
                  </a>
                )}
              </For>
            </Show>
          </div>

          <div class="search-footer">
            <span><kbd>↑</kbd> <kbd>↓</kbd> 选择</span>
            <span><kbd>Enter</kbd> 跳转</span>
            <span><kbd>Esc</kbd> 关闭</span>
          </div>
        </div>
      </div>
    </Show>
  );
}
