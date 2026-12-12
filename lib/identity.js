/**
 * 模型身份探测：向宿主问「这个模型到底是什么」，而不是靠名字猜。
 *
 * 为什么要它：原来的指纹判定是**按名字猜**的——provider 名里含 deepseek 就算官方、
 * 模型名在价表里就算真型号。名字是用户可配的（第三方可以叫自己 `deepseek-flash`），
 * 猜出来的结论就不可靠。宿主其实有真接口能回答：
 *
 *   ① `ctx.llm.listProviders()` —— 这条路由在**本机**真的注册了吗？显示名是什么？
 *   ② `ctx.llm.listConfigurableProviders()` + `ctx.get('settings')`
 *      —— 这条路由实际打到哪个主机？（用户自己配的 baseURL，或内置默认值）
 *   ③ `ctx.get('deepseekAccount').inferenceOrigin`
 *      —— 账户路由的推理端点（凭据只对这个 origin 生效，所以它就是真实目的地）。
 *   ④ `ctx.llm.listModels(provider)` —— 端点**自己公布的型号目录**里有没有它？
 *      （账户路由的目录来自 DeepSeek 平台 /models；第三方路由来自它自己的目录。）
 *   ⑤ `ctx.llm.resolveModelInfo(provider, model)` —— 端点解析出的精确元数据
 *      （真名、上下文窗口、推理档位、模态）。
 *
 * 结论就建立在这些**实测事实**上：端点主机 + 端点目录 + 官方价表。
 * 拿不到事实时（没网、没登录、路由未注册）就退回旧的行为特征推断，
 * 并在证据里注明「未实测」——不把猜测说成实测。
 *
 * @module dsh-balance-meter/identity
 */

/** DeepSeek 官方端点主机。命中即视为官方直连。 */
export const OFFICIAL_HOSTS = new Set(['api.deepseek.com', 'platform.deepseek.com'])

/** 目录/元数据探测的缓存时长（10 分钟，与宿主自己的 /models 缓存同量级）。 */
const TTL_MS = 10 * 60 * 1000

/** 单次探测的超时上限：不让一个慢端点拖住整份 summary。 */
const PROBE_TIMEOUT_MS = 4_000

/**
 * 从 URL 里取主机名（小写、去端口）。
 * @param {unknown} value
 * @returns {string|null}
 */
export function hostOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    return new URL(value).host.toLowerCase()
  } catch {
    return null
  }
}

/**
 * 端点类型：
 *   official    主机就是 api.deepseek.com / platform.deepseek.com
 *   third-party 主机已知，但不是官方
 *   unknown     拿不到主机（自定义端点、或该路由不暴露端点信息）
 */
export function endpointKindOf(host) {
  if (!host) return 'unknown'
  return OFFICIAL_HOSTS.has(host) ? 'official' : 'third-party'
}

