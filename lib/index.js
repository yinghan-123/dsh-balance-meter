/**
 * dsh-balance-meter 的 Host 半。
 *
 * 职责只有两件：
 *   1. 把本地会话日志里的 token 用量折叠成「本会话 / 今日 / 本月 / 全部」
 *      的账本（见 store.js），并跟随新事件增量更新；
 *   2. 用一条只读 HTTP 路由把账本 + DeepSeek 账户余额交给浏览器半
 *      （`/dsh-balance-meter/api/summary`）。
 *
 * 余额优先走 DSH 自己的账户服务（`deepseekAccount`），这样浏览器端不需要
 * 额外权限；只有在 config.apiKey 配了 API Key 时才直接请求官方
 * `/user/balance` 兜底。
 *
 * 服务获取是这里最容易踩坑的地方：`ctx.get` 在这个宿主的插件 ctx 上并不可靠
 * （sessionQuery、web 都印证过），所以每个服务都额外走 `ctx.inject` 等待就绪，
 * 并把命中方式（`get` / `get-loose` / `reflect` / `prop` / `inject`）写进 summary
 * 的 debug 供界面诊断。
 *
 * @module dsh-balance-meter
 */

import { createUsageStore, normalizeConfig } from './store.js'
import { registerExportRoute, registerSummaryRoute } from './route.js'
import { registerDocsRoute, registerHealthRoute } from './docs.js'
import { createPriceSync, registerPricingRoute } from './price-sync.js'
import { createIdentityProbe } from './identity.js'

export const name = 'dsh-balance-meter'

/** 与 package.json 保持一致的构建标识：用来确认宿主真的换了新版。 */
export const PLUGIN_VERSION = '0.31.0'

