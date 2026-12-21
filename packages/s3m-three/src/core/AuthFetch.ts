/**
 * 鉴权适配（Authenticate Hook）
 *
 * S3M 服务经常挂在带鉴权的网关后面：有的要求 URL 带 `?token=...`，有的要求
 * 请求头带 `Authorization` / `X-Token`，还有的 token 会过期需要定期换。内核在
 * 主线程发出的全部请求（数据集配置 scp、瓦片 .s3mb/.s3mblock、子图集 .texblock、
 * 棱线缓存、iServer 属性查询）都从这一个钩子过一遍，由使用方统一改写。
 *
 * 设计约束（对应 AGENTS.md 不变式①）：不传 `authenticate` 时，请求路径与旧版
 * 逐字一致——`authFetch` 直接短路到裸 `fetch(url)` / `fetch(url, init)`，连 init
 * 对象都不新建。
 *
 * 注意：鉴权只作用于**发到网络上的请求**，不参与内核的缓存键（瓦片 URL 带 `#N`
 * 片段与 nodes/pending 等内部 Map 的键都是改写前的原 URL），token 轮换不会导致
 * 重复加载同一块瓦片。重试时每次重新过钩子，token 刷新后重试天然带上新值。
 */

/** 请求类别，钩子按类别区分处理（比如属性查询走另一个网关） */
export type AuthRequestKind = 'config' | 'tile' | 'texblock' | 'creases' | 'attributes';

/**
 * 鉴权钩子调用上下文（可选第 3 参数，兼容旧的 2 参签名）。
 * 业务方可在 `lastStatus === 401` 时触发强制刷新 token（建议配合单飞 Promise 合并并发 401），
 * 正常请求（`attempt === 0`）直接走内存缓存，实现长会话无感续期。
 */
export interface AuthRequestContext {
  /** 本次请求是第几次尝试（首次为 0，第 1 次重试为 1，以此类推） */
  attempt: number;
  /** 上一次失败返回的 HTTP 状态码（如 401 / 403 / 502；首次或非 HTTP 错误如超时/断网时为 undefined） */
  lastStatus?: number;
}

/** 改写后的请求：实际请求的 URL + 需要附加的请求头 */
export interface AuthResolvedRequest {
  /** 实际发到网络上的 URL（可追加 `?token=...` 等鉴权参数） */
  url: string;
  /** 需要附加的请求头（如 `Authorization` / `X-Token`） */
  headers?: Record<string, string>;
}

/**
 * 鉴权适配函数。每个请求发出前调用一次：
 *
 * - 返回 `string`：只改写 URL（最简形式，如追加 `?token=`）；
 * - 返回 `{ url, headers }`：改写 URL 并附加请求头；
 * - 返回 `Promise`：支持异步（如先向认证服务换 token）。
 *
 * ```js
 * new S3MLayer({
 *   configUrl: 'https://gw.example.com/data/a.scp',
 *   authenticate: (url, kind) => ({
 *     url: `${url}${url.includes('?') ? '&' : '?'}token=${getToken()}`,
 *     headers: { 'X-Client': 's3m' },
 *   }),
 * });
 * ```
 */
export type AuthenticateFn = (
  url: string,
  kind: AuthRequestKind,
  context?: AuthRequestContext
) => string | AuthResolvedRequest | Promise<string | AuthResolvedRequest>;

/** 把钩子返回值归一成 `{ url, headers }`；返回值异常时兜底用原 URL */
export async function resolveAuthRequest(
  url: string,
  auth: AuthenticateFn | undefined,
  kind: AuthRequestKind,
  context?: AuthRequestContext
): Promise<AuthResolvedRequest> {
  if (!auth) return { url };
  const ctx: AuthRequestContext = context ?? { attempt: 0 };
  const out = await auth(url, kind, ctx);
  if (typeof out === 'string') return { url: out || url };
  if (!out || typeof out !== 'object') return { url };
  return { url: out.url || url, headers: out.headers };
}

/**
 * 带鉴权的 fetch：先过钩子改写 URL / 追加 header，再发请求。
 * `init.headers`（调用方自带的头）优先级高于钩子返回的 headers。
 * `auth` 未配置时与裸 `fetch` 完全等价（参数原样透传，不新建 init）。
 */
export async function authFetch(
  url: string,
  auth: AuthenticateFn | undefined,
  kind: AuthRequestKind,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch,
  context?: AuthRequestContext
): Promise<Response> {
  if (!auth) return init === undefined ? fetchImpl(url) : fetchImpl(url, init);
  const resolved = await resolveAuthRequest(url, auth, kind, context);
  const hookHeaders = resolved.headers && Object.keys(resolved.headers).length > 0 ? resolved.headers : null;
  if (!hookHeaders) return init === undefined ? fetchImpl(resolved.url) : fetchImpl(resolved.url, init);
  // 合并必须按 HeadersInit 的三种形态分别展开，不能对象展开：
  //   · 调用方传 `Headers` 实例时 `{ ...hook, ...init.headers }` 展开得到 `{}` —— 静默丢掉
  //     全部调用方请求头（Range / If-None-Match / 自定义 token 一起消失）；
  //   · 传 `[string, string][]` 时展开成数字键，`fetch` 直接报 illegal header；
  //   · 名字大小写敏感，`'x-token'` 与 `'X-Token'` 会被当成两个头。
  // 钩子头先写、调用方头后写 = 调用方显式给的头优先（与旧契约一致）；输出仍是普通对象，
  // 不改变既有调用方看到的形状。
  const merged = new Map<string, [string, string]>();
  for (const [key, value] of [...headerEntries(hookHeaders), ...headerEntries(init?.headers)]) {
    merged.set(key.toLowerCase(), [key, value]);
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of merged.values()) headers[key] = value;
  return fetchImpl(resolved.url, { ...init, headers });
}

/** `HeadersInit` → 键值对数组（Headers 实例 / 元组数组 / 普通对象三种形态都认） */
function headerEntries(h: HeadersInit | undefined): Array<[string, string]> {
  if (!h) return [];
  if (typeof Headers !== 'undefined' && h instanceof Headers) return [...h.entries()] as Array<[string, string]>;
  if (Array.isArray(h)) return h.map(([k, v]) => [String(k), String(v)]);
  return Object.entries(h as Record<string, string>);
}
