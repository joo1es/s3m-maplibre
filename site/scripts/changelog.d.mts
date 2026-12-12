export interface RawGitCommit {
  hash: string;
  shortHash: string;
  parents: string[];
  date: string;
  subject: string;
  refs: string;
}

export interface ChangelogNote {
  summary?: string;
  entries?: Array<{
    type: 'feat' | 'fix' | 'perf' | 'refactor' | 'docs' | 'other';
    scope?: string;
    description: string;
  }>;
}

export interface ChangelogCommitItem {
  hash: string;
  shortHash: string;
  date: string;
  type: string;
  scope: string;
  description: string;
  url: string;
}

export interface ChangelogGroup {
  type: string;
  label: string;
  pill: string;
  cls: string;
  items: ChangelogCommitItem[];
}

export interface ChangelogRelease {
  id: string;
  title: string;
  version: string;
  date: string;
  primaryTag: string;
  packages: Array<{ name: string; version: string; tag: string }>;
  note: ChangelogNote | null;
  compareUrl: string | null;
  releaseUrl: string;
  commitCount: number;
  groups: ChangelogGroup[];
}

export interface ChangelogModel {
  repoUrl: string;
  releases: ChangelogRelease[];
  stats: {
    totalReleases: number;
    totalCommits: number;
    latestVersion: string;
    latestDate: string;
  };
}

export function parseReleaseTag(
  rawTag: string,
): { pkg: 's3m-maplibre' | 's3m-three' | 'legacy'; version: string } | null;

export function parseConventionalCommit(subject: string): {
  type: string;
  scope: string;
  description: string;
  noise: boolean;
};

export function buildChangelogModel(
  rawCommits: RawGitCommit[],
  options?: {
    repoUrl?: string;
    notesByVersion?: Record<string, ChangelogNote>;
    pendingRelease?: { maplibre?: string; three?: string; date?: string } | null;
  },
): ChangelogModel;

export function renderChangelogHtml(
  model: ChangelogModel,
  options?: { recentCount?: number },
): { html: string; toc: Array<{ id: string; text: string; depth: number }> };

export function readGitLog(rootDir: string): RawGitCommit[];

export function buildChangelogPage(
  rootDir: string,
  options?: {
    repoUrl?: string;
    recentCount?: number;
    pendingRelease?: { maplibre?: string; three?: string; date?: string } | null;
  },
): Promise<{
  html: string;
  toc: Array<{ id: string; text: string; depth: number }>;
  model: ChangelogModel;
  readMinutes: number;
}>;
