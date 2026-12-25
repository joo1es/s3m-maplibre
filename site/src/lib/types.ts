/** 构建期计算、序列化进页面、hydrate 时原样取回的数据结构 */

export interface TocItem {
  id: string;
  text: string;
  depth: number;
}

export interface NavItem {
  title: string;
  href: string;
  badge?: string;
}

export interface NavSection {
  title: string;
  items: NavItem[];
}

export interface TopNavLink {
  label: string;
  href: string;
  section?: string;
  external?: boolean;
}

export interface PageNavLink {
  title: string;
  section: string;
  href: string;
}

export interface SearchEntry {
  pageTitle: string;
  section: string;
  heading: string;
  href: string;
  snippet: string;
  /** 本节包含的 API 方法名 / 配置项名 / 关键词，用于精确检索长参数表与代码块 */
  keywords?: string[];
}

export interface HomeHeroCode {
  filename: string;
  html: string;
  raw: string;
}

export interface HomeInstallTab {
  label: string;
  cmd: string;
}

export interface HomeData {
  heroCode: HomeHeroCode;
  installTabs: HomeInstallTab[];
}

export interface ApiMember {
  name: string;
  kind: 'constructor' | 'method' | 'property';
  signature: string;
  optional?: boolean;
  doc?: string;
}

export interface ApiSymbol {
  id: string;
  name: string;
  pkg: 's3m-maplibre' | 's3m-three';
  kind: 'class' | 'interface' | 'type' | 'function' | 'const';
  doc: string;
  signature?: string;
  source: { file: string; line: number };
  members?: ApiMember[];
}

export interface ApiRefData {
  stats: {
    total: number;
    maplibre: number;
    three: number;
    classes: number;
    interfaces: number;
    functions: number;
    consts: number;
  };
  symbols: ApiSymbol[];
}

export interface PageData {
  layout: 'home' | 'doc';
  entry: string;
  section: string;
  brand: string;
  version: string;
  threeVersion: string;
  title: string;
  pageTitle: string;
  description: string;
  readMinutes: number;
  /** markdown 渲染后的正文 HTML（SSG 期生成，客户端只做 innerHTML 回填） */
  contentHtml: string;
  toc: TocItem[];
  nav: NavSection[];
  topNav: TopNavLink[];
  prev?: PageNavLink;
  next?: PageNavLink;
  repo: string;
  demoHref: string;
  analysisHref: string;
  threeDemoHref: string;
  smartCityHref: string;
  /** 可选源码查看链接（GitHub） */
  sourcePath?: string;
  /** 仅首页携带的代码展示数据 */
  home?: HomeData;
  /** 仅源码符号参考页携带的自动提取数据 */
  apiRef?: ApiRefData;
  /** 搜索兜底索引（所有页面标题与首段，file:// 离线也能搜） */
  fallbackSearch: SearchEntry[];
}
