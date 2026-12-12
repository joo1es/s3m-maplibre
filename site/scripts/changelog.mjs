/**
 * 自动化更新日志生成器（纯函数核心 + 构建期 Git 历史读取）。
 *
 * 设计要点：
 * - 只展示已正式打 tag 的版本；但兼容 `tools/release.mjs --push` 的「先 build 后 tag」时序：
 *   当 `package.json` 版本号严格高于最新 git tag 时，自动把未打标提交归入即将发布的新版本。
 * - 双包同提交发版（`s3m-maplibre@x.y.z` + `s3m-three@x.y.z`）自动合并展示，legacy `vX.Y.Z` 别名自动去重。
 * - 支持可选的 `site/docs/changelog-notes.json` 为特定版本补充精选摘要与亮点。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_REPO_URL = 'https://github.com/joo1es/s3m-maplibre';

/** 变更分类展示顺序与元信息 */
export const CHANGE_GROUPS = [
  { type: 'feat', label: '新功能', pill: 'feat', cls: 'cl-feat' },
  { type: 'fix', label: '问题修复', pill: 'fix', cls: 'cl-fix' },
  { type: 'perf', label: '性能优化', pill: 'perf', cls: 'cl-perf' },
  { type: 'refactor', label: '架构重构', pill: 'refactor', cls: 'cl-refactor' },
  { type: 'docs', label: '文档与示例', pill: 'docs', cls: 'cl-docs' },
  { type: 'other', label: '工程与维护', pill: 'chore', cls: 'cl-chore' },
];

const GROUP_MAP = new Map(CHANGE_GROUPS.map((g) => [g.type, g]));

const NOISE_PATTERNS = [
  /^chore(?:\([^)]*\))?:\s*release\b/i,
  /^Merge\s+(?:pull request|branch|remote-tracking branch)\b/i,
  /^s3m-(?:maplibre|three)\s+\d+\.\d+\.\d+\b/i,
  /^v?\d+\.\d+\.\d+$/,
];

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function compareSemver(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

/**
 * 解析单条 git tag 名。
 * @param {string} rawTag
 * @returns {{ pkg: 's3m-maplibre' | 's3m-three' | 'legacy', version: string } | null}
 */
export function parseReleaseTag(rawTag) {
  const tag = String(rawTag || '').trim();
  let m = tag.match(/^(s3m-maplibre|s3m-three)@(\d+\.\d+\.\d+)$/);
  if (m) return { pkg: m[1], version: m[2] };
  m = tag.match(/^v(\d+\.\d+\.\d+)$/);
  if (m) return { pkg: 'legacy', version: m[1] };
  return null;
}

/**
 * 从 `%D` 装饰字符串中提取全部发版 tag。
 * 例如：`HEAD -> main, tag: s3m-maplibre@0.4.54, tag: s3m-three@0.4.54`
 */
export function extractReleaseTagsFromRefs(refs) {
  if (!refs) return [];
  const tags = [];
  for (const part of String(refs).split(',')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith('tag:')) continue;
    const rawName = trimmed.slice(4).trim();
    const parsed = parseReleaseTag(rawName);
    if (parsed) tags.push({ ...parsed, tag: rawName });
  }
  return tags;
}

/**
 * 解析 Conventional Commit 标题并判断是否属于发布/合并噪音。
 */
