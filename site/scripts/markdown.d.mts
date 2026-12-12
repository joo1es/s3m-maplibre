/**
 * `markdown.mjs` 的最小类型面，供 `site/vite.config.ts` 导入时通过严格类型检查。
 */
import type { PageData, SearchEntry } from '../src/lib/types.js';

export interface DocPage {
  entry: string;
  layout: 'home' | 'doc';
  section: string;
  md: string | null;
  kind?: 'changelog';
  badge?: string;
  title: string;
  pageTitle: string;
  description: string;
}

export const PAGES: DocPage[];
export const TOP_NAV: Array<{ label: string; href: string; section: string }>;
export const REPO_URL: string;
export function createRenderer(): Promise<unknown>;
export function buildPageData(page: DocPage, renderer: unknown, root: string): Promise<PageData>;
export function buildSearchIndex(renderer: unknown, root: string): Promise<SearchEntry[]>;
