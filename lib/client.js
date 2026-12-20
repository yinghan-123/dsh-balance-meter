/**
 * dsh-balance-meter 的浏览器半。
 *
 * 这里手写的是 DSH Web 的懒加载 CJS 形态（`window.__ModuleLoader__.load`），
 * 不经过任何构建步骤：factory 里只 `require` 运行时已经提供的模块
 * （react），因此插件可以直接以源码发布、无需打包。
 *
 * 界面两块：
 *   - `conversation.composer.dock` + `shell.overlay`：会话页最底部的唯一入口，点开整合面板
 *     （余额、四格用量、峰谷拆分、今日按小时、近 14 天、会话排行、按模型、
 *     逐轮明细、导出、DeepSeek 官方资料搜索）。
 *   - `conversation.chat.assistant-actions`：每条最终回复的用量。
 *
 * 输入框上方不再有胶囊：余额与会话用量只在底部入口显示一次（见 0.12.0）。
 *
 * 数据全部来自 Host 半的 `/dsh-balance-meter/api/summary`，两个界面共享一个
 * 带节流的取数器，避免重复请求。
 *
 * @module dsh-balance-meter/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-balance-meter',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const React = require('react')
    const h = React.createElement
    /**
     * 下拉菜单通过 portal 挂到 document.body：消息动作行处在聊天滚动容器里，
     * 祖先的 `overflow` / `will-change: transform` 会把普通绝对定位菜单裁掉或
     * 当作定位包含块。没有 react-dom 的环境（单测、极旧 harness）退化为原地渲染。
     */
    const ReactDOM = (() => {
      try {
        const mod = require('react-dom')
        return mod && typeof mod.createPortal === 'function' ? mod : null
      } catch {
        return null
      }
    })()

    const SUMMARY_PATH = '/dsh-balance-meter/api/summary'
    const EXPORT_PATH = '/dsh-balance-meter/api/export'
    const DOCS_PATH = '/dsh-balance-meter/api/docs'
    const HEALTH_PATH = '/dsh-balance-meter/api/health'
    const PRICING_PATH = '/dsh-balance-meter/api/pricing'

    /**
     * 免责声明：面板底部与导出文件（Host 侧 store.js 的 `DISCLAIMER`）必须是同一句。
     * 浏览器半不能 import Host 模块，所以各写一份，测试里做一致性断言。
     */
    const DISCLAIMER = '本插件统计的数据仅供参考，以实际为准。'

    /**
     * 读 JSON 响应：空 body 或非 JSON（例如认证拒绝、宿主断流）时给出能定位的
     * 错误，而不是让浏览器抛 “Unexpected end of JSON input”。
     */
    async function readJson(response) {
      const text = await response.text()
      if (!text) throw new Error(`HTTP ${response.status} · 空响应`)
      try {
        return JSON.parse(text)
      } catch {
        throw new Error(`HTTP ${response.status} · 返回非 JSON：${text.slice(0, 120)}`)
      }
    }

    /** 打一次自检，把「路由是否正常」附进搜索错误里。 */
    async function probeHealth() {
      try {
        const response = await fetch(HEALTH_PATH, { credentials: 'same-origin', cache: 'no-store' })
        if (!response.ok) return `路由 HTTP ${response.status}`
        const body = await readJson(response)
        return body?.web ? '路由正常、搜索服务可用' : '路由正常、宿主没有联网搜索服务'
      } catch (error) {
        return `路由不可达（${String(error?.message ?? error)}）`
      }
    }

    /** 常用检索词：点的都是官方价格/计费主题。 */
    const DOC_CHIPS = [
      { label: '价格与峰谷', keyword: 'DeepSeek API 价格 峰谷时段' },
      { label: '缓存计费', keyword: 'DeepSeek 缓存命中 计费' },
      { label: '账单扣费', keyword: 'DeepSeek 扣费规则 余额' },
      { label: '限速并发', keyword: 'DeepSeek 限速 并发限制' },
    ]
    const REFRESH_MS = 12_000

    // ── 数据层：一个共享、去重、节流的 summary 取数器 ──────────────────────

    const dataStore = (() => {
      let snapshot = { phase: 'idle', data: null, error: null, sessionId: '', at: 0 }
      const listeners = new Set()
      let inflight = null
      let inflightKey = ''
      let timer = null
      let currentSessionId = ''

      function emit(next) {
        snapshot = next
        for (const listener of listeners) {
          try {
            listener()
          } catch {
            /* 单个订阅者出错不影响其它界面 */
          }
        }
      }

      function subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }

      function getSnapshot() {
        return snapshot
      }

      async function load({ sessionId, force = false } = {}) {
        if (typeof sessionId === 'string' && sessionId !== currentSessionId) currentSessionId = sessionId
        const key = currentSessionId
        if (inflight && inflightKey === key && !force) return inflight
        inflightKey = key
        const url = SUMMARY_PATH + (key ? `?session=${encodeURIComponent(key)}` : '')
        emit({ ...snapshot, phase: snapshot.data ? 'refreshing' : 'loading', sessionId: key, error: null })
        inflight = (async () => {
          try {
            const response = await fetch(url, {
              credentials: 'same-origin',
              cache: 'no-store',
              signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(45_000) : undefined,
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const data = await readJson(response)
            emit({ phase: 'ready', data, error: null, sessionId: key, at: Date.now() })
            return data
          } catch (error) {
            emit({ ...snapshot, phase: 'error', error: String(error?.message ?? error), sessionId: key })
            return null
          } finally {
            inflight = null
          }
        })()
        return inflight
      }

      function start() {
        if (timer !== null) return () => {}
        load()
        timer = setInterval(() => load(), REFRESH_MS)
        if (timer && typeof timer.unref === 'function') timer.unref()
        return () => {
          clearInterval(timer)
          timer = null
        }
      }

      return { subscribe, getSnapshot, load, start }
    })()

    // ── 会话统计：把 DSH 自带的 tokenUsage / contextPressure 投影与快照合并 ──

    const sessionStats = (() => {
      let value = null
      const listeners = new Set()
      return {
        get: () => value,
        set(next) {
          value = next
          for (const listener of listeners) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    })()

    /**
     * 把会话快照与两个投影折成面板要显示的数字。
     * - tokenUsage：DSH 的持久 token 记账（未命中/命中/写入/输出）
     * - contextPressure：上下文占用（下一次请求的 prompt 估算与窗口）
     * - conversation：窗口内的轮数、步数与耗时
     */
    function computeSessionStats({ conversation, tokenUsage, pressure, breakdown }) {
      const nodes = Array.isArray(conversation?.nodes) ? conversation.nodes : []
      let steps = 0
      let llmMs = 0
      for (const node of nodes) {
        if (node?.kind !== 'assistant') continue
        steps += 1
        const timing = node.timing
        if (timing?.stepStartTime && timing?.completedTime) {
          llmMs += Math.max(0, timing.completedTime - timing.stepStartTime)
        }
      }
      const turns = conversation?.turnTimings?.size ?? 0

      const uncached = Number(tokenUsage?.uncachedInputTokens) || 0
      const cacheRead = Number(tokenUsage?.cacheReadTokens) || 0
      const cacheWrite = Number(tokenUsage?.cacheWriteTokens) || 0
      const output = Number(tokenUsage?.outputTokens) || 0
      const inputTotal = uncached + cacheRead + cacheWrite
      const hitRate = inputTotal > 0 ? cacheRead / inputTotal : null

      const used = pressure?.projectedTokens ?? pressure?.pressureTokens ?? null
      const window = pressure?.contextWindow ?? null
      // contextBreakdown：系统提示 / 工具 / 对话消息的启发式构成，供上下文明细堆叠条与三行拆分。
      const contextBreakdown = breakdown
        ? {
            system: Number(breakdown.systemTokens) || 0,
            tools: Number(breakdown.toolsTokens) || 0,
            messages: Number(breakdown.messageTokens) || 0,
          }
        : null

      return {
        turns,
        steps,
        llmMs,
        tokens: { uncached, cacheRead, cacheWrite, output, total: inputTotal + output },
        hitRate,
        context: used !== null && window ? { used, window } : null,
        contextBreakdown,
      }
    }

    // ── 面板开关（胶囊与侧栏入口共用） ────────────────────────────────────

    const panelControl = (() => {
      let open = false
      const listeners = new Set()
      return {
        isOpen: () => open,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        open() {
          open = true
          for (const listener of listeners) listener()
          dataStore.start()
          dataStore.load({ force: true })
        },
        close() {
          open = false
          for (const listener of listeners) listener()
        },
      }
    })()

    // ── 格式化 ────────────────────────────────────────────────────────────

    function formatTokens(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '0'
      if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 2)}M`
      if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`
      return String(Math.round(n))
    }

    function formatMoney(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '0.00'
      if (n < 0.01) return n.toFixed(4)
      if (n < 1) return n.toFixed(3)
      return n.toFixed(2)
    }

    function totalOf(entry) {
      if (!entry) return 0
      // input（未命中）与 cacheRead（命中）互斥，总量要把两者都算上。
      return (Number(entry.input) || 0) + (Number(entry.cacheRead) || 0) + (Number(entry.output) || 0)
    }

    /**
     * 总 token：新版 Host 直接给 `tokens`，旧版只有分项。
     * 每个渲染点各写一遍三元迟早漏一处，所以统一在这里兜底。
     */
    function entryTokens(entry) {
      const explicit = Number(entry?.tokens)
      if (Number.isFinite(explicit) && explicit > 0) return explicit
      return totalOf(entry)
    }

    /**
     * 缓存命中率：新版 Host 给 `hitRate`（可能为 null），旧版没有这个字段。
     * 缺失时按分项自算，口径与 Host 一致：cacheRead / (input + cacheRead)。
     */
    function entryHitRate(entry) {
      const explicit = entry?.hitRate
      if (typeof explicit === 'number' && Number.isFinite(explicit)) return explicit
      const hit = Number(entry?.cacheRead) || 0
      const miss = Number(entry?.input) || 0
      return hit + miss > 0 ? hit / (hit + miss) : null
    }

    /**
     * 百分比：保留 1 位小数（0.7734 → 77.3%）。
     *
     * 取整会把最需要看的差异抹平：同一份用量里 77% 与 77.9% 是两回事，
     * 而缓存命中率高低直接决定这笔钱是贵还是便宜。
     * null/undefined 用破折号——「没发生请求」和「0% 命中」必须能区分。
     */
    function formatPercent(ratio) {
      if (ratio === null || ratio === undefined) return '—'
      const value = Number(ratio)
      if (!Number.isFinite(value)) return '—'
      return `${(value * 100).toFixed(1)}%`
    }

    /** 命中率文案：null 用破折号——0% 是「真的没命中」，两者不能混成一个。 */
    function formatHitRate(value) {
      return formatPercent(value)
    }

    /** 每次请求均价：Host 不给 avgCostPerCall 时不猜，显示破折号。 */
    function formatPerCall(entry) {
      const value = entry?.avgCostPerCall
      return typeof value === 'number' && Number.isFinite(value) ? `¥${formatMoney(value)}/次` : '—/次'
    }

    /**
     * 时间戳：Host 侧有的是 epoch ms，有的可能是 ISO 串，两种都能被 Date 吃下。
     * 解析失败返回破折号，免得表格里出现 "Invalid Date"。
     */
    function formatClock(value) {
      if (value === null || value === undefined) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    }

    /** 最后活跃时间：同源但用完整本地时间，会话排行里要能跨天分辨。 */
    function formatDayTime(value) {
      const at = Number(value)
      if (!Number.isFinite(at) || at <= 0) return '最后活跃时间未知'
      const date = new Date(at)
      if (Number.isNaN(date.getTime())) return '最后活跃时间未知'
      return date.toLocaleString()
    }

    function walletText(balance) {
      if (!balance) return { text: '余额 —', tone: 'muted' }
      if (balance.status === 'signed-out') return { text: '未登录', tone: 'muted' }
      if (balance.status === 'failed') return { text: '余额查询失败', tone: 'error' }
      const wallets = Array.isArray(balance.wallets) ? balance.wallets : []
      if (wallets.length === 0) return { text: '暂无余额', tone: 'muted' }
      const preferred = wallets.find((wallet) => wallet.currency === 'CNY') ?? wallets[0]
      const symbol = preferred.currency === 'USD' ? '$' : '¥'
      return { text: `${symbol}${formatMoney(preferred.balance)}`, tone: 'normal' }
    }

    function labelOfWallet(kind) {
      if (kind === 'bonus') return '赠送'
      if (kind === 'api') return 'API'
      if (kind === 'recharge') return '充值'
      return '余额'
    }

    // ── 样式 ──────────────────────────────────────────────────────────────

    const theme = {
      text: 'var(--dsw-alias-label-primary, #1f2328)',
      strong: 'var(--dsw-alias-label-primary, #1f2328)',
      dim: 'var(--dsw-alias-label-secondary, #57606a)',
      faint: 'var(--dsw-alias-label-tertiary, #6e7781)',
      border: 'var(--dsw-alias-border-l1, rgba(0,0,0,.1))',
      borderSoft: 'var(--dsw-alias-border-l2, rgba(0,0,0,.06))',
      card: 'var(--dsw-specific-tip, rgba(127,127,127,.06))',
      base: 'var(--dsw-alias-bg-base, #fff)',
      accent: 'var(--dsw-alias-state-business-primary, #1a7f37)',
      error: 'var(--dsw-alias-state-error-primary, #cf222e)',
    }

    /**
     * 图表分色：三段 token（命中 / 未命中 / 输出）各一色。
     * 主题变量里没有多系列色，这里用固定的中性色值；柱体统一 0.75 透明度，
     * 深色模式下也能与背景分开，而不用去赌宿主有没有对应的 alias。
     */
    const seriesColor = {
      hit: '#1a7f37',
      miss: '#0969da',
      output: '#8250df',
      empty: 'rgba(127,127,127,.18)',
    }

    /** 图表的「数据系列」口径：命中/未命中/输出三段互斥，加起来就是总量。 */
    function stackOf(item) {
      const hit = Number(item?.cacheRead) || 0
      const miss = Number(item?.input) || 0
      const output = Number(item?.output) || 0
      return { hit, miss, output, total: hit + miss + output }
    }

    /**
     * 一条序列的摘要：合计、日均、最大值项。
     * 柱状图只有相对高度看不出绝对量，所以每张图都配一行摘要。
     * @param {{ date?: string, hour?: number, cost?: number, calls?: number, hitRate?: number|null }[]} items
     */
    function seriesSummary(items) {
      const list = Array.isArray(items) ? items : []
      let tokens = 0
      let cost = 0
      let calls = 0
      let max = null
      for (const item of list) {
        const total = stackOf(item).total
        tokens += total
        cost += Number(item?.cost) || 0
        calls += Number(item?.calls) || 0
        if (total > 0 && (!max || total > stackOf(max).total)) max = item
      }
      return {
        tokens,
        cost,
        calls,
        avgTokens: list.length > 0 ? tokens / list.length : 0,
        max,
        maxTokens: max ? stackOf(max).total : 0,
      }
    }

    // ── 每轮 / 每条消息的用量 ──────────────────────────────────────────────

    /** 订阅账本快照的通用 hook：任何一次 summary 刷新都会重绘。 */
    function useStoreSnapshot() {
      const [, force] = React.useReducer((n) => n + 1, 0)
      React.useEffect(() => dataStore.subscribe(force), [])
      return dataStore.getSnapshot()
    }

    /**
     * 把 summary 的 turns/steps 数组索引成 Map。summary 每次刷新都是新对象，
     * 所以按对象身份缓存一层，避免每条消息渲染都重新建表。
     */
    let indexCache = { data: undefined, byTurn: null, byMessage: null }
    function indexOf(data) {
      // data 为 null（还没拉到数据）时也必须建一次空表，否则调用方拿到 null Map。
      if (indexCache.data === data && indexCache.byTurn) return indexCache
      const byTurn = new Map()
      const byMessage = new Map()
      if (data && Array.isArray(data.turns)) {
        for (const item of data.turns) if (item && typeof item.turn === 'number') byTurn.set(item.turn, item)
      }
      if (data && Array.isArray(data.steps)) {
        for (const item of data.steps) {
          if (item && typeof item.messageId === 'string') byMessage.set(item.messageId, item)
        }
      }
      indexCache = { data, byTurn, byMessage }
      return indexCache
    }

    /**
     * 新消息出现时账本还没拉到它：节流地催一次刷新（4s 内最多一次）。
     * 常规轮询仍是 REFRESH_MS，这个只是让"刚出现的那条"更快补上数字。
     */
    let lastNudge = 0
    let lastSession = ''
    function ensureFresh(sessionId) {
      const now = Date.now()
      // 第一次接触这个会话：无 force 拉一次，让 summary 带上 session 参数。
      if (typeof sessionId === 'string' && sessionId && sessionId !== lastSession) {
        lastSession = sessionId
        lastNudge = now
        dataStore.load({ sessionId })
        return
      }
      if (now - lastNudge < 4_000) return
      lastNudge = now
      dataStore.load({ force: true })
    }

    /** owner 传的是 TurnLocation：兼容数字与 {turn}/{index} 两种形态。 */
    function turnNumberOf(turn) {
      if (typeof turn === 'number') return turn
      if (turn && typeof turn === 'object') {
        if (typeof turn.turn === 'number') return turn.turn
        if (typeof turn.index === 'number') return turn.index
      }
      return undefined
    }

    function usageStyle() {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        columnGap: 5,
        rowGap: 0,
        padding: '0 2px',
        fontSize: 11,
        lineHeight: '18px',
        color: theme.faint,
        fontVariantNumeric: 'tabular-nums',
        maxWidth: '100%',
        minWidth: 0,
        userSelect: 'none',
      }
    }

    /**
     * 窄屏显示修补（样式注入）。
     *
     * 官方「助手消息动作行」是单行 flex（固定 28px 高、不换行）；本插件把
     * 输入/输出/金额塞进 extraActions 后，在手机窄屏 + 系统字体放大时整行
     * 会超出可用宽度被裁掉 —— 表现就是「输入 3.1k · 输出 700 · ¥0.004」
     * 显示不全。内联样式管不到父级，所以只注入一条命中「包含本插件用量条
     * 的动作行」的规则，让那一行允许换行并自适应高度；没有本插件条目的
     * 行完全不受影响。
     */
    let displayStyleInstalled = false
    function ensureDisplayStyle() {
      if (displayStyleInstalled) return
      if (typeof document === 'undefined' || !document.head) return
      displayStyleInstalled = true
      const style = document.createElement('style')
      style.dataset.plugin = 'dsh-balance-meter'
      style.textContent = [
        'div:has(> [data-balance-step-usage]){flex-wrap:wrap!important;height:auto!important;min-height:28px;row-gap:2px!important}',
        '[data-balance-step-usage]{flex:0 0 auto!important;max-width:100%!important}',
        '[data-balance-step-trigger]:hover,[data-balance-step-trigger][data-open="1"]{background:var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12))!important}',
        '@media (max-width:420px){[data-balance-dock-version]{display:none!important}}',
        // 隐藏原生 ContextMeter（写死在 InputBar、不在槽位）：根节点带 --dsh-context 锚点内联样式，
        // 触发器是 dock 内唯一 aria-haspopup="dialog" 的按钮；两者任一命中即隐藏。
        '[style*="--dsh-context"],[data-composer-dock] button[aria-haspopup="dialog"]{display:none!important}',
      ].join('\n')
      document.head.appendChild(style)
    }

    /** 倒计时文案：1h23m / 4m05s。 */
    function formatRemain(ms) {
      if (ms === null || ms === undefined) return ''
      const total = Math.max(0, Math.floor(ms / 1000))
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m`
      if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, '0')}s`
      return `${seconds}s`
    }

    /** 当前峰谷的一句话描述（含倒计时）。 */
    function peakText(peak, now) {
      if (!peak) return ''
      const isPeak = Boolean(peak.isPeak)
      const remain = peak.nextSwitchAt ? Math.max(0, peak.nextSwitchAt - now) : null
      const head = isPeak ? '高峰（2× 价）' : '空闲（高峰半价）'
      const tail = remain === null ? '' : ` · 距${isPeak ? '空闲' : '高峰'} ${formatRemain(remain)}`
      return `当前：${head}${tail}`
    }

    /** 把实时价/内置价摊平成「模型 → 单价」文案。 */
    function priceLines(pricing) {
      const live = pricing?.livePrices
      const fallback = pricing?.official
      const models = live ?? fallback
      if (!models || typeof models !== 'object') return []
      return Object.entries(models).map(([name, entry]) => {
        const off = entry?.off ?? entry
        if (!off) return { name, text: `${name}：无价格` }
        const offText = `空闲 命中 ${off.cacheHit} / 未命中 ${off.cacheMiss} / 输出 ${off.output}`
        const peak = entry?.peak
        const peakText = peak ? `；高峰 ${peak.cacheHit} / ${peak.cacheMiss} / ${peak.output}` : ''
        return { name, text: `${name}：${offText}${peakText}（元/百万 tokens）` }
      })
    }

    /** 价格未知（第三方模型没配价）时不要编造金额。 */
    function costLabel(entry) {
      if (!entry || entry.cost === null || entry.cost === undefined) return '未定价'
      const money = `≈¥${formatMoney(entry.cost)}`
      return entry.costComplete === false ? `${money}（部分未定价）` : money
    }

    function detailTitle(entry) {
      const lines = [
        `输入 ${formatTokens((Number(entry.input) || 0) + (Number(entry.cacheRead) || 0))} tok（其中缓存命中 ${formatTokens(entry.cacheRead)}）`,
        `输出 ${formatTokens(entry.output)} tok${entry.reasoning ? `（推理 ${formatTokens(entry.reasoning)}）` : ''}`,
      ]
      if (entry.cost === null || entry.cost === undefined) {
        lines.push('该模型没有价格配置，只统计 token')
      } else {
        lines.push(`按官方价（含峰谷）≈¥${formatMoney(entry.cost)}`)
        if (entry.costComplete === false) lines.push('其中含未定价模型的 token，未计入金额')
      }
      return lines.join('\n')
    }

    /**
     * 一条消息的输入/输出拆分。
     *
     * DSH 的 usage 是互斥口径：`input` 只含未命中缓存的输入，命中量在
     * `cacheRead`。对外说「输入」时要把两者相加，否则用户会以为输入只有几百 tok。
     */
    function stepSplit(entry) {
      const miss = Number(entry?.input) || 0
      const cached = Number(entry?.cacheRead) || 0
      const output = Number(entry?.output) || 0
      const input = miss + cached
      return {
        input,
        miss,
        cached,
        output,
        calls: Number(entry?.calls) || 0,
        rate: input > 0 ? cached / input : null,
      }
    }

    /**
     * 每条最终 assistant 消息（每轮最终回复）的动作行计费入口。
     *
     * 触发按钮只显示「计费 ¥0.004 ▾」，点开下拉菜单显示可对账的明细：
     * 输入（未命中 + 缓存命中）、输出（含推理）、金额、缓存命中率。
     * 原先平铺的「输入 … · 输出 … · ¥… ?」在手机上太长会被动作行裁掉，
     * 而且 ? 按钮只是把同一段文字原地切换；收成下拉菜单后动作行只占一个
     * 短按钮，完整明细在浮层里一次看完。
     */
    function StepUsage(props) {
      const snap = useStoreSnapshot()
      const [open, setOpen] = React.useState(false)
      const [pos, setPos] = React.useState(null)
      const triggerRef = React.useRef(null)
      const menuRef = React.useRef(null)
      const sessionId = props?.sessionId
      React.useEffect(() => {
        if (typeof sessionId === 'string' && sessionId) ensureFresh(sessionId)
      }, [sessionId])

      // 按触发按钮当前视口矩形算菜单位置：下方够空间就向下展开，否则向上贴。
      const computePos = React.useCallback(() => {
        let rect = null
        try {
          rect = triggerRef.current && typeof triggerRef.current.getBoundingClientRect === 'function'
            ? triggerRef.current.getBoundingClientRect()
            : null
        } catch {
          rect = null
        }
        const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 360
        const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 640
        const width = Math.max(200, Math.min(280, vw - 16))
        if (rect) {
          const left = Math.min(Math.max(8, rect.left), Math.max(8, vw - width - 8))
          if (vh - rect.bottom >= 200) return { left, width, top: rect.bottom + 6 }
          return { left, width, bottom: Math.max(8, vh - rect.top + 6) }
        }
        return { left: 8, width, top: 8 }
      }, [])

      // 打开期间：点外部 / Esc 关闭菜单。监听器只在打开时挂，关掉即清理。
      React.useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined
        const onPointerDown = (event) => {
          const target = event?.target
          if (triggerRef.current && typeof triggerRef.current.contains === 'function' && triggerRef.current.contains(target)) return
          if (menuRef.current && typeof menuRef.current.contains === 'function' && menuRef.current.contains(target)) return
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event?.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      // 打开期间：滚动 / 改变窗口大小【不再关闭】菜单，而是让它跟随触发按钮重新定位。
      // 之前用捕获阶段的 scroll 监听一有滚动就关——聊天界面的惯性滚动、滚动锚定、
      // 点按时视图微调都会触发 scroll，菜单刚弹出就被这些「自带滚动」关掉（即
      // 「弹出来自己就关闭」）。改成跟随既根治自关，也让菜单始终贴着按钮。
      React.useEffect(() => {
        if (!open || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        let raf = 0
        const onScrollOrResize = () => {
          if (raf) return
          raf = requestAnimationFrame(() => {
            raf = 0
            setPos(computePos())
          })
        }
        window.addEventListener('scroll', onScrollOrResize, true)
        window.addEventListener('resize', onScrollOrResize)
        return () => {
          window.removeEventListener('scroll', onScrollOrResize, true)
          window.removeEventListener('resize', onScrollOrResize)
          if (raf) cancelAnimationFrame(raf)
        }
      }, [open, computePos])

      const index = indexOf(snap.data)
      const messageId = props?.messageId
      const entry = typeof messageId === 'string' ? index.byMessage.get(messageId) : undefined
      const total = entry ? totalOf(entry) : 0
      if (total === 0) return null

      const split = stepSplit(entry)
      const priced = entry.cost !== null && entry.cost !== undefined
      const money = priced ? `¥${formatMoney(entry.cost)}` : '未定价'

      const toggle = (event) => {
        event?.stopPropagation?.()
        const next = !open
        if (next) setPos(computePos())
        setOpen(next)
      }

      // 触发器做成无边框的紧凑金额（与官方图标动作同高、不抢宽度）：
      // 官方动作行是 28px 固定高的单行 flex，已含复制/分支/token 药丸/时间；
      // 带边框的文字药丸会把这一行挤爆。这里只留「¥金额 ▾」，hover 才有底色。
      const trigger = h(
        'button',
        {
          key: 'trigger',
          ref: triggerRef,
          type: 'button',
          'data-balance-step-trigger': true,
          'data-open': open ? '1' : '0',
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          'aria-label': `本轮计费 ${money}，点击查看输入/输出/金额/命中率明细`,
          title: detailTitle(entry),
          onClick: toggle,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 1,
            flex: 'none',
            padding: '0 3px',
            border: 'none',
            borderRadius: 6,
            background: 'transparent',
            color: theme.faint,
            font: 'inherit',
            fontSize: 11,
            lineHeight: '16px',
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
            cursor: 'pointer',
          },
        },
        h('span', { key: 'cost', style: { fontWeight: 600, color: theme.dim } }, money),
        h('span', { key: 'caret', 'aria-hidden': true, style: { fontSize: 8, opacity: 0.55 } }, open ? '▴' : '▾'),
      )

      let menu = null
      if (open) {
        const rows = [
          {
            key: 'input',
            label: '输入',
            value: formatTokens(split.input),
            sub: `命中 ${formatTokens(split.cached)} · 未命中 ${formatTokens(split.miss)}`,
          },
          {
            key: 'output',
            label: '输出',
            value: formatTokens(split.output),
            sub: entry.reasoning ? `推理 ${formatTokens(entry.reasoning)}` : undefined,
          },
          { key: 'cost', label: '金额', value: priced ? `≈${money}` : money },
        ]
        if (split.rate !== null) rows.push({ key: 'rate', label: '缓存命中率', value: formatPercent(split.rate) })
        const menuNode = h(
          'div',
          {
            ref: menuRef,
            role: 'menu',
            'aria-label': '本轮计费明细',
            'data-balance-step-menu': true,
            style: {
              position: 'fixed',
              zIndex: 2147483000,
              left: pos?.left ?? 8,
              width: pos?.width ?? 240,
              maxWidth: 'calc(100vw - 16px)',
              ...(pos && pos.top !== undefined ? { top: pos.top } : {}),
              ...(pos && pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
              boxSizing: 'border-box',
              padding: '8px 10px',
              background: theme.base,
              color: theme.text,
              border: `1px solid ${theme.border}`,
              borderRadius: 10,
              boxShadow: '0 8px 24px rgba(0,0,0,.24)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              fontSize: 12,
              lineHeight: '18px',
            },
          },
          h(
            'div',
            { key: 'title', role: 'presentation', style: { fontSize: 11, fontWeight: 600, color: theme.strong } },
            '本轮计费',
          ),
          ...rows.map((row) =>
            h(
              'div',
              {
                key: row.key,
                role: 'menuitem',
                tabIndex: -1,
                style: {
                  display: 'flex',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: 10,
                },
              },
              h('span', { key: 'label', style: { flex: 'none', color: theme.faint } }, row.label),
              h(
                'span',
                { key: 'value', style: { minWidth: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } },
                row.value,
                row.sub
                  ? h('span', { key: 'sub', style: { display: 'block', fontSize: 10, color: theme.faint } }, row.sub)
                  : null,
              ),
            ),
          ),
        )
        menu = ReactDOM !== null && typeof document !== 'undefined' && document.body
          ? ReactDOM.createPortal(menuNode, document.body)
          : menuNode
      }

      return h(
        'div',
        {
          'data-balance-step-usage': true,
          'data-balance-step-open': open ? '1' : '0',
          style: usageStyle(),
        },
        trigger,
        menu,
      )
    }

    // ── 面板 ──────────────────────────────────────────────────────────────

    /**
     * 分页控件：上一页 / 页码 / 下一页 + 总数。
     *
     * 按钮做得比一般控件大：之前用 10px 字 + `‹`/`›` 单字符，在 360px 的面板里
     * 又淡又小，几乎看不见——分页是**唯一的导航控件**，看不清就等于没有。
     * 所以改成文字按钮、13px 字、明确的边框与最小点击区。
     *
     * 【只有一页时也渲染整条】这是修「分页按钮显示不出来」的关键：
     * 原来 `pages <= 1` 直接退化成一行「共 N 条」返回，按钮根本不进 DOM。
     * 而模型指纹每页 8 条、明细每页 10 轮，实际使用中模型往往只有 1～3 个、
     * 会话往往不到 11 轮 —— **永远落在「只有一页」这一档**，于是分页按钮
     * 从来没出现过，用户会以为功能缺失。现在按钮置灰但保留，页码显示 1 / 1：
     * 控件位置固定，看得见才谈得上用。
     *
     * 【用 Grid 排这一行，而不是 Flex】这是修「显示不全」的关键（0.30.2 踩过）：
     * Flex + `nowrap` + `justify-content: flex-end` 叠在一起时，这一行一旦
     * 超过容器宽度就会**从左边溢出**，再被面板的 `overflow-x: hidden` 裁掉——
     * 表现就是「上一页」少一截。系统字体放大（ArkWeb 跟随系统字号）就必然触发。
     *
     * Grid 的列定义 `auto minmax(0, 1fr) auto` 从结构上保证装得下：
     *   · 两颗按钮是 `auto` 列，宽度由内容决定，**永不被压扁**；
     *   · 中间页码是 `minmax(0, 1fr)`，空间不够时**只有它**收缩并省略号截断；
     *   · 「共 N 条」独占第二行（`grid-column: 1 / -1`），不与导航抢宽度。
     * 这样整行的最小宽度 = 两颗按钮 ≈ 130px，任何手机都放得下。
     *
     * 【不用 sticky】0.30.2 曾把明细页的分页条改成 `position: sticky; top: 0`，
     * 结果更糟：面板是 `overflow-y: auto` 的滚动容器，sticky 会把分页条贴到
     * **滚动区最上沿**，正好被面板自己的圆角（border-radius 14）与内边距边界
     * 切掉顶部一截——这就是「页面顶部的分页按钮显示不全」的真正来源。
     * 现在分页条**不吸附**，而是**列表首尾各放一个**：滚到哪儿都能看到完整的。
     */
    function Pager({ total, page, pageSize, onPage }) {
      const count = Number(total) || 0
      const size = Math.max(1, Number(pageSize) || 10)
      const pages = Math.max(1, Math.ceil(count / size))
      const current = Math.min(pages, Math.max(1, Number(page) || 1))
      const button = (label, target, disabled) =>
        h(
          'button',
          {
            key: label,
            type: 'button',
            disabled,
            'aria-label': label,
            onClick: () => onPage(target),
            style: {
              // grid 里的 auto 列：宽度由内容决定，绝不被压扁、绝不换行。
              justifySelf: 'start',
              fontSize: 13,
              lineHeight: '18px',
              minWidth: 56,
              minHeight: 28,
              padding: '4px 10px',
              borderRadius: 8,
              border: `1px solid ${disabled ? theme.borderSoft : theme.border}`,
              background: disabled ? 'transparent' : theme.card,
              color: disabled ? theme.dim : theme.text,
              fontWeight: 500,
              whiteSpace: 'nowrap',
              cursor: disabled ? 'default' : 'pointer',
              // 置灰也要看得见：opacity 0.45 在深色主题下几乎等于隐形，
              // 用户会以为按钮没渲染出来。
              opacity: disabled ? 0.6 : 1,
            },
          },
          label,
        )
      return h(
        'div',
        {
          'data-balance-pager': true,
          style: {
            // 三列 Grid：按钮 / 可收缩的页码 / 按钮；「共 N 条」独占第二行。
            display: 'grid',
            gridTemplateColumns: 'auto minmax(0, 1fr) auto',
            alignItems: 'center',
            columnGap: 8,
            rowGap: 4,
            width: '100%',
            maxWidth: '100%',
            // 不设 overflow：宁可让内容自然溢出也不裁，裁掉半个按钮最糟。
            boxSizing: 'border-box',
            paddingTop: 4,
            paddingBottom: 4,
            marginTop: 2,
            borderTop: `1px solid ${theme.borderSoft}`,
          },
        },
        button('上一页', current - 1, current <= 1),
        h(
          'span',
          {
            style: {
              gridColumn: 2,
              justifySelf: 'center',
              minWidth: 0,
              maxWidth: '100%',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontSize: 12,
              color: theme.dim,
              fontVariantNumeric: 'tabular-nums',
            },
          },
          `${current} / ${pages} 页`,
        ),
        button('下一页', current + 1, current >= pages),
        // 独占一行右对齐：它不与导航抢宽度，窄屏时宁可自己换行。
        h(
          'span',
          {
            style: {
              gridColumn: '1 / -1',
              justifySelf: 'end',
              minWidth: 0,
              maxWidth: '100%',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontSize: 10,
              color: theme.faint,
            },
          },
          pages <= 1 ? `共 ${count} 条（仅 1 页）` : `共 ${count} 条`,
        ),
      )
    }

    /**
     * 模型形象：真实图片（`<img>`）。
     *
     * 用 `<img>` + object-fit 而不是 background：立绘是**全身**图，
     * background-size:cover 会把它裁成中间一块（只剩躯干），看不出是谁；
     * object-fit:contain 能在圆形头像里完整显示。
     */
    function ModelAvatar({ modelKey, fingerprint, size = 22 }) {
      const badge = fingerprint?.avatarBadge
      const image = fingerprint?.avatar
      const frame = fingerprint?.avatarFrame
      const shape = {
        flex: 'none',
        width: size,
        height: size,
        borderRadius: '50%',
        overflow: 'hidden',
        border: `1px solid ${theme.borderSoft}`,
        background: badge?.bg ?? theme.card,
        color: badge?.fg ?? theme.dim,
        fontSize: Math.max(9, Math.round(size * 0.38)),
        fontWeight: 700,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        lineHeight: '1',
        textAlign: 'center',
      }
      if (!image) {
        return h(
          'span',
          { 'aria-hidden': 'true', style: shape, title: modelKey },
          badge?.text ?? '?',
        )
      }
      // 图集帧（官方像素鲸鱼）用 background 裁帧；普通图片用 <img> 完整显示。
      if (typeof frame === 'number') {
        return h('span', {
          'aria-hidden': 'true',
          style: {
            ...shape,
            backgroundImage: `url(${image})`,
            backgroundSize: '1200% 1200%',
            backgroundPosition: whaleFramePosition(frame),
            backgroundRepeat: 'no-repeat',
          },
          title: modelKey,
        })
      }
      return h('img', {
        src: image,
        width: size,
        height: size,
        alt: '',
        'aria-hidden': 'true',
        style: {
          ...shape,
          objectFit: 'contain',
          objectPosition: 'center top',
          background: 'transparent',
        },
        title: modelKey,
      })
    }

    /**
     * 官方鲸鱼图集的 sprite 定位：12 列 × 12 行，192×108 每帧。
     * 与 Host 侧 WHALE_ATLAS 的几何一致（官方 renderer.ts 的 ATLAS 定义）。
     */
    function whaleFramePosition(frame) {
      const columns = 12
      const rows = 12
      const index = Math.max(0, Math.min(136, Math.floor(frame)))
      const column = index % columns
      const row = Math.floor(index / columns)
      return `${(column / (columns - 1)) * 100}% ${(row / (rows - 1)) * 100}%`
    }

    /**
     * 指纹徽章：模型走的是哪条渠道、是不是官方型号。
     *
     * 颜色跟着判定走——官方直连是绿的，第三方/未知是橙的，来源不明是灰的。
     * 一眼扫过去就知道哪些模型的金额可能估不准。
     */
    function FingerprintBadge({ fingerprint }) {
      if (!fingerprint) return null
      const color = fingerprint.tone === 'ok' ? theme.accent : fingerprint.tone === 'warn' ? theme.error : theme.faint
      return h(
        'span',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 3,
            flex: 'none',
            padding: '0 5px',
            borderRadius: 999,
            border: `1px solid ${color}`,
            color,
            fontSize: 9,
            lineHeight: '14px',
            whiteSpace: 'nowrap',
          },
          title: (fingerprint.evidence ?? []).join('\n'),
        },
        `⌁ ${fingerprint.label}`,
      )
    }

    /**
     * 模型指纹详情：逐模型列出判定与证据。
     *
     * 判定的作用是**提醒与建议**，不改计费口径：价格仍按官方价表走，
     * 不确定时标出来让人补 priceOverrides，而不是擅自换价。
     */
    /**
     * 实测徽标：这条结论有没有实测支撑。
     *
     * 端点主机实测到了 → 「端点实测」；只有行为特征推断 → 「推断」；
     * 端点目录也测到了且命中/未命中 → 再标一句目录结果。
     * 把「实测」与「推断」分开显示，是为了让用户知道哪些结论可信。
     */
    function MeasuredBadge({ measured }) {
      if (!measured) return null
      const known = measured.endpointKnown
      const color = known ? (measured.endpointKind === 'official' ? theme.accent : theme.error) : theme.faint
      const text = known
        ? `端点 ${measured.endpointHost}`
        : measured.catalogKnown
          ? '目录实测'
          : '推断'
      const title = known
        ? `端点实测：${measured.endpointHost}（${measured.endpointSource ?? '宿主配置'}）`
        : '未实测端点主机：结论来自 provider 名与用量特征，仅供参考'
      return h(
        'span',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 3,
            flex: 'none',
            padding: '0 5px',
            borderRadius: 999,
            border: `1px solid ${color}`,
            color,
            fontSize: 9,
            lineHeight: '14px',
            whiteSpace: 'nowrap',
          },
          title,
        },
        text,
      )
    }

    function FingerprintBlock({ fingerprints }) {
      const list = Array.isArray(fingerprints) ? fingerprints : []
      const [page, setPage] = React.useState(1)
      if (list.length === 0) return null
      const pageSize = 8
      const pages = Math.max(1, Math.ceil(list.length / pageSize))
      const current = Math.min(pages, Math.max(1, page))
      const visible = list.slice((current - 1) * pageSize, current * pageSize)
      const suspect = list.filter((item) => item.tone === 'warn')
      // 统计一下有多少条是实测支撑的：没有实测的结论要让人一眼看出是推断。
      const measuredCount = list.filter((item) => item.measured?.endpointKnown).length
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, '模型指纹'),
          h(
            'div',
            { style: { fontSize: 9, color: theme.faint } },
            suspect.length > 0
              ? `${suspect.length} 个需要留意`
              : '全部符合官方直连特征',
          ),
          h(
            'div',
            { style: { fontSize: 9, color: theme.faint } },
            measuredCount > 0 ? `${measuredCount}/${list.length} 条经端点实测` : '本次未能实测端点（结论为推断）',
          ),
        ),
        ...visible.map((item) =>
          h(
            'div',
            {
              key: item.key,
              style: {
                display: 'flex',
                gap: 7,
                alignItems: 'flex-start',
                padding: '6px 8px',
                borderRadius: 8,
                border: `1px solid ${item.tone === 'warn' ? theme.error : theme.borderSoft}`,
                background: theme.card,
                fontSize: 10,
                lineHeight: '15px',
                color: theme.dim,
                wordBreak: 'break-word',
              },
            },
            h(ModelAvatar, { modelKey: item.key, fingerprint: item, size: 26 }),
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 } },
              h(
                'div',
                { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                h('span', { style: { color: theme.strong, fontWeight: 600 } }, item.key),
                h(FingerprintBadge, { fingerprint: item }),
                h(MeasuredBadge, { measured: item.measured }),
              ),
              ...(item.evidence ?? []).map((line, index) =>
                h('div', { key: `evidence-${index}`, style: { color: theme.faint } }, `· ${line}`),
              ),
              !item.priced
                ? h(
                    'div',
                    { style: { color: theme.error } },
                    '没有可用单价：这类模型的 token 只统计、不折算金额。可用 priceOverrides 补价（键用 provider/model）',
                  )
                : null,
            ),
          ),
        ),
        h(Pager, { total: list.length, page: current, pageSize, onPage: setPage }),
        h(
          'div',
          { style: { fontSize: 9, lineHeight: '14px', color: theme.faint } },
          '指纹来自插件已有的用量数据：provider 名（渠道）、模型名（身份）、缓存命中率与推理 token（能力）。它只用于提示，计费仍按官方价表。',
        ),
      )
    }

    /**
     * 面板的标签页。内容很多（余额、图表、模型、会话、导出），一屏铺开既挤
     * 又难找，所以按主题分成五页；横向可滚动，窄屏放不下时也能滑。
     */
    const PANEL_TABS = [
      { key: 'overview', label: '概览' },
      { key: 'charts', label: '图表' },
      { key: 'models', label: '模型' },
      { key: 'sessions', label: '会话' },
      { key: 'export', label: '导出' },
    ]

    /** 标签页栏：当前页高亮，可横向滚动。 */
    function TabBar({ active, onChange }) {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexWrap: 'wrap',
            gap: 4,
            paddingBottom: 2,
            minWidth: 0,
            maxWidth: '100%',
          },
        },
        ...PANEL_TABS.map((tab) =>
          h(
            'button',
            {
              key: tab.key,
              type: 'button',
              onClick: () => onChange(tab.key),
              'aria-pressed': active === tab.key,
              style: {
                flex: 'none',
                fontSize: 12,
                padding: '4px 12px',
                borderRadius: 999,
                border: `1px solid ${active === tab.key ? theme.accent : theme.borderSoft}`,
                background: active === tab.key ? theme.card : 'transparent',
                color: active === tab.key ? theme.accent : theme.dim,
                fontWeight: active === tab.key ? 600 : 400,
                cursor: 'pointer',
              },
            },
            tab.label,
          ),
        ),
      )
    }

    /**
     * 模型角色卡：大图 + 设定文字。
     * 小头像只有 18-26px，画不出娘化形象的细节；这一块给 84px 的立绘，
     * 并写清这个形象的设定出处（鲸鱼娘 / 月半猫都是社区与官方的公开设定）。
     */
    function CharacterCard({ modelKey, fingerprint }) {
      if (!fingerprint) return null
      return h(
        'div',
        {
          style: {
            display: 'flex',
            gap: 10,
            alignItems: 'flex-start',
            padding: '8px 10px',
            borderRadius: 10,
            border: `1px solid ${theme.borderSoft}`,
            background: theme.card,
          },
        },
        h(ModelAvatar, { modelKey, fingerprint, size: 84 }),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: '1 1 auto' } },
          h(
            'div',
            { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, modelKey),
            h(FingerprintBadge, { fingerprint }),
          ),
          h(
            'div',
            { style: { fontSize: 10, lineHeight: '15px', color: theme.dim } },
            fingerprint?.lore ?? '来源未知的占位形象。',
          ),
        ),
      )
    }

    /**
     * 概览卡：金额下面再补两行拆分。
     * 360px 面板扣掉 padding 只剩 332px，四列排不下（原 minWidth 100 会挤成 3+1），
     * 所以改成 2×2：卡片自己折行，行内文字可以安全换行，不会横向溢出。
     */
    function StatCard({ label, entry, extra }) {
      const hit = Number(entry?.cacheRead) || 0
      const miss = Number(entry?.input) || 0
      const output = Number(entry?.output) || 0
      const calls = Number(entry?.calls) || 0
      return h(
        'div',
        {
          style: {
            flex: '1 1 130px',
            minWidth: 130,
            maxWidth: '100%',
            boxSizing: 'border-box',
            padding: '8px 10px',
            border: `1px solid ${theme.borderSoft}`,
            borderRadius: 10,
            background: theme.card,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          },
        },
        h('div', { style: { fontSize: 11, color: theme.faint } }, label),
        h(
          'div',
          {
            style: {
              fontSize: 15,
              fontWeight: 600,
              color: theme.strong,
              fontVariantNumeric: 'tabular-nums',
            },
          },
          formatTokens(entryTokens(entry)),
          h('span', { style: { fontSize: 11, fontWeight: 400, color: theme.faint, marginLeft: 3 } }, 'tok'),
        ),
        h(
          'div',
          { style: { fontSize: 11, color: theme.dim } },
          entry && entry.cost !== null && entry.cost !== undefined
            ? `≈¥${formatMoney(entry.cost)}${entry.costComplete === false ? '（部分未定价）' : ''}${extra ? ` · ${extra}` : ''}`
            : `未定价${extra ? ` · ${extra}` : ''}`,
        ),
        h(
          'div',
          { style: { fontSize: 10, lineHeight: '14px', color: theme.faint, wordBreak: 'break-word' } },
          `命中 ${formatTokens(hit)} · 未命中 ${formatTokens(miss)} · 输出 ${formatTokens(output)} · ${calls} 次`,
        ),
        h(
          'div',
          { style: { fontSize: 10, lineHeight: '14px', color: theme.dim, wordBreak: 'break-word' } },
          `命中率 ${formatHitRate(entryHitRate(entry))} · 均 ${formatPerCall(entry)}`,
        ),
      )
    }

    /** 序列合计：图例要显示每段的绝对量与占比，所以先按段汇总。 */
    function sumStacks(items) {
      const out = { hit: 0, miss: 0, output: 0, total: 0 }
      for (const item of Array.isArray(items) ? items : []) {
        const stack = stackOf(item)
        out.hit += stack.hit
        out.miss += stack.miss
        out.output += stack.output
        out.total += stack.total
      }
      return out
    }

    /**
     * 图例：三段色 + 各自的绝对量与占比。
     *
     * 做成「带数字的胶囊」而不是纯色块，是因为图上只有相对高度：用户既想知道
     * 「命中占多大头」（比例），也想知道「命中多少 token」（绝对值），
     * 这两件事只有图例能同时说清楚。
     */
    function ChartLegend({ totals, note }) {
      const total = Number(totals?.total) || 0
      const percentOf = (value) => (total > 0 ? formatPercent((Number(value) || 0) / total) : '—')
      const chip = (color, label, value) =>
        h(
          'span',
          {
            key: label,
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              flex: 'none',
              padding: '2px 7px',
              borderRadius: 999,
              border: `1px solid ${theme.borderSoft}`,
              background: theme.card,
              fontSize: 10,
              lineHeight: '14px',
              color: theme.dim,
              fontVariantNumeric: 'tabular-nums',
            },
          },
          h('span', { style: { width: 8, height: 8, borderRadius: 2, background: color, flex: 'none' } }),
          h('span', null, label),
          h('span', { style: { color: theme.strong, fontWeight: 600 } }, formatTokens(value)),
          h('span', { style: { color: theme.faint } }, percentOf(value)),
        )
      return h(
        'div',
        { style: { display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' } },
        chip(seriesColor.hit, '缓存命中', totals?.hit),
        chip(seriesColor.miss, '未命中', totals?.miss),
        chip(seriesColor.output, '输出', totals?.output),
        note
          ? h(
              'span',
              { style: { flex: '1 1 100%', fontSize: 9, lineHeight: '14px', color: theme.faint } },
              note,
            )
          : null,
      )
    }

    /**
     * 纵轴刻度：把上界取成「整齐数」，刻度标签才是 2k/4k/6k。
     *
     * 直接按最大值归一会出现 5.5k 这种上界，读者得自己心算比例；
     * 1/2/5×10^n 的步长是图表惯例，也刚好够窄屏放 4 行标签。
     *
     * @param {number} max 序列里的最大值（token 数）
     * @param {number} count 期望的刻度段数
     */
    function niceScale(max, count = 4) {
      const value = Number(max) || 0
      if (value <= 0) return { upper: 1, step: 1, ticks: [0, 1] }
      const raw = value / count
      const pow = 10 ** Math.floor(Math.log10(raw))
      const norm = raw / pow
      const step = Math.round((norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * pow)
      const upper = Math.ceil(value / step) * step
      const ticks = []
      for (let tick = 0; tick <= upper; tick += step) ticks.push(tick)
      return { upper, step, ticks }
    }

    /**
     * 通用堆叠柱组：一根柱按「命中 / 未命中 / 输出」分段，高度是 token 总量。
     *
     * 只有相对高度的图是看不出绝对量的，所以每张图都配：摘要行、均值虚线、
     * 顶部最大值标注、横轴刻度、以及点击柱子后展开该柱的明细。
     *
     * @param {{
     *   items: any[],
     *   keyOf: (item:any) => string,
     *   labelOf: (item:any) => string,
     *   axisLabel: (item:any) => string,
     *   selectedKey?: string|null,
     *   onSelect?: (key:string) => void,
     *   height?: number,
     * }} props
     */
    /**
     * 图表的堆叠分段：两套口径
     *   'token' —— 命中 / 未命中 / 输出（看「钱花在哪种 token 上」）
     *   'model' —— 按模型（看「哪天用了哪个模型」）
     * 两套都用同一根柱子的高度（token 总量），所以切换时形态不变、只有分色变了。
     */
    const SEGMENT_MODES = [
      { key: 'token', label: '按 token' },
      { key: 'model', label: '按模型' },
    ]

    /** 模型 → 稳定色号：同一个模型在所有图里颜色一致（按 key 的哈希取模）。 */
    function colorIndexOf(modelKey) {
      let hash = 0
      const text = String(modelKey ?? '')
      for (let index = 0; index < text.length; index += 1) {
        hash = (hash * 31 + text.charCodeAt(index)) >>> 0
      }
      return hash % donutPalette.length
    }

    /** 柱子里最多画这么多段模型，多出来的并成「其他」——段太多就看不出比例了。 */
    const MAX_MODEL_SEGMENTS = 5

    /**
     * 把一条记录的模型分组转成堆叠段。
     * @param {{models?: {key:string,input:number,cacheRead:number,output:number}[]}} item
     */
    function modelSegmentsOf(item) {
      const list = (Array.isArray(item?.models) ? item.models : [])
        .map((model) => ({
          key: model.key,
          value: (Number(model.input) || 0) + (Number(model.cacheRead) || 0) + (Number(model.output) || 0),
        }))
        .filter((model) => model.value > 0)
        .sort((a, b) => b.value - a.value)
      const top = list.slice(0, MAX_MODEL_SEGMENTS)
      const rest = list.slice(MAX_MODEL_SEGMENTS)
      const segments = top.map((model) => ({
        key: model.key,
        label: model.key,
        value: model.value,
        color: donutPalette[colorIndexOf(model.key)],
      }))
      if (rest.length > 0) {
        segments.push({
          key: 'other-models',
          label: `其他 ${rest.length} 个模型`,
          value: rest.reduce((acc, model) => acc + model.value, 0),
          color: donutPalette[donutPalette.length - 1],
        })
      }
      return segments
    }

    function StackedBarGroup({
      items,
      keyOf,
      labelOf,
      axisLabel,
      selectedKey,
      onSelect,
      height = 64,
      segmentMode = 'token',
    }) {
      const list = Array.isArray(items) ? items : []
      const stacks = list.map(stackOf)
      // 柱高按「整齐上界」归一，而不是按最大值：否则最高的那根永远顶格，
      // 纵轴刻度也没法落在整点上。
      const scale = niceScale(Math.max(0, ...stacks.map((item) => item.total)), 4)
      const upper = Math.max(1, scale.upper)
      const mean = stacks.length > 0 ? stacks.reduce((acc, item) => acc + item.total, 0) / stacks.length : 0
      const barTitle = (item) => {
        const stack = stackOf(item)
        const rate = entryHitRate(item)
        const parts = [
          `${labelOf(item)}：${formatTokens(stack.total)} tok`,
          `命中 ${formatTokens(stack.hit)} · 未命中 ${formatTokens(stack.miss)} · 输出 ${formatTokens(stack.output)}`,
        ]
        if (item && item.cost !== null && item.cost !== undefined) parts.push(`≈¥${formatMoney(item.cost)}`)
        if (rate !== null) parts.push(`命中率 ${formatHitRate(rate)}`)
        if (item && Number(item.calls)) parts.push(`${item.calls} 次请求`)
        const peak = Number(item?.peak?.cost) || 0
        const off = Number(item?.off?.cost) || 0
        if (peak + off > 0) parts.push(`高峰 ¥${formatMoney(peak)} / 空闲 ¥${formatMoney(off)}`)
        // 按模型分段时，提示里补上模型构成——图上看到的颜色对应哪个模型要能查到。
        if (segmentMode === 'model') {
          for (const segment of modelSegmentsOf(item)) {
            parts.push(`${segment.label}：${formatTokens(segment.value)} tok`)
          }
        }
        return parts.join('\n')
      }
      const segmentsOf = (stack, item) => {
        const total = stack.total
        if (total <= 0) {
          return [h('div', { key: 'empty', style: { flex: '1 1 0', minHeight: 2, background: seriesColor.empty, borderRadius: 2 } })]
        }
        const parts =
          segmentMode === 'model'
            ? modelSegmentsOf(item)
            : [
                { key: 'output', value: stack.output, color: seriesColor.output },
                { key: 'miss', value: stack.miss, color: seriesColor.miss },
                { key: 'hit', value: stack.hit, color: seriesColor.hit },
              ]
        return parts
          .filter((part) => part.value > 0)
          .map((part) =>
            h('div', {
              key: part.key,
              title: part.label,
              style: { flexGrow: part.value, flexBasis: 0, minHeight: 1, background: part.color, opacity: 0.85 },
            }),
          )
      }
      return h(
        'div',
        { style: { display: 'flex', gap: 4, alignItems: 'flex-start' } },
        // 纵轴：刻度与绘图区同高，标签右对齐贴着柱区
        h(
          'div',
          {
            style: {
              width: 30,
              flex: 'none',
              height,
              position: 'relative',
              fontSize: 9,
              lineHeight: '10px',
              color: theme.faint,
              fontVariantNumeric: 'tabular-nums',
            },
          },
          ...scale.ticks.map((tick) =>
            h(
              'span',
              {
                key: `y-${tick}`,
                style: {
                  position: 'absolute',
                  right: 0,
                  bottom: `calc(${(tick / upper) * 100}% - 5px)`,
                  whiteSpace: 'nowrap',
                },
              },
              formatTokens(tick),
            ),
          ),
        ),
        // 绘图区
        h(
          'div',
          { style: { flex: '1 1 0', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 } },
          // 柱区：相对定位是为了把网格线与均值线绝对定位在上面
          h(
            'div',
            { style: { position: 'relative', height } },
          // 水平网格线：与纵轴刻度一一对应，柱子高低才有参照物。
          ...scale.ticks
            .filter((tick) => tick > 0)
            .map((tick) =>
              h('div', {
                key: `grid-${tick}`,
                style: {
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  bottom: `${(tick / upper) * 100}%`,
                  borderTop: `1px solid ${theme.borderSoft}`,
                  pointerEvents: 'none',
                },
              }),
            ),
          // 均值线用强调色虚线，跟网格的灰色实线区分开。
          mean > 0 && mean < upper
            ? h('div', {
                title: `均值 ${formatTokens(Math.round(mean))} tok`,
                style: {
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  bottom: `${(mean / upper) * 100}%`,
                  borderTop: `1px dashed ${theme.accent}`,
                  opacity: 0.55,
                  pointerEvents: 'none',
                },
              })
            : null,
          h(
            'div',
            { style: { display: 'flex', alignItems: 'flex-end', gap: 2, height: '100%' } },
            ...list.map((item, index) => {
              const key = keyOf(item)
              const stack = stacks[index]
              const selected = selectedKey === key
              return h(
                'div',
                {
                  key,
                  title: barTitle(item),
                  onClick: onSelect ? () => onSelect(key) : undefined,
                  style: {
                    flex: '1 1 0',
                    minWidth: 2,
                    height: '100%',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'flex-end',
                    cursor: onSelect ? 'pointer' : 'default',
                    opacity: selected ? 1 : stack.total > 0 ? 0.92 : 0.6,
                    outline: selected ? `1px solid ${theme.accent}` : 'none',
                    outlineOffset: 1,
                    borderRadius: 2,
                  },
                },
                h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      flexDirection: 'column-reverse',
                      height: `${Math.max(stack.total > 0 ? 3 : 2, Math.round((stack.total / upper) * 100))}%`,
                      borderRadius: 2,
                      overflow: 'hidden',
                    },
                  },
                  ...segmentsOf(stack, item),
                ),
              )
            }),
          ),
        ),
        // 横轴
        h(
          'div',
          { style: { display: 'flex', gap: 2, marginTop: 1 } },
          ...list.map((item) =>
            h(
              'span',
              {
                key: `axis-${keyOf(item)}`,
                style: {
                  flex: '1 1 0',
                  minWidth: 2,
                  fontSize: 9,
                  lineHeight: '12px',
                  color: theme.faint,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                },
              },
              axisLabel(item),
            ),
          ),
          ),
        ),
      )
    }

    /** 一根柱的明细行：点击后显示，补上 title 在手机上没有悬停的缺口。 */
    function BarDetail({ label, item }) {
      if (!item) return null
      const stack = stackOf(item)
      const rate = entryHitRate(item)
      const peakCost = Number(item?.peak?.cost) || 0
      const offCost = Number(item?.off?.cost) || 0
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            padding: '6px 8px',
            borderRadius: 8,
            border: `1px solid ${theme.borderSoft}`,
            background: theme.card,
            fontSize: 10,
            lineHeight: '15px',
            color: theme.dim,
            wordBreak: 'break-word',
          },
        },
        h('div', { style: { fontWeight: 600, color: theme.strong } }, `${label}：${formatTokens(stack.total)} tok · ${item.cost !== null && item.cost !== undefined ? `≈¥${formatMoney(item.cost)}` : '未定价'}`),
        h('div', { style: { color: theme.faint } }, `命中 ${formatTokens(stack.hit)} · 未命中 ${formatTokens(stack.miss)} · 输出 ${formatTokens(stack.output)}${Number(item.calls) ? ` · ${item.calls} 次` : ''}`),
        h('div', { style: { color: theme.faint } }, `命中率 ${formatHitRate(rate)}${peakCost + offCost > 0 ? ` · 高峰 ¥${formatMoney(peakCost)} / 空闲 ¥${formatMoney(offCost)}` : ''}`),
      )
    }

    /** 环形图配色：三段量在柱状图里已有固定色，占比图沿用同一套，避免两套语义。 */
    const donutPalette = ['#0969da', '#1a7f37', '#8250df', '#bc4c00', '#0a7ea4', '#6e7781']

    /**
     * 环形图：用 SVG 圆环的 strokeDasharray 分配弧长，不引第三方图表库
     * （插件是手写浏览器半，加依赖会破坏「源码即产物」的约定）。
     *
     * 中心留空放关键数字；图例由 DonutLegend 渲染，两者共用同一份 segments。
     *
     * @param {{ segments: {key?:string,label:string,value:number,color:string}[], size?:number,
     *           thickness?:number, centerTop?:string, centerBottom?:string }} props
     */
    function DonutChart({ segments, size = 116, thickness = 15, centerTop, centerBottom }) {
      const list = (Array.isArray(segments) ? segments : []).filter((item) => Number(item?.value) > 0)
      const total = list.reduce((acc, item) => acc + Number(item.value), 0)
      const radius = (size - thickness) / 2
      const circumference = 2 * Math.PI * radius
      let offset = 0
      const arcs = []
      if (total > 0) {
        for (const [index, segment] of list.entries()) {
          const length = (Number(segment.value) / total) * circumference
          arcs.push(
            h('circle', {
              key: segment.key ?? segment.label ?? index,
              cx: size / 2,
              cy: size / 2,
              r: radius,
              fill: 'none',
              stroke: segment.color,
              strokeWidth: thickness,
              strokeDasharray: `${length} ${circumference - length}`,
              strokeDashoffset: -offset,
              transform: `rotate(-90 ${size / 2} ${size / 2})`,
            }),
          )
          offset += length
        }
      }
      return h(
        'div',
        { style: { position: 'relative', width: size, height: size, flex: 'none' } },
        h(
          'svg',
          { width: size, height: size, viewBox: `0 0 ${size} ${size}` },
          h('circle', {
            cx: size / 2,
            cy: size / 2,
            r: radius,
            fill: 'none',
            stroke: theme.borderSoft,
            strokeWidth: thickness,
          }),
          ...arcs,
        ),
        h(
          'div',
          {
            style: {
              position: 'absolute',
              inset: 0,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 1,
              textAlign: 'center',
              pointerEvents: 'none',
              padding: 6,
              boxSizing: 'border-box',
            },
          },
          centerTop
            ? h(
                'div',
                {
                  style: {
                    fontSize: 13,
                    fontWeight: 600,
                    color: theme.strong,
                    fontVariantNumeric: 'tabular-nums',
                  },
                },
                centerTop,
              )
            : null,
          centerBottom
            ? h('div', { style: { fontSize: 9, lineHeight: '12px', color: theme.faint } }, centerBottom)
            : null,
        ),
      )
    }

    /** 环形图图例：名称 + 占比（1 位小数）+ 绝对值。 */
    function DonutLegend({ segments, formatValue }) {
      const list = (Array.isArray(segments) ? segments : []).filter((item) => Number(item?.value) > 0)
      const total = list.reduce((acc, item) => acc + Number(item.value), 0)
      if (total <= 0) return h('div', { style: { fontSize: 12, color: theme.faint } }, '暂无数据')
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 3, flex: '1 1 auto', minWidth: 0 } },
        ...list.map((segment, index) =>
          h(
            'div',
            {
              key: segment.key ?? segment.label ?? index,
              style: {
                display: 'flex',
                gap: 6,
                alignItems: 'baseline',
                fontSize: 10,
                lineHeight: '15px',
                color: theme.dim,
                minWidth: 0,
              },
            },
            h('span', {
              style: { width: 8, height: 8, borderRadius: 2, background: segment.color, flex: 'none' },
            }),
            h(
              'span',
              { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              segment.label,
            ),
            h(
              'span',
              { style: { flex: 'none', color: theme.strong, fontVariantNumeric: 'tabular-nums' } },
              formatPercent(Number(segment.value) / total),
            ),
            formatValue
              ? h(
                  'span',
                  { style: { flex: 'none', color: theme.faint, fontVariantNumeric: 'tabular-nums' } },
                  formatValue(segment.value),
                )
              : null,
          ),
        ),
      )
    }

    /**
     * 折线图（带面积填充）：用 viewBox 归一化到 0-100，随容器宽度伸缩。
     *
     * 非等比缩放会让 stroke 变粗变细，所以线段用 `vectorEffect: non-scaling-stroke`
     * 固定像素宽度；`maxOverride` 用于命中率这种「上界天然已知」的序列（100%）。
     *
     * @param {{ points: {label:string, value:number}[], height?:number, color?:string,
     *           maxOverride?:number, valueLabel?: (value:number)=>string }} props
     */
    function LineChart({ points, height = 64, color = seriesColor.hit, maxOverride, valueLabel }) {
      const list = (Array.isArray(points) ? points : []).filter((point) => point && Number.isFinite(Number(point.value)))
      if (list.length < 2) {
        return h('div', { style: { fontSize: 12, color: theme.faint } }, '数据不足，画不出趋势')
      }
      const peak = Math.max(...list.map((point) => Number(point.value)))
      const upper = Math.max(1e-9, Number(maxOverride) > 0 ? Number(maxOverride) : niceScale(peak, 4).upper)
      const stepX = 100 / (list.length - 1)
      const coords = list.map((point, index) => ({
        x: index * stepX,
        y: 100 - Math.min(100, (Number(point.value) / upper) * 100),
        point,
      }))
      const line = coords.map((item) => `${item.x.toFixed(2)},${item.y.toFixed(2)}`).join(' ')
      const area = `0,100 ${line} 100,100`
      const first = list[0]
      const last = list[list.length - 1]
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
        h(
          'div',
          { style: { position: 'relative', height } },
          h(
            'svg',
            {
              viewBox: '0 0 100 100',
              preserveAspectRatio: 'none',
              style: { width: '100%', height: '100%', display: 'block' },
            },
            h('polygon', { points: area, fill: color, opacity: 0.12 }),
            h('polyline', {
              points: line,
              fill: 'none',
              stroke: color,
              strokeWidth: 1.6,
              vectorEffect: 'non-scaling-stroke',
              strokeLinejoin: 'round',
              strokeLinecap: 'round',
            }),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', fontSize: 9, color: theme.faint } },
          h('span', null, `${first.label} · ${valueLabel ? valueLabel(first.value) : first.value}`),
          h('span', null, `${last.label} · ${valueLabel ? valueLabel(last.value) : last.value}`),
        ),
      )
    }

    const TREND_RANGES = [7, 14, 30]

    /** 费用构成的三段（命中/未命中/输出），颜色与柱状图一致。 */
    function costSegments(entry) {
      if (!entry || entry.cost === null || entry.cost === undefined) return []
      return [
        { key: 'hit', label: '缓存命中', value: Number(entry.hitCost) || 0, color: seriesColor.hit },
        { key: 'miss', label: '缓存未命中', value: Number(entry.missCost) || 0, color: seriesColor.miss },
        { key: 'output', label: '输出', value: Number(entry.outputCost) || 0, color: seriesColor.output },
      ]
    }

    /**
     * 模型占比：优先按金额，没有定价时退回按 token。
     * 只画前 5 个，其余并成「其他」——环形图超过 6 段就看不出比例了。
     */
    function modelSegments(models) {
      const list = Array.isArray(models) ? models : []
      const priced = list.filter((model) => (Number(model?.cost) || 0) > 0)
      const useCost = priced.length > 0
      const source = (useCost ? priced : list.filter((model) => (Number(model?.tokens) || 0) > 0)).slice()
      const valueOf = (model) => (useCost ? Number(model?.cost) || 0 : Number(model?.tokens) || 0)
      const top = source.slice(0, 5)
      const rest = source.slice(5)
      const segments = top.map((model, index) => ({
        key: model.key,
        label: model.key,
        value: valueOf(model),
        color: donutPalette[index % donutPalette.length],
      }))
      if (rest.length > 0) {
        segments.push({
          key: 'other',
          label: `其他 ${rest.length} 个模型`,
          value: rest.reduce((acc, model) => acc + valueOf(model), 0),
          color: donutPalette[donutPalette.length - 1],
        })
      }
      return { segments, useCost }
    }

    /** 模型占比块：环形 + 图例（金额或 token 二选一，标题里写明用的是哪个）。 */
    function ModelShare({ models }) {
      const { segments, useCost } = modelSegments(models)
      if (segments.length === 0) return h('div', { style: { fontSize: 12, color: theme.faint } }, '暂无模型用量')
      const total = segments.reduce((acc, segment) => acc + segment.value, 0)
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h(
          'div',
          { style: { display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong, flex: '1 1 auto' } }, '模型占比'),
          h(
            'div',
            { style: { fontSize: 9, color: theme.faint } },
            useCost ? '按费用（有定价的模型）' : '按 token（这些模型没有价格）',
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
          h(DonutChart, {
            segments,
            size: 104,
            thickness: 14,
            centerTop: useCost ? `¥${formatMoney(total)}` : formatTokens(total),
            centerBottom: useCost ? '全部费用' : '全部 token',
          }),
          h(DonutLegend, {
            segments,
            formatValue: (value) => (useCost ? `¥${formatMoney(value)}` : `${formatTokens(value)} tok`),
          }),
        ),
      )
    }

    /**
     * 缓存命中率趋势（按日折线）。
     *
     * 命中率是判断「这笔钱贵不贵」的第一指标：命中 90% 的日子里每一步都在
     * 按 1/50 的价走，掉到 30% 时同样的对话会贵好几倍。柱状图看的是水量，
     * 这条线看的是水价。
     */
    function HitRateTrend({ history, days, onDays }) {
      const range = TREND_RANGES.includes(Number(days)) ? Number(days) : 14
      const byDate = new Map((Array.isArray(history) ? history : []).map((item) => [item.date, item]))
      const now = new Date()
      const points = []
      for (let back = range - 1; back >= 0; back -= 1) {
        const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back)
        const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
        const rate = entryHitRate(byDate.get(key))
        if (rate === null) continue
        points.push({ label: `${day.getMonth() + 1}/${day.getDate()}`, value: rate * 100 })
      }
      const average = points.length > 0 ? points.reduce((acc, point) => acc + point.value, 0) / points.length : null
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong, flex: '1 1 auto' } }, '缓存命中率趋势'),
          ...TREND_RANGES.map((option) =>
            h(
              'button',
              {
                key: option,
                type: 'button',
                onClick: () => onDays(option),
                style: {
                  flex: 'none',
                  fontSize: 10,
                  padding: '2px 7px',
                  borderRadius: 999,
                  border: `1px solid ${range === option ? theme.accent : theme.borderSoft}`,
                  background: 'transparent',
                  color: range === option ? theme.accent : theme.faint,
                  cursor: 'pointer',
                },
              },
              `${option} 天`,
            ),
          ),
        ),
        h(
          'div',
          { style: { fontSize: 10, lineHeight: '15px', color: theme.dim, fontVariantNumeric: 'tabular-nums' } },
          average === null
            ? '暂无命中率数据'
            : `近 ${range} 天均值 ${formatPercent(average / 100)} · 最近 ${points[points.length - 1].label} ${formatPercent(points[points.length - 1].value / 100)}`,
        ),
        h(LineChart, {
          points,
          maxOverride: 100,
          color: seriesColor.hit,
          valueLabel: (value) => `${Number(value).toFixed(1)}%`,
        }),
        h(
          'div',
          { style: { fontSize: 9, lineHeight: '14px', color: theme.faint } },
          '纵轴固定 0–100%；没有请求的日期不画点，避免把「没数据」读成「0% 命中」。',
        ),
      )
    }

    /**
     * 分段切换按钮组：让同一张图在「按 token」与「按模型」之间切。
     * @param {{value: string, onChange: (next: string) => void}} props
     */
    function SegmentSwitch({ value, onChange }) {
      return h(
        'div',
        { style: { display: 'inline-flex', gap: 2, flex: 'none' } },
        ...SEGMENT_MODES.map((mode) =>
          h(
            'button',
            {
              key: mode.key,
              type: 'button',
              onClick: () => onChange(mode.key),
              style: {
                fontSize: 10,
                padding: '2px 7px',
                borderRadius: 999,
                border: `1px solid ${value === mode.key ? theme.accent : theme.borderSoft}`,
                background: 'transparent',
                color: value === mode.key ? theme.accent : theme.faint,
                cursor: 'pointer',
              },
            },
            mode.label,
          ),
        ),
      )
    }

    /**
     * 按日趋势：柱高是该日 token 总量，分段可切「命中/未命中/输出」或「按模型」。
     *
     * 为什么给 7/14/30 切换：14 天看不出「这个月」的形状，30 天又看不清这两天，
     * 两个诉求不可能由一种刻度同时满足，所以让用户自己切。
     */
    function DailyTrend({ history, days, onDays, selected, onSelect, segmentMode, onSegmentMode, byDayModel }) {
      const source = Array.isArray(history) ? history : []
      const range = TREND_RANGES.includes(Number(days)) ? Number(days) : 14
      const byDate = new Map(source.map((item) => [item.date, item]))
      // 按模型的分组矩阵：按 date 索引，合并进同一批柱子。
      const modelsByDate = new Map(
        (Array.isArray(byDayModel) ? byDayModel : []).map((row) => [row?.date, Array.isArray(row?.models) ? row.models : []]),
      )
      const today = new Date()
      const items = []
      for (let back = range - 1; back >= 0; back -= 1) {
        const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back)
        const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
        const base = byDate.get(key) ?? { date: key, input: 0, cacheRead: 0, output: 0, cost: 0, calls: 0, hitRate: null }
        items.push({ ...base, models: modelsByDate.get(key) ?? [] })
      }
      const summary = seriesSummary(items)
      const selectedItem = selected ? items.find((item) => item.date === selected) : undefined
      // 轴标隔几天打一个：7 天全标、14 天每 2 天、30 天每 5 天。
      const step = range <= 7 ? 1 : range <= 14 ? 2 : 5
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong, flex: '1 1 auto' } }, '按日趋势'),
          ...TREND_RANGES.map((option) =>
            h(
              'button',
              {
                key: option,
                type: 'button',
                onClick: () => onDays(option),
                style: {
                  flex: 'none',
                  fontSize: 10,
                  padding: '2px 7px',
                  borderRadius: 999,
                  border: `1px solid ${range === option ? theme.accent : theme.borderSoft}`,
                  background: 'transparent',
                  color: range === option ? theme.accent : theme.faint,
                  cursor: 'pointer',
                },
              },
              `${option} 天`,
            ),
          ),
          h(SegmentSwitch, { value: segmentMode, onChange: onSegmentMode }),
        ),
        h(
          'div',
          { style: { fontSize: 10, lineHeight: '15px', color: theme.dim, fontVariantNumeric: 'tabular-nums' } },
          `合计 ${formatTokens(summary.tokens)} tok · ≈¥${formatMoney(summary.cost)} · 日均 ${formatTokens(Math.round(summary.avgTokens))} tok${summary.max ? ` · 最高 ${labelOfDay(summary.max.date)}（${formatTokens(summary.maxTokens)}）` : ''}`,
        ),
        h(
          StackedBarGroup,
          {
            items,
            keyOf: (item) => item.date,
            labelOf: (item) => labelOfDay(item.date),
            axisLabel: (item) => {
              const day = new Date(`${item.date}T00:00:00`)
              const index = items.indexOf(item)
              const isEdge = index === 0 || index === items.length - 1
              const show = isEdge || (index + 1) % step === 0
              return show ? `${day.getMonth() + 1}/${day.getDate()}` : ''
            },
            selectedKey: selected,
            onSelect,
            height: 64,
            segmentMode,
          },
        ),
        h(ChartLegend, {
          totals: sumStacks(items),
          note: `点柱子看单日明细 · 峰值 ${formatTokens(summary.maxTokens)} tok · 单位 tok`,
        }),
        h(BarDetail, { label: selectedItem ? labelOfDay(selectedItem.date) : '', item: selectedItem }),
        segmentMode === 'model' ? h(ModelLegend, { items }) : null,
      )
    }

    /** 按模型分段时的图例：把这段窗口里出现过的模型列出来（含颜色）。 */
    function ModelLegend({ items }) {
      const totals = new Map()
      for (const item of Array.isArray(items) ? items : []) {
        for (const segment of modelSegmentsOf(item)) {
          const current = totals.get(segment.key)
          totals.set(segment.key, {
            key: segment.key,
            label: segment.label,
            color: segment.color,
            value: (current?.value ?? 0) + segment.value,
          })
        }
      }
      const list = [...totals.values()].sort((a, b) => b.value - a.value)
      if (list.length === 0) return null
      const total = list.reduce((acc, item) => acc + item.value, 0)
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 2, marginTop: 2 } },
        ...list.map((item) =>
          h(
            'div',
            {
              key: item.key,
              style: {
                display: 'flex',
                gap: 6,
                alignItems: 'baseline',
                fontSize: 10,
                lineHeight: '15px',
                color: theme.dim,
                minWidth: 0,
              },
            },
            h('span', { style: { width: 8, height: 8, borderRadius: 2, background: item.color, flex: 'none' } }),
            h(
              'span',
              { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              item.label,
            ),
            h('span', { style: { flex: 'none', fontVariantNumeric: 'tabular-nums' } }, `${formatTokens(item.value)} tok`),
            h(
              'span',
              { style: { flex: 'none', color: theme.faint, fontVariantNumeric: 'tabular-nums' } },
              formatPercent(total > 0 ? item.value / total : null),
            ),
          ),
        ),
      )
    }

    /** 2026-12-08 → 12/08（周三）。 */
    function labelOfDay(date) {
      if (typeof date !== 'string' || date.length < 10) return String(date ?? '')
      const [, month, day] = date.split('-')
      const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][new Date(`${date}T00:00:00`).getDay()]
      return `${month}/${day} ${weekday}`
    }

    function ModelRows({ models, fingerprints }) {
      const items = Array.isArray(models) ? models : []
      if (items.length === 0) return h('div', { style: { fontSize: 12, color: theme.faint } }, '暂无模型用量')
      const max = Math.max(1, ...items.map((item) => totalOf(item)))
      const totalTokens = items.reduce((acc, item) => acc + totalOf(item), 0)
      // 指纹按模型名索引，方便每行取自己的那一份。
      const prints = new Map(
        (Array.isArray(fingerprints) ? fingerprints : []).map((item) => [item.key, item]),
      )
      // 没有价格的模型不能显示成 ¥0.000——那看起来像「免费」，实际是「不知道多少钱」。
      const moneyText = (item) => {
        const unpriced = Number(item?.pricedModels) === 0
        if (unpriced) return '未定价（仅 token）'
        return `¥${formatMoney(item.cost)}${item?.costComplete === false ? '（部分未定价）' : ''}`
      }
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        ...items.map((item) => {
          const tokens = totalOf(item)
          const hit = Number(item?.cacheRead) || 0
          const miss = Number(item?.input) || 0
          const output = Number(item?.output) || 0
          const calls = Number(item?.calls) || 0
          const rate = hit + miss > 0 ? hit / (hit + miss) : null
          const share = totalTokens > 0 ? tokens / totalTokens : null
          return h(
            'div',
            { key: item.key, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12, color: theme.dim, gap: 8 } },
              h(
                'span',
                { style: { overflow: 'hidden', textOverflow: 'ellipsis', display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 } },
                h(ModelAvatar, { modelKey: item.key, fingerprint: prints.get(item.key), size: 18 }),
                h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, item.key),
                h(FingerprintBadge, { fingerprint: prints.get(item.key) }),
              ),
              h(
                'span',
                { style: { flex: 'none', fontVariantNumeric: 'tabular-nums' } },
                `${formatTokens(tokens)} tok · ${moneyText(item)}`,
              ),
            ),
            h(
              'div',
              { style: { height: 4, borderRadius: 999, background: theme.borderSoft, overflow: 'hidden' } },
              h('div', {
                style: {
                  height: '100%',
                  width: `${Math.max(2, Math.round((tokens / max) * 100))}%`,
                  background: donutPalette[colorIndexOf(item.key)],
                  opacity: 0.7,
                  borderRadius: 999,
                },
              }),
            ),
            // 拆细：命中/未命中/输出、命中率、请求数、占比——「按模型」要能对账。
            h(
              'div',
              { style: { fontSize: 10, lineHeight: '14px', color: theme.faint, wordBreak: 'break-word' } },
              `命中 ${formatTokens(hit)} · 未命中 ${formatTokens(miss)} · 输出 ${formatTokens(output)} · ${calls} 次 · 命中率 ${formatHitRate(rate)} · 占比 ${formatPercent(share)}`,
            ),
          )
        }),
      )
    }

    // ── 面板增强区块 ──────────────────────────────────────────────────────

    /**
     * 峰谷拆分的一行：文案 + 按金额占比的两段条。
     * 金额全为 0 时退化成按 token 占比——第三方模型没有价格，
     * 这样条还画得出来，用户至少能看出用量集中在哪个时段。
     */
    function PeakSplitRow({ label, entry }) {
      const peak = entry?.peak ?? {}
      const off = entry?.off ?? {}
      const peakCost = Number(peak.cost) || 0
      const offCost = Number(off.cost) || 0
      const peakTokens = Number(peak.tokens) || 0
      const offTokens = Number(off.tokens) || 0
      const byCost = peakCost + offCost > 0
      const peakBase = byCost ? peakCost : peakTokens
      const offBase = byCost ? offCost : offTokens
      const empty = peakBase + offBase <= 0
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
        h(
          'div',
          {
            style: {
              display: 'flex',
              gap: 6,
              alignItems: 'baseline',
              flexWrap: 'wrap',
              fontSize: 10,
              lineHeight: '15px',
              color: theme.faint,
            },
          },
          h('span', { style: { flex: 'none', fontWeight: 600, color: theme.dim } }, label),
          empty
            ? h('span', null, '暂无用量')
            : h(
                'span',
                { style: { color: theme.dim, fontVariantNumeric: 'tabular-nums', wordBreak: 'break-word' } },
                `高峰 ¥${formatMoney(peakCost)}（${formatTokens(peakTokens)} tok） · 空闲 ¥${formatMoney(offCost)}（${formatTokens(offTokens)} tok）`,
              ),
        ),
        empty
          ? null
          : h(
              'div',
              {
                style: {
                  display: 'flex',
                  height: 6,
                  borderRadius: 999,
                  overflow: 'hidden',
                  background: theme.borderSoft,
                },
              },
              peakBase > 0
                ? h('div', { style: { flexGrow: peakBase, flexBasis: 0, background: theme.error, opacity: 0.45 } })
                : null,
              offBase > 0
                ? h('div', { style: { flexGrow: offBase, flexBasis: 0, background: theme.accent, opacity: 0.55 } })
                : null,
            ),
      )
    }

    /**
     * 费用构成：命中 + 未命中 + 输出 = 合计。
     *
     * 这是「金额到底对不对」唯一能逐项核对的入口。命中价只有未命中的 1/50，
     * 而 agent 会话里命中量常占输入的 99% 以上：拿「总输入 × 未命中单价」一算
     * 能差出 50 倍。三项写出来，用户就能自己按单价验算。
     */
    function CostBreakdown({ label, entry }) {
      if (!entry || entry.cost === null || entry.cost === undefined) return null
      const unpriced = entry.costComplete === false
      // 全是未定价模型时 cost 会是 0：直接写 ¥0.000 等于谎报「免费」，这里如实说。
      const total = unpriced && (Number(entry.cost) || 0) === 0 ? '未定价（仅统计 token）' : `¥${formatMoney(entry.cost)}`
      const unpricedNote =
        unpriced && Number(entry.unpricedTokens) > 0
          ? `（其中 ${formatTokens(entry.unpricedTokens)} tok 来自没有价格的模型，未计入金额）`
          : ''
      return h(
        'div',
        {
          style: {
            fontSize: 10,
            lineHeight: '15px',
            color: theme.faint,
            fontVariantNumeric: 'tabular-nums',
            wordBreak: 'break-word',
          },
        },
        `${label}：命中 ¥${formatMoney(entry.hitCost)} + 未命中 ¥${formatMoney(entry.missCost)} + 输出 ¥${formatMoney(entry.outputCost)} = ${total}${unpricedNote}`,
      )
    }

    /**
     * 实测 vs 估算：用余额差分反推的**官方真实扣费**，与按 token 估的金额并列。
     *
     * 为什么要有它：DeepSeek 的公开 API 没有扣费流水接口（只有 /user/balance），
     * 而 platform 的内部网关插件拿不到凭据。于是「余额掉了多少」成了唯一拿得到的
     * 官方真实扣费——把它和估算摆在一起，估得准不准一眼就有答案。
     *
     * 两处已知局限必须写在界面上，否则这个数会被误读成精确账单：
     *   ① 期间充值会抵消消耗 → 净消耗偏低；
     *   ② 余额下降含其他客户端/网页版的消耗，不只本机会话。
     */
    function ActualVsEstimated({ actual, today, month }) {
      const todayActual = actual?.today
      const monthActual = actual?.month
      if (!todayActual?.available && !monthActual?.available) {
        return h(
          'div',
          { style: { fontSize: 10, lineHeight: '15px', color: theme.faint } },
          '实测扣费：还没有足够的余额样本（需要两次以上采样才能算差分）。DeepSeek 的公开 API 不提供扣费流水，这里只能用余额变化反推。',
        )
      }
      const rows = []
      if (todayActual?.available) {
        rows.push({ label: '今日', actual: todayActual.spent, estimated: Number(today?.cost) || 0, note: todayActual })
      }
      if (monthActual?.available) {
        rows.push({ label: '本月', actual: monthActual.spent, estimated: Number(month?.cost) || 0, note: monthActual })
      }
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, '实测扣费 vs 估算'),
          h(
            'div',
            { style: { fontSize: 9, color: theme.faint } },
            `余额差分反推 · ${actual?.samples ?? 0} 个样本`,
          ),
        ),
        ...rows.map((row) => {
          const diff = row.actual - row.estimated
          const ratio = row.estimated > 0 ? diff / row.estimated : null
          return h(
            'div',
            {
              key: row.label,
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                padding: '6px 8px',
                borderRadius: 8,
                border: `1px solid ${theme.borderSoft}`,
                background: theme.card,
                fontSize: 10,
                lineHeight: '15px',
                color: theme.dim,
              },
            },
            h(
              'div',
              { style: { color: theme.strong, fontVariantNumeric: 'tabular-nums' } },
              `${row.label}：实测 ¥${formatMoney(row.actual)} · 估算 ¥${formatMoney(row.estimated)}`,
            ),
            h(
              'div',
              { style: { color: theme.faint, fontVariantNumeric: 'tabular-nums' } },
              ratio === null
                ? '估算为 0，无法计算偏差'
                : `偏差 ¥${formatMoney(Math.abs(diff))}（${diff >= 0 ? '+' : '-'}${formatPercent(Math.abs(ratio))}）`,
            ),
            row.note?.recharged
              ? h('div', { style: { color: theme.error } }, '期间有充值：净消耗被抵消，实测值可能偏低')
              : null,
          )
        }),
        h(
          'div',
          { style: { fontSize: 9, lineHeight: '14px', color: theme.faint } },
          '实测 = 余额下降量（充值不算消耗）；余额下降含其他客户端与网页版的消耗，不只本机会话。',
        ),
      )
    }

    /**
     * 未定价模型提示：说清是哪些模型、以及怎么补价。
     *
     * 插件对不认识的模型**不猜价**——编一个金额比留空更糟，用户会拿错数去对账。
     * 但「不猜」不等于「不解释」，否则面板上只剩一个 ¥0 让人误会。
     */
    function UnpricedNotice({ entry }) {
      const keys = Array.isArray(entry?.unpricedModels) ? entry.unpricedModels : []
      if (keys.length === 0) return null
      const sample = keys[0]
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
            padding: '6px 8px',
            borderRadius: 8,
            border: `1px solid ${theme.borderSoft}`,
            background: theme.card,
            fontSize: 10,
            lineHeight: '15px',
            color: theme.dim,
            wordBreak: 'break-word',
          },
        },
        h(
          'div',
          { style: { color: theme.strong, fontWeight: 600 } },
          `${keys.length} 个模型没有价格：只统计 token，不折算金额`,
        ),
        h('div', null, keys.slice(0, 5).join(' · ') + (keys.length > 5 ? ` · 等 ${keys.length} 个` : '')),
        h(
          'div',
          { style: { color: theme.faint } },
          `要让它算钱：在「设置 → 插件 → balance-meter」的 config 里加 priceOverrides（键用 provider/model，元/百万 token、不分峰谷），例如 → ${sample}: { cacheHit: 0.5, cacheMiss: 2, output: 8 }`,
        ),
      )
    }

    /** 峰谷花费块：今日与本月各一行（Host 只在自己的 describe 里给 peak/off）。 */
    function PeakSplitBlock({ today, month }) {
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, '峰谷花费'),
        h(PeakSplitRow, { label: '今日', entry: today }),
        h(PeakSplitRow, { label: '本月', entry: month }),
      )
    }

    /**
     * 今日按小时：Host 固定给 24 项，旧版 Host 没有这个字段。
     * 一律在客户端补齐 24 格，横轴宽度才不会随数据跳。
     *
     * 比「一排高低柱」多给三件事：分段色（命中/未命中/输出）、当前小时高亮、
     * 以及摘要行里的「最忙小时」——这才是看「几点在烧钱」时真正想知道的。
     */
    function HourlyTrend({ hours, selected, onSelect, segmentMode, onSegmentMode, hoursByModel }) {
      const byHour = new Map()
      if (Array.isArray(hours)) {
        for (const item of hours) {
          const hour = Number(item?.hour)
          if (Number.isInteger(hour) && hour >= 0 && hour < 24) byHour.set(hour, item)
        }
      }
      const modelsByHour = new Map(
        (Array.isArray(hoursByModel) ? hoursByModel : []).map((row) => [Number(row?.hour), Array.isArray(row?.models) ? row.models : []]),
      )
      const items = []
      for (let hour = 0; hour < 24; hour += 1) {
        const base = byHour.get(hour) ?? { hour, input: 0, cacheRead: 0, output: 0, cost: 0, calls: 0, hitRate: null }
        items.push({ ...base, models: modelsByHour.get(hour) ?? [] })
      }
      const summary = seriesSummary(items)
      if (summary.tokens <= 0) return h('div', { style: { fontSize: 12, color: theme.faint } }, '今日暂无用量')
      const currentHour = new Date().getHours()
      const selectedItem = selected === null || selected === undefined ? undefined : items[Number(selected)]
      const maxHour = summary.max ? summary.max.hour : null
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h(
            'div',
            {
              style: {
                fontSize: 10,
                lineHeight: '15px',
                color: theme.dim,
                fontVariantNumeric: 'tabular-nums',
                flex: '1 1 auto',
                minWidth: 0,
              },
            },
            `累计 ${formatTokens(summary.tokens)} tok · ≈¥${formatMoney(summary.cost)}${maxHour === null ? '' : ` · 最忙 ${String(maxHour).padStart(2, '0')}:00（${formatTokens(summary.maxTokens)}）`} · 当前 ${String(currentHour).padStart(2, '0')}:00`,
          ),
          h(SegmentSwitch, { value: segmentMode, onChange: onSegmentMode }),
        ),
        h(StackedBarGroup, {
          items,
          keyOf: (item) => String(item.hour),
          labelOf: (item) => `${String(item.hour).padStart(2, '0')}:00`,
          axisLabel: (item) => (item.hour === 23 || item.hour % 6 === 0 ? String(item.hour) : ''),
          selectedKey: selected === null || selected === undefined ? String(currentHour) : String(selected),
          onSelect,
          height: 64,
          segmentMode,
        }),
        h(ChartLegend, {
          totals: sumStacks(items),
          note: `点柱子看该小时明细 · 峰值 ${formatTokens(summary.maxTokens)} tok · 单位 tok`,
        }),
        h(BarDetail, { label: selectedItem ? `${String(selectedItem.hour).padStart(2, '0')}:00` : '', item: selectedItem }),
        segmentMode === 'model' ? h(ModelLegend, { items }) : null,
      )
    }

    const RANK_TABS = [
      { key: 'today', label: '今日' },
      { key: 'month', label: '本月' },
      { key: 'all', label: '全部' },
    ]

    /** 会话排行：三个口径共用一份列表，切换只换数据源，不另起请求。 */
    function SessionRankBlock({ active, onTab, todaySessions, monthSessions, topSessions }) {
      const source = active === 'month' ? monthSessions : active === 'all' ? topSessions : todaySessions
      const items = (Array.isArray(source) ? source : []).slice(0, 8)
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 4 } },
          h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong, flex: '1 1 auto' } }, '会话排行'),
          ...RANK_TABS.map((tab) =>
            h(
              'button',
              {
                key: tab.key,
                type: 'button',
                onClick: () => onTab(tab.key),
                style: {
                  flex: 'none',
                  fontSize: 10,
                  padding: '2px 8px',
                  borderRadius: 999,
                  border: `1px solid ${active === tab.key ? theme.accent : theme.borderSoft}`,
                  background: 'transparent',
                  color: active === tab.key ? theme.accent : theme.faint,
                  cursor: 'pointer',
                },
              },
              tab.label,
            ),
          ),
        ),
        items.length === 0
          ? h('div', { style: { fontSize: 12, color: theme.faint } }, '暂无会话用量')
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
              ...items.map((item, index) => {
                const rawId = typeof item?.sessionId === 'string' ? item.sessionId : ''
                // 标题为空时用会话 id 的**末尾** 8 位：本插件的 id 形如
                // `session-<uuid>`，取前 8 位会得到清一色的「会话 session-」。
                const shortId = rawId.replace(/^session-/, '').slice(-8)
                const title =
                  typeof item?.title === 'string' && item.title.trim()
                    ? item.title.trim()
                    : `会话 ${shortId || index + 1}`
                return h(
                  'div',
                  {
                    key: rawId || `rank-${index}`,
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 2,
                      padding: '5px 8px',
                      borderRadius: 8,
                      border: `1px solid ${theme.borderSoft}`,
                      background: theme.card,
                      minWidth: 0,
                    },
                  },
                  h(
                    'div',
                    { style: { display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 11, color: theme.dim } },
                    h(
                      'span',
                      {
                        style: {
                          flex: '1 1 auto',
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        },
                      },
                      title,
                    ),
                    h(
                      'span',
                      { style: { flex: 'none', fontVariantNumeric: 'tabular-nums' } },
                      `${formatTokens(entryTokens(item))} tok · ${
                        item?.cost === null || item?.cost === undefined ? '未定价' : `≈¥${formatMoney(item.cost)}`
                      }`,
                    ),
                  ),
                  h('div', { style: { fontSize: 10, color: theme.faint } }, formatDayTime(item?.lastAt)),
                )
              }),
            ),
      )
    }

    /**
     * 旧版 Host 只有 steps、没有 turns：按轮号聚合出等价的行，
     * 明细表在所有版本上都显示得出东西，而不是一片空白。
     */
    function turnsFromSteps(steps) {
      const groups = new Map()
      for (const step of steps) {
        const turn = Number(step?.turn)
        if (!Number.isInteger(turn)) continue
        if (!groups.has(turn)) groups.set(turn, [])
        groups.get(turn).push(step)
      }
      const rows = []
      for (const [turn, list] of groups) {
        let input = 0
        let cacheRead = 0
        let output = 0
        let cost = 0
        let priced = false
        const models = []
        for (const step of list) {
          input += Number(step?.input) || 0
          cacheRead += Number(step?.cacheRead) || 0
          output += Number(step?.output) || 0
          if (typeof step?.cost === 'number') {
            cost += step.cost
            priced = true
          }
          if (typeof step?.model === 'string' && step.model && !models.includes(step.model)) models.push(step.model)
        }
        rows.push({ turn, input, cacheRead, output, cost: priced ? cost : null, models })
      }
      rows.sort((a, b) => a.turn - b.turn)
      return rows
    }

    /** 一次最多铺 40 轮：再多就不是「看明细」而是「翻日志」了。 */

    /** 逐轮 / 逐消息明细：默认折叠，点开某一轮才渲染该轮的消息行。 */
    function DetailTable({ turns, steps, open, onToggle, expandedTurn, onExpand }) {
      const stepList = Array.isArray(steps) ? steps : []
      const turnList = Array.isArray(turns) && turns.length > 0 ? turns : turnsFromSteps(stepList)
      const [page, setPage] = React.useState(1)
      if (turnList.length === 0 && stepList.length === 0) {
        return h('div', { style: { fontSize: 12, color: theme.faint } }, '当前会话暂无明细')
      }
      // 分页代替「只显示最近 40 轮」：长会话不该被静默截断，翻页能看全。
      const pageSize = 10
      const pages = Math.max(1, Math.ceil(turnList.length / pageSize))
      const current = Math.min(pages, Math.max(1, page))
      const shown = turnList.slice((current - 1) * pageSize, current * pageSize)
      // 按轮号分组一次即可：展开某一轮时不必再扫全表。
      const stepByTurn = new Map()
      for (const step of stepList) {
        const turn = Number(step?.turn)
        if (!Number.isInteger(turn)) continue
        if (!stepByTurn.has(turn)) stepByTurn.set(turn, [])
        stepByTurn.get(turn).push(step)
      }
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h(
          'button',
          {
            type: 'button',
            onClick: onToggle,
            style: {
              alignSelf: 'flex-start',
              fontSize: 10,
              padding: '3px 9px',
              borderRadius: 999,
              border: `1px solid ${theme.borderSoft}`,
              background: 'transparent',
              color: theme.dim,
              cursor: 'pointer',
            },
          },
          // 页数直接写进折叠标题：分页条在展开区里，折叠时不提示的话，
          // 用户根本不知道展开后还有分页——「按钮显示不出来」的另一半原因。
          `${open ? '▾' : '▸'} 明细（${turnList.length} 轮 / ${stepList.length} 条 · ${pages} 页）`,
        ),
        open
          ? h(
              'div',
              // minWidth: 0：这一列是 flex item，默认 min-width:auto 会被里面
              // 较宽的轮次行撑大，导致整列比面板还宽、内容被裁掉。
              { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
              // 分页条在列表**首尾各放一个**：不吸附（sticky 会被面板圆角切掉顶部），
              // 但滚到列表底部也有一份，翻页永远找得到。
              h(Pager, { total: turnList.length, page: current, pageSize, onPage: setPage }),
              ...shown.map((item) => {
                const turn = Number(item?.turn)
                const isOpen = expandedTurn === turn
                const stepsOfTurn = stepByTurn.get(turn) ?? []
                return h(
                  'div',
                  { key: `turn-${turn}`, style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => onExpand(isOpen ? null : turn),
                      style: {
                        display: 'flex',
                        alignItems: 'baseline',
                        gap: 8,
                        width: '100%',
                        padding: '2px 6px',
                        borderRadius: 6,
                        border: `1px solid ${theme.borderSoft}`,
                        background: 'transparent',
                        color: theme.dim,
                        fontSize: 11,
                        cursor: 'pointer',
                        textAlign: 'left',
                        boxSizing: 'border-box',
                      },
                    },
                    h('span', { style: { flex: 'none' } }, `第 ${turn} 轮`),
                    h(
                      'span',
                      { style: { flex: '1 1 auto', textAlign: 'right', fontVariantNumeric: 'tabular-nums' } },
                      `${formatTokens(entryTokens(item))} tok · ${
                        item?.cost === null || item?.cost === undefined ? '未定价' : `≈¥${formatMoney(item.cost)}`
                      }`,
                    ),
                    h('span', { style: { flex: 'none', color: theme.faint } }, isOpen ? '▾' : '▸'),
                  ),
                  Array.isArray(item?.models) && item.models.length > 0
                    ? h(
                        'div',
                        {
                          style: {
                            fontSize: 10,
                            color: theme.faint,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          },
                        },
                        item.models.join(' · '),
                      )
                    : null,
                  isOpen
                    ? h(
                        'div',
                        {
                          style: {
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 2,
                            paddingLeft: 8,
                            borderLeft: `2px solid ${theme.borderSoft}`,
                          },
                        },
                        ...(stepsOfTurn.length === 0
                          ? [h('div', { style: { fontSize: 10, color: theme.faint } }, '本轮暂无消息明细')]
                          : stepsOfTurn.map((step, index) =>
                              h(
                                'div',
                                {
                                  key: step?.messageId ?? `${turn}-${index}`,
                                  style: {
                                    display: 'flex',
                                    gap: 6,
                                    alignItems: 'baseline',
                                    fontSize: 10,
                                    color: theme.dim,
                                    fontVariantNumeric: 'tabular-nums',
                                    minWidth: 0,
                                  },
                                },
                                h('span', { style: { flex: 'none', color: theme.faint } }, formatClock(step?.time)),
                                h(
                                  'span',
                                  {
                                    style: {
                                      flex: '1 1 auto',
                                      minWidth: 0,
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    },
                                  },
                                  typeof step?.model === 'string' && step.model ? step.model : '未知模型',
                                ),
                                h(
                                  'span',
                                  { style: { flex: 'none' } },
                                  `${formatTokens(entryTokens(step))} tok · ${
                                    step?.cost === null || step?.cost === undefined
                                      ? '未定价'
                                      : `¥${formatMoney(step.cost)}`
                                  }`,
                                ),
                              ),
                            )),
                      )
                    : null,
                )
              }),
              // 列表末尾再来一份分页条：翻到最下面也能翻页，不用滚回顶部。
              h(Pager, { total: turnList.length, page: current, pageSize, onPage: setPage }),
            )
          : null,
      )
    }

    /** 导出按钮 = 契约里 format × scope 的四个常用组合。 */
    const EXPORT_BUTTONS = [
      { key: 'days', label: 'CSV（按日）', format: 'csv', scope: 'days' },
      { key: 'models', label: 'CSV（按模型）', format: 'csv', scope: 'models' },
      { key: 'sessions', label: 'CSV（按会话）', format: 'csv', scope: 'sessions' },
      { key: 'json', label: 'JSON（全量）', format: 'json', scope: 'days' },
    ]

    function exportUrl(spec, extra) {
      const query = `format=${encodeURIComponent(spec.format)}&scope=${encodeURIComponent(spec.scope)}`
      return `${EXPORT_PATH}?${query}${extra ? `&${extra}` : ''}`
    }

    /**
     * 文件名优先读自定义头，其次 content-disposition；
     * 两者都没有时用 format/scope 拼一个，保证提示行永远有内容。
     */
    function filenameFrom(response, spec) {
      try {
        const custom = response.headers.get('x-dsh-export-filename')
        if (custom) return custom
        const disposition = response.headers.get('content-disposition') ?? ''
        const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)
        if (match && match[1]) return decodeURIComponent(match[1])
      } catch {
        /* 头读不到就退回默认名，不让预览因为一个响应头而失败 */
      }
      return `balance-${spec.scope}.${spec.format}`
    }

    /** 导出块：先预览，再决定是否落盘（落盘才会写用户可见的下载目录）。 */
    function ExportBlock({ state, saveState, onExport, onSave }) {
      const ready = state?.phase === 'ready'
      const busy = state?.phase === 'loading'
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            borderTop: `1px solid ${theme.borderSoft}`,
            paddingTop: 10,
          },
        },
        h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, '导出'),
        h(
          'div',
          { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          ...EXPORT_BUTTONS.map((spec) =>
            h(
              'button',
              {
                key: spec.key,
                type: 'button',
                onClick: () => onExport(spec),
                disabled: busy,
                style: {
                  fontSize: 10,
                  padding: '3px 8px',
                  borderRadius: 999,
                  border: `1px solid ${theme.borderSoft}`,
                  background: 'transparent',
                  color: theme.dim,
                  cursor: busy ? 'default' : 'pointer',
                },
              },
              spec.label,
            ),
          ),
        ),
        busy ? h('div', { style: { fontSize: 10, color: theme.faint } }, '生成中…') : null,
        state?.phase === 'error'
          ? h(
              'div',
              { style: { fontSize: 11, color: theme.error, wordBreak: 'break-word' } },
              `导出失败：${state.error ?? '未知错误'}`,
            )
          : null,
        ready
          ? h(
              'div',
              { style: { fontSize: 11, color: theme.dim, wordBreak: 'break-all' } },
              `已生成 ${state.filename ?? ''}`,
            )
          : null,
        ready && state.preview
          ? h(
              'pre',
              {
                style: {
                  margin: 0,
                  maxWidth: '100%',
                  maxHeight: 120,
                  overflow: 'auto',
                  padding: 6,
                  borderRadius: 6,
                  border: `1px solid ${theme.borderSoft}`,
                  background: theme.card,
                  color: theme.dim,
                  fontSize: 10,
                  lineHeight: '14px',
                  whiteSpace: 'pre',
                  boxSizing: 'border-box',
                },
              },
              state.preview,
            )
          : null,
        ready
          ? h(
              'div',
              { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h(
                'button',
                {
                  type: 'button',
                  onClick: onSave,
                  disabled: saveState?.phase === 'loading',
                  style: {
                    fontSize: 10,
                    padding: '3px 8px',
                    borderRadius: 999,
                    border: `1px solid ${theme.borderSoft}`,
                    background: 'transparent',
                    color: theme.dim,
                    cursor: saveState?.phase === 'loading' ? 'default' : 'pointer',
                  },
                },
                saveState?.phase === 'loading' ? '保存中…' : '保存到下载目录',
              ),
              saveState?.phase === 'ready'
                ? h(
                    'span',
                    { style: { fontSize: 10, color: theme.accent, wordBreak: 'break-all' } },
                    `已保存：${saveState.path ?? ''}`,
                  )
                : null,
              saveState?.phase === 'error'
                ? h(
                    'span',
                    { style: { fontSize: 10, color: theme.error, wordBreak: 'break-all' } },
                    `保存失败：${saveState.error ?? ''}`,
                  )
                : null,
            )
          : null,
      )
    }

    /** 上下文构成明细行：顺序与堆叠条分段一致；颜色跟随 DSH 图表 token（带回退）。 */
    const CONTEXT_BREAKDOWN_ROWS = [
      { key: 'system', label: '系统提示', color: 'var(--dsw-alias-chart-system, #6b8afd)' },
      { key: 'tools', label: '工具', color: 'var(--dsw-alias-chart-tools, #3fb98c)' },
      { key: 'messages', label: '对话消息', color: 'var(--dsw-alias-chart-messages, #d9a441)' },
    ]

    /** 上下文构成明细：堆叠色条 + 系统/工具/消息三行（与原生 ContextMeter 面板一致）。 */
    function breakdownDetail(bd, percent) {
      const total = bd.system + bd.tools + bd.messages
      if (total <= 0) return []
      const bar = h('div', { style: { display: 'flex', gap: 1, height: 4, borderRadius: 999, overflow: 'hidden', background: theme.borderSoft, marginTop: 3 } },
        ...CONTEXT_BREAKDOWN_ROWS.map((row) => {
          const width = (percent * bd[row.key]) / total
          return width > 0
            ? h('div', { key: row.key, style: { height: '100%', width: `${width}%`, minWidth: 2, borderRadius: 1, background: row.color } })
            : null
        }),
      )
      const rows = CONTEXT_BREAKDOWN_ROWS.map((row) =>
        h('div', { key: row.key, style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 10, lineHeight: '15px' } },
          h('span', { style: { width: 8, height: 8, borderRadius: 2, background: row.color, flex: '0 0 auto' } }),
          h('span', { style: { color: theme.dim, flex: '1 1 auto' } }, row.label),
          h('span', { style: { color: theme.faint, fontVariantNumeric: 'tabular-nums' } }, `~${formatTokens(bd[row.key])}`),
        ),
      )
      return [bar, ...rows]
    }

    /** 会话统计：上下文占用、缓存命中率、累计 token、轮/步/耗时。 */
    function SessionStatsBlock({ stats }) {
      if (!stats) {
        return h('div', { style: { fontSize: 11, color: theme.faint } }, '会话统计：当前没有打开的会话')
      }
      const { tokens, context } = stats
      const percent = context ? Math.round((context.used / context.window) * 1000) / 10 : null
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            padding: '8px 10px',
            borderRadius: 10,
            border: `1px solid ${theme.borderSoft}`,
            background: theme.card,
          },
        },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline' } },
          h('span', { style: { fontSize: 11, color: theme.faint, flex: '1 1 auto' } }, '会话统计'),
          h('span', { style: { fontSize: 10, color: theme.faint } },
            `${stats.turns} 轮 · ${stats.steps} 步${stats.llmMs ? ` · ${formatRemain(stats.llmMs)}` : ''}`,
          ),
        ),
        context
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { style: { fontSize: 10, color: theme.dim } },
                `上下文 ${formatTokens(context.used)} / ${formatTokens(context.window)}（${percent}%）`,
              ),
              h('div', { style: { height: 4, borderRadius: 999, background: theme.borderSoft, overflow: 'hidden' } },
                h('div', {
                  style: {
                    height: '100%',
                    width: `${Math.min(100, Math.max(1, percent))}%`,
                    background: percent > 85 ? theme.error : theme.accent,
                    opacity: 0.7,
                    borderRadius: 999,
                  },
                }),
              ),
              ...(stats.contextBreakdown && stats.contextBreakdown.system + stats.contextBreakdown.tools + stats.contextBreakdown.messages > 0
                ? breakdownDetail(stats.contextBreakdown, percent)
                : []),
            )
          : h('div', { style: { fontSize: 10, color: theme.faint } }, '上下文占用：等待下一次请求上报'),
        h('div', { style: { fontSize: 10, color: theme.dim, lineHeight: '15px' } },
          `累计：未命中 ${formatTokens(tokens.uncached)} · 命中 ${formatTokens(tokens.cacheRead)} · 输出 ${formatTokens(tokens.output)}`,
        ),
        h('div', { style: { fontSize: 10, color: theme.faint } },
          `缓存命中率 ${formatHitRate(stats.hitRate)} · 合计 ${formatTokens(tokens.total)} tok`,
        ),
      )
    }

    function BalanceBlock({ balance }) {
      const wallets = Array.isArray(balance?.wallets) ? balance.wallets : []
      if (balance?.status !== 'ready' || wallets.length === 0) {
        const message =
          balance?.status === 'failed'
            ? '余额查询失败（网络或账户服务不可用）'
            : balance?.status === 'signed-out'
              ? '未登录 DeepSeek 账户：登录后这里显示官方余额；也可以在插件配置里填 API Key 走 /user/balance'
              : '暂无余额数据'
        return h('div', { style: { fontSize: 12, color: theme.faint, padding: '6px 0', lineHeight: '18px' } }, message)
      }
      return h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
        ...wallets.map((wallet, index) =>
          h(
            'div',
            {
              key: `${wallet.kind}-${wallet.currency}-${index}`,
              style: {
                padding: '6px 10px',
                borderRadius: 10,
                border: `1px solid ${theme.borderSoft}`,
                background: theme.card,
                display: 'flex',
                alignItems: 'baseline',
                gap: 6,
              },
            },
            h('span', { style: { fontSize: 11, color: theme.faint } }, labelOfWallet(wallet.kind)),
            h(
              'span',
              {
                style: {
                  fontSize: 14,
                  fontWeight: 600,
                  color: theme.strong,
                  fontVariantNumeric: 'tabular-nums',
                },
              },
              `${wallet.currency === 'USD' ? '$' : '¥'}${formatMoney(wallet.balance)}`,
            ),
          ),
        ),
      )
    }

    /**
     * 提醒条：余额偏低 / 今日或本月花费超线。
     *
     * 没有提醒时整块不渲染（不留空壳），有提醒时用错误色边框——它必须比
     * 周围的卡片更显眼，否则等于没提醒。判定全在 Host 侧（store.js 的 alertsOf），
     * 前端只负责展示，阈值改动不需要发新版。
     */
    function AlertBlock({ alerts }) {
      const list = Array.isArray(alerts) ? alerts : []
      if (list.length === 0) return null
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        ...list.map((alert) =>
          h(
            'div',
            {
              key: alert.code ?? alert.title,
              style: {
                display: 'flex',
                gap: 6,
                alignItems: 'flex-start',
                padding: '6px 8px',
                borderRadius: 8,
                border: `1px solid ${theme.error}`,
                background: theme.card,
                fontSize: 11,
                lineHeight: '16px',
              },
            },
            h('span', { style: { flex: 'none', color: theme.error, fontWeight: 600 } }, '⚠'),
            h(
              'span',
              { style: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 } },
              h('span', { style: { color: theme.error, fontWeight: 600 } }, alert.title),
              h('span', { style: { color: theme.dim, wordBreak: 'break-word' } }, alert.detail),
            ),
          ),
        ),
      )
    }

    function Panel({ open, onClose }) {
      const [, force] = React.useReducer((n) => n + 1, 0)
      React.useEffect(() => dataStore.subscribe(force), [])
      const [, forceStats] = React.useReducer((n) => n + 1, 0)
      React.useEffect(() => sessionStats.subscribe(forceStats), [])
      React.useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open, onClose])

      // 官方资料搜索：状态必须放在 `if (!open)` 之前，保证 hooks 顺序稳定。
      const [query, setQuery] = React.useState('')
      const [docs, setDocs] = React.useState(null)
      const [docsState, setDocsState] = React.useState('idle')
      const [priceSyncState, setPriceSyncState] = React.useState('idle')
      // 峰谷倒计时需要每秒刷新（summary 本身 12s 轮询一次）。
      const [nowTick, setNowTick] = React.useState(Date.now())
      React.useEffect(() => {
        if (!open) return undefined
        const timer = setInterval(() => setNowTick(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [open])

      /** 手动同步官方价格：POST 抓一次官方页面，成功后刷新账本。 */
      const syncPrices = React.useCallback(async () => {
        setPriceSyncState('syncing')
        try {
          // 用 GET + refresh=1 触发：宿主对非 GET 路由的准入更严格，POST 可能直接空响应。
          const response = await fetch(`${PRICING_PATH}?refresh=1`, {
            credentials: 'same-origin',
            cache: 'no-store',
          })
          const payload = await readJson(response)
          if (!payload?.ok) {
            setPriceSyncState('error')
            return
          }
          setPriceSyncState('done')
          await dataStore.load({ force: true })
        } catch {
          setPriceSyncState('error')
        }
      }, [])

      const runSearch = React.useCallback(
        async (keyword) => {
          const q = typeof keyword === 'string' ? keyword : query
          setDocsState('loading')
          setDocs({ keyword: q })
          try {
            const response = await fetch(`${DOCS_PATH}?q=${encodeURIComponent(q)}`, {
              credentials: 'same-origin',
              cache: 'no-store',
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const payload = await readJson(response)
            if (!payload || payload.ok !== true) {
              throw new Error(payload?.message ?? payload?.error ?? `HTTP ${response.status}`)
            }
            setDocs(payload)
            setDocsState('ready')
          } catch (error) {
            const health = await probeHealth()
            setDocs({ keyword: q, error: `${String(error?.message ?? error)} · ${health}` })
            setDocsState('error')
          }
        },
        [query],
      )

      // 新增区块的交互状态：全部写在 `if (!open)` 之前，hooks 顺序才稳定。
      const [detailOpen, setDetailOpen] = React.useState(false)
      const [expandedTurn, setExpandedTurn] = React.useState(null)
      const [rankTab, setRankTab] = React.useState('today')
      const [exportState, setExportState] = React.useState({ phase: 'idle' })
      const [saveState, setSaveState] = React.useState({ phase: 'idle' })
      // 图表交互：时间窗（7/14/30 天）与选中的那根柱子（点开看明细）。
      const [trendDays, setTrendDays] = React.useState(14)
      // 面板标签页：概览 / 图表 / 模型 / 会话 / 导出。
      const [tab, setTab] = React.useState('overview')
      // 图表分段口径：'token' 看命中/未命中/输出，'model' 看每天用了哪些模型。
      const [segmentMode, setSegmentMode] = React.useState('token')
      const [selectedDay, setSelectedDay] = React.useState(null)
      const [selectedHour, setSelectedHour] = React.useState(null)

      /**
       * 导出先只取文本做预览：落盘是另一个按钮。
       * 写用户可见目录属于「用户明确要求」的动作，不该顺手发生。
       */
      const runExport = React.useCallback(async (spec) => {
        setExportState({ phase: 'loading', spec })
        setSaveState({ phase: 'idle' })
        try {
          const response = await fetch(exportUrl(spec), { credentials: 'same-origin', cache: 'no-store' })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const text = await response.text()
          const lines = text.split('\n')
          setExportState({
            phase: 'ready',
            spec,
            filename: filenameFrom(response, spec),
            preview: lines.slice(0, 8).join('\n').slice(0, 600),
          })
        } catch (error) {
          setExportState({ phase: 'error', spec, error: String(error?.message ?? error) })
        }
      }, [])

      /** 保存：同一个导出 URL 加 save=1，Host 负责写下载目录并回报绝对路径。 */
      const saveExport = React.useCallback(async () => {
        const spec = exportState?.spec
        if (!spec) return
        setSaveState({ phase: 'loading' })
        try {
          const response = await fetch(exportUrl(spec, 'save=1'), {
            credentials: 'same-origin',
            cache: 'no-store',
          })
          const payload = await readJson(response)
          if (!payload?.ok) {
            setSaveState({ phase: 'error', error: payload?.error ?? `HTTP ${response.status}` })
            return
          }
          setSaveState({ phase: 'ready', path: payload.path ?? '' })
        } catch (error) {
          setSaveState({ phase: 'error', error: String(error?.message ?? error) })
        }
      }, [exportState])

      if (!open) return null
      const snap = dataStore.getSnapshot()
      const data = snap.data ?? {}

      return h(
        'div',
        {
          'data-balance-panel': true,
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 2147483000,
            display: 'flex',
            // 居中弹窗（原先是贴右侧的抽屉）：手机上是 94vw 的卡片，
            // 桌面上限宽 680px——图表与明细表在宽容器里才排得开。
            justifyContent: 'center',
            alignItems: 'center',
            padding: '12px',
            background: 'rgba(0,0,0,.32)',
            boxSizing: 'border-box',
          },
          onClick: onClose,
        },
        h(
          'div',
          {
            onClick: (event) => event.stopPropagation(),
            style: {
              width: 'min(680px, 94vw)',
              maxHeight: '88vh',
              overflowY: 'auto',
              // 横向不滚动：某一行的内容偏宽时（长模型名、大数字），
              // 否则整列会被撑宽，右侧的分页按钮被推到可视区外 —— 看起来
              // 就是「按钮显示不全」。
              overflowX: 'hidden',
              background: theme.base,
              border: `1px solid ${theme.border}`,
              borderRadius: 14,
              boxShadow: '0 12px 40px rgba(0,0,0,.28)',
              padding: '14px 14px 24px',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              boxSizing: 'border-box',
              color: theme.text,
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h(
              'div',
              { style: { fontSize: 15, fontWeight: 600, color: theme.strong, flex: '1 1 auto' } },
              '余额与用量',
            ),
            snap.phase === 'error'
              ? h('span', { style: { fontSize: 11, color: theme.error } }, '读取失败')
              : null,
            h(
              'button',
              {
                type: 'button',
                onClick: onClose,
                'aria-label': '关闭',
                style: {
                  border: `1px solid ${theme.borderSoft}`,
                  background: 'transparent',
                  color: theme.dim,
                  borderRadius: 8,
                  width: 26,
                  height: 26,
                  cursor: 'pointer',
                },
              },
              '✕',
            ),
          ),
          h(TabBar, { active: tab, onChange: setTab }),
          tab === 'overview'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
                      h('div', { style: { fontSize: 11, color: theme.faint } }, 'DeepSeek 账户余额'),
                      h(BalanceBlock, { balance: data.balance }),
                      h(AlertBlock, { alerts: data.alerts }),
                      h(SessionStatsBlock, { stats: sessionStats.get() }),
                      h(
                        'div',
                        { style: { fontSize: 10, color: theme.faint, lineHeight: '15px', wordBreak: 'break-all' } },
                        `诊断 v${data.debug?.services?.version ?? '旧版'}：sessionQuery ${data.debug?.hasSessionQuery ? '可用' : '缺失'}${data.debug?.services?.sessionQuery && data.debug.services.sessionQuery !== 'unresolved' ? `(${data.debug.services.sessionQuery})` : ''} · 扫描 ${data.debug?.scannedSessions ?? '—'} 会话（失败 ${data.debug?.failedSessions ?? 0}）· 轮次 ${data.debug?.turnsCount ?? 0} · 消息 ${data.debug?.stepsCount ?? 0} · 事件 ${data.debug?.ingestedEvents ?? 0} · 日 ${data.debug?.dayCount ?? 0}`,
                        snap.phase === 'error' ? ` · 请求错误：${snap.error}` : '',
                      ),
                      h(
                        'div',
                        { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                        h(StatCard, { label: '本会话', entry: data.session }),
                        h(StatCard, { label: '今日', entry: data.today }),
                        h(StatCard, { label: '本月', entry: data.month }),
                        h(StatCard, { label: '全部', entry: data.total }),
                      ),
                      h(PeakSplitBlock, { today: data.today, month: data.month }),
                      h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                        h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, '费用构成'),
                        h(
                          'div',
                          { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
                          h(DonutChart, {
                            segments: costSegments(data.today),
                            centerTop:
                              data.today && data.today.cost !== null && data.today.cost !== undefined
                                ? `¥${formatMoney(data.today.cost)}`
                                : '—',
                            centerBottom: '今日',
                          }),
                          h(DonutLegend, {
                            segments: costSegments(data.today),
                            formatValue: (value) => `¥${formatMoney(value)}`,
                          }),
                        ),
                        h(CostBreakdown, { label: '今日', entry: data.today }),
                        h(CostBreakdown, { label: '本月', entry: data.month }),
                        h(CostBreakdown, { label: '全部', entry: data.total }),
                        h(
                          'div',
                          { style: { fontSize: 9, lineHeight: '14px', color: theme.faint } },
                          '命中、未命中、输出各按自己的单价计费（单价见下方「计费单价」）；缓存命中量通常是上下文重复部分，单价只有未命中的 1/50，所以 token 量最大的部分并不等于最贵的部分。',
                        ),
                      ),
                      h(ActualVsEstimated, { actual: data.actual, today: data.today, month: data.month }),
            )
            : null,
          tab === 'charts'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
                      h(ModelShare, { models: data.byModel }),
                      h(HitRateTrend, { history: data.history, days: trendDays, onDays: setTrendDays }),
                      h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                        h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, '今日按小时'),
                        h(HourlyTrend, {
                          hours: data.hours,
                          hoursByModel: data.hoursByModel,
                          selected: selectedHour,
                          onSelect: (key) => setSelectedHour((current) => (current === key ? null : key)),
                          segmentMode,
                          onSegmentMode: setSegmentMode,
                        }),
                      ),
                      h(DailyTrend, {
                        history: data.history,
                        byDayModel: data.byDayModel,
                        days: trendDays,
                        onDays: setTrendDays,
                        // 再点同一根柱子就收起明细，省得一行常驻占地方。
                        selected: selectedDay,
                        onSelect: (key) => setSelectedDay((current) => (current === key ? null : key)),
                        segmentMode,
                        onSegmentMode: setSegmentMode,
                      }),
            )
            : null,
          tab === 'models'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
                      h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                        h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, '按模型'),
                        h(ModelRows, { models: data.byModel, fingerprints: data.fingerprints }),
                        // 角色卡：大图 + 设定文字，放在列表之前——先看见「这是谁」，
                        // 再看它的用量明细。
                        (Array.isArray(data.fingerprints) ? data.fingerprints : []).length > 0
                          ? h(
                              'div',
                              { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                              h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, '模型形象'),
                              ...(Array.isArray(data.fingerprints) ? data.fingerprints : [])
                                .slice(0, 4)
                                .map((item) =>
                                  h(CharacterCard, { modelKey: item.key, fingerprint: item }),
                                ),
                            )
                          : null,
                        h(FingerprintBlock, { fingerprints: data.fingerprints }),
                        h(UnpricedNotice, { entry: data.total }),
                        h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: 4, borderTop: `1px solid ${theme.borderSoft}`, paddingTop: 10 } },
                          h(
                            'div',
                            { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                            h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong, flex: '1 1 auto' } }, '计费单价'),
                            h(
                              'button',
                              {
                                type: 'button',
                                onClick: () => syncPrices(),
                                disabled: priceSyncState === 'syncing',
                                style: {
                                  flex: 'none',
                                  fontSize: 10,
                                  padding: '2px 8px',
                                  borderRadius: 999,
                                  border: `1px solid ${theme.borderSoft}`,
                                  background: 'transparent',
                                  color: priceSyncState === 'error' ? theme.error : theme.faint,
                                  cursor: priceSyncState === 'syncing' ? 'default' : 'pointer',
                                },
                              },
                              priceSyncState === 'syncing'
                                ? '同步中…'
                                : priceSyncState === 'error'
                                  ? '同步失败，重试'
                                  : '同步官方价格',
                            ),
                          ),
                          h(
                            'div',
                            {
                              style: {
                                fontSize: 11,
                                lineHeight: '16px',
                                color: data.pricing?.peak?.isPeak ? theme.error : theme.accent,
                                fontVariantNumeric: 'tabular-nums',
                              },
                            },
                            peakText(data.pricing?.peak, nowTick),
                          ),
                          h(
                            'div',
                            { style: { fontSize: 10, color: theme.faint, lineHeight: '15px' } },
                            data.pricing?.live
                              ? `来源：官方价格页实时价（${new Date(data.pricing.fetchedAt).toLocaleString()} 同步）`
                              : `来源：内置价（尚未同步官方页面${data.pricing?.syncError ? `，${data.pricing.syncError}` : ''}）`,
                          ),
                          ...priceLines(data.pricing).map((line) =>
                            h('div', { key: line.name, style: { fontSize: 10, color: theme.dim, lineHeight: '15px' } }, line.text),
                          ),
                        ),
                      ),
            )
            : null,
          tab === 'sessions'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
                      h(SessionRankBlock, {
                        active: rankTab,
                        onTab: setRankTab,
                        todaySessions: data.todaySessions,
                        monthSessions: data.monthSessions,
                        topSessions: data.topSessions,
                      }),
                      h(DetailTable, {
                        turns: data.turns,
                        steps: data.steps,
                        open: detailOpen,
                        onToggle: () => setDetailOpen((value) => !value),
                        expandedTurn,
                        onExpand: setExpandedTurn,
                      }),
            )
            : null,
          tab === 'export'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
                      h(ExportBlock, {
                        state: exportState,
                        saveState,
                        onExport: runExport,
                        onSave: saveExport,
                      }),
                        h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: 6, borderTop: `1px solid ${theme.borderSoft}`, paddingTop: 10 } },
                          h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, 'DeepSeek 官方资料'),
                          h(
                            'div',
                            { style: { display: 'flex', gap: 6 } },
                            h('input', {
                              type: 'text',
                              value: query,
                              placeholder: '搜价格、峰谷、账单规则…',
                              'aria-label': '搜索 DeepSeek 官方资料',
                              onChange: (event) => setQuery(event.target.value),
                              onKeyDown: (event) => {
                                if (event.key === 'Enter') runSearch()
                              },
                              style: {
                                flex: '1 1 auto',
                                minWidth: 0,
                                height: 28,
                                padding: '0 8px',
                                fontSize: 12,
                                color: theme.text,
                                background: theme.card,
                                border: `1px solid ${theme.borderSoft}`,
                                borderRadius: 8,
                                outline: 'none',
                              },
                            }),
                            h(
                              'button',
                              {
                                type: 'button',
                                onClick: () => runSearch(),
                                disabled: docsState === 'loading',
                                style: {
                                  flex: 'none',
                                  height: 28,
                                  padding: '0 10px',
                                  fontSize: 12,
                                  color: theme.dim,
                                  background: theme.card,
                                  border: `1px solid ${theme.borderSoft}`,
                                  borderRadius: 8,
                                  cursor: docsState === 'loading' ? 'default' : 'pointer',
                                },
                              },
                              docsState === 'loading' ? '搜索中…' : '搜索',
                            ),
                          ),
                          h(
                            'div',
                            { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } },
                            ...DOC_CHIPS.map((chip) =>
                              h(
                                'button',
                                {
                                  key: chip.keyword,
                                  type: 'button',
                                  onClick: () => {
                                    setQuery(chip.keyword)
                                    runSearch(chip.keyword)
                                  },
                                  style: {
                                    fontSize: 10,
                                    padding: '2px 7px',
                                    borderRadius: 999,
                                    border: `1px solid ${theme.borderSoft}`,
                                    background: 'transparent',
                                    color: theme.faint,
                                    cursor: 'pointer',
                                  },
                                },
                                chip.label,
                              ),
                            ),
                          ),
                          docsState === 'error'
                            ? h('div', { style: { fontSize: 11, color: theme.error } }, `搜索失败：${docs?.error ?? '未知错误'}`)
                            : null,
                          docsState === 'ready' && docs
                            ? docs.sources.length === 0
                              ? h('div', { style: { fontSize: 11, color: theme.faint } }, '没有找到结果，换个关键词试试')
                              : h(
                                  'div',
                                  { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                                  docs.fallback
                                    ? h('div', { style: { fontSize: 10, color: theme.faint } }, '官方站点暂无结果，下面是通用搜索结果')
                                    : null,
                                  ...docs.sources.map((source) =>
                                    h(
                                      'a',
                                      {
                                        key: source.url,
                                        href: source.url,
                                        target: '_blank',
                                        rel: 'noreferrer noopener',
                                        style: {
                                          display: 'flex',
                                          flexDirection: 'column',
                                          gap: 2,
                                          padding: '6px 8px',
                                          borderRadius: 8,
                                          border: `1px solid ${theme.borderSoft}`,
                                          background: theme.card,
                                          textDecoration: 'none',
                                        },
                                      },
                                      h('span', { style: { fontSize: 12, color: theme.strong } }, source.title),
                                      h('span', { style: { fontSize: 10, color: theme.faint, wordBreak: 'break-all' } }, source.url),
                                      source.snippet
                                        ? h('span', { style: { fontSize: 11, color: theme.dim, lineHeight: '15px' } }, source.snippet)
                                        : null,
                                    ),
                                  ),
                                )
                            : null,
                        ),
            )
            : null,
          h(
          'div',
          { style: { fontSize: 11, color: theme.faint, lineHeight: '16px' } },
          `计费口径：峰谷分时（北京时间工作日 9-12、14-18 高峰）· 缓存命中/未命中/输出分开计价${data.total?.costComplete === false ? ' · 部分模型无价格，只统计 token' : ''}`,
          ),
          // 免责声明：金额是对本地日志的估算，不是账户扣费流水。
          // 面板上必须留下这一句——否则用户会拿它当账单。
          h(
          'div',
          {
          style: {
          display: 'flex',
          gap: 5,
          alignItems: 'flex-start',
          padding: '6px 8px',
          borderRadius: 8,
          border: `1px dashed ${theme.borderSoft}`,
          background: 'transparent',
          fontSize: 10,
          lineHeight: '15px',
          color: theme.faint,
          wordBreak: 'break-word',
          },
          },
          h('span', { style: { flex: 'none' } }, 'ⓘ'),
          h(
          'span',
          null,
          `${DISCLAIMER}金额是按官方单价对本地会话日志的估算，没有读取账户扣费流水。`,
          ),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h(
              'button',
              {
                type: 'button',
                onClick: () => dataStore.load({ force: true }),
                style: {
                  border: `1px solid ${theme.borderSoft}`,
                  background: theme.card,
                  color: theme.dim,
                  borderRadius: 8,
                  padding: '4px 10px',
                  fontSize: 12,
                  cursor: 'pointer',
                },
              },
              '刷新',
            ),
            data.scannedSessions !== undefined
              ? h(
                  'span',
                  { style: { fontSize: 11, color: theme.faint } },
                  `已扫描 ${data.scannedSessions} 个会话${data.failedSessions ? `，失败 ${data.failedSessions}` : ''}`,
                )
              : null,
          ),
        ),
      )
    }

    function PanelHost() {
      const [, force] = React.useReducer((n) => n + 1, 0)
      React.useEffect(() => panelControl.subscribe(force), [])
      return h(Panel, { open: panelControl.isOpen(), onClose: () => panelControl.close() })
    }

    // ── 会话页底部入口 ─────────────────────────────────────────────────────

    /** 会话页最底部的唯一入口：一行小条，点开整合面板。 */
    function DockEntry(props) {
      const snap = useStoreSnapshot()
      const data = snap.data

      // 会话作用域槽位会注入这两个 hook（标准 kit）：读 DSH 自带的统计投影。
      const conversation = typeof props?.useSession === 'function' ? props.useSession((snapshot) => snapshot) : undefined
      const tokenUsage = typeof props?.useProjection === 'function' ? props.useProjection('tokenUsage') : undefined
      const pressure = typeof props?.useProjection === 'function' ? props.useProjection('contextPressure') : undefined
      const contextBreakdown = typeof props?.useProjection === 'function' ? props.useProjection('contextBreakdown') : undefined
      React.useEffect(() => {
        sessionStats.set(computeSessionStats({ conversation, tokenUsage, pressure, breakdown: contextBreakdown }))
      }, [conversation, tokenUsage, pressure, contextBreakdown])
      const wallet = walletText(data?.balance)
      const sessionTotal = totalOf(data?.session)
      // 提醒优先于余额文本：这一行宽度有限，有提醒时必须先让人看见提醒。
      const alerts = Array.isArray(data?.alerts) ? data.alerts : []
      const firstAlert = alerts[0]
      const headText = firstAlert ? `⚠ ${firstAlert.title}` : wallet.text
      return h(
        'button',
        {
          type: 'button',
          'data-balance-dock-entry': true,
          'aria-label': '打开余额与用量面板',
          onClick: () => panelControl.open(),
          title: `${
            alerts.length > 0
              ? alerts.map((alert) => alert.detail).join('\n')
              : '余额、用量与 DeepSeek 官方资料'
          }\n版本 v${data?.debug?.services?.version ?? '?'}`,
          style: {
            // 不能写 width:'100%'：官方 dock 是「本插件入口 + 上下文用量圆环」并排的
            // flex 行（justify-content:center），按钮占满 100% 会把整行挤到两侧溢出，
            // 窄屏上尾部文字/箭头就被裁掉。改成可收缩的 flex item，让主文案优先省略，
            // 高峰/空闲与箭头始终完整。
            boxSizing: 'border-box',
            flex: '1 1 auto',
            minWidth: 0,
            maxWidth: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '3px 10px',
            border: `1px solid ${alerts.length > 0 ? theme.error : theme.borderSoft}`,
            borderRadius: 10,
            background: theme.card,
            color: theme.dim,
            fontSize: 11,
            lineHeight: '20px',
            cursor: 'pointer',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
          },
        },
        h('span', {
          style: {
            width: 6,
            height: 6,
            borderRadius: 999,
            flex: 'none',
            background:
              snap.phase === 'error' || alerts.length > 0
                ? theme.error
                : wallet.tone === 'muted'
                  ? theme.faint
                  : theme.accent,
          },
        }),
        h(
          'span',
          {
            style: {
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              flex: '1 1 auto',
              textAlign: 'left',
              color: alerts.length > 0 ? theme.error : theme.dim,
            },
          },
          `${headText} · 本会话 ${formatTokens(sessionTotal)} tok`,
        ),
        data?.pricing?.peak
          ? h(
              'span',
              {
                style: {
                  flex: 'none',
                  color: data.pricing.peak.isPeak ? theme.error : theme.accent,
                  fontWeight: 500,
                },
              },
              data.pricing.peak.isPeak ? '高峰' : '空闲',
            )
          : null,
        // 版本号：宽屏常驻这一行，窄屏（≤420px）由注入样式隐藏，把宽度让给
        // 余额/本会话 token；完整版本仍可从按钮 title 和面板诊断里看到。
        h(
          'span',
          {
            'data-balance-dock-version': true,
            style: { flex: 'none', color: theme.faint, fontVariantNumeric: 'tabular-nums' },
            title: `dsh-balance-meter v${data?.debug?.services?.version ?? '?'}`,
          },
          `v${data?.debug?.services?.version ?? '?'}`,
        ),
        h('span', { style: { flex: 'none', color: theme.faint } }, '›'),
      )
    }

    // ── 插件体 ────────────────────────────────────────────────────────────

    function apply(ctx) {
      ensureDisplayStyle()
      ctx.effect(
        () =>
          ctx.slots.inject('conversation.chat.assistant-actions', () =>
            ctx.slots.register(
              { name: 'conversation.chat.assistant-actions', id: 'balance-meter-step', order: 30 },
              StepUsage,
            ),
          ),
        'dsh-balance-meter: step usage',
      )

      // 隐藏输入框下方两块官方 dock 药丸：`activity`（轮/步/耗时/缓存命中）与 `usage`（token 用量）。
      // list 槽里同 id 条目构成一个 cell，按 priority 升序排序，「lowest renders」——只有 cell 中
      // priority 最低条目渲染（SlotCore.register 按 priority 升序入库，entriesOfSlot 取每 cell 首个）。
      // 官方药丸用默认 priority 0，所以这里必须用比 0 低的负值，null 才成为最低者、渲染成空挤掉官方
      // 药丸；同 id+同 priority 会抛错，也不能用 0。此前误用 priority 100（更高）方向反了：官方的 0
      // 更低反而渲染、null 被遮蔽，药丸一直没隐藏掉。（id 也曾误写为不存在的 stats，已更正为 activity。）
      for (const id of ['activity', 'usage']) {
        ctx.effect(
          () =>
            ctx.slots.inject('conversation.composer.dock', () =>
              ctx.slots.register(
                { name: 'conversation.composer.dock', id, order: 0, priority: -1 },
                () => null,
              ),
            ),
          `dsh-balance-meter: replace native ${id}`,
        )
      }

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'balance-meter', order: 80 },
              DockEntry,
            ),
          ),
        'dsh-balance-meter: bottom entry',
      )

      ctx.effect(
        () =>
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              { name: 'shell.overlay', id: 'balance-meter-panel', order: 90 },
              PanelHost,
            ),
          ),
        'dsh-balance-meter: panel',
      )

      // 首屏就把数据取回来（即使面板没打开，底部入口也要显示余额）。
      ctx.effect(() => dataStore.start(), 'dsh-balance-meter: data polling')
    }

    exports.apply = apply
    exports.inject = ['slots']
    // 仅供单元测试：验证会话统计的折叠逻辑。
    exports.__computeSessionStats = computeSessionStats
    // 仅供单元测试：柱状图的分段与摘要口径，以及两个图表组件本身
    //（它们没有 hooks，可以脱离 Panel 直接渲染，用来守「渲染不抛错、不吐出 NaN」）。
    exports.__chart = {
      stackOf,
      seriesSummary,
      sumStacks,
      niceScale,
      labelOfDay,
      formatPercent,
      costSegments,
      modelSegments,
      colorIndexOf,
      modelSegmentsOf,
      DailyTrend,
      HourlyTrend,
      StackedBarGroup,
      ChartLegend,
      DonutChart,
      DonutLegend,
      LineChart,
      ModelShare,
      HitRateTrend,
    }
    // 仅供单元测试：单条消息的输入拆分口径。
    exports.__stepSplit = stepSplit
    // 仅供单元测试：提醒条组件（无 hooks，可直接渲染）。
    exports.__alertBlock = AlertBlock
    // 仅供单元测试：费用构成行（无 hooks，可直接渲染）。
    exports.__costBreakdown = CostBreakdown
    // 仅供单元测试：面板外壳（居中弹窗的布局断言）。
    exports.__panel = Panel
    // 仅供单元测试：未定价模型提示（无 hooks，可直接渲染）。
    exports.__unpricedNotice = UnpricedNotice
    // 仅供单元测试：实测 vs 估算块（无 hooks，可直接渲染）。
    exports.__actualVsEstimated = ActualVsEstimated
    // 仅供单元测试：模型指纹徽章与详情块（无 hooks，可直接渲染）。
    exports.__fingerprint = { FingerprintBadge, FingerprintBlock, MeasuredBadge }
    // 仅供单元测试：模型角色卡（无 hooks，可直接渲染）。
    exports.__characterCard = CharacterCard
    // 仅供单元测试：按模型列表（未定价标注）。
    exports.__modelRows = ModelRows
    exports.__modelLegend = ModelLegend
    // 仅供单元测试：分页控件与逐轮明细表。
    exports.__pager = Pager
    exports.__detailTable = DetailTable
    // 仅供单元测试：底部入口（窄屏布局断言）。
    exports.__dockEntry = DockEntry
    return module.exports
  },
})
