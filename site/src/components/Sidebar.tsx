import { For, Show, createMemo } from 'solid-js';
import type { NavSection } from '../lib/types';

const GUIDE_SECTIONS = new Set(['起步', '核心概念', '进阶能力']);

/** 按当前所在大模块过滤出专属子菜单，避免把指南 / 演示 / API / 更新日志全堆在一起 */
function scopeSections(sections: NavSection[], currentSection: string): NavSection[] {
  if (GUIDE_SECTIONS.has(currentSection)) {
    return sections.filter((g) => GUIDE_SECTIONS.has(g.title));
  }
  const matched = sections.filter((g) => g.title === currentSection);
  return matched.length > 0 ? matched : sections.filter((g) => GUIDE_SECTIONS.has(g.title));
}

/** 左侧按大模块分域的子菜单（桌面按模块独立显示 + 移动端抽屉） */
export default function Sidebar(props: {
  sections: NavSection[];
  currentEntry: string;
  currentSection?: string;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}) {
  const visibleSections = createMemo(() =>
    props.currentSection ? scopeSections(props.sections, props.currentSection) : props.sections,
  );
  return (
    <>
      <Show when={props.mobileOpen}>
        <div class="sidebar-backdrop" onClick={props.onCloseMobile} aria-hidden="true" />
      </Show>
      <aside class="sidebar-col" classList={{ open: props.mobileOpen }} aria-label="模块子菜单">
        <div class="sidebar-mobile-head">
          <span>文档目录</span>
          <button type="button" class="icon-btn" onClick={props.onCloseMobile} aria-label="关闭导航">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <nav class="sidebar-groups">
          <For each={visibleSections()}>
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
