/**
 * 用量账本的 Host 侧驱动：启动时全量扫描一次本地会话日志，之后靠
 * `session/event` 增量喂入，对外只暴露一个 `summary()`。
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
  estimateCost,
  flat,
  monthKey,
  sumFlat,
  usageOfEvent,
} from './aggregate.js'

const SCAN_BUDGET_MS = 25_000
const DEFAULT_PRICE = { cacheHit: 0.2, cacheMiss: 2, output: 3 }

/** 归一化 config，全部字段都有默认值。 */
export function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const price = cfg.price && typeof cfg.price === 'object' ? cfg.price : {}
  const pick = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }
  const pickPositive = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  return {
    price: {
      cacheHit: pick(price.cacheHit, DEFAULT_PRICE.cacheHit),
      cacheMiss: pick(price.cacheMiss, DEFAULT_PRICE.cacheMiss),
      output: pick(price.output, DEFAULT_PRICE.output),
    },
    apiKey: typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '',
    maxSessions: Math.floor(pickPositive(cfg.maxSessions, 800)),
    historyDays: Math.floor(pickPositive(cfg.historyDays, 30)),
    topModels: Math.floor(pickPositive(cfg.topModels, 8)),
    apiBase: typeof cfg.apiBase === 'string' && cfg.apiBase ? cfg.apiBase.replace(/\/+$/, '') : 'https://api.deepseek.com',
  }
}

/**
 * @param {{
 *   getSessionQuery: () => any,
 *   getAccount: () => any,
 *   config: ReturnType<typeof normalizeConfig>,
 *   logger?: { warn: (...a:any[])=>void },
 * }} deps
 */
export function createUsageStore({ getSessionQuery, getAccount, config, logger }) {
  const days = new Map()
  const sessions = new Map()
  const seenSeq = new Map()
  let scannedAt = 0
  let scanning = false
  let scanPromise = null
  let scannedSessions = 0
  let failedSessions = 0
  let lastBalance = null
  let lastBalanceAt = 0

  function dayBucket(day) {
    let bucket = days.get(day)
    if (!bucket) {
      bucket = createBucket()
      days.set(day, bucket)
    }
    return bucket
  }

  function sessionBucket(id) {
    const key = String(id)
    let bucket = sessions.get(key)
    if (!bucket) {
      bucket = createBucket()
      sessions.set(key, bucket)
    }
    return bucket
  }

  function ingest(id, event) {
    const entry = usageOfEvent(event)
    if (!entry) return
    const key = String(id)
    const seen = seenSeq.get(key) ?? -1
    if (typeof entry.seq === 'number' && entry.seq <= seen) return
    if (typeof entry.seq === 'number') seenSeq.set(key, entry.seq)
    addUsage(dayBucket(dayKey(entry.time)), entry)
    addUsage(sessionBucket(key), entry)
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
        // null：未登录 / 凭证已变。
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

  function cost(bucketFlat) {
    return estimateCost(bucketFlat, config.price)
  }

  function describe(bucket) {
    const flatValue = flat(bucket)
    return { ...flatValue, cost: cost(flatValue) }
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

    const today = dayKey(Date.now())
    const month = monthKey(today)
    const dayList = [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))

    const monthBuckets = dayList.filter(([day]) => monthKey(day) === month).map(([, b]) => b)
    const allBuckets = dayList.map(([, b]) => b)
    const modelTotals = Object.create(null)
    for (const [, bucket] of dayList) {
      for (const [key, value] of Object.entries(bucket.byModel)) {
        const target = (modelTotals[key] ??= {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          reasoning: 0,
          calls: 0,
        })
        target.input += value.input
        target.output += value.output
        target.cacheRead += value.cacheRead
        target.cacheWrite += value.cacheWrite
        target.reasoning += value.reasoning
        target.calls += value.calls
      }
    }

    const history = dayList
      .slice(-config.historyDays)
      .map(([date, bucket]) => ({ date, ...describe(bucket) }))

    const byModel = Object.entries(modelTotals)
      .map(([key, value]) => {
        const flatValue = { ...value }
        return { key, ...flatValue, cost: cost(flatValue) }
      })
      .sort((a, b) => b.input + b.output - (a.input + a.output))
      .slice(0, config.topModels)

    const session = sessionId ? sessions.get(String(sessionId)) : undefined

    return {
      updatedAt: Date.now(),
      scannedAt,
      scanning,
      scannedSessions,
      failedSessions,
      price: config.price,
      balance: await balanceOf(),
      session: session ? describe(session) : null,
      today: describe(days.get(today) ?? createBucket()),
      month: describe(sumFlat(...monthBuckets)),
      total: describe(sumFlat(...allBuckets)),
      history,
      byModel,
    }
  }

  return { scanAll, ensureScanned, onSessionEvent, summary }
}
