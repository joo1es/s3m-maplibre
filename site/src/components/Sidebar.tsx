import { For, Show } from 'solid-js';
import type { NavSection } from '../lib/types';

/** 左侧全站渐进式文档导航树（桌面常驻 + 移动端抽屉） */
export default function Sidebar(props: {
  sections: NavSection[];
  currentEntry: string;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}) {
  return (
    <>
      <Show when={props.mobileOpen}>
        <div class="sidebar-backdrop" onClick={props.onCloseMobile} aria-hidden="true" />
      </Show>
      <aside class="sidebar-col" classList={{ open: props.mobileOpen }} aria-label="文档目录">
        <div class="sidebar-mobile-head">
          <span>文档目录</span>
          <button type="button" class="icon-btn" onClick={props.onCloseMobile} aria-label="关闭导航">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <nav class="sidebar-groups">
          <For each={props.sections}>
            {(group) => (
              <div class="nav-group">
                <div class="nav-group-title">{group.title}</div>
                <ul class="nav-group-list">
                  <For each={group.items}>
                    {(item) => {
                      const isCurrent = () => item.href === `./${props.currentEntry}`;
                      return (
                        <li>
                          <a
                            href={item.href}
                            class="sidebar-link"
                            classList={{ active: isCurrent() }}
                            aria-current={isCurrent() ? 'page' : undefined}
                            onClick={props.onCloseMobile}
                          >
                            <span class="sidebar-link-text">{item.title}</span>
                            <Show when={item.badge}>
                              <span class="sidebar-badge">{item.badge}</span>
                            </Show>
                          </a>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </div>
            )}
          </For>
        </nav>
      </aside>
    </>
  );
}
