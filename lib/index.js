/**
 * dsh-balance-meter 的 Host 半。
 *
 * 职责只有两件：
 *   1. 把本地会话日志里的 token 用量折叠成「本会话 / 今日 / 本月 / 全部」
 *      的账本（见 store.js），并跟随新事件增量更新；
 *   2. 用一条只读 HTTP 路由把账本 + DeepSeek 账户余额交给浏览器半
 *      （`/dsh-balance-meter/api/summary`）。
 *
 * 余额优先走 DSH 自己的账户服务（`ctx.get('deepseekAccount').getBalance`），
 * 这样浏览器端不需要额外权限；只有在 config.apiKey 配了 API Key 时才
 * 直接请求官方 `/user/balance` 兜底。
 *
 * @module dsh-balance-meter
 */

import { createUsageStore, normalizeConfig } from './store.js'
import { registerSummaryRoute } from './route.js'

export const name = 'dsh-balance-meter'

// cordis 是严格注入：apply 里硬依赖的服务必须声明。
// sessionQuery / deepseekAccount 用 ctx.get() 按需读取（缺失时降级）。
export const inject = ['webServer']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} rawConfig
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const logger =
    typeof ctx.logger === 'function' ? ctx.logger('dsh-balance-meter') : undefined

  const store = createUsageStore({
    getSessionQuery: () => ctx.get('sessionQuery'),
    getAccount: () => ctx.get('deepseekAccount'),
    config,
    logger,
  })

  // 启动后异步预热一次，避免第一个请求等整轮扫描。
  ctx.effect(() => {
    const timer = setTimeout(() => {
      store.scanAll().catch((error) => logger?.warn?.('dsh-balance-meter: warm scan failed', error))
    }, 1200)
    timer.unref?.()
    return () => clearTimeout(timer)
  }, 'dsh-balance-meter: warm scan')

  // 增量：任何提交后的会话事件都可能是一条 assistant/message。
  ctx.effect(
    () => ctx.on('session/event', (session, event) => store.onSessionEvent(session, event)),
    'dsh-balance-meter: session events',
  )

  ctx.effect(
    () =>
      registerSummaryRoute({
        webServer: ctx.webServer,
        summary: (query) => store.summary(query),
        logger,
      }),
    'dsh-balance-meter: summary route',
  )
}
