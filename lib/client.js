/**
 * dsh-balance-meter 的浏览器半。
 *
 * 这里手写的是 DSH Web 的懒加载 CJS 形态（`window.__ModuleLoader__.load`），
 * 不经过任何构建步骤：factory 里只 `require` 运行时已经提供的模块
 * （react），因此插件可以直接以源码发布、无需打包。
 *
 * 界面两块：
 *   - `conversation.composer.dock` + `shell.overlay`：会话页最底部的唯一入口，点开整合面板
 *     （余额、用量、DeepSeek 官方资料搜索）。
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

    const SUMMARY_PATH = '/dsh-balance-meter/api/summary'
    const DOCS_PATH = '/dsh-balance-meter/api/docs'
    const HEALTH_PATH = '/dsh-balance-meter/api/health'
    const PRICING_PATH = '/dsh-balance-meter/api/pricing'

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
    function computeSessionStats({ conversation, tokenUsage, pressure }) {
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

      return {
        turns,
        steps,
        llmMs,
        tokens: { uncached, cacheRead, cacheWrite, output, total: inputTotal + output },
        hitRate,
        context: used !== null && window ? { used, window } : null,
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
        gap: 5,
        padding: '0 2px',
        fontSize: 11,
        lineHeight: '18px',
        color: theme.faint,
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
        userSelect: 'none',
      }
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
        `输入 ${formatTokens(entry.input)} tok（缓存命中 ${formatTokens(entry.cacheRead)}）`,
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

    /** 每条最终 assistant 消息的动作行：这一条消息的 token 与估算费用。 */
    function StepUsage(props) {
      const snap = useStoreSnapshot()
      const sessionId = props?.sessionId
      React.useEffect(() => {
        if (typeof sessionId === 'string' && sessionId) ensureFresh(sessionId)
      }, [sessionId])

      const index = indexOf(snap.data)
      const messageId = props?.messageId
      const entry = typeof messageId === 'string' ? index.byMessage.get(messageId) : undefined
      const total = entry ? totalOf(entry) : 0
      if (total === 0) return null

      return h(
        'div',
        {
          'data-balance-step-usage': true,
          style: usageStyle(),
          title: detailTitle(entry),
        },
        h('span', { style: { color: theme.dim, fontWeight: 500 } }, `${formatTokens(total)} tok`),
        h('span', { style: { opacity: 0.5 } }, '·'),
        h('span', null, entry.cost === null || entry.cost === undefined ? '未定价' : `¥${formatMoney(entry.cost)}`),
      )
    }

    // ── 面板 ──────────────────────────────────────────────────────────────

    function StatCard({ label, entry, extra }) {
      return h(
        'div',
        {
          style: {
            flex: '1 1 0',
            minWidth: 100,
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
          formatTokens(totalOf(entry)),
          h('span', { style: { fontSize: 11, fontWeight: 400, color: theme.faint, marginLeft: 3 } }, 'tok'),
        ),
        h(
          'div',
          { style: { fontSize: 11, color: theme.dim } },
          entry && entry.cost !== null && entry.cost !== undefined
            ? `≈¥${formatMoney(entry.cost)}${entry.costComplete === false ? '（部分未定价）' : ''}${extra ? ` · ${extra}` : ''}`
            : `未定价${extra ? ` · ${extra}` : ''}`,
        ),
      )
    }

    function MiniBars({ history }) {
      const source = Array.isArray(history) ? history : []
      const byDate = new Map(source.map((item) => [item.date, item]))
      // 最近 14 天连续铺开：没数据的日期补 0，柱状图横轴不会跳。
      const today = new Date()
      const items = []
      for (let back = 13; back >= 0; back -= 1) {
        const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back)
        const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
        items.push(byDate.get(key) ?? { date: key, input: 0, cacheRead: 0, output: 0, cost: 0 })
      }
      if (source.length === 0) return h('div', { style: { fontSize: 12, color: theme.faint } }, '暂无历史数据')
      const max = Math.max(1, ...items.map((item) => totalOf(item)))
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'flex-end', gap: 3, height: 46 } },
        ...items.map((item) =>
          h('div', {
            key: item.date,
            title: `${item.date}：${formatTokens(totalOf(item))} tok · ≈¥${formatMoney(item.cost)}`,
            style: {
              flex: '1 1 0',
              minWidth: 3,
              height: `${Math.max(6, Math.round((totalOf(item) / max) * 42))}px`,
              background: theme.accent,
              opacity: 0.55,
              borderRadius: 3,
            },
          }),
        ),
      )
    }

    function ModelRows({ models }) {
      const items = Array.isArray(models) ? models : []
      if (items.length === 0) return h('div', { style: { fontSize: 12, color: theme.faint } }, '暂无模型用量')
      const max = Math.max(1, ...items.map((item) => totalOf(item)))
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        ...items.map((item) =>
          h(
            'div',
            { key: item.key, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12, color: theme.dim, gap: 8 } },
              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, item.key),
              h(
                'span',
                { style: { flex: 'none', fontVariantNumeric: 'tabular-nums' } },
                `${formatTokens(totalOf(item))} tok · ¥${formatMoney(item.cost)}`,
              ),
            ),
            h(
              'div',
              { style: { height: 4, borderRadius: 999, background: theme.borderSoft, overflow: 'hidden' } },
              h('div', {
                style: {
                  height: '100%',
                  width: `${Math.max(2, Math.round((totalOf(item) / max) * 100))}%`,
                  background: theme.accent,
                  opacity: 0.7,
                  borderRadius: 999,
                },
              }),
            ),
          ),
        ),
      )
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
            )
          : h('div', { style: { fontSize: 10, color: theme.faint } }, '上下文占用：等待下一次请求上报'),
        h('div', { style: { fontSize: 10, color: theme.dim, lineHeight: '15px' } },
          `累计：未命中 ${formatTokens(tokens.uncached)} · 命中 ${formatTokens(tokens.cacheRead)} · 输出 ${formatTokens(tokens.output)}`,
        ),
        h('div', { style: { fontSize: 10, color: theme.faint } },
          `缓存命中率 ${stats.hitRate === null ? '—' : `${Math.round(stats.hitRate * 100)}%`} · 合计 ${formatTokens(tokens.total)} tok`,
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
            justifyContent: 'flex-end',
            background: 'rgba(0,0,0,.28)',
          },
          onClick: onClose,
        },
        h(
          'div',
          {
            onClick: (event) => event.stopPropagation(),
            style: {
              width: 360,
              maxWidth: '92vw',
              height: '100%',
              overflowY: 'auto',
              background: theme.base,
              borderLeft: `1px solid ${theme.border}`,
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
          h('div', { style: { fontSize: 11, color: theme.faint } }, 'DeepSeek 账户余额'),
          h(BalanceBlock, { balance: data.balance }),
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
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, '近 14 天'),
            h(MiniBars, { history: data.history }),
          ),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: { fontSize: 12, fontWeight: 600, color: theme.strong } }, '按模型'),
            h(ModelRows, { models: data.byModel }),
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
          ),
          h(
            'div',
            { style: { fontSize: 11, color: theme.faint, lineHeight: '16px' } },
            `计费口径：峰谷分时（北京时间工作日 9-12、14-18 高峰）· 缓存命中/未命中/输出分开计价${data.total?.costComplete === false ? ' · 部分模型无价格，只统计 token' : ''}`,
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
      React.useEffect(() => {
        sessionStats.set(computeSessionStats({ conversation, tokenUsage, pressure }))
      }, [conversation, tokenUsage, pressure])
      const wallet = walletText(data?.balance)
      const sessionTotal = totalOf(data?.session)
      return h(
        'button',
        {
          type: 'button',
          onClick: () => panelControl.open(),
          title: '余额、用量与 DeepSeek 官方资料',
          style: {
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '3px 10px',
            border: `1px solid ${theme.borderSoft}`,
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
              snap.phase === 'error'
                ? theme.error
                : wallet.tone === 'muted'
                  ? theme.faint
                  : theme.accent,
          },
        }),
        h(
          'span',
          { style: { overflow: 'hidden', textOverflow: 'ellipsis', flex: '1 1 auto', textAlign: 'left' } },
          `${wallet.text} · 本会话 ${formatTokens(sessionTotal)} tok`,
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
        h('span', { style: { flex: 'none', color: theme.faint } }, '用量 · 官方资料'),
        h('span', { style: { flex: 'none', color: theme.faint } }, '›'),
      )
    }

    // ── 插件体 ────────────────────────────────────────────────────────────

    function apply(ctx) {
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

      // 隐藏 DSH 原生的 composer 统计行（轮/步、耗时、缓存命中、tokens），
      // 这些信息已合并进本插件面板。官方组件没有稳定选择器，只能按
      // 「composer 区域 + 文本特征」定位，再打标记用 CSS 隐藏。
      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {}
        const style = document.createElement('style')
        style.textContent = '[data-dsh-balance-hidden]{display:none!important}'
        document.head.appendChild(style)

        const STATS_HINT = /(缓存命中|tokens\/s|轮.*步)/

        function mark() {
          // 只扫 composer 区域，避免误伤正文与插件自己的面板。
          const scopes = document.querySelectorAll(
            '[data-composer-card],[data-composer-seat],[data-composer-bar]',
          )
          for (const scope of scopes) {
            if (scope.closest('[data-balance-panel]')) continue
            for (const el of scope.querySelectorAll('div,span')) {
              if (el.hasAttribute('data-dsh-balance-hidden')) continue
              const text = (el.textContent ?? '').trim()
              if (!text || text.length > 300) continue
              if (!STATS_HINT.test(text)) continue
              el.setAttribute('data-dsh-balance-hidden', '')
            }
          }
        }

        mark()
        const observer = new MutationObserver(() => mark())
        observer.observe(document.body, { childList: true, subtree: true })
        const timer = setInterval(mark, 2000)
        return () => {
          clearInterval(timer)
          observer.disconnect()
          style.remove()
        }
      }, 'dsh-balance-meter: hide native stats')
    }

    exports.apply = apply
    exports.inject = ['slots']
    // 仅供单元测试：验证会话统计的折叠逻辑。
    exports.__computeSessionStats = computeSessionStats
    return module.exports
  },
})
