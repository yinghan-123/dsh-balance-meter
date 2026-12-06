/**
 * dsh-balance-meter 的浏览器半。
 *
 * 这里手写的是 DSH Web 的懒加载 CJS 形态（`window.__ModuleLoader__.load`），
 * 不经过任何构建步骤：factory 里只 `require` 运行时已经提供的模块
 * （react），因此插件可以直接以源码发布、无需打包。
 *
 * 界面两块：
 *   - `conversation.input.dock`：输入框下方的一条常驻胶囊，显示余额与本会话用量；
 *   - `sidebar.footer.action` + `shell.overlay`：侧栏底的入口，点开右侧用量面板。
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
            const data = await response.json()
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
      return (Number(entry.input) || 0) + (Number(entry.output) || 0)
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
    let indexCache = { data: undefined, byTurn: null, byMessage: null, stepsPerTurn: null }
    function indexOf(data) {
      // data 为 null（还没拉到数据）时也必须建一次空表，否则调用方拿到 null Map。
      if (indexCache.data === data && indexCache.byTurn) return indexCache
      const byTurn = new Map()
      const byMessage = new Map()
      const stepsPerTurn = new Map()
      if (data && Array.isArray(data.turns)) {
        for (const item of data.turns) if (item && typeof item.turn === 'number') byTurn.set(item.turn, item)
      }
      if (data && Array.isArray(data.steps)) {
        for (const item of data.steps) {
          if (item && typeof item.messageId === 'string') byMessage.set(item.messageId, item)
          // 统计每轮有几条回复：只有 1 条时，单条数字与「本轮」完全等价，不再重复渲染。
          if (item && typeof item.turn === 'number') stepsPerTurn.set(item.turn, (stepsPerTurn.get(item.turn) ?? 0) + 1)
        }
      }
      indexCache = { data, byTurn, byMessage, stepsPerTurn }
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

    function detailTitle(entry) {
      return [
        `输入 ${formatTokens(entry.input)} tok（缓存命中 ${formatTokens(entry.cacheRead)}）`,
        `输出 ${formatTokens(entry.output)} tok${entry.reasoning ? `（推理 ${formatTokens(entry.reasoning)}）` : ''}`,
        `≈¥${formatMoney(entry.cost)}`,
      ].join('\n')
    }

    /** 每轮对话尾部：本轮合计 token 与估算费用。 */
    function TurnUsage(props) {
      const snap = useStoreSnapshot()
      const sessionId = props?.sessionId
      React.useEffect(() => {
        if (typeof sessionId === 'string' && sessionId) ensureFresh(sessionId)
      }, [sessionId])

      const index = indexOf(snap.data)
      const turnNo = turnNumberOf(props?.turn)
      const entry = turnNo === undefined ? undefined : index.byTurn.get(turnNo)
      const total = entry ? totalOf(entry) : 0
      if (total === 0) return null

      return h(
        'div',
        {
          'data-balance-turn-usage': true,
          style: usageStyle(),
          title: `第 ${turnNo} 轮 · ${entry.calls} 次请求\n${detailTitle(entry)}`,
        },
        h('span', { style: { opacity: 0.75 } }, '本轮'),
        h('span', { style: { color: theme.dim, fontWeight: 500 } }, `${formatTokens(total)} tok`),
        h('span', { style: { opacity: 0.5 } }, '·'),
        h('span', null, `≈¥${formatMoney(entry.cost)}`),
      )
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
      // 这一轮只有一条回复：轮尾的「本轮」就是这条，避免同一个数字出现两次。
      const turnNo = entry.turn
      const sameTurnCount = typeof turnNo === 'number' ? index.stepsPerTurn.get(turnNo) ?? 0 : 0
      if (sameTurnCount <= 1) return null

      return h(
        'div',
        {
          'data-balance-step-usage': true,
          style: usageStyle(),
          title: detailTitle(entry),
        },
        h('span', { style: { color: theme.dim, fontWeight: 500 } }, `${formatTokens(total)} tok`),
        h('span', { style: { opacity: 0.5 } }, '·'),
        h('span', null, `¥${formatMoney(entry.cost)}`),
      )
    }

    // ── 胶囊 ──────────────────────────────────────────────────────────────

    function Capsule(props) {
      const [, force] = React.useReducer((n) => n + 1, 0)
      React.useEffect(() => dataStore.subscribe(force), [])
      const sessionId = props?.sessionId
      React.useEffect(() => {
        if (typeof sessionId === 'string' && sessionId) dataStore.load({ sessionId })
      }, [sessionId])

      const snap = dataStore.getSnapshot()
      const data = snap.data
      const wallet = walletText(data?.balance)
      const text =
        snap.phase === 'error'
          ? `余额/用量读取失败（${snap.error}）· 点击看诊断`
          : `${wallet.text} · 会话 ${formatTokens(totalOf(data?.session))} tok · ≈¥${formatMoney(data?.session?.cost)}`

      return h(
        'div',
        {
          'data-balance-capsule': true,
          style: {
            boxSizing: 'border-box',
            width: '100%',
            maxWidth:
              'calc(var(--dsh-composer-card-max-width, 100%) - 4 * var(--dsh-composer-dock-inset, 0px))',
            margin: '0 auto',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            height: 28,
            padding: '0 10px',
            border: `1px solid ${theme.borderSoft}`,
            borderRadius: 999,
            background: theme.card,
            color: theme.dim,
            fontSize: 12,
            lineHeight: '28px',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            cursor: 'pointer',
            userSelect: 'none',
          },
          title: snap.phase === 'error' ? `余额与用量读取失败：${snap.error}` : '点击查看余额与用量明细',
          onClick: () => panelControl.open(),
          role: 'button',
          tabIndex: 0,
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              panelControl.open()
            }
          },
        },
        h('span', {
          style: {
            width: 6,
            height: 6,
            borderRadius: 999,
            flex: 'none',
            background:
              wallet.tone === 'error' ? theme.error : wallet.tone === 'muted' ? theme.faint : theme.accent,
          },
        }),
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, text),
        snap.phase === 'loading' || snap.phase === 'refreshing'
          ? h(
              'span',
              { style: { marginLeft: 'auto', color: theme.faint, fontSize: 11, flex: 'none' } },
              snap.phase === 'loading' ? '读取中…' : '更新中',
            )
          : null,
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
          `≈¥${formatMoney(entry?.cost)}${extra ? ` · ${extra}` : ''}`,
        ),
      )
    }

    function MiniBars({ history }) {
      const items = Array.isArray(history) ? history.slice(-14) : []
      if (items.length === 0) return h('div', { style: { fontSize: 12, color: theme.faint } }, '暂无历史数据')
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
      React.useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open, onClose])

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
          ),
          h(
            'div',
            { style: { fontSize: 11, color: theme.faint, lineHeight: '16px' } },
            `计价：缓存命中 ¥${data.price?.cacheHit ?? '-'}/M · 未命中 ¥${data.price?.cacheMiss ?? '-'}/M · 输出 ¥${data.price?.output ?? '-'}/M（估算，可在插件配置里改）`,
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

    // ── 侧栏入口 ──────────────────────────────────────────────────────────

    function FooterButton() {
      return h(
        'button',
        {
          type: 'button',
          onClick: () => panelControl.open(),
          title: '余额与用量',
          'aria-label': '余额与用量',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            border: `1px solid ${theme.borderSoft}`,
            background: 'transparent',
            color: theme.dim,
            borderRadius: 8,
            padding: '4px 8px',
            fontSize: 12,
            cursor: 'pointer',
          },
        },
        h('span', { style: { fontSize: 13 } }, '¥'),
        h('span', null, '余额'),
      )
    }

    // ── 插件体 ────────────────────────────────────────────────────────────

    function apply(ctx) {
      ctx.effect(
        () =>
          ctx.slots.inject('conversation.input.dock', () =>
            ctx.slots.register(
              {
                name: 'conversation.input.dock',
                id: 'balance-meter',
                order: 40,
                inject: (sessionId) => ({ sessionId }),
              },
              Capsule,
            ),
          ),
        'dsh-balance-meter: capsule',
      )

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.chat.turnTail', () =>
            ctx.slots.register(
              { name: 'conversation.chat.turnTail', id: 'balance-meter-turn', order: 30 },
              TurnUsage,
            ),
          ),
        'dsh-balance-meter: turn usage',
      )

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
          ctx.slots.inject('sidebar.footer.action', () =>
            ctx.slots.register(
              { name: 'sidebar.footer.action', id: 'balance-meter', order: 40, label: '余额' },
              FooterButton,
            ),
          ),
        'dsh-balance-meter: sidebar entry',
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

      // 首屏就把数据取回来（即使面板没打开，胶囊也要显示余额）。
      ctx.effect(() => dataStore.start(), 'dsh-balance-meter: data polling')
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
