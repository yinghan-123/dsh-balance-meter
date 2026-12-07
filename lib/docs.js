/**
 * DeepSeek 官方资料搜索：把 DSH 自带的联网搜索（`ctx.web.search`）包一层，
 * 只保留 deepseek 官方域名的结果，供浏览器半在面板里检索价格、峰谷、账单规则。
 *
 * 不抓正文、不落盘：一次请求 = 一次搜索，结果原样返回给界面点开。
 *
 * @module dsh-balance-meter/docs
 */

/** 官方资料搜索路由。 */
export const DOCS_PATH = '/dsh-balance-meter/api/docs'

/** 自检路由：确认这条前缀下的路由确实注册、认证确实通过。 */
export const HEALTH_PATH = '/dsh-balance-meter/api/health'

/** 只认这些域名（含子域）的搜索结果。 */
const OFFICIAL_HOSTS = [
  'api-docs.deepseek.com',
  'platform.deepseek.com',
  'deepseek.com',
  'static.deepseek.com',
]

export const DEFAULT_QUERY = 'DeepSeek API 价格 峰谷 计费规则'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/** 判断一个结果 URL 是否属于官方站点。 */
export function isOfficialUrl(url) {
  try {
    const host = new URL(url).hostname
    return OFFICIAL_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
  } catch {
    return false
  }
}

/**
 * 执行一次官方资料搜索。
 * @param {{ getWeb: () => any, logger?: { warn: (...a: unknown[]) => void } }} deps
 * @param {string} q 用户输入
 */
export async function searchDocs({ getWeb, logger }, q) {
  const web = getWeb()
  if (!web || typeof web.search !== 'function') {
    return { ok: false, error: 'web-unavailable', message: '宿主没有可用的联网搜索服务' }
  }
  const keyword = typeof q === 'string' && q.trim() ? q.trim() : DEFAULT_QUERY
  const query = `${keyword} DeepSeek 官方`

  let result
  try {
    result = await web.search(
      { query, maxResults: 8 },
      // 15s：再长会让宿主把 HTTP 请求本身掐断，客户端只能拿到空响应。
      typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15_000) : undefined,
    )
  } catch (error) {
    logger?.warn?.('dsh-balance-meter: docs search failed', error)
    return { ok: false, error: 'search-failed', message: String(error?.message ?? error) }
  }

  const sources = Array.isArray(result?.sources) ? result.sources : []
  const official = sources.filter((source) => isOfficialUrl(source?.url))
  // 官方站点结果为空时不硬凑：如实把原始结果交出去并标记 fallback。
  const picked = official.length > 0 ? official : sources
  return {
    ok: true,
    query,
    keyword,
    fallback: official.length === 0 && sources.length > 0,
    truncated: Boolean(result?.truncated),
    content: typeof result?.content === 'string' ? result.content.slice(0, 600) : undefined,
    sources: picked.slice(0, 10).map((source) => ({
      url: source.url,
      title: source.title ?? source.url,
      snippet: source.snippet ?? source.summary ?? '',
    })),
  }
}

/**
 * @param {{
 *   webServer: { register: (route: object) => () => void },
 *   getWeb: () => any,
 *   logger?: { warn: (...args: unknown[]) => void },
 * }} deps
 */
export function registerDocsRoute({ webServer, getWeb, logger }) {
  return webServer.register({
    kind: 'exact',
    path: DOCS_PATH,
    auth: 'required',
    async resource(request) {
      let q
      try {
        q = new URL(request.url).searchParams.get('q') ?? undefined
      } catch {
        q = undefined
      }
      try {
        return jsonResponse(await searchDocs({ getWeb, logger }, q))
      } catch (error) {
        logger?.warn?.('dsh-balance-meter: docs route failed', error)
        return jsonResponse({ ok: false, error: 'internal', message: String(error?.message ?? error) }, 500)
      }
    },
  })
}

/**
 * 自检路由：浏览器半在搜索失败时先打这里，区分「路由没注册」和「搜索本身失败」。
 * @param {{ webServer: { register: (route: object) => () => void }, getWeb: () => any }} deps
 */
export function registerHealthRoute({ webServer, getWeb }) {
  return webServer.register({
    kind: 'exact',
    path: HEALTH_PATH,
    auth: 'required',
    async resource() {
      let webReady = false
      try {
        const web = getWeb()
        webReady = Boolean(web && typeof web.search === 'function')
      } catch {
        webReady = false
      }
      return jsonResponse({ ok: true, web: webReady, at: Date.now() })
    },
  })
}
