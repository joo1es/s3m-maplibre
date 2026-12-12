import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildChangelogModel,
  buildChangelogPage,
  parseConventionalCommit,
  parseReleaseTag,
  renderChangelogHtml,
  type RawGitCommit,
} from '../../site/scripts/changelog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPO = 'https://github.com/joo1es/s3m-maplibre';

describe('自动化更新日志生成器（site/scripts/changelog.mjs）', () => {
  test('parseReleaseTag 识别双包 tag、legacy v tag 并忽略非发版 tag', () => {
    expect(parseReleaseTag('s3m-maplibre@0.4.54')).toEqual({ pkg: 's3m-maplibre', version: '0.4.54' });
    expect(parseReleaseTag('s3m-three@0.4.54')).toEqual({ pkg: 's3m-three', version: '0.4.54' });
    expect(parseReleaseTag('v0.2.12')).toEqual({ pkg: 'legacy', version: '0.2.12' });
    expect(parseReleaseTag('beta-test')).toBeNull();
    expect(parseReleaseTag('HEAD -> main')).toBeNull();
  });

  test('parseConventionalCommit 解析类型、作用域与噪音过滤', () => {
    expect(parseConventionalCommit('feat(s3m-three): 新增 waitForIdle API')).toEqual({
      type: 'feat',
      scope: 's3m-three',
      description: '新增 waitForIdle API',
      noise: false,
    });
    expect(parseConventionalCommit('fix: 修复瓦片淘汰空洞')).toEqual({
      type: 'fix',
      scope: '',
      description: '修复瓦片淘汰空洞',
      noise: false,
    });
    expect(parseConventionalCommit('perf(lod): 降低视锥剔除开销')).toEqual({
      type: 'perf',
      scope: 'lod',
      description: '降低视锥剔除开销',
      noise: false,
    });
    expect(parseConventionalCommit('无前缀历史提交')).toEqual({
      type: 'other',
      scope: '',
      description: '无前缀历史提交',
      noise: false,
    });
    expect(parseConventionalCommit('chore: release 0.4.54 / 0.4.54').noise).toBe(true);
    expect(parseConventionalCommit('Merge pull request #66 from foo/bar').noise).toBe(true);
    expect(parseConventionalCommit("Merge branch 'main' into feat").noise).toBe(true);
    expect(parseConventionalCommit('s3m-maplibre 0.4.13').noise).toBe(true);
  });

  test('buildChangelogModel 只输出已正式打 tag 的版本，并正确合并双包与去重 legacy 别名', () => {
    const raw: RawGitCommit[] = [
      // 未打标的新提交：默认不应出现在正式更新日志中
      {
        hash: 'aaaa1111',
        shortHash: 'aaaa111',
        parents: ['bbbb2222'],
        date: '2026-12-13',
        subject: 'docs: 尚未发版的文档修改',
        refs: 'HEAD -> main',
      },
      // 双包同步发布 0.4.54
      {
        hash: 'bbbb2222',
        shortHash: 'bbbb222',
        parents: ['cccc3333'],
        date: '2026-12-12',
        subject: 'chore: release 0.4.54 / 0.4.54',
        refs: 'tag: s3m-maplibre@0.4.54, tag: s3m-three@0.4.54',
      },
      {
        hash: 'cccc3333',
        shortHash: 'cccc333',
        parents: ['dddd4444'],
        date: '2026-12-12',
        subject: 'feat(tileset): 新增非阻塞首帧初始化 nonBlockingInit',
        refs: '',
      },
      {
        hash: 'dddd4444',
        shortHash: 'dddd444',
        parents: ['eeee5555', 'ffff6666'],
        date: '2026-12-12',
        subject: 'Merge pull request #70 from joo1es/fix/s3m1',
        refs: '',
      },
      {
        hash: 'eeee5555',
        shortHash: 'eeee555',
        parents: ['11112222'],
        date: '2026-12-12',
        subject: 'fix: 修复 S3M 1.x 与空数据容错',
        refs: '',
      },
      // 历史单提交带 legacy v0.4.2 别名 + 双包不同版本号
      {
        hash: '11112222',
        shortHash: '1111222',
        parents: ['22223333'],
        date: '2026-10-26',
        subject: 'chore: release 0.4.2 / 0.3.2',
        refs: 'tag: v0.4.2, tag: s3m-maplibre@0.4.2, tag: s3m-three@0.3.2',
      },
      {
        hash: '22223333',
        shortHash: '2222333',
        parents: [],
        date: '2026-10-26',
        subject: 'feat: 首个双包发布版本',
        refs: '',
      },
    ];

    const model = buildChangelogModel(raw, { repoUrl: REPO });
    expect(model.releases.length).toBe(2);

    const r0 = model.releases[0]!;
    expect(r0.title).toBe('v0.4.54');
    expect(r0.date).toBe('2026-12-12');
    expect(r0.packages).toEqual([
      { name: 's3m-maplibre', version: '0.4.54', tag: 's3m-maplibre@0.4.54' },
      { name: 's3m-three', version: '0.4.54', tag: 's3m-three@0.4.54' },
    ]);
    expect(r0.compareUrl).toBe(`${REPO}/compare/s3m-maplibre@0.4.2...s3m-maplibre@0.4.54`);
    // 不含未打标的 aaaa111，也不含 release commit 与 merge commit
    const subjects = r0.groups.flatMap((g) => g.items.map((i) => i.description));
    expect(subjects).toEqual([
      '新增非阻塞首帧初始化 nonBlockingInit',
      '修复 S3M 1.x 与空数据容错',
    ]);
    expect(r0.groups.map((g) => g.type)).toEqual(['feat', 'fix']);

    // v0.4.2 别名应被去重，只保留 s3m-maplibre@0.4.2 与 s3m-three@0.3.2
    const r1 = model.releases[1]!;
    expect(r1.title).toBe('v0.4.2');
    expect(r1.packages.map((p) => p.tag)).toEqual(['s3m-maplibre@0.4.2', 's3m-three@0.3.2']);
    expect(r1.compareUrl).toBeNull();
  });

  test('buildChangelogModel 支持发版脚本先行构建（package.json 高于最新 tag）与人工精选备注', () => {
    const raw: RawGitCommit[] = [
      {
        hash: 'aaaa1111',
        shortHash: 'aaaa111',
        parents: ['bbbb2222'],
        date: '2026-12-13',
        subject: 'feat: 即将随 0.4.55 发布的特性',
        refs: 'HEAD -> main',
      },
      {
        hash: 'bbbb2222',
        shortHash: 'bbbb222',
        parents: [],
        date: '2026-12-12',
        subject: 'chore: release 0.4.54 / 0.4.54',
        refs: 'tag: s3m-maplibre@0.4.54, tag: s3m-three@0.4.54',
      },
    ];

    // 当 package.json 等于最新 tag（0.4.54）时，不产生待发版本；entries 应合入统一分组渲染
    const same = buildChangelogModel(raw, {
      repoUrl: REPO,
      pendingRelease: { maplibre: '0.4.54', three: '0.4.54', date: '2026-12-13' },
      notesByVersion: {
        '0.4.54': {
          entries: [
            { type: 'feat', scope: 'tileset', description: '新增 nonBlockingInit 开关' },
            { type: 'fix', scope: 's3m1', description: '修复 S3M 1.x 解析器边界' },
          ],
        },
      },
    });
    expect(same.releases.map((r) => r.version)).toEqual(['0.4.54']);
    expect(same.releases[0]!.groups.map((g) => g.type)).toEqual(['feat', 'fix']);
    expect(same.releases[0]!.groups[0]!.items[0]!.description).toBe('新增 nonBlockingInit 开关');

    // 当 package.json 刚被 release.mjs 升到 0.4.55 时，自动把未打标提交归入 v0.4.55
    const bumped = buildChangelogModel(raw, {
      repoUrl: REPO,
      pendingRelease: { maplibre: '0.4.55', three: '0.4.55', date: '2026-12-13' },
    });
    expect(bumped.releases.map((r) => r.version)).toEqual(['0.4.55', '0.4.54']);
    expect(bumped.releases[0]!.groups[0]!.items[0]!.description).toBe('即将随 0.4.55 发布的特性');
  });

  test('renderChangelogHtml 输出安全 HTML、右侧大纲 TOC 与历史归档折叠', () => {
    const raw: RawGitCommit[] = [
      {
        hash: '1',
        shortHash: '1111111',
        parents: ['2'],
        date: '2026-12-12',
        subject: 'chore: release 0.4.3 / 0.4.3',
        refs: 'tag: s3m-maplibre@0.4.3, tag: s3m-three@0.4.3',
      },
      {
        hash: '2',
        shortHash: '2222222',
        parents: ['3'],
        date: '2026-12-12',
        subject: 'fix: 修复 <script>alert(1)</script> 转义问题',
        refs: '',
      },
      {
        hash: '3',
        shortHash: '3333333',
        parents: ['4'],
        date: '2026-12-11',
        subject: 'chore: release 0.4.2 / 0.4.2',
        refs: 'tag: s3m-maplibre@0.4.2, tag: s3m-three@0.4.2',
      },
      {
        hash: '4',
        shortHash: '4444444',
        parents: [],
        date: '2026-12-11',
        subject: 'feat: 旧版本能力',
        refs: '',
      },
    ];

    const model = buildChangelogModel(raw, { repoUrl: REPO });
    const { html, toc } = renderChangelogHtml(model, { recentCount: 1 });

    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<details class="cl-archive"');
    expect(toc.map((t) => t.id)).toEqual(['v0-4-3', 'older-releases']);
    for (const item of toc) {
      expect(html).toContain(`id="${item.id}"`);
    }
  });

  test('对真实仓库历史运行 buildChangelogPage 可解析出完整发版时间线', async () => {
    const page = await buildChangelogPage(ROOT);
    expect(page.model.releases.length).toBeGreaterThan(40);
    expect(page.toc.length).toBeGreaterThan(10);
    expect(page.html).toContain('更新日志');
    expect(page.html).toContain('0.4.54');
  });
});