export function parseConventionalCommit(subject) {
  const raw = String(subject || '').trim();
  if (!raw || NOISE_PATTERNS.some((re) => re.test(raw))) {
    return { type: 'other', scope: '', description: raw, noise: true };
  }

  const m = raw.match(/^([a-zA-Z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/);
  if (!m) {
    return { type: 'other', scope: '', description: raw, noise: false };
  }

  const rawType = m[1].toLowerCase();
  const scope = (m[2] || '').trim();
  const description = m[4].trim();
  const type = GROUP_MAP.has(rawType) ? rawType : 'other';
  return { type, scope, description, noise: false };
}

/**
 * 归一化单个提交上的多条 tag：
 * - 去重 legacy `vX.Y.Z`（若同一提交已有 `s3m-maplibre@X.Y.Z`）
 * - 按 `s3m-maplibre` → `s3m-three` → `legacy` 排序
 */
function normalizeCommitTags(tags) {
  const hasMaplibreVersion = new Set(
    tags.filter((t) => t.pkg === 's3m-maplibre').map((t) => t.version),
  );
  const filtered = tags.filter(
    (t) => !(t.pkg === 'legacy' && hasMaplibreVersion.has(t.version)),
  );
  const order = { 's3m-maplibre': 0, 's3m-three': 1, legacy: 2 };
  return filtered.sort((a, b) => (order[a.pkg] ?? 9) - (order[b.pkg] ?? 9));
}

function slugifyId(text, used) {
  const base = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'release';
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base}-${n}`)) n++;
  const next = `${base}-${n}`;
  used.add(next);
  return next;
}

function finalizeGroups(commits) {
  const buckets = new Map();
  for (const c of commits) {
    if (!buckets.has(c.type)) buckets.set(c.type, []);
    buckets.get(c.type).push(c);
  }
  const groups = [];
  for (const meta of CHANGE_GROUPS) {
    const items = buckets.get(meta.type);
    if (items && items.length > 0) {
      groups.push({
        type: meta.type,
        label: meta.label,
        pill: meta.pill,
        cls: meta.cls,
        items,
      });
    }
  }
  return groups;
}

/**
 * 将按新→旧排序的 git log 提交列表构建为结构化更新日志模型。
 */
export function buildChangelogModel(rawCommits, options = {}) {
  const repoUrl = options.repoUrl || DEFAULT_REPO_URL;
  const notesByVersion = options.notesByVersion || {};
  const pendingRelease = options.pendingRelease || null;

  const usedIds = new Set();
  const rawReleases = [];
  const untaggedCommits = [];
  let current = null;

  const appendCommitIfUseful = (bucket, commit) => {
    // 跳过双亲合并提交（保留它作为 tag 锚点，但不重复塞进变更清单）
    if (commit.parents && commit.parents.length > 1) return;
    const parsed = parseConventionalCommit(commit.subject);
    if (parsed.noise) return;
    bucket.push({
      hash: commit.hash,
      shortHash: commit.shortHash || commit.hash.slice(0, 7),
      date: commit.date,
      type: parsed.type,
      scope: parsed.scope,
      description: parsed.description,
      url: `${repoUrl}/commit/${commit.hash}`,
    });
  };

  for (const commit of rawCommits) {
    const tags = normalizeCommitTags(extractReleaseTagsFromRefs(commit.refs));
    if (tags.length > 0) {
      const primary = tags[0];
      const maplibreTag = tags.find((t) => t.pkg === 's3m-maplibre');
      const threeTag = tags.find((t) => t.pkg === 's3m-three');
      const legacyTag = tags.find((t) => t.pkg === 'legacy');

      const version = maplibreTag?.version || threeTag?.version || legacyTag?.version || primary.version;
      const title =
        maplibreTag || legacyTag
          ? `v${version}`
          : `${threeTag.pkg}@${threeTag.version}`;

      const packages = tags.map((t) => ({
        name: t.pkg === 'legacy' ? 's3m-maplibre' : t.pkg,
        version: t.version,
        tag: t.tag,
      }));

      const note = notesByVersion[version] || notesByVersion[primary.tag] || null;
      current = {
        id: slugifyId(title, usedIds),
        title,
        version,
        date: commit.date,
        hash: commit.hash,
        shortHash: commit.shortHash || commit.hash.slice(0, 7),
        primaryTag: primary.tag,
        packages,
        note,
        commits: [],
      };
      // 若配置了结构化补充条目（如代码变更直接合入 release 提交的版本），按常规提交合入统一分组渲染
      if (Array.isArray(note?.entries)) {
        for (const entry of note.entries) {
          const type = GROUP_MAP.has(entry.type) ? entry.type : 'other';
          current.commits.push({
            hash: commit.hash,
            shortHash: commit.shortHash || commit.hash.slice(0, 7),
            date: commit.date,
            type,
            scope: entry.scope || '',
            description: entry.description || '',
            url: `${repoUrl}/commit/${commit.hash}`,
          });
        }
      }
      rawReleases.push(current);
      // 某些历史 tag 直接打在 feat/fix 提交上（如 0.4.16），需把当前提交本身也计入
      appendCommitIfUseful(current.commits, commit);
    } else if (current) {
      appendCommitIfUseful(current.commits, commit);
    } else {
      appendCommitIfUseful(untaggedCommits, commit);
    }
  }

  // 兼容 `tools/release.mjs --push` 的「先改 package.json + build，再 commit + tag」时序：
  // 仅当 package.json 版本严格大于最新 tag 时，才将未打标提交归入即将发布的新版本。
  if (pendingRelease && rawReleases.length > 0) {
    const latestMaplibre = rawReleases
      .flatMap((r) => r.packages)
      .find((p) => p.name === 's3m-maplibre')?.version;
    const latestThree = rawReleases
      .flatMap((r) => r.packages)
      .find((p) => p.name === 's3m-three')?.version;

    const maplibreBumped =
      pendingRelease.maplibre && compareSemver(pendingRelease.maplibre, latestMaplibre) > 0;
    const threeBumped =
      pendingRelease.three && compareSemver(pendingRelease.three, latestThree) > 0;

    if (maplibreBumped || threeBumped) {
      const packages = [];
      if (maplibreBumped) {
        packages.push({
          name: 's3m-maplibre',
          version: pendingRelease.maplibre,
          tag: `s3m-maplibre@${pendingRelease.maplibre}`,
        });
      }
      if (threeBumped) {
        packages.push({
          name: 's3m-three',
          version: pendingRelease.three,
          tag: `s3m-three@${pendingRelease.three}`,
        });
      }
      const version = maplibreBumped ? pendingRelease.maplibre : pendingRelease.three;
      const title = maplibreBumped ? `v${version}` : `s3m-three@${version}`;
      const primaryTag = packages[0].tag;
      rawReleases.unshift({
        id: slugifyId(title, usedIds),
        title,
        version,
        date: pendingRelease.date || new Date().toISOString().slice(0, 10),
        hash: '',
        shortHash: '',
        primaryTag,
        packages,
        note: notesByVersion[version] || notesByVersion[primaryTag] || null,
        commits: untaggedCommits,
      });
    }
  }

  const releases = rawReleases.map((r, i) => {
    const prev = rawReleases[i + 1] || null;
    const compareUrl = prev
      ? `${repoUrl}/compare/${prev.primaryTag}...${r.primaryTag}`
      : null;
    const releaseUrl = `${repoUrl}/releases/tag/${r.primaryTag}`;
    return {
      id: r.id,
      title: r.title,
      version: r.version,
      date: r.date,
      primaryTag: r.primaryTag,
      packages: r.packages,
      note: r.note,
      compareUrl,
      releaseUrl,
      commitCount: r.commits.length,
      groups: finalizeGroups(r.commits),
    };
  });

  const totalCommits = releases.reduce((acc, r) => acc + r.commitCount, 0);
  return {
    repoUrl,
    releases,
    stats: {
      totalReleases: releases.length,
      totalCommits,
      latestVersion: releases[0]?.version || '',
      latestDate: releases[0]?.date || '',
    },
  };
}

/** 格式化单条提交文本：先安全转义，再高亮行内 `code` 与 (#PR) 链接 */
function formatCommitDescription(text, repoUrl) {
  let html = escapeHtml(text);
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(
    /\(#(\d+)\)/g,
    `(<a class="cl-pr" href="${escapeHtml(repoUrl)}/pull/$1" target="_blank" rel="noreferrer">#$1</a>)`,
  );
  return html;
}

function renderReleaseArticle(r, repoUrl, headingTag = 'h2') {
  const pkgBadges = r.packages
    .map(
      (p) =>
        `<span class="cl-pkg-badge ${p.name === 's3m-three' ? 'cl-pkg-three' : 'cl-pkg-maplibre'}">${escapeHtml(p.name)}@${escapeHtml(p.version)}</span>`,
    )
    .join('');

  const compareLink = r.compareUrl
    ? `<a class="cl-compare-link" href="${escapeHtml(r.compareUrl)}" target="_blank" rel="noreferrer">Compare ↗</a>`
    : '';

  const noteHtml = r.note?.summary
    ? `<p class="cl-summary">${formatCommitDescription(r.note.summary, repoUrl)}</p>`
    : '';

  let bodyHtml = '';
  if (r.groups.length > 0) {
    bodyHtml = r.groups
      .map(
        (g) => `<div class="cl-group">
  <div class="cl-group-head"><span class="cl-type-pill ${g.cls}">${escapeHtml(g.label)}</span><span class="cl-group-count">${g.items.length}</span></div>
  <ul class="cl-commit-list">${g.items
    .map(
      (item) =>
        `<li class="cl-commit">${
          item.scope ? `<span class="cl-scope">${escapeHtml(item.scope)}</span>` : ''
        }<span class="cl-desc">${formatCommitDescription(item.description, repoUrl)}</span><a class="cl-sha" href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">${escapeHtml(item.shortHash)}</a></li>`,
    )
    .join('')}</ul>
</div>`,
      )
      .join('\n');
  } else if (!r.note) {
    bodyHtml = `<p class="cl-empty-note">版本同步构建与产物发布${
      r.compareUrl
        ? `，完整代码变更见 <a href="${escapeHtml(r.compareUrl)}" target="_blank" rel="noreferrer">GitHub Compare</a>`
        : ''
    }。</p>`;
  }

  const headAttr = headingTag === 'h2' ? ' data-heading' : '';
  return `<section class="cl-release">
  <div class="cl-release-head">
    <${headingTag} id="${escapeHtml(r.id)}" class="cl-version-title"${headAttr}><a class="cl-version-link" href="${escapeHtml(r.releaseUrl)}" target="_blank" rel="noreferrer">${escapeHtml(r.title)}</a><a class="anchor" href="#${escapeHtml(r.id)}" aria-label="锚点">#</a></${headingTag}>
    <div class="cl-release-meta">
      <time class="cl-date">${escapeHtml(r.date)}</time>
      ${compareLink}
    </div>
  </div>
  <div class="cl-pkg-row">${pkgBadges}</div>
  ${noteHtml}
  ${bodyHtml}
</section>`;
}

/**
 * 将结构化模型渲染为文档站内嵌 HTML 与右侧 TOC。
 */
export function renderChangelogHtml(model, options = {}) {
  const recentCount = options.recentCount ?? 20;
  const recent = model.releases.slice(0, recentCount);
  const older = model.releases.slice(recentCount);

  const toc = [];
  for (const r of recent) {
    toc.push({ id: r.id, text: `${r.title} (${r.date})`, depth: 2 });
  }

  const statsHtml = `<div class="cl-stats">
  <div class="cl-stat-card">
    <span class="cl-stat-label">最新正式版本</span>
    <strong class="cl-stat-value">${escapeHtml(model.stats.latestVersion ? `v${model.stats.latestVersion}` : '—')}</strong>
    <span class="cl-stat-sub">${escapeHtml(model.stats.latestDate || '暂无发布记录')}</span>
  </div>
  <div class="cl-stat-card">
    <span class="cl-stat-label">累计正式发版</span>
    <strong class="cl-stat-value">${model.stats.totalReleases}</strong>
    <span class="cl-stat-sub">基于 Git Tag 自动聚合</span>
  </div>
  <div class="cl-stat-card">
    <span class="cl-stat-label">收录有效提交</span>
    <strong class="cl-stat-value">${model.stats.totalCommits}</strong>
    <span class="cl-stat-sub">按 Conventional Commits 分类</span>
  </div>
</div>`;

  const recentHtml = recent
    .map((r) => renderReleaseArticle(r, model.repoUrl, 'h2'))
    .join('\n');

  let olderHtml = '';
  if (older.length > 0) {
    const archiveId = 'older-releases';
    const firstOld = older[0].title;
    const lastOld = older[older.length - 1].title;
    toc.push({ id: archiveId, text: `更早版本归档 (${older.length})`, depth: 2 });
    olderHtml = `<h2 id="${archiveId}" data-heading>更早版本归档<a class="anchor" href="#${archiveId}" aria-label="锚点">#</a></h2>
<details class="cl-archive">
  <summary class="cl-archive-summary">展开查看更早的 ${older.length} 个正式版本（${escapeHtml(lastOld)} ~ ${escapeHtml(firstOld)}）</summary>
  <div class="cl-archive-body">
    ${older.map((r) => renderReleaseArticle(r, model.repoUrl, 'h3')).join('\n')}
  </div>
</details>`;
  }

  const emptyFallback =
    model.releases.length === 0
      ? `<div class="callout callout-note"><div class="callout-title">提示</div><div class="callout-body"><p>当前构建环境未检测到 Git Tag 历史。完整发布记录请前往 <a href="${escapeHtml(model.repoUrl)}/releases" target="_blank" rel="noreferrer">GitHub Releases</a> 查看。</p></div></div>`
      : '';

  const html = `<h1>更新日志</h1>
<p class="cl-lead">本页由文档构建引擎自动读取 Git Tag 与提交记录生成，仅展示已正式打标发布的版本，涵盖 <code>s3m-maplibre</code> 与 <code>s3m-three</code> 两个包。完整 Release 归档亦可前往 <a href="${escapeHtml(model.repoUrl)}/releases" target="_blank" rel="noreferrer">GitHub Releases</a> 查看。</p>
${statsHtml}
${emptyFallback}
<div class="cl-timeline">
${recentHtml}
</div>
${olderHtml}`;

  return { html, toc };
}

/** 从本地仓库读取完整 git log（单次命令，~30ms） */
export function readGitLog(rootDir) {
  try {
    const out = execFileSync(
      'git',
      ['log', '--format=%H%x1f%h%x1f%P%x1f%cs%x1f%s%x1f%D', '--decorate=short'],
      { cwd: rootDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    if (!out.trim()) return [];
    const commits = [];
    for (const line of out.split('\n')) {
      if (!line) continue;
      const [hash, shortHash, parentsRaw, date, subject, refs = ''] = line.split('\x1f');
      if (!hash) continue;
      commits.push({
        hash,
        shortHash,
        parents: parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [],
        date: date || '',
        subject: subject || '',
        refs,
      });
    }
    return commits;
  } catch {
    return [];
  }
}

function readCuratedNotes(rootDir) {
  const file = path.resolve(rootDir, 'site/docs/changelog-notes.json');
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * 构建期总入口：读取 git 历史 + 可选人工精选备注 → 生成 HTML、TOC 与模型。
 */
export async function buildChangelogPage(rootDir, options = {}) {
  const rawCommits = readGitLog(rootDir);
  const notesByVersion = readCuratedNotes(rootDir);

  let pendingRelease = options.pendingRelease ?? null;
  if (!pendingRelease) {
    try {
      const mPkg = JSON.parse(
        readFileSync(path.resolve(rootDir, 'packages/s3m-maplibre/package.json'), 'utf8'),
      );
      const tPkg = JSON.parse(
        readFileSync(path.resolve(rootDir, 'packages/s3m-three/package.json'), 'utf8'),
      );
      pendingRelease = {
        maplibre: mPkg.version,
        three: tPkg.version,
        date: new Date().toISOString().slice(0, 10),
      };
    } catch {
      pendingRelease = null;
    }
  }

  const model = buildChangelogModel(rawCommits, {
    repoUrl: options.repoUrl || DEFAULT_REPO_URL,
    notesByVersion,
    pendingRelease,
  });
  const { html, toc } = renderChangelogHtml(model, { recentCount: options.recentCount ?? 20 });
  const readMinutes = Math.max(2, Math.min(10, Math.round(model.stats.totalCommits / 35)));
  return { html, toc, model, readMinutes };
}
