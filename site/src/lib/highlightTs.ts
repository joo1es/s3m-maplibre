const KEYWORDS = new Set([
  'import', 'from', 'export', 'const', 'let', 'var', 'await', 'async',
  'new', 'if', 'else', 'return', 'true', 'false', 'null', 'undefined',
]);

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * 轻量 TS/HTML 语法着色（用于交互组件实时生成的代码区），
 * 视觉上与正文的 Shiki github-light / github-dark 保持一致，避免无高亮纯灰文本。
 */
export function highlightCode(code: string): string {
  const tokenRe =
    /(\/\/[^\n]*|<!--[\s\S]*?-->|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|<\/?[a-zA-Z][\w-]*|\b(?:0x[\da-fA-F]+|\d[\d_]*(?:\.\d+)?)\b|\b[A-Z][A-Z0-9_]{2,}\b|\b[a-zA-Z_$][\w$]*\b)/g;

  let out = '';
  let last = 0;
  for (const m of code.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > last) out += escapeHtml(code.slice(last, idx));
    const tok = m[0]!;
    last = idx + tok.length;

    if (tok.startsWith('//') || tok.startsWith('<!--')) {
      out += `<span class="tok-com">${escapeHtml(tok)}</span>`;
    } else if (tok.startsWith("'") || tok.startsWith('"') || tok.startsWith('`')) {
      out += `<span class="tok-str">${escapeHtml(tok)}</span>`;
    } else if (tok.startsWith('<')) {
      out += `<span class="tok-tag">${escapeHtml(tok)}</span>`;
    } else if (/^\d|^0x/.test(tok)) {
      out += `<span class="tok-num">${escapeHtml(tok)}</span>`;
    } else if (KEYWORDS.has(tok)) {
      out += `<span class="tok-kw">${escapeHtml(tok)}</span>`;
    } else if (/^[A-Z][A-Z0-9_]{2,}$/.test(tok)) {
      out += `<span class="tok-const">${escapeHtml(tok)}</span>`;
    } else if (tok === 'S3MLayer' || tok === 'S3MViewer' || tok === 'STYLE') {
      out += `<span class="tok-type">${escapeHtml(tok)}</span>`;
    } else {
      out += escapeHtml(tok);
    }
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}
