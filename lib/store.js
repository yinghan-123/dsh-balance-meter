/**
 * 用量账本的 Host 侧驱动：启动时全量扫描一次本地会话日志，之后靠
 * `session/event` 增量喂入，对外只暴露一个 `summary()`。
 *
 * 计费按 DeepSeek 官方现价：不同模型不同单价，缓存命中/未命中/输出分开算，
 * 并按北京时间区分高峰与空闲（空闲价 = 高峰价的一半，见 pricing.js）。
 * 没有价格的第三方模型只统计 token，不编造金额。
 *
 * 设计约束：
 *   - 不落盘。扫描成本受 config.maxSessions 与首次请求的 25s 上限约束，
 *     换来的好处是没有任何缓存一致性/迁移问题。
 *   - 以 seq 去重：一次会话被扫描过、又被增量事件追上时不会重复计费。
 */

import {
  addUsage,
  createBucket,
  dayKey,
  flat,
  mergeBuckets,
  modelKey,
  monthKey,
  sumFlat,
  usageOfEvent,
} from './aggregate.js'
import {
  OFFICIAL_PRICING,
  PEAK_MULTIPLIER,
  PRICING_SOURCE,
  costOfSplit,
  peakState,
  priceFor,
} from './pricing.js'

/** 一次全量扫描的时间预算：超时就带着已扫到的部分返回，不阻塞界面。 */
const SCAN_BUDGET_MS = 25_000

/** 每个会话最多保留多少条「单条消息」用量，防止超长会话撑大响应。 */
const MAX_STEPS_PER_SESSION = 500

/** 归一化 config，全部字段都有默认值。 */
export function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const pick = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }
  const pickPositive = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }

  const overrides = {}
  if (cfg.priceOverrides && typeof cfg.priceOverrides === 'object') {
    for (const [key, value] of Object.entries(cfg.priceOverrides)) {
      if (!value || typeof value !== 'object') continue
      overrides[key] = {
        cacheHit: pick(value.cacheHit, 0),
        cacheMiss: pick(value.cacheMiss, 0),
        output: pick(value.output, 0),
      }
    }
  }

  // 显式统一价（覆盖所有模型且不分峰谷）：只有用户真配了才生效。
  const unified =
    cfg.price && typeof cfg.price === 'object'
      ? {
          cacheHit: pick(cfg.price.cacheHit, 0),
          cacheMiss: pick(cfg.price.cacheMiss, 0),
          output: pick(cfg.price.output, 0),
        }
      : null

  return {
    // null 表示「按内置官方价」，不是拍脑袋的默认价格。
    price: unified,
    priceOverrides: overrides,
    holidays: Array.isArray(cfg.holidays) ? cfg.holidays.filter((day) => typeof day === 'string') : [],
    apiKey: typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '',
    maxSessions: Math.floor(pickPositive(cfg.maxSessions, 800)),
    historyDays: Math.floor(pickPositive(cfg.historyDays, 30)),
    topModels: Math.floor(pickPositive(cfg.topModels, 8)),
    apiBase:
      typeof cfg.apiBase === 'string' && cfg.apiBase
        ? cfg.apiBase.replace(/\/+$/, '')
        : 'https://api.deepseek.com',
    // 价格同步的诊断文件（排查用，默认写当前可写工作目录；写不了就忽略）。
    debugFile:
      typeof cfg.debugFile === 'string' && cfg.debugFile
        ? cfg.debugFile
        : '/storage/Users/currentUser/Download/com.dshm.dshclient/小说/dsh-price-sync.json',
  }
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

/**
 * @param {{
 *   getSessionQuery: () => any,
 *   getAccount: () => any,
 *   config: ReturnType<typeof normalizeConfig>,
 *   logger?: { warn: (...a:any[])=>void },
 *   services?: () => Record<string, unknown>,
 * }} deps
 */