function withTimeout(promise, ms, label) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时`)), ms)
    timer?.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 身份探测器。
 *
 * @param {{
 *   getLlm?: () => any,
 *   getSettings?: () => any,
 *   getAccount?: () => any,
 *   logger?: { warn?: (...args: unknown[]) => void },
 *   ttlMs?: number,
 * }} deps
 */
export function createIdentityProbe({ getLlm, getSettings, getAccount, logger, ttlMs = TTL_MS } = {}) {
  /** provider -> 本机路由事实 */
  const routeCache = new Map()
  /** provider -> 端点目录（names 集合；null 表示拿不到） */
  const catalogCache = new Map()
  /** `provider/model` -> 端点解析出的精确元数据 */
  const resolvedCache = new Map()
  /** provider -> 正在进行的目录探测（避免并发重复打端点） */
  const inflightCatalog = new Map()

  function fresh(entry) {
    return entry && Date.now() - entry.at < ttlMs ? entry : null
  }

  /** 本机注册的路由清单（同步、无网络）。 */
  function registeredRoutes() {
    const llm = getLlm?.()
    if (!llm || typeof llm.listProviders !== 'function') return null
    try {
      const list = llm.listProviders()
      if (!Array.isArray(list)) return null
      return new Map(list.map((entry) => [entry.id, entry]))
    } catch (error) {
      logger?.warn?.('dsh-balance-meter: listProviders failed', error)
      return null
    }
  }

  /** 可配置路由目录：带 endpoint 与设置地址。 */
  function directory() {
    const llm = getLlm?.()
    if (!llm || typeof llm.listConfigurableProviders !== 'function') return null
    try {
      const list = llm.listConfigurableProviders()
      if (!Array.isArray(list)) return null
      return new Map(list.map((entry) => [entry.provider, entry]))
    } catch (error) {
      logger?.warn?.('dsh-balance-meter: listConfigurableProviders failed', error)
      return null
    }
  }

  /**
   * 用户为这条路由配置的 baseURL 主机。
   *
   * 走宿主的 settings 服务：目录条目给出 `settingsNs` + `settingsPath`，
   * 按路径取到 profile.baseURL——这才是**用户真正配的**端点，比默认值可靠。
   */
  function configuredHost(provider) {
    const entry = directory()?.get(provider)
    if (!entry) return null
    const settings = getSettings?.()
    if (!settings || typeof settings.describe !== 'function') return null
    try {
      const namespaces = settings.describe({ redactSecrets: true })
      if (!Array.isArray(namespaces)) return null
      let profile = namespaces.find((namespace) => namespace.ns === entry.settingsNs)?.value
      for (const key of entry.settingsPath ?? []) {
        profile = typeof profile === 'object' && profile !== null ? profile[key] : undefined
      }
      return hostOf(profile?.baseURL ?? profile?.baseUrl ?? profile?.baseUrlOverride)
    } catch (error) {
      logger?.warn?.('dsh-balance-meter: settings describe failed', error)
      return null
    }
  }

  /** 账户路由的真实推理端点（凭据只对这个 origin 发放，所以它就是目的地）。 */
  function accountOriginHost(provider) {
    const account = getAccount?.()
    if (!account) return null
    const origin = account.inferenceOrigin
    if (typeof origin !== 'string') return null
    // 账户路由的 provider id 由宿主固定；这里只把 origin 当作事实来源，
    // 不据此判定「是不是官方路由」——那仍由端点主机说了算。
    return hostOf(origin) ?? (provider ? null : null)
  }

  /**
   * 这条路由的本地事实：注册了吗？显示名？端点主机是什么？
   *
   * 全部是本地读取，不发网络请求，所以可以放进 summary 的同步路径。
   *
   * @param {string} provider
   */
  function routeFacts(provider) {
    const cached = fresh(routeCache.get(provider))
    if (cached) return cached.facts

    const routes = registeredRoutes()
    const registered = routes ? routes.has(provider) : null
    const routeName = routes?.get(provider)?.name ?? null

    const entry = directory()?.get(provider) ?? null
    const host =
      configuredHost(provider) ??
      hostOf(entry?.defaultBaseURL) ??
      accountOriginHost(provider) ??
      null

    const facts = {
      registered,
      routeName,
      endpointHost: host,
      endpointKind: endpointKindOf(host),
      endpointSource: host
        ? configuredHost(provider)
          ? '用户配置的 baseURL'
          : entry?.defaultBaseURL
            ? '内置默认端点'
            : '账户路由 origin'
        : '未知',
    }
    routeCache.set(provider, { at: Date.now(), facts })
    return facts
  }

  /**
   * 端点自己公布的型号目录。
   *
   * 返回 `names` 为 null 表示**拿不到**（未登录、无凭据、路由未注册、探测失败），
   * 这与「目录里有但没这个型号」是两回事：前者不能作为否定证据。
   *
   * @param {string} provider
   * @returns {Promise<{names: Set<string>|null, error: string|null}>}
   */
  async function catalogOf(provider) {
    const cached = fresh(catalogCache.get(provider))
    if (cached) return cached.value
    const pending = inflightCatalog.get(provider)
    if (pending) return pending

    const task = (async () => {
      const llm = getLlm?.()
      if (!llm || typeof llm.listModels !== 'function') {
        const value = { names: null, error: '宿主未提供模型目录接口' }
        catalogCache.set(provider, { at: Date.now(), value })
        return value
      }
      try {
        const list = await withTimeout(llm.listModels(provider), PROBE_TIMEOUT_MS, `listModels(${provider})`)
        if (!Array.isArray(list) || list.length === 0) {
          // 空目录无法区分「这个端点没有型号」和「没登录/没凭据」，按拿不到处理。
          const value = { names: null, error: '端点未给出可用目录（可能未登录或无凭据）' }
          catalogCache.set(provider, { at: Date.now(), value })
          return value
        }
        const value = { names: new Set(list.map((entry) => entry.id)), error: null }
        catalogCache.set(provider, { at: Date.now(), value })
        return value
      } catch (error) {
        const value = { names: null, error: String(error?.message ?? error) }
        catalogCache.set(provider, { at: Date.now(), value })
        return value
      } finally {
        inflightCatalog.delete(provider)
      }
    })()
    inflightCatalog.set(provider, task)
    return task
  }

  /**
   * 端点解析出的精确元数据（真名、上下文窗口、推理档位）。
   * @param {string} provider
   * @param {string} model
   */
  async function resolvedOf(provider, model) {
    const cacheKey = `${provider}/${model}`
    const cached = fresh(resolvedCache.get(cacheKey))
    if (cached) return cached.value
    const llm = getLlm?.()
    if (!llm || typeof llm.resolveModelInfo !== 'function') {
      const value = { info: null, error: '宿主未提供模型元数据接口' }
      resolvedCache.set(cacheKey, { at: Date.now(), value })
      return value
    }
    try {
      const info = await withTimeout(
        llm.resolveModelInfo(provider, model),
        PROBE_TIMEOUT_MS,
        `resolveModelInfo(${cacheKey})`,
      )
      const value = { info: info ?? null, error: null }
      resolvedCache.set(cacheKey, { at: Date.now(), value })
      return value
    } catch (error) {
      const value = { info: null, error: String(error?.message ?? error) }
      resolvedCache.set(cacheKey, { at: Date.now(), value })
      return value
    }
  }

  /**
   * 某个模型的全套实测事实（含端点目录与元数据，需要网络）。
   * @param {string} provider
   * @param {string} model
   */
  async function factsFor(provider, model) {
    const route = routeFacts(provider)
    const [catalog, resolved] = await Promise.all([catalogOf(provider), resolvedOf(provider, model)])
    return {
      ...route,
      catalogHit: catalog.names ? catalog.names.has(model) : null,
      catalogSize: catalog.names ? catalog.names.size : null,
      catalogError: catalog.error,
      resolved: resolved.info,
      resolvedError: resolved.error,
      /** 端点目录是否真的测到了（null = 没测到，不能当否定证据）。 */
      catalogKnown: catalog.names !== null,
    }
  }

  /**
   * 已缓存的实测事实（同步）。
   *
   * 面板每 12 秒轮询一次 summary，不能让它等网络：这里只取**已经测到**的，
   * 没有就退化成「未实测」。配合 `warm()` 后台刷新，下一轮就有实测支撑。
   *
   * @param {string} provider
   * @param {string} model
   */
  function cachedFacts(provider, model) {
    const route = routeFacts(provider)
    const catalog = catalogCache.get(provider)
    const resolved = resolvedCache.get(`${provider}/${model}`)
    const catalogFresh = fresh(catalog)
    const resolvedFresh = fresh(resolved)
    return {
      ...route,
      catalogKnown: Boolean(catalogFresh?.value?.names),
      catalogHit: catalogFresh?.value?.names ? catalogFresh.value.names.has(model) : null,
      catalogSize: catalogFresh?.value?.names ? catalogFresh.value.names.size : null,
      catalogError: catalogFresh?.value?.error ?? null,
      resolved: resolvedFresh?.value?.info ?? null,
      resolvedError: resolvedFresh?.value?.error ?? null,
    }
  }

  /**
   * 后台预热：把目录与元数据抓进缓存，下次 summary 就能直接用。
   * 失败也写缓存（带错误），免得每轮都重试同一个坏端点。
   */
  function warm(provider, model) {
    void catalogOf(provider).catch(() => {})
    void resolvedOf(provider, model).catch(() => {})
  }

  return { routeFacts, catalogOf, resolvedOf, factsFor, cachedFacts, warm, OFFICIAL_HOSTS }
}
