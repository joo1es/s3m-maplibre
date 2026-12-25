import { For, Show, createMemo, createSignal, onMount } from 'solid-js';
import type { ApiRefData, ApiSymbol } from '../lib/types';
import { highlightCode } from '../lib/highlightTs';

type PkgFilter = 'all' | 's3m-maplibre' | 's3m-three';
type KindFilter = 'all' | 'class' | 'interface' | 'function' | 'const';

const KIND_LABELS: Record<ApiSymbol['kind'], string> = {
  class: 'class',
  interface: 'interface',
  type: 'type',
  function: 'function',
  const: 'const',
};

/** 轻量渲染 JSDoc 中的行内 `code` 与 **粗体**，避免源码注释里的 Markdown 标记原样裸露 */
function formatInlineDoc(text: string): string {
  const esc = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  // 先保护 `...` 内的字符不被加粗替换误伤
  const codes: string[] = [];
  const withPlaceholders = esc.replace(/`([^`\n]+)`/g, (_, inner) => {
    const idx = codes.push(`<code>${inner}</code>`) - 1;
    return `\u0000C${idx}\u0000`;
  });
  const withBold = withPlaceholders.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  return withBold.replace(/\u0000C(\d+)\u0000/g, (_, i) => codes[Number(i)] ?? '');
}

function SymbolBlock(props: {
  sym: ApiSymbol;
  repo: string;
  globalQuery: string;
}) {
  const members = () => props.sym.members ?? [];
  const [expanded, setExpanded] = createSignal(false);
  const [memberQuery, setMemberQuery] = createSignal('');

  const effectiveQuery = () => (memberQuery().trim() || props.globalQuery.trim()).toLowerCase();

  const filteredMembers = createMemo(() => {
    const q = effectiveQuery();
    const list = members();
    if (!q) return list;
    // 如果符号名本身命中了全局搜索且无局部筛选，展示全部成员；否则过滤匹配的成员
    if (!memberQuery().trim() && props.sym.name.toLowerCase().includes(q)) return list;
    return list.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.signature.toLowerCase().includes(q) ||
        (m.doc ?? '').toLowerCase().includes(q),
    );
  });

  const PREVIEW_LIMIT = 10;
  const visibleMembers = createMemo(() => {
    const list = filteredMembers();
    if (expanded() || effectiveQuery() || list.length <= PREVIEW_LIMIT) return list;
    return list.slice(0, PREVIEW_LIMIT);
  });

  const sourceHref = () =>
    props.sym.source.file ? `${props.repo}/blob/main/${props.sym.source.file}#L${props.sym.source.line}` : '';

  return (
    <section class="apiref-card" id={props.sym.id}>
      <div class="apiref-card-head">
        <div class="apiref-card-title">
          <a class="apiref-anchor" href={`#${props.sym.id}`}>#</a>
          <code class="apiref-name">{props.sym.name}</code>
          <span class={`apiref-kind apiref-kind-${props.sym.kind}`}>{KIND_LABELS[props.sym.kind]}</span>
          <span class="apiref-pkg">{props.sym.pkg}</span>
        </div>
        <Show when={sourceHref()}>
          <a class="apiref-src" href={sourceHref()} target="_blank" rel="noreferrer">
            {props.sym.source.file.replace(/^packages\//, '')}:{props.sym.source.line} ↗
          </a>
        </Show>
      </div>

      <Show when={props.sym.doc}>
        <p class="apiref-doc" innerHTML={formatInlineDoc(props.sym.doc)} />
      </Show>

      <Show when={props.sym.signature}>
        <pre class="apiref-sig"><code innerHTML={highlightCode(props.sym.signature!)} /></pre>
      </Show>

      <Show when={members().length > 0}>
        <div class="apiref-members-wrap">
          <Show when={members().length > PREVIEW_LIMIT}>
            <div class="apiref-members-bar">
              <span class="apiref-members-count">
                共 {members().length} 个公开成员
                <Show when={effectiveQuery() && filteredMembers().length !== members().length}>
                  （匹配 {filteredMembers().length} 项）
                </Show>
              </span>
              <input
                type="search"
                class="apiref-member-input"
                placeholder={`筛选 ${props.sym.name} 成员…`}
                value={memberQuery()}
                onInput={(e) => setMemberQuery(e.currentTarget.value)}
              />
            </div>
          </Show>

          <div class="table-wrap apiref-table-wrap">
            <table class="apiref-table">
              <thead>
                <tr>
                  <th>{props.sym.kind === 'class' ? '成员 / 签名' : '字段'}</th>
                  <Show when={props.sym.kind !== 'class'}>
                    <th>类型</th>
                  </Show>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                <For each={visibleMembers()}>
                  {(m) => (
                    <tr>
                      <td class="apiref-col-name">
                        <Show
                          when={props.sym.kind === 'class'}
                          fallback={
                            <code>
                              {m.name}
                              {m.optional ? '?' : ''}
                            </code>
                          }
                        >
                          <code
                            class="apiref-member-sig"
                            innerHTML={highlightCode(
                              m.kind === 'property' ? `${m.name}${m.optional ? '?' : ''}: ${m.signature}` : m.signature,
                            )}
                          />
                        </Show>
                      </td>
                      <Show when={props.sym.kind !== 'class'}>
                        <td class="apiref-col-type">
                          <code class="apiref-type-code" innerHTML={highlightCode(m.signature)} />
                        </td>
                      </Show>
                      <td class="apiref-col-doc">
                        <Show when={m.doc} fallback="—">
                          {(d) => <span innerHTML={formatInlineDoc(d())} />}
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>

          <Show when={!effectiveQuery() && filteredMembers().length > PREVIEW_LIMIT}>
            <button type="button" class="apiref-toggle-btn" onClick={() => setExpanded((v) => !v)}>
              {expanded() ? '收起成员列表' : `展开全部 ${filteredMembers().length} 个成员`}
            </button>
          </Show>
        </div>
      </Show>
    </section>
  );
}

/**
 * 自动生成的源码符号与类型参考浏览台（数据由 TypeScript Compiler API 构建期提取）。
 */
export default function ApiReferenceView(props: { data: ApiRefData; repo: string }) {
  const [pkg, setPkg] = createSignal<PkgFilter>('all');
  const [kind, setKind] = createSignal<KindFilter>('all');
  const [query, setQuery] = createSignal('');

  const filtered = createMemo(() => {
    const p = pkg();
    const k = kind();
    const q = query().trim().toLowerCase();
    return props.data.symbols.filter((sym) => {
      if (p !== 'all' && sym.pkg !== p) return false;
      if (k !== 'all') {
        if (k === 'interface') {
          if (sym.kind !== 'interface' && sym.kind !== 'type') return false;
        } else if (sym.kind !== k) {
          return false;
        }
      }
      if (!q) return true;
      if (sym.name.toLowerCase().includes(q)) return true;
      if (sym.doc.toLowerCase().includes(q)) return true;
      if (sym.signature?.toLowerCase().includes(q)) return true;
      if (sym.members?.some((m) => m.name.toLowerCase().includes(q) || (m.doc ?? '').toLowerCase().includes(q))) {
        return true;
      }
      return false;
    });
  });

  onMount(() => {
    if (typeof window === 'undefined') return;
    const hash = window.location.hash.slice(1);
    if (hash) {
      const target = document.getElementById(hash);
      if (target) target.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'start' });
    }
  });

  return (
    <div class="apiref-root">
      <div class="apiref-toolbar">
        <div class="apiref-filters">
          <div class="live-btn-group" role="tablist" aria-label="按包筛选">
            <button type="button" class="seg-btn" classList={{ active: pkg() === 'all' }} onClick={() => setPkg('all')}>
              全部 ({props.data.stats.total})
            </button>
            <button
              type="button"
              class="seg-btn"
              classList={{ active: pkg() === 's3m-maplibre' }}
              onClick={() => setPkg('s3m-maplibre')}
            >
              s3m-maplibre ({props.data.stats.maplibre})
            </button>
            <button
              type="button"
              class="seg-btn"
              classList={{ active: pkg() === 's3m-three' }}
              onClick={() => setPkg('s3m-three')}
            >
              s3m-three ({props.data.stats.three})
            </button>
          </div>

          <div class="live-btn-group" role="tablist" aria-label="按符号类型筛选">
            {(
              [
                ['all', '全部类型'],
                ['class', `类 (${props.data.stats.classes})`],
                ['interface', `接口与类型 (${props.data.stats.interfaces})`],
                ['function', `函数 (${props.data.stats.functions})`],
                ['const', `常量 (${props.data.stats.consts})`],
              ] as const
            ).map(([k, label]) => (
              <button type="button" class="seg-btn" classList={{ active: kind() === k }} onClick={() => setKind(k)}>
                {label}
              </button>
            ))}
          </div>
        </div>

        <div class="apiref-search-row">
          <input
            type="search"
            class="apiref-search"
            placeholder="实时过滤：符号名、方法名、配置项或中文注释（如 pickCacheSize / setProjection / Ortho）…"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
          <span class="apiref-match-count">显示 {filtered().length} / {props.data.stats.total} 项</span>
        </div>
      </div>

      <div class="apiref-list">
        <For
          each={filtered()}
          fallback={<div class="apiref-empty">没有匹配的公开符号，试试更短的关键词或切换上方包筛选。</div>}
        >
          {(sym) => <SymbolBlock sym={sym} repo={props.repo} globalQuery={query()} />}
        </For>
      </div>
    </div>
  );
}
