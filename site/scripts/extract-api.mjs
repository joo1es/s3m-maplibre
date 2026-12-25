/**
 * 基于 TypeScript Compiler API 的零依赖源码符号与 JSDoc 提取器（构建期在 Node 运行）。
 *
 * 直接解析 `packages/s3m-maplibre/src/index.ts` 与 `packages/s3m-three/src/index.ts`
 * 的全部公开导出（含继承成员与声明合并方法），提取真实类型签名、中文 JSDoc 与源码行号，
 * 输出结构化数据供 `api-reference.html` 交互浏览并同步注入全站 `search-index.json`。
 */
import path from 'node:path';
import ts from 'typescript';

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

/** 压缩过长类型文本，保证签名清晰可读 */
function formatTypeText(text, maxLen = 140) {
  const clean = String(text ?? '')
    .replace(/import\("[^"]+"\)\./g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/** 提取符号的 JSDoc 主注释 + 关键标签（@param / @returns / @deprecated） */
function extractDoc(checker, sym) {
  const main = ts.displayPartsToString(sym.getDocumentationComment(checker)).trim();
  const tags = sym.getJsDocTags(checker) ?? [];
  const extra = [];
  for (const tag of tags) {
    const tagText = ts.displayPartsToString(tag.text).trim();
    if (!tagText) continue;
    if (tag.name === 'deprecated') {
      extra.push(`已弃用：${tagText}`);
    } else if (tag.name === 'returns' || tag.name === 'return') {
      extra.push(`返回：${tagText}`);
    }
  }
  return [main, ...extra].filter(Boolean).join('\n');
}

function getSourceLoc(rootDir, decl) {
  if (!decl) return { file: '', line: 1 };
  const sf = decl.getSourceFile();
  const pos = decl.getStart(sf, false);
  const { line } = sf.getLineAndCharacterOfPosition(pos);
  return { file: toPosixRel(rootDir, sf.fileName), line: line + 1 };
}

function isPrivateDecl(decl) {
  if (!decl) return false;
  const mods = ts.canHaveModifiers(decl) ? ts.getModifiers(decl) : undefined;
  if (!mods) return false;
  return mods.some(
    (m) =>
      m.kind === ts.SyntaxKind.PrivateKeyword ||
      m.kind === ts.SyntaxKind.ProtectedKeyword,
  );
}

function resolveTargetSymbol(checker, sym) {
  if (sym.flags & ts.SymbolFlags.Alias) {
    try {
      return checker.getAliasedSymbol(sym);
    } catch {
      return sym;
    }
  }
  return sym;
}

function classifySymbol(sym, decl) {
  const f = sym.flags;
  if (f & ts.SymbolFlags.Class) return 'class';
  if (f & ts.SymbolFlags.Interface) return 'interface';
  if (f & ts.SymbolFlags.TypeAlias) return 'type';
  if (f & ts.SymbolFlags.Function) return 'function';
  if (decl && (ts.isFunctionDeclaration(decl) || ts.isFunctionExpression(decl) || ts.isArrowFunction(decl))) {
    return 'function';
  }
  return 'const';
}

function extractClassMembers(checker, sym, decl) {
  const members = [];
  const seen = new Set();

  // 1. 构造函数签名
  const ctorType = checker.getTypeOfSymbolAtLocation(sym, decl);
  const constructSigs = ctorType.getConstructSignatures();
  if (constructSigs.length > 0) {
    const sig = constructSigs[0];
    const sigStr = formatTypeText(checker.signatureToString(sig, decl, ts.TypeFormatFlags.NoTruncation), 220);
    const ctorDoc = ts.displayPartsToString(sig.getDocumentationComment(checker)).trim();
    members.push({
      name: 'constructor',
      kind: 'constructor',
      signature: `new ${sym.getName()}${sigStr.replace(/^new\s*/, '')}`,
      ...(ctorDoc ? { doc: ctorDoc } : {}),
    });
    seen.add('constructor');
  }

  // 2. 实例公开成员（自动含继承自 HostRenderer 与接口合并的转发方法）
  const instanceType = checker.getDeclaredTypeOfSymbol(sym);
  for (const prop of instanceType.getProperties()) {
    const name = prop.getName();
    if (name.startsWith('_') || seen.has(name)) continue;
    const pDecl = prop.valueDeclaration ?? prop.declarations?.[0];
    if (!pDecl || isPrivateDecl(pDecl)) continue;
    // 跳过 MapLibre / DOM 噪音符号
    const sf = pDecl.getSourceFile();
    if (sf.isDeclarationFile && sf.fileName.includes('node_modules')) continue;

    seen.add(name);
    const pType = checker.getTypeOfSymbolAtLocation(prop, pDecl);
    const callSigs = pType.getCallSignatures();
    const doc = extractDoc(checker, prop);
    const optional = Boolean(prop.flags & ts.SymbolFlags.Optional);

    if (callSigs.length > 0) {
      const sigStr = formatTypeText(
        checker.signatureToString(callSigs[0], pDecl, ts.TypeFormatFlags.NoTruncation),
        180,
      );
      members.push({
        name,
        kind: 'method',
        signature: `${name}${sigStr}`,
        ...(optional ? { optional: true } : {}),
        ...(doc ? { doc } : {}),
      });
    } else {
      const typeStr = formatTypeText(checker.typeToString(pType, pDecl), 120);
      members.push({
        name,
        kind: 'property',
        signature: typeStr,
        ...(optional ? { optional: true } : {}),
        ...(doc ? { doc } : {}),
      });
    }
  }

  // 构造置顶，其次属性，再方法（同组内按字母排序方便速查）
  const rank = { constructor: 0, property: 1, method: 2 };
  members.sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name));
  return members;
}

