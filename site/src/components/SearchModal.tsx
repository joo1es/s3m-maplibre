import { For, Show, createEffect, createMemo, createSignal } from 'solid-js';
import type { SearchEntry } from '../lib/types';

const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

let cachedIndex: SearchEntry[] | null = null;

/** 全站跨页即时搜索弹窗（Ctrl+K / / 唤起，支持键盘上下回车导航） */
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
      return props.fallback.slice(0, 10);
    }
    const terms = q.split(/\s+/).filter(Boolean);
    const scored: Array<{ entry: SearchEntry; score: number }> = [];
    for (const e of list) {
      const h = e.heading.toLowerCase();
      const p = e.pageTitle.toLowerCase();
      const s = e.snippet.toLowerCase();
      const sec = e.section.toLowerCase();
      let score = 0;
      let matchedAll = true;
      for (const t of terms) {
        if (h.includes(t)) score += h === t ? 20 : 10;
        else if (p.includes(t)) score += 6;
        else if (sec.includes(t)) score += 4;
        else if (s.includes(t)) score += 2;
        else {
          matchedAll = false;
          break;
        }
      }
      if (matchedAll && score > 0) scored.push({ entry: e, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 14).map((x) => x.entry);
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
      if (item) navigateTo(item.href);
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
              placeholder="搜索指南、概念、API 方法名或配置项…"
              value={query()}
              onInput={(e) => {
                setQuery(e.currentTarget.value);
                setSelected(0);
              }}
            />
            <button type="button" class="search-esc" onClick={props.onClose}>ESC</button>
          </div>

          <div class="search-results">
            <Show
              when={results().length > 0}
              fallback={<div class="search-empty">没有找到与 “{query()}” 匹配的文档内容</div>}
            >
              <For each={results()}>
                {(item, idx) => (
                  <a
                    href={item.href}
                    class="search-hit"
                    classList={{ selected: selected() === idx() }}
                    onMouseEnter={() => setSelected(idx())}
                    onClick={(e) => {
                      e.preventDefault();
                      navigateTo(item.href);
                    }}
                  >
                    <div class="search-hit-top">
                      <span class="search-hit-section">{item.section}</span>
                      <span class="search-hit-sep">/</span>
                      <span class="search-hit-page">{item.pageTitle}</span>
                    </div>
                    <div class="search-hit-heading">{item.heading}</div>
                    <Show when={item.snippet}>
                      <div class="search-hit-snippet">{item.snippet}</div>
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
