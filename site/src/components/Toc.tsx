import { For, Show, createEffect, createMemo, createSignal } from 'solid-js';
import type { TocItem } from '../lib/types';

const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

/** 右侧「本页大纲」：只显示当前页 h2 / h3，带滚动同步高亮、自动滚入视野与长页快速过滤 */
export default function Toc(props: { items: TocItem[]; activeId: string }) {
  const [filter, setFilter] = createSignal('');
  let asideRef: HTMLElement | undefined;

  const isLongPage = () => props.items.length >= 16;
  const visibleItems = createMemo(() => {
    const q = filter().trim().toLowerCase();
    if (!q) return props.items;
    return props.items.filter((it) => it.text.toLowerCase().includes(q) || it.id.toLowerCase().includes(q));
  });

  if (isBrowser) {
    createEffect(() => {
      const id = props.activeId;
      if (!id || !asideRef || filter().trim()) return;
      const activeEl = asideRef.querySelector<HTMLElement>('.toc-link.active');
      if (!activeEl) return;
      const aRect = asideRef.getBoundingClientRect();
      const eRect = activeEl.getBoundingClientRect();
      if (eRect.top < aRect.top + 48 || eRect.bottom > aRect.bottom - 48) {
        activeEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    });
  }

  return (
    <aside ref={asideRef} class="toc-col" aria-label="本页大纲">
      <Show when={props.items.length > 0}>
        <div class="col-title">
          本页大纲
          <Show when={isLongPage()}>
            <span class="toc-count">{visibleItems().length}/{props.items.length}</span>
          </Show>
        </div>
        <Show when={isLongPage()}>
          <div class="toc-filter-wrap">
            <input
              type="search"
              class="toc-filter-input"
              placeholder="筛选本页章节…"
              aria-label="筛选本页章节"
              value={filter()}
              onInput={(e) => setFilter(e.currentTarget.value)}
            />
          </div>
        </Show>
        <ul class="toc-list">
          <For each={visibleItems()} fallback={<li class="toc-empty">无匹配章节</li>}>
            {(item) => (
              <li>
                <a
                  href={`#${item.id}`}
                  class="toc-link"
                  classList={{ 'depth-3': item.depth === 3, active: props.activeId === item.id }}
                >
                  {item.text}
                </a>
              </li>
            )}
          </For>
        </ul>
        <div class="toc-footer">
          <a
            href="#top"
            class="toc-top-link"
            onClick={(e) => {
              e.preventDefault();
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
          >
            ↑ 返回顶部
          </a>
        </div>
      </Show>
    </aside>
  );
}
