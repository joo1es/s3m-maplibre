import { For, Show } from 'solid-js';
import type { TocItem } from '../lib/types';

/** 右侧「本页大纲」：只显示当前页 h2 / h3，带滚动同步高亮 */
export default function Toc(props: { items: TocItem[]; activeId: string }) {
  return (
    <aside class="toc-col" aria-label="本页大纲">
      <Show when={props.items.length > 0}>
        <div class="col-title">本页大纲</div>
        <ul class="toc-list">
          <For each={props.items}>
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
