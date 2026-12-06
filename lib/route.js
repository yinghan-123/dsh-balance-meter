/**
 * 浏览器半唯一的取数入口：一条只读 JSON 路由。
 * 走 `webServer.register` 而不是 typert Remote，是为了让这个插件不依赖
 * 宿主的 Remote 生成器，装在任意 0.2.x 上都能跑。
 *
 * @module dsh-balance-meter/route
 */

/** 路由路径；浏览器半硬编码同一常量（lib/client.js）。 */
export const SUMMARY_PATH = '/dsh-balance-meter/api/summary'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/**
 * @param {{
 *   webServer: { register: (route: object) => () => void },
 *   summary: (query: { sessionId?: string }) => Promise<unknown>,
 *   logger?: { warn: (...args: unknown[]) => void },
 * }} deps
 */
export function registerSummaryRoute({ webServer, summary, logger }) {
  const route = {
    kind: 'exact',
    path: SUMMARY_PATH,
    // 只给已认证的浏览器页面看；余额属于账户数据。
    auth: 'required',
    async resource(request) {
      let sessionId
      try {
        sessionId = new URL(request.url).searchParams.get('session') ?? undefined
      } catch {
        sessionId = undefined
      }
      try {
        return jsonResponse(await summary({ sessionId }))
      } catch (error) {
        logger?.warn?.('dsh-balance-meter: summary failed', error)
        return jsonResponse(
          { error: 'summary-failed', message: String(error?.message ?? error) },
          500,
        )
      }
    },
  }
  return webServer.register(route)
}