function extractInterfaceMembers(checker, sym, decl) {
  const members = [];
  const t = checker.getDeclaredTypeOfSymbol(sym);
  for (const prop of t.getProperties()) {
    const name = prop.getName();
    if (name.startsWith('_')) continue;
    const pDecl = prop.valueDeclaration ?? prop.declarations?.[0];
    if (!pDecl) continue;
    const sf = pDecl.getSourceFile();
    if (sf.isDeclarationFile && sf.fileName.includes('node_modules')) continue;

    const pType = checker.getTypeOfSymbolAtLocation(prop, pDecl);
    const optional = Boolean(prop.flags & ts.SymbolFlags.Optional);
    const doc = extractDoc(checker, prop);
    const callSigs = pType.getCallSignatures();
    const sigStr =
      callSigs.length > 0
        ? formatTypeText(checker.signatureToString(callSigs[0], pDecl, ts.TypeFormatFlags.NoTruncation), 160)
        : formatTypeText(checker.typeToString(pType, pDecl), 120);

    members.push({
      name,
      kind: callSigs.length > 0 ? 'method' : 'property',
      signature: sigStr,
      ...(optional ? { optional: true } : {}),
      ...(doc ? { doc } : {}),
    });
  }
  return members;
}

function extractSymbolSignature(checker, sym, kind, decl) {
  if (!decl) return '';
  if (kind === 'function') {
    const t = checker.getTypeOfSymbolAtLocation(sym, decl);
    const sigs = t.getCallSignatures();
    if (sigs.length > 0) {
      const s = formatTypeText(checker.signatureToString(sigs[0], decl, ts.TypeFormatFlags.NoTruncation), 240);
      return `function ${sym.getName()}${s}`;
    }
  }
  if (kind === 'type') {
    const t = checker.getDeclaredTypeOfSymbol(sym);
    return `type ${sym.getName()} = ${formatTypeText(checker.typeToString(t, decl), 220)}`;
  }
  if (kind === 'const') {
    const t = checker.getTypeOfSymbolAtLocation(sym, decl);
    return `const ${sym.getName()}: ${formatTypeText(checker.typeToString(t, decl), 200)}`;
  }
  return '';
}

/** 构造稳定且唯一的锚点 ID */
function makeSymbolId(name, used) {
  const base = `sym-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base}-${n}`)) n++;
  const id = `${base}-${n}`;
  used.add(id);
  return id;
}

/**
 * 解析双包公开导出面，返回结构化符号清单与统计。
 * @param {string} rootDir 仓库根目录
 */