export function createUsageStore({ getSessionQuery, getAccount, config, logger, services, pricingState }) {
  const days = new Map()
  const sessions = new Map()
  const turnsBySession = new Map()
  const stepsBySession = new Map()
  const seenSeq = new Map()
  let scannedAt = 0
  let scanning = false
  let scanPromise = null
  let scannedSessions = 0
  let failedSessions = 0
  let lastBalance = null
  let lastBalanceAt = 0
  let ingestedEvents = 0

  function dayBucket(day) {
    let bucket = days.get(day)
    if (!bucket) {
      bucket = createBucket()
      days.set(day, bucket)
    }
    return bucket
  }

  function sessionBucket(id) {
    let bucket = sessions.get(id)
    if (!bucket) {
      bucket = createBucket()
      sessions.set(id, bucket)
    }
    return bucket
  }

  function turnBucket(id, turn) {
    let byTurn = turnsBySession.get(id)
    if (!byTurn) {
      byTurn = new Map()
      turnsBySession.set(id, byTurn)
    }
    let bucket = byTurn.get(turn)
    if (!bucket) {
      bucket = createBucket()
      byTurn.set(turn, bucket)
    }
    return bucket
  }

  /** 单条最终 assistant 消息的用量（保留峰谷拆分，summary 时按该条模型单价算钱）。 */
  function recordStep(id, entry) {
    if (!entry.messageId) return
    let steps = stepsBySession.get(id)
    if (!steps) {
      steps = new Map()
      stepsBySession.set(id, steps)
    }
    if (steps.has(entry.messageId)) return
    const bucket = createBucket()
    addUsage(bucket, entry, config.holidays)
    const step = {
      messageId: entry.messageId,
      turn: entry.turn ?? null,
      step: entry.step ?? null,
      model: modelKey(entry.provider, entry.model),
      time: entry.time,
      ...flat(bucket),
      split: bucket.split,
    }
    steps.set(entry.messageId, step)
    // 只保留最近 MAX_STEPS_PER_SESSION 条，避免长会话无限增长。
    if (steps.size > MAX_STEPS_PER_SESSION) {
      const oldest = steps.keys().next().value
      steps.delete(oldest)
    }
  }

  function ingest(id, event) {
    const entry = usageOfEvent(event)
    if (!entry) return
    const key = String(id)
    const seen = seenSeq.get(key) ?? -1
    if (typeof entry.seq === 'number' && entry.seq <= seen) return
    if (typeof entry.seq === 'number') seenSeq.set(key, entry.seq)
    ingestedEvents += 1
    addUsage(dayBucket(dayKey(entry.time)), entry, config.holidays)
    addUsage(sessionBucket(key), entry, config.holidays)
    if (typeof entry.turn === 'number') addUsage(turnBucket(key, entry.turn), entry, config.holidays)
    recordStep(key, entry)
  }

  /** 增量入口：任何一条提交后的会话事件。 */
  function onSessionEvent(session, event) {
    try {
      ingest(session?.id ?? event?.sessionId, event)
    } catch (error) {
      logger?.warn?.('dsh-balance-meter: incremental ingest failed', error)
    }
  }

  async function scanOne(query, record) {
    const id = record?.header?.id ?? record?.header?.sessionId
    if (!id) return
    const snap = await query.readSession(id)
    for (const event of snap?.events ?? []) ingest(id, event)
  }

  async function scanAll() {
    if (scanning) return scanPromise
    const query = getSessionQuery()
    if (!query || typeof query.listSessions !== 'function') {
      return { ok: false, reason: 'sessionQuery-unavailable' }
    }
    scanning = true
    scanPromise = (async () => {
      const started = Date.now()
      try {
        const records = await query.listSessions()
        const picked = (Array.isArray(records) ? records : []).slice(0, config.maxSessions)
        let index = 0
        const worker = async () => {
          while (index < picked.length) {
            if (Date.now() - started > SCAN_BUDGET_MS) return
            const record = picked[index++]
            try {
              await scanOne(query, record)
              scannedSessions += 1
            } catch (error) {
              failedSessions += 1
              logger?.warn?.('dsh-balance-meter: read session failed', error)
            }
          }
        }
        // 并行度 4：日志读是 IO 型，再高收益有限。
        await Promise.all([worker(), worker(), worker(), worker()])
        scannedAt = Date.now()
        return { ok: true, scanned: scannedSessions, failed: failedSessions, truncated: index < picked.length }
      } catch (error) {
        logger?.warn?.('dsh-balance-meter: scan failed', error)
        return { ok: false, reason: 'scan-failed', message: String(error?.message ?? error) }
      } finally {
        scanning = false
      }
    })()
    return scanPromise
  }

  /** 首次请求前保证扫过一次；之后由增量事件维护。 */
  async function ensureScanned() {
    if (scannedAt !== 0) return
    await scanAll()
  }

  async function balanceOf() {
    const now = Date.now()
    if (lastBalance && now - lastBalanceAt < 20_000) return lastBalance
    const result = await resolveBalance()
    lastBalance = result
    lastBalanceAt = now
    return result
  }

  async function resolveBalance() {
    const account = getAccount()
    if (account) {
      try {
        const meta = {
          version: '0.2.3',
          locale: 'zh',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        }
        const outcome = await account.getBalance(meta)
        if (outcome && outcome.status === 'ready') {
          const wallets = [
            ...(outcome.value ?? []).map((w) => ({ currency: w.currency, balance: w.balance, kind: 'recharge' })),
            ...(outcome.bonusWallets ?? []).map((w) => ({ currency: w.currency, balance: w.balance, kind: 'bonus' })),
          ]
          return { status: 'ready', source: 'account', wallets }
        }
        if (outcome && outcome.status === 'failed') {
          return { status: 'failed', source: 'account' }
        }
        return { status: 'signed-out', source: 'account' }
      } catch (error) {
        logger?.warn?.('dsh-balance-meter: account balance failed', error)
      }
    }
    if (config.apiKey) {
      try {
        const response = await fetch(`${config.apiBase}/user/balance`, {
          headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
        })
        if (!response.ok) return { status: 'failed', source: 'api-key', httpStatus: response.status }
        const body = await response.json()
        const wallets = Array.isArray(body?.balance_infos)
          ? body.balance_infos.map((info) => ({
              currency: info.currency === 'USD' ? 'USD' : 'CNY',
              balance: String(info.total_balance ?? '0'),
              kind: 'api',
            }))
          : []
        return { status: 'ready', source: 'api-key', wallets, available: body?.is_available !== false }
      } catch (error) {
        return { status: 'failed', source: 'api-key', message: String(error?.message ?? error) }
      }
    }
    return { status: 'signed-out', source: 'none' }
  }

  /**
   * 按每个模型自己的单价（含峰谷）算钱，并把没有价格的 token 单独计数。
   * @param {any} bucket
   */
  function moneyOf(bucket, live) {
    let cost = 0
    let unpricedTokens = 0
    let modelCount = 0
    let pricedModels = 0
    for (const [key, model] of Object.entries(bucket?.byModel ?? {})) {
      modelCount += 1
      const price = priceFor(key, config, live)
      if (!price) {
        unpricedTokens += model.input + model.cacheRead + model.output
        continue
      }
      pricedModels += 1
      cost += costOfSplit(model.split, price)
    }
    return {
      cost: round6(cost),
      unpricedTokens,
      costComplete: unpricedTokens === 0,
      modelCount,
      pricedModels,
    }
  }

  function describe(bucket, live) {
    return { ...flat(bucket), ...moneyOf(bucket, live) }
  }

  function describeStep(step, live) {
    const price = priceFor(step.model, config, live)
    const { split, ...rest } = step
    return {
      ...rest,
      cost: price ? round6(costOfSplit(split, price)) : null,
      priced: Boolean(price),
    }
  }

  async function summary({ sessionId } = {}) {
    await ensureScanned()
    if (sessionId && !sessions.has(String(sessionId))) {
      // 当前会话可能是启动之后才新建的：首次请求时补读一次。
      try {
        const query = getSessionQuery()
        if (query?.readSession) {
          const snap = await query.readSession(sessionId)
          for (const event of snap?.events ?? []) ingest(sessionId, event)
        }
      } catch (error) {
        logger?.warn?.('dsh-balance-meter: lazy session read failed', error)
      }
    }

    const liveState = typeof pricingState === 'function' ? pricingState() : undefined
    const livePrices = liveState?.models ?? undefined

    const today = dayKey(Date.now())
    const month = monthKey(today)
    const dayList = [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))

    const monthBucket = mergeBuckets(...dayList.filter(([day]) => monthKey(day) === month).map(([, b]) => b))
    const totalBucket = mergeBuckets(...dayList.map(([, b]) => b))

    const history = dayList
      .slice(-config.historyDays)
      .map(([date, bucket]) => ({ date, ...describe(bucket, livePrices) }))

    const byModel = Object.entries(totalBucket.byModel)
      .map(([key, model]) => ({
        key,
        ...flat(model),
        ...moneyOf({ byModel: { [key]: model } }, livePrices),
      }))
      .sort((a, b) => b.input + b.output - (a.input + a.output))
      .slice(0, config.topModels)

    const session = sessionId ? sessions.get(String(sessionId)) : undefined

    const turnBuckets = sessionId ? turnsBySession.get(String(sessionId)) : undefined
    const turns = turnBuckets
      ? [...turnBuckets.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([turn, bucket]) => ({ turn, ...describe(bucket, livePrices) }))
      : []
    const stepRecords = sessionId ? stepsBySession.get(String(sessionId)) : undefined
    const steps = stepRecords ? [...stepRecords.values()].map((step) => describeStep(step, livePrices)) : []

    return {
      updatedAt: Date.now(),
      scannedAt,
      scanning,
      scannedSessions,
      failedSessions,
      // 计费口径：客户端据此展示「按官方价 + 峰谷」的说明。
      pricing: {
        source: PRICING_SOURCE,
        // live=true 表示这次计费用的是从官方价格页抓到的实时价。
        live: Boolean(liveState?.ok && liveState?.models),
        fetchedAt: liveState?.fetchedAt ?? 0,
        sourceUrl: liveState?.sourceUrl ?? null,
        syncError: liveState?.error ?? null,
        livePrices: liveState?.models ?? null,
        peakMultiplier: PEAK_MULTIPLIER,
        // 当前峰谷状态与下一次切换（客户端据此显示标签与倒计时）。
        peak: peakState(Date.now(), config.holidays),
        unified: Boolean(config.price),
        overrides: Object.keys(config.priceOverrides),
        holidays: config.holidays,
        official: OFFICIAL_PRICING,
      },
      balance: await balanceOf(),
      session: session ? describe(session, livePrices) : null,
      turns,
      steps,
      today: describe(days.get(today) ?? createBucket(), livePrices),
      month: describe(monthBucket, livePrices),
      total: describe(totalBucket, livePrices),
      history,
      byModel,
      // 自检信息：客户端面板直接展示，便于区分「没数据」和「数据没取到」。
      debug: {
        hasSessionQuery: Boolean(getSessionQuery()),
        scannedAt,
        scanning,
        scannedSessions,
        failedSessions,
        turnsCount: turns.length,
        stepsCount: steps.length,
        dayCount: days.size,
        sessionCount: sessions.size,
        ingestedEvents,
        services: typeof services === 'function' ? services() : undefined,
      },
    }
  }

  return { scanAll, ensureScanned, onSessionEvent, summary }
}