// cordis 是严格注入：apply 里硬依赖的服务必须声明。
// sessionQuery / deepseekAccount 用多路兜底按需读取（缺失时降级）。
export const inject = ['webServer']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} rawConfig
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-balance-meter') : undefined

  /** 由 `ctx.inject` 就绪后写入的强引用（最可靠的一条路径）。 */
  const held = { sessionQuery: undefined, deepseekAccount: undefined, llm: undefined, settings: undefined }
  const access = { sessionQuery: 'unresolved', deepseekAccount: 'unresolved', llm: 'unresolved', settings: 'unresolved' }

  /**
   * 读一个服务，按可靠性从高到低依次尝试：
   *   inject（held） → ctx.get(strict) → ctx.get(loose) → ctx.reflect.get → ctx[name]
   * 每一步都记录命中方式，方便客户端诊断里一眼看出是谁在工作。
   */
  function pick(name) {
    if (held[name]) return held[name]

    if (typeof ctx.get === 'function') {
      try {
        const value = ctx.get(name)
        if (value) {
          access[name] = 'get'
          return value
        }
      } catch {
        /* 继续下一条路径 */
      }
      try {
        // strict=false：允许读到尚未 active 的提供者，覆盖加载早期的时序。
        const value = ctx.get(name, false)
        if (value) {
          access[name] = 'get-loose'
          return value
        }
      } catch {
        /* 继续下一条路径 */
      }
    }

    const reflect = ctx.reflect
    if (reflect && typeof reflect.get === 'function') {
      try {
        const value = reflect.get(name)
        if (value) {
          access[name] = 'reflect'
          return value
        }
      } catch {
        /* 继续下一条路径 */
      }
    }

    try {
      const value = ctx[name]
      if (value) {
        access[name] = 'prop'
        return value
      }
    } catch {
      /* 继续下一条路径 */
    }

    access[name] = 'missing'
    return undefined
  }

  // 官方价格同步：启动后自动抓一次，此后每 6 小时刷新；计费优先用它。
  const priceSync = createPriceSync({ getWeb: () => pick('web'), logger, debugFile: config.debugFile })

  // 模型身份探测：向宿主问端点主机、端点目录、端点元数据（实测事实）。
  // 拿不到就走旧的行为特征推断，界面上会标「未实测」。
  const identity = createIdentityProbe({
    getLlm: () => pick('llm'),
    getSettings: () => pick('settings'),
    getAccount: () => pick('deepseekAccount'),
    logger,
  })

  const store = createUsageStore({
    getSessionQuery: () => pick('sessionQuery'),
    getAccount: () => pick('deepseekAccount'),
    config,
    logger,
    services: () => ({ ...access, version: PLUGIN_VERSION }),
    pricingState: () => priceSync.current(),
    identity,
    // 运行态诊断文件里写版本号：不用打开界面就能确认跑的是哪一版。
    version: PLUGIN_VERSION,
  })

  ctx.effect(() => priceSync.start(), 'dsh-balance-meter: pricing sync')

  /** 等某个服务真正就绪再挂回调；它比所有同步兜底都稳。 */
  function waitFor(name, onReady) {
    try {
      if (typeof ctx.inject !== 'function') return undefined
      return ctx.inject([name], (child) => {
        const value = child[name]
        if (!value) return undefined
        held[name] = value
        access[name] = 'inject'
        onReady?.(value)
        return () => {
          held[name] = undefined
          access[name] = 'closed'
        }
      })
    } catch (error) {
      logger?.warn?.(`dsh-balance-meter: inject ${name} failed`, error)
      return undefined
    }
  }

  // web 服务同样只有 inject 才稳定拿到（ctx.get 在这个 ctx 上时有时无）。
  // 就绪后立刻同步一次官方价格，避免启动早期拿到空服务而回退到 Node 直连。
  const webFiber = waitFor('web', () => {
    priceSync.refresh().catch((error) => logger?.warn?.('dsh-balance-meter: pricing refresh failed', error))
  })

  const sessionQueryFiber = waitFor('sessionQuery', () => {
    // 服务就绪后补一次扫描（早先的扫描可能因为拿不到服务而空转）。
    const timer = setTimeout(() => {
      store.scanAll().catch((error) => logger?.warn?.('dsh-balance-meter: rescan failed', error))
    }, 50)
    timer.unref?.()
  })
  const accountFiber = waitFor('deepseekAccount')
  // 模型身份探测要用宿主的两样东西：LLM 注册表（路由/端点目录/元数据）与设置服务
  // （用户真正配的 baseURL）。它们就绪后立刻预热一次端点目录，
  // 让第一次打开面板就能看到「端点实测」而不是「推断」。
  const llmFiber = waitFor('llm', () => {
    store.warmIdentity?.()
  })
  const settingsFiber = waitFor('settings')

  ctx.effect(
    () => () => {
      for (const fiber of [sessionQueryFiber, accountFiber, webFiber, llmFiber, settingsFiber]) {
        try {
          fiber?.dispose?.()
        } catch {
          /* 已被宿主回收 */
        }
      }
    },
    'dsh-balance-meter: service fibers',
  )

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

  // 导出：CSV/JSON 文本回浏览器，或 `save=1` 直接落进用户可见的下载目录。
  ctx.effect(
    () =>
      registerExportRoute({
        webServer: ctx.webServer,
        exportSnapshot: (query) => store.exportSnapshot(query),
        logger,
      }),
    'dsh-balance-meter: export route',
  )

  // 官方资料搜索：复用 DSH 自带的联网搜索，只过滤 deepseek 官方域名。
  ctx.effect(
    () =>
      registerDocsRoute({
        webServer: ctx.webServer,
        getWeb: () => pick('web'),
        logger,
      }),
    'dsh-balance-meter: docs route',
  )

  // 自检路由：搜索失败时客户端先打这里，区分「路由问题」还是「搜索问题」。
  ctx.effect(
    () =>
      registerHealthRoute({
        webServer: ctx.webServer,
        getWeb: () => pick('web'),
      }),
    'dsh-balance-meter: health route',
  )

  // 价格查询与手动同步（GET 读当前价，POST 立即抓官方页面）。
  ctx.effect(
    () =>
      registerPricingRoute({
        webServer: ctx.webServer,
        priceSync,
      }),
    'dsh-balance-meter: pricing route',
  )
}