export function extractApiReference(rootDir) {
  const threeEntry = path.resolve(rootDir, 'packages/s3m-three/src/index.ts');
  const maplibreEntry = path.resolve(rootDir, 'packages/s3m-maplibre/src/index.ts');

  const compilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: false,
    skipLibCheck: true,
    noEmit: true,
    baseUrl: rootDir,
    paths: {
      's3m-three': ['packages/s3m-three/src/index.ts'],
      's3m-three/*': ['packages/s3m-three/src/*'],
    },
  };

  const program = ts.createProgram([maplibreEntry, threeEntry], compilerOptions);
  const checker = program.getTypeChecker();

  const entries = [
    { pkg: 's3m-maplibre', file: maplibreEntry, ownDir: 'packages/s3m-maplibre/' },
    { pkg: 's3m-three', file: threeEntry, ownDir: 'packages/s3m-three/' },
  ];

  const symbols = [];
  const usedIds = new Set();
  const seenKey = new Set();

  for (const { pkg, file, ownDir } of entries) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const modSym = checker.getSymbolAtLocation(sf);
    if (!modSym) continue;

    for (const exp of checker.getExportsOfModule(modSym)) {
      const exportName = exp.getName();
      if (exportName === 'default') continue;

      const target = resolveTargetSymbol(checker, exp);
      const decl = target.valueDeclaration ?? target.declarations?.[0];
      if (!decl) continue;

      const loc = getSourceLoc(rootDir, decl);
      // s3m-maplibre 里的 `export * from 's3m-three'` 归属到 s3m-three，不重复列出
      if (!loc.file.startsWith(ownDir)) continue;

      const dedupeKey = `${pkg}:${exportName}`;
      if (seenKey.has(dedupeKey)) continue;
      seenKey.add(dedupeKey);

      const kind = classifySymbol(target, decl);
      const doc = extractDoc(checker, target) || extractDoc(checker, exp);
      let members;
      if (kind === 'class') {
        members = extractClassMembers(checker, target, decl);
      } else if (kind === 'interface') {
        members = extractInterfaceMembers(checker, target, decl);
      }
      const signature = kind === 'class' || kind === 'interface' ? undefined : extractSymbolSignature(checker, target, kind, decl);

      symbols.push({
        id: makeSymbolId(exportName, usedIds),
        name: exportName,
        pkg,
        kind,
        doc,
        ...(signature ? { signature } : {}),
        source: loc,
        ...(members && members.length > 0 ? { members } : {}),
      });
    }
  }

  // 核心优先排序：s3m-maplibre 在前，同包内 class → interface → function → type → const，核心类置顶
  const pkgRank = { 's3m-maplibre': 0, 's3m-three': 1 };
  const kindRank = { class: 0, interface: 1, function: 2, type: 3, const: 4 };
  const featured = new Map([
    ['S3MLayer', 0],
    ['S3MLayerOptions', 1],
    ['enableMapLibreOrtho', 2],
    ['S3MViewer', 0],
    ['S3MViewerOptions', 1],
    ['S3MTileset', 2],
    ['HostRenderer', 3],
    ['S3MStyle', 4],
  ]);

  symbols.sort((a, b) => {
    const pr = pkgRank[a.pkg] - pkgRank[b.pkg];
    if (pr !== 0) return pr;
    const kr = kindRank[a.kind] - kindRank[b.kind];
    if (kr !== 0) return kr;
    const fa = featured.has(a.name) ? featured.get(a.name) : 99;
    const fb = featured.has(b.name) ? featured.get(b.name) : 99;
    if (fa !== fb) return fa - fb;
    return a.name.localeCompare(b.name);
  });

  const stats = {
    total: symbols.length,
    maplibre: symbols.filter((s) => s.pkg === 's3m-maplibre').length,
    three: symbols.filter((s) => s.pkg === 's3m-three').length,
    classes: symbols.filter((s) => s.kind === 'class').length,
    interfaces: symbols.filter((s) => s.kind === 'interface' || s.kind === 'type').length,
    functions: symbols.filter((s) => s.kind === 'function').length,
    consts: symbols.filter((s) => s.kind === 'const').length,
  };

  return { stats, symbols };
}
