/**
 * 余额样本的净消耗（纯函数，便于单测）。
 *
 * 口径是**净消耗**：只累加余额的下降量，上升（充值）不算消耗。
 * 由此带来的两个已知局限，必须在界面上说清楚：
 *   ① 期间充值会抵消一部分消耗 → 净消耗偏低；
 *   ② 余额下降包含**其他客户端/网页版**的消耗，不只本机会话。
 * 它仍然有价值：它是官方口径的真实扣费，能给按 token 估出来的金额当校准基准。
 *
 * @param {{at: number, total: number}[]} samples 余额样本（按时间升序）
 */
export function spentFromSamples(samples) {
  const list = Array.isArray(samples) ? samples : []
  let spent = 0
  let count = 0
  let recharged = false
  for (let index = 1; index < list.length; index += 1) {
    const previous = list[index - 1]
    const current = list[index]
    const delta = previous.total - current.total
    if (delta > 0) spent += delta
    else if (delta < 0) recharged = true
    count += 1
  }
  return {
    spent: Math.round(spent * 1e6) / 1e6,
    samples: count,
    // 没有相邻两样本就没有差分可言。
    available: count > 0,
    recharged,
  }
}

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

import { writeFileSync } from 'node:fs'
import {
  addUsage,
  buildCsv,
  createBucket,
  dayKey,
  flat,
  hitRateOf,
  hourOf,
  mergeBuckets,
  modelKey,
  monthKey,
  sumFlat,
  tokensOf,
  usageOfEvent,
} from './aggregate.js'
import {
  OFFICIAL_PRICING,
  PEAK_MULTIPLIER,
  PRICING_SOURCE,
  costByTokenKind,
  costOfSplit,
  costOfSplitParts,
  peakState,
  priceFor,
} from './pricing.js'
import { EXPORT_PATH } from './route.js'
import { fingerprintOf, splitModelKey } from './fingerprint.js'
import { avatarLoreOf, avatarOf } from './avatars.js'

/** 一次全量扫描的时间预算：超时就带着已扫到的部分返回，不阻塞界面。 */
const SCAN_BUDGET_MS = 25_000

/** 每个会话最多保留多少条「单条消息」用量，防止超长会话撑大响应。 */
const MAX_STEPS_PER_SESSION = 500

/**
 * 小时桶保留几天。小时粒度比按日大 24 倍，只为「今日分布」服务，
 * 留几天余量够面板在午夜前后跨天时不至于瞬间清空。
 */
const HOUR_DAYS_KEPT = 3

/**
 * 免责声明：金额是按官方单价对**本地会话日志**的估算，不是账户扣费流水。
 * 导出文件里也带着它，免得 CSV 被单独转发后没人知道这是估算值。
 * 浏览器半有一份同样的文案，测试里守着两边一致。
 */
export const DISCLAIMER = '本插件统计的数据仅供参考，以实际为准。'

/** 运行态诊断的写入节流（毫秒）：summary 每 12 秒轮询一次，不必每次都落盘。 */
const DIAGNOSTIC_THROTTLE_MS = 60_000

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
    // 会话排行取前几个：手机上列表再长也没人翻，8 条足够定位「烧钱大户」。
    topSessions: Math.floor(pickPositive(cfg.topSessions, 8)),
    // 用户给模型指定的形象图片：{ "provider/model": "图片URL" }。
    // 插件不内置第三方形象图（版权 + 直链不稳定），要哪张自己配。
    avatarImages:
      cfg.avatarImages && typeof cfg.avatarImages === 'object' && !Array.isArray(cfg.avatarImages)
        ? Object.fromEntries(
            Object.entries(cfg.avatarImages)
              .filter(([, value]) => typeof value === 'string' && value.trim() !== '')
              .map(([modelKey, value]) => [modelKey, value.trim()]),
          )
        : {},
    // 提醒阈值（元）。0 = 关掉该条提醒；默认给一组保守值，装完就有一条兜底线。
    alertBalanceBelow: pick(cfg.alertBalanceBelow, 5),
    alertDailyCostAbove: pick(cfg.alertDailyCostAbove, 5),
    alertMonthlyCostAbove: pick(cfg.alertMonthlyCostAbove, 50),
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
 * 提醒：余额或花费越过用户设的线时给一条。
 *
 * 刻意做成**纯函数 + 每次重算**：不落状态、不记「提醒过了」，所以用户改了阈值
 * 下一次刷新就生效，也不会出现「明明充过钱但提醒还挂着」这种粘性状态。
 *
 * 每条提醒都带 `code`，客户端据此决定图标与颜色，不去解析中文文案。
 *
 * @param {{status?: string, wallets?: {currency: string, balance: string|number}[]}|null} balance
 * @param {{cost?: number}|null} today
 * @param {{cost?: number}|null} month
 * @param {{alertBalanceBelow?: number, alertDailyCostAbove?: number, alertMonthlyCostAbove?: number}} config
 */
export function alertsOf(balance, today, month, config = {}) {
  const out = []
  const threshold = (value) => {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? number : 0
  }
  const money = (value) => (Math.round((Number(value) || 0) * 100) / 100).toFixed(2)

  const balanceBelow = threshold(config.alertBalanceBelow)
  if (balanceBelow > 0 && balance?.status === 'ready') {
    const wallets = Array.isArray(balance.wallets) ? balance.wallets : []
    const wallet = wallets.find((item) => item?.currency === 'CNY') ?? wallets[0]
    const amount = Number(wallet?.balance)
    if (wallet && Number.isFinite(amount) && amount < balanceBelow) {
      const symbol = wallet.currency === 'USD' ? '$' : '¥'
      out.push({
        code: 'balance-low',
        level: 'warn',
        title: '余额偏低',
        detail: `余额 ${symbol}${money(amount)}，低于提醒线 ¥${money(balanceBelow)}`,
      })
    }
  }

  const dailyAbove = threshold(config.alertDailyCostAbove)
  if (dailyAbove > 0 && Number(today?.cost) > dailyAbove) {
    out.push({
      code: 'daily-cost-high',
      level: 'warn',
      title: '今日花费偏高',
      detail: `今日 ≈¥${money(today.cost)}，超过提醒线 ¥${money(dailyAbove)}`,
    })
  }

  const monthlyAbove = threshold(config.alertMonthlyCostAbove)
  if (monthlyAbove > 0 && Number(month?.cost) > monthlyAbove) {
    out.push({
      code: 'month-cost-high',
      level: 'warn',
      title: '本月花费偏高',
      detail: `本月 ≈¥${money(month.cost)}，超过提醒线 ¥${money(monthlyAbove)}`,
    })
  }
  return out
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
export function createUsageStore({
  getSessionQuery,
  getAccount,
  config,
  logger,
  services,
  pricingState,
  version,
  identity,
}) {
  const days = new Map()
  const sessions = new Map()
  const turnsBySession = new Map()
  const stepsBySession = new Map()
  const seenSeq = new Map()
  /** day -> 24 个账本，只服务「今日按小时」这一块展示。 */
  const hoursByDay = new Map()
  /**
   * day -> (modelKey -> 账本)：让图表能按模型分段。
   *
   * 为什么单独存而不是从 days 里推导：日桶只有总量，分不出「这天用了哪些模型」；
   * 而这个维度是图表分段与「按日 × 按模型」堆叠图的数据源，只能在 ingest 时
   * 顺手多记一份（同一份 usage 再加一次，成本只是常数级）。
   */
  const daysByModel = new Map()
  /** day -> hour -> (modelKey -> 账本)：今日按小时的模型分段。 */
  const hoursByModel = new Map()
  /** sessionId -> { title, firstAt, lastAt }：会话排行要用的元信息。 */
  const sessionMeta = new Map()
  /** sessionId -> turn -> { at, lastAt, models }：逐轮明细的时间轴。 */
  const turnMeta = new Map()
  let scannedAt = 0
  let scanning = false
  let scanPromise = null
  let scannedSessions = 0
  let failedSessions = 0
  let lastBalance = null
  let lastBalanceAt = 0
  let ingestedEvents = 0
  let lastDiagnosticAt = 0
  /**
   * 余额时间序列：每次取到余额都记一笔。
   *
   * 为什么记它：DeepSeek 的公开 API **没有扣费流水接口**（只有 `/user/balance`），
   * 而 platform 的内部网关插件拿不到凭据（DSH 只把 token 发给推理端点）。
   * 于是「余额掉了多少」就成了唯一能拿到的**官方真实扣费**——相邻两次余额之差
   * 就是那段时间实际扣的钱。用它给按 token 估出来的金额做校准，估得准不准一目了然。
   */
  const balanceHistory = []
  /** 余额样本最多留多少条：一天一条采样足够，太久的历史没有参考价值。 */
  const BALANCE_HISTORY_MAX = 2000

  function dayBucket(day) {
    let bucket = days.get(day)
    if (!bucket) {
      bucket = createBucket()
      days.set(day, bucket)
    }
    return bucket
  }

  /**
   * 小时桶：同一份 usage 同时进日桶与小时桶，两边的加总必须一致
   * （面板上「今日合计」与「今日 24 小时之和」对不上就是这里漏了）。
   */
  function hourBucket(day, hour) {
    let slots = hoursByDay.get(day)
    if (!slots) {
      slots = Array.from({ length: 24 }, () => createBucket())
      hoursByDay.set(day, slots)
      pruneHours()
    }
    return slots[Math.min(23, Math.max(0, hour))]
  }

  /** 小时桶只保留最近几天：跨天后旧日期没人看，留着只是白占内存。 */
  function pruneHours() {
    if (hoursByDay.size <= HOUR_DAYS_KEPT) return
    const ordered = [...hoursByDay.keys()].sort()
    while (ordered.length > HOUR_DAYS_KEPT) {
      const oldest = ordered.shift()
      hoursByDay.delete(oldest)
    }
  }

  /** day × modelKey 的账本（图表按模型分段用）。 */
  function dayModelBucket(day, modelKey) {
    let byModel = daysByModel.get(day)
    if (!byModel) {
      byModel = new Map()
      daysByModel.set(day, byModel)
    }
    let bucket = byModel.get(modelKey)
    if (!bucket) {
      bucket = createBucket()
      byModel.set(modelKey, bucket)
    }
    return bucket
  }

  /** day × hour × modelKey 的账本。 */
  function hourModelBucket(day, hour, modelKey) {
    let byHour = hoursByModel.get(day)
    if (!byHour) {
      byHour = new Map()
      hoursByModel.set(day, byHour)
    }
    const slot = Math.min(23, Math.max(0, hour))
    let byModel = byHour.get(slot)
    if (!byModel) {
      byModel = new Map()
      byHour.set(slot, byModel)
    }
    let bucket = byModel.get(modelKey)
    if (!bucket) {
      bucket = createBucket()
      byModel.set(modelKey, bucket)
    }
    return bucket
  }

  function touchSession(id, time) {
    let meta = sessionMeta.get(id)
    if (!meta) {
      meta = { title: null, firstAt: time, lastAt: time }
      sessionMeta.set(id, meta)
    }
    if (time < meta.firstAt) meta.firstAt = time
    if (time > meta.lastAt) meta.lastAt = time
  }

  function touchTurn(id, turn, time, provider, model) {
    let byTurn = turnMeta.get(id)
    if (!byTurn) {
      byTurn = new Map()
      turnMeta.set(id, byTurn)
    }
    let meta = byTurn.get(turn)
    if (!meta) {
      meta = { at: time, lastAt: time, models: new Set() }
      byTurn.set(turn, meta)
    }
    if (time < meta.at) meta.at = time
    if (time > meta.lastAt) meta.lastAt = time
    meta.models.add(modelKey(provider, model))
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
    const key = String(id)
    if (!key || key === 'undefined') return
    // 会话标题不是用量事件，但同一份日志里就有：顺手记下来，
    // 会话排行才能显示「哪次对话」而不是一串 sessionId。
    if (event?.type === 'session/title') {
      const title = event.data?.title
      if (typeof title === 'string' && title.trim() !== '') {
        const time = typeof event.time === 'number' ? event.time : Date.now()
        const meta = sessionMeta.get(key) ?? { title: null, firstAt: time, lastAt: time }
        meta.title = title
        sessionMeta.set(key, meta)
      }
      return
    }
    const entry = usageOfEvent(event)
    if (!entry) return
    const seen = seenSeq.get(key) ?? -1
    if (typeof entry.seq === 'number' && entry.seq <= seen) return
    if (typeof entry.seq === 'number') seenSeq.set(key, entry.seq)
    ingestedEvents += 1
    const day = dayKey(entry.time)
    const hour = hourOf(entry.time)
    const model = modelKey(entry.provider, entry.model)
    addUsage(dayBucket(day), entry, config.holidays)
    addUsage(hourBucket(day, hour), entry, config.holidays)
    addUsage(sessionBucket(key), entry, config.holidays)
    // 同一份 usage 再按模型记两份（按日、按小时），供图表切「按模型」分段。
    addUsage(dayModelBucket(day, model), entry, config.holidays)
    addUsage(hourModelBucket(day, hour, model), entry, config.holidays)
    if (typeof entry.turn === 'number') addUsage(turnBucket(key, entry.turn), entry, config.holidays)
    recordStep(key, entry)
    touchSession(key, entry.time)
    if (typeof entry.turn === 'number') {
      touchTurn(key, entry.turn, entry.time, entry.provider, entry.model)
    }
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
    recordBalanceSample(result, now)
    return result
  }

  /**
   * 记一笔余额样本。
   *
   * 记的是**总额**（充值 + 赠送）：DeepSeek 扣费时优先扣赠送余额，分钱包看会让
   * 「钱包之间搬家」看起来像凭空多出一笔消费；总额的变化才接近真实的净消耗。
   */
  function recordBalanceSample(result, at) {
    if (!result || result.status !== 'ready') return
    const wallets = Array.isArray(result.wallets) ? result.wallets : []
    let total = 0
    let known = false
    for (const wallet of wallets) {
      const value = Number(wallet?.balance)
      if (!Number.isFinite(value)) continue
      total += value
      known = true
    }
    if (!known) return
    const previous = balanceHistory[balanceHistory.length - 1]
    // 同一时刻的重复采样不记：差分为 0，只会稀释序列。
    if (previous && previous.at === at) return
    balanceHistory.push({ at, total: Math.round(total * 1e6) / 1e6 })
    while (balanceHistory.length > BALANCE_HISTORY_MAX) balanceHistory.shift()
  }

  /**
   * 用余额差分反推「实际扣费」。
   *
   * 口径是**净消耗**：只累加余额的下降量，上升（充值）不算消耗。
   * 由此带来的两个已知局限，必须在界面上说清楚：
   *   ① 期间充值会抵消一部分消耗 → 净消耗偏低；
   *   ② 余额下降包含**其他客户端/网页版**的消耗，不只本机会话。
   * 它仍然有价值：它是官方口径的真实扣费，能给按 token 的估算当校准基准。
   *
   * @param {number} sinceMs 只统计这个时间点之后的样本
   */
  function actualSpentSince(sinceMs) {
    const samples = balanceHistory.filter((sample) => sample.at >= sinceMs)
    return spentFromSamples(samples)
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
    let peakCost = 0
    let offCost = 0
    let hitCost = 0
    let missCost = 0
    let outputCost = 0
    let unpricedTokens = 0
    let modelCount = 0
    let pricedModels = 0
    /** 没有价格的模型 key：面板要把它们列出来，用户才知道该给谁补价。 */
    const unpricedModels = []
    for (const [key, model] of Object.entries(bucket?.byModel ?? {})) {
      modelCount += 1
      const price = priceFor(key, config, live)
      if (!price) {
        unpricedTokens += model.input + model.cacheRead + model.output
        unpricedModels.push(key)
        continue
      }
      pricedModels += 1
      // 峰谷分开累加：既能给出总额，也能给出「贵时段花了多少」。
      const parts = costOfSplitParts(model.split, price)
      cost += parts.peak + parts.off
      peakCost += parts.peak
      offCost += parts.off
      // 再按 token 种类拆一次：命中/未命中/输出三项相加恒等于总额。
      const byKind = costByTokenKind(model.split, price)
      hitCost += byKind.hit
      missCost += byKind.miss
      outputCost += byKind.output
    }
    return {
      cost: round6(cost),
      peakCost: round6(peakCost),
      offCost: round6(offCost),
      // 费用构成：三项相加就是 cost（测试里守着这个恒等式）。
      hitCost: round6(hitCost),
      missCost: round6(missCost),
      outputCost: round6(outputCost),
      unpricedTokens,
      costComplete: unpricedTokens === 0,
      // 未定价的模型名（按 token 量降序更好用，但排序交给客户端：这里只有 key）。
      unpricedModels,
      modelCount,
      pricedModels,
    }
  }

  function describe(bucket, live) {
    const money = moneyOf(bucket, live)
    const calls = bucket?.calls ?? 0
    return {
      ...flat(bucket),
      ...money,
      // 面板要的「看得懂的细分」：总量、命中率、平均每次请求成本、峰谷两段。
      tokens: tokensOf(bucket),
      hitRate: hitRateOf(bucket),
      avgCostPerCall: calls > 0 && money.costComplete ? round6(money.cost / calls) : null,
      peak: { tokens: tokensOf(bucket?.split?.peak), cost: money.peakCost },
      off: { tokens: tokensOf(bucket?.split?.off), cost: money.offCost },
    }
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

  /**
   * 当前会话可能是启动之后才新建的：首次请求时补读一次。
   * summary 与导出共用（导出当前会话明细时同样可能撞上「新会话还没扫到」）。
   */
  async function ensureSession(sessionId) {
    if (!sessionId || sessions.has(String(sessionId))) return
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

  /**
   * 把运行态诊断写进文件。
   *
   * 为什么需要它：插件跑在宿主进程里，界面上看到的是**哪一版**只能靠肉眼判断；
   * 而「面板没变化」有太多可能（没重启、页面没刷新、Host 没重载、数据没到）。
   * 落一份带版本号和数据链路的诊断，「是不是新版 + 数据通没通」一眼就有答案，
   * 不用猜。写失败静默——诊断不是功能，不能因为它拖垮插件。
   */
  function writeDiagnostic(payload) {
    if (!config.debugFile) return
    try {
      // 同步写：诊断文件很小（几百字节），一分钟最多一次，同步写最省事——
      // 异步写会引入「读文件时正好写了一半」的时序问题，反而更难查。
      writeFileSync(config.debugFile, JSON.stringify(payload, null, 2), 'utf8')
    } catch (error) {
      logger?.warn?.('dsh-balance-meter: diagnostic write failed', error)
    }
  }

  /**
   * 预热身份探测：把每个在用模型的端点目录与元数据抓进缓存。
   *
   * 宿主服务就绪时调一次，让第一次打开面板就能看到「端点实测」而不是「推断」。
   * 抓取失败只记错误、不抛——探测是加分项，不能拖垮插件。
   */
  function warmIdentity() {
    if (!identity?.warm) return
    const known = new Set()
    for (const bucket of days.values()) {
      for (const key of Object.keys(bucket.byModel ?? {})) known.add(key)
    }
    for (const bucket of sessions.values()) {
      for (const key of Object.keys(bucket.byModel ?? {})) known.add(key)
    }
    for (const key of known) {
      const { provider, model } = splitModelKey(key)
      identity.warm(provider, model)
    }
  }

  async function summary({ sessionId } = {}) {
    await ensureScanned()
    await ensureSession(sessionId)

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

    // 模型指纹：判断每个模型走的是哪条渠道、是不是官方型号、按谁的价格算。
    //
    // 指纹需要**实测事实**（端点主机、端点目录、端点元数据），这些要问宿主。
    // 探测带网络往返，而面板每 12 秒轮询一次 summary，不能让它等网络：
    // 这里只取**已经测到**的缓存事实，同时后台预热——下一轮就有实测支撑。
    const modelKeys = Object.keys(totalBucket.byModel)
    const factsByKey = {}
    for (const key of modelKeys) {
      const { provider, model } = splitModelKey(key)
      factsByKey[key] = identity?.cachedFacts?.(provider, model) ?? {}
      identity?.warm?.(provider, model)
    }
    const fingerprints = modelKeys
      .map((key) => {
        const print = fingerprintOf(key, flat(totalBucket.byModel[key]), factsByKey[key])
        // 形象由 Host 侧算好下发：浏览器半是手写 CJS 形态，不能 import Host 模块，
        // 两端各存一份只会漂移——单一来源更稳。
        const avatar = avatarOf(key, print, config.avatarImages)
        return { ...print, avatar: avatar.image, avatarFrame: avatar.frame, avatarBadge: avatar.badge, lore: avatarLoreOf(print) }
      })
      .sort((a, b) => (b.capabilities.cacheRate ?? -1) - (a.capabilities.cacheRate ?? -1))

    const session = sessionId ? sessions.get(String(sessionId)) : undefined

    // 提醒要同时看余额与花费，所以把这三份先算出来（返回体里复用同一份）。
    const todayEntry = describe(days.get(today) ?? createBucket(), livePrices)
    const monthEntry = describe(monthBucket, livePrices)
    const balanceResult = await balanceOf()
    const alerts = alertsOf(balanceResult, todayEntry, monthEntry, config)

    // 实测扣费：用余额差分反推，给按 token 的估算当校准基准。
    const dayStart = new Date(new Date().toDateString()).getTime()
    const actualToday = actualSpentSince(dayStart)
    const actualMonth = actualSpentSince(new Date(`${month}-01T00:00:00`).getTime())

    const turnBuckets = sessionId ? turnsBySession.get(String(sessionId)) : undefined
    const turnMetas = sessionId ? turnMeta.get(String(sessionId)) : undefined
    const turns = turnBuckets
      ? [...turnBuckets.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([turn, bucket]) => {
            const meta = turnMetas?.get(turn)
            return {
              turn,
              // 明细表要按时间轴排序并显示时刻，只有轮号不足以定位。
              at: meta?.at ?? null,
              lastAt: meta?.lastAt ?? null,
              // 一轮内可能混用多个模型（重试/回退），逐个列出而不是只报第一个。
              models: meta ? [...meta.models] : Object.keys(bucket.byModel ?? {}),
              ...describe(bucket, livePrices),
            }
          })
      : []
    const stepRecords = sessionId ? stepsBySession.get(String(sessionId)) : undefined
    const steps = stepRecords ? [...stepRecords.values()].map((step) => describeStep(step, livePrices)) : []

    // 今日按小时：固定铺 24 项，界面不必再补洞。
    const hourSlots = hoursByDay.get(today) ?? []
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      ...describe(hourSlots[hour] ?? createBucket(), livePrices),
    }))

    // 按模型分组：给图表切「按模型」分段用。
    // 形态与 hours/history 对齐，客户端只要按 key 索引就能合并。
    const modelsOf = (byModel) =>
      byModel
        ? [...byModel.entries()]
            .map(([key, bucket]) => ({ key, ...flat(bucket) }))
            .sort((a, b) => b.input + b.output - (a.input + a.output))
        : []
    const byDayModel = dayList.map(([date, bucket]) => ({
      date,
      models: modelsOf(daysByModel.get(date)),
    }))
    const todayHourModels = hoursByModel.get(today) ?? new Map()
    const hoursByModelRows = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      models: modelsOf(todayHourModels.get(hour)),
    }))

    // 运行态诊断：节流落盘一次，含版本号与「按模型分组是否真的下发」。
    // 放在分组算完之后——诊断要读这些变量，提前读会踩 const 的暂时性死区。
    const now = Date.now()
    if (now - lastDiagnosticAt > DIAGNOSTIC_THROTTLE_MS) {
      lastDiagnosticAt = now
      writeDiagnostic({
        kind: 'summary-diagnostics',
        at: now,
        version: version ?? 'unknown',
        scannedSessions,
        failedSessions,
        ingestedEvents,
        // 总量用 tokensOf：账本本身没有 `tokens` 字段（那是 describe() 加的）。
        totalTokens: tokensOf(totalBucket),
        totalCost: round6(moneyOf(totalBucket, livePrices).cost),
        // 这三项直接回答「客户端有没有拿到按模型的数据」。
        hasByDayModel: Array.isArray(byDayModel),
        dayModelRows: byDayModel.length,
        dayModelEntries: byDayModel.reduce((acc, row) => acc + row.models.length, 0),
        hoursWithModels: hoursByModelRows.filter((row) => row.models.length > 0).length,
      })
    }

    // 会话排行：全量会话按 token 降序，再按最后活跃时间切出「今日/本月」。
    const sessionRows = [...sessions.entries()]
      .map(([id, bucket]) => {
        const meta = sessionMeta.get(id)
        return {
          sessionId: id,
          title: meta?.title ?? null,
          firstAt: meta?.firstAt ?? null,
          lastAt: meta?.lastAt ?? null,
          ...describe(bucket, livePrices),
        }
      })
      .sort((a, b) => b.tokens - a.tokens)
    const todayStart = new Date(new Date().toDateString()).getTime()
    const todaySessions = sessionRows
      .filter((row) => typeof row.lastAt === 'number' && row.lastAt >= todayStart)
      .slice(0, config.topSessions)
    const monthSessions = sessionRows
      .filter((row) => typeof row.lastAt === 'number' && dayKey(row.lastAt).startsWith(month))
      .slice(0, config.topSessions)
    const topSessions = sessionRows.slice(0, config.topSessions)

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
      balance: balanceResult,
      alerts,
      // 实测扣费（余额差分反推）与估算并列，供对账。
      actual: {
        today: actualToday,
        month: actualMonth,
        samples: balanceHistory.length,
      },
      session: session ? describe(session, livePrices) : null,
      turns,
      steps,
      today: todayEntry,
      month: monthEntry,
      total: describe(totalBucket, livePrices),
      history,
      byModel,
      // 模型指纹：渠道、身份、能力三组判定的结果与证据。
      fingerprints,
      // 更细的几组：今日小时分布、会话排行、以及导出入口。
      hours,
      // 按模型分组的矩阵：图表切「按模型」分段时读它。
      byDayModel,
      hoursByModel: hoursByModelRows,
      topSessions,
      todaySessions,
      monthSessions,
      export: {
        csvDays: `${EXPORT_PATH}?format=csv&scope=days`,
        csvModels: `${EXPORT_PATH}?format=csv&scope=models`,
        csvSessions: `${EXPORT_PATH}?format=csv&scope=sessions`,
        csvHours: `${EXPORT_PATH}?format=csv&scope=hours`,
        csvTurns: `${EXPORT_PATH}?format=csv&scope=turns`,
        json: `${EXPORT_PATH}?format=json`,
      },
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

  /**
   * 导出快照：与 summary 同一份账本，但**不截断**（topModels / topSessions /
   * historyDays 都是界面为了好看做的裁剪）。导出的意义就是把完整数据带走，
   * 所以这里给全量，行数多少由用户自己的表格软件决定。
   */
  async function exportSnapshot({ sessionId } = {}) {
    await ensureScanned()
    await ensureSession(sessionId)

    const liveState = typeof pricingState === 'function' ? pricingState() : undefined
    const livePrices = liveState?.models ?? undefined
    const today = dayKey(Date.now)
    const dayList = [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    const totalBucket = mergeBuckets(...dayList.map(([, bucket]) => bucket))

    const modelRows = Object.entries(totalBucket.byModel)
      // describe() 靠 byModel 算钱，所以这里要把单模型也包成「一个只有它自己的账本」。
      .map(([key, model]) => ({ key, ...describe({ ...model, byModel: { [key]: model } }, livePrices) }))
      .sort((a, b) => b.tokens - a.tokens)

    const sessionRows = [...sessions.entries()]
      .map(([id, bucket]) => {
        const meta = sessionMeta.get(id)
        return {
          sessionId: id,
          title: meta?.title ?? null,
          firstAt: meta?.firstAt ?? null,
          lastAt: meta?.lastAt ?? null,
          ...describe(bucket, livePrices),
        }
      })
      .sort((a, b) => b.tokens - a.tokens)

    const hourSlots = hoursByDay.get(today) ?? []
    const turnBuckets = sessionId ? turnsBySession.get(String(sessionId)) : undefined
    const turnMetas = sessionId ? turnMeta.get(String(sessionId)) : undefined
    const stepRecords = sessionId ? stepsBySession.get(String(sessionId)) : undefined

    return {
      generatedAt: Date.now(),
      note: DISCLAIMER,
      sessionId: sessionId ? String(sessionId) : null,
      pricing: {
        source: PRICING_SOURCE,
        live: Boolean(liveState?.ok && liveState?.models),
        fetchedAt: liveState?.fetchedAt ?? 0,
        unified: Boolean(config.price),
        holidays: config.holidays,
      },
      totals: describe(totalBucket, livePrices),
      days: dayList.map(([date, bucket]) => ({ date, ...describe(bucket, livePrices) })),
      models: modelRows,
      sessions: sessionRows,
      hours: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        ...describe(hourSlots[hour] ?? createBucket(), livePrices),
      })),
      turns: turnBuckets
        ? [...turnBuckets.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([turn, bucket]) => {
              const meta = turnMetas?.get(turn)
              return { turn, at: meta?.at ?? null, models: meta ? [...meta.models] : [], ...describe(bucket, livePrices) }
            })
        : [],
      steps: stepRecords
        ? [...stepRecords.values()]
            .sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
            .map((step) => describeStep(step, livePrices))
        : [],
    }
  }

  return { scanAll, ensureScanned, onSessionEvent, summary, exportSnapshot, warmIdentity }
}
