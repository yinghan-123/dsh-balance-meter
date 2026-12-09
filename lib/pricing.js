/**
 * 官方价格与峰谷计价。
 *
 * 数据来源：DeepSeek API 文档「模型 & 价格」
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 * （2026-12 抓取；单位：元 / 百万 tokens）
 *
 * | 模型              | 缓存命中（空闲/高峰） | 缓存未命中（空闲/高峰） | 输出（空闲/高峰） |
 * | deepseek-flash     | 0.02 / 0.04  | 1 / 2      | 4 / 8        |
 * | deepseek-v4-pro    | 0.15 / 0.30  | 4.5 / 9.0  | 13.5 / 27.0  |
 *
 * 规则：空闲时段价格是高峰的一半。高峰时段为北京时间周一至周五
 * （不含中国法定节假日）9:00-12:00、14:00-18:00；其余时段（含午休、夜间、
 * 周末、法定节假日全天）都是空闲时段。
 *
 * 内置价只是**兜底**：运行时优先抓官方价格页解析出的实时价（见 price-sync.js），
 * 抓取失败或页面结构变了才用内置表。旧模型名按官方脚注并入 flash。
 *
 * @module dsh-balance-meter/pricing
 */

/** 空闲时段价格（元 / 百万 tokens）。 */
export const OFFICIAL_PRICING = {
  'deepseek-flash': { cacheHit: 0.02, cacheMiss: 1, output: 4 },
  'deepseek-v4-pro': { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 },
}

/** 高峰倍率：官方口径「空闲时段价格为高峰时段价格的一半」。 */
export const PEAK_MULTIPLIER = 2

/** 现行模型名（其它名字按别名归一；未知模型不猜价）。 */
export const CANONICAL_MODELS = Object.keys(OFFICIAL_PRICING)

/** 旧模型名 → 现行模型名。依据官方脚注：旧名仍可调用，按对应模型计费。 */
export const MODEL_ALIASES = {
  'deepseek-chat': 'deepseek-flash',
  'deepseek-reasoner': 'deepseek-flash',
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
  'deepseek-v4-pro-0813': 'deepseek-v4-pro',
}

/** 价格数据版本，界面上标注用。 */
export const PRICING_SOURCE = 'DeepSeek 官方价（2026-12）'

/**
 * `provider/model` → 归一的模型名。
 * @param {string} modelKey
 */
export function canonicalModel(modelKey) {
  const slash = modelKey.indexOf('/')
  const model = slash >= 0 ? modelKey.slice(slash + 1) : modelKey
  return MODEL_ALIASES[model] ?? model
}

/**
 * 北京时间是否处于高峰时段。
 * @param {number} timeMs 事件时间（epoch ms）
 * @param {readonly string[]} holidays 法定节假日（北京时间 YYYY-MM-DD），官方规则里这些整天算空闲
 */
export function isPeakHour(timeMs, holidays = []) {
  const time = typeof timeMs === 'number' && Number.isFinite(timeMs) ? timeMs : Date.now()
  // 固定按 UTC+8 解释，避免宿主时区影响判定。
  const bj = new Date(time + 8 * 3600 * 1000)
  const day = `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`
  if (holidays.includes(day)) return false
  const weekday = bj.getUTCDay()
  if (weekday === 0 || weekday === 6) return false
  const hour = bj.getUTCHours()
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)
}

/**
 * 当前峰谷状态与下一次切换时间。
 * @param {number} now epoch ms
 * @param {readonly string[]} holidays 北京时间法定节假日
 * @returns {{ isPeak: boolean, nextSwitchAt: number | null, remainMs: number | null }}
 */
export function peakState(now, holidays = []) {
  const current = isPeakHour(now, holidays)
  const next = nextSwitch(now, holidays)
  return {
    isPeak: current,
    nextSwitchAt: next,
    remainMs: next === null ? null : Math.max(0, next - now),
  }
}

/** 北京时间某天的 00:00 对应的 UTC 毫秒。 */
function bjDayStartUtc(now, offsetDays) {
  const bj = new Date(now + 8 * 3600 * 1000)
  return Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() + offsetDays, 0, 0, 0)
}

/**
 * 未来第一个「峰↔谷」边界。按每天 9:00 / 12:00 / 14:00 / 18:00 四个边界检查，
 * 用边界 +1s 的状态与当前比较，天然跳过周末与节假日（那几天边界不改变状态）。
 */
export function nextSwitch(now, holidays = []) {
  const current = isPeakHour(now, holidays)
  for (let offset = 0; offset <= 20; offset += 1) {
    const dayStart = bjDayStartUtc(now, offset)
    for (const hour of [9, 12, 14, 18]) {
      const at = dayStart + (hour - 8) * 3600 * 1000
      if (at <= now) continue
      if (isPeakHour(at + 1000, holidays) !== current) return at
    }
  }
  return null
}

/**
 * 解析一个模型的单价。优先用户覆盖，其次官方表；都没有返回 null（不猜）。
 * @param {string} modelKey `provider/model`
 * @param {{ price?: {cacheHit:number,cacheMiss:number,output:number}|null, priceOverrides?: Record<string, any> }} config
 */
export function priceFor(modelKey, config = {}, live = undefined) {
  // 显式统一价：不参与峰谷（用户自己知道自己买的是什么价）。
  if (config.price) return { ...config.price, flat: true }
  const overrides = config.priceOverrides ?? {}
  const override = overrides[modelKey] ?? overrides[canonicalModel(modelKey)]
  if (override) return { ...override, flat: false }

  const canonical = canonicalModel(modelKey)
  // 优先用从官方价格页抓到的实时价（含峰谷两套）。
  const fromLive = live?.[canonical]
  if (fromLive && fromLive.off) return { ...fromLive.off, peak: fromLive.peak, flat: false, source: 'live' }

  const official = OFFICIAL_PRICING[canonical]
  return official ? { ...official, flat: false, source: 'builtin' } : null
}

/**
 * 高峰单价：显式统一价不分峰谷；页面给了高峰价就用页面的，否则按官方「空闲=高峰一半」×2。
 * @param {{cacheHit:number,cacheMiss:number,output:number,flat?:boolean,peak?:{cacheHit:number,cacheMiss:number,output:number}}} price
 */
export function peakPriceOf(price) {
  if (price.flat) return { cacheHit: price.cacheHit, cacheMiss: price.cacheMiss, output: price.output }
  if (price.peak) return price.peak
  return {
    cacheHit: price.cacheHit * PEAK_MULTIPLIER,
    cacheMiss: price.cacheMiss * PEAK_MULTIPLIER,
    output: price.output * PEAK_MULTIPLIER,
  }
}

/** 峰谷两个槽位的空计量。 */
export function createSplit() {
  return {
    peak: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    off: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
  }
}

/** 把一个槽位累加进 split。 */
export function addToSplit(split, slot, usage) {
  const target = split[slot]
  const n = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
  target.input += n(usage?.inputTokens)
  target.output += n(usage?.outputTokens)
  target.cacheRead += n(usage?.cacheReadTokens)
  target.cacheWrite += n(usage?.cacheWriteTokens)
  target.reasoning += n(usage?.reasoningTokens)
}

/**
 * 按 split 与单价算钱。峰谷分别计价，`flat` 单价不分峰谷。
 * @param {ReturnType<typeof createSplit>} split
 * @param {{cacheHit:number,cacheMiss:number,output:number,flat?:boolean}} price
 * @returns {number} 元
 */
export function costOfSplit(split, price) {
  const parts = costOfSplitParts(split, price)
  return parts.peak + parts.off
}

/**
 * 把费用按 token 种类拆开：缓存命中 / 缓存未命中 / 输出。
 *
 * 为什么要拆：命中价只有未命中的 1/50，而 agent 会话里命中量常常占输入的
 * 99% 以上。只给一个总额时，用户拿「总输入 × 未命中单价」一算能差出 50 倍，
 * 看起来就像算错了。拆开之后三项相加恒等于总额，可以逐项核对。
 *
 * @param {ReturnType<typeof createSplit>} split
 * @param {{cacheHit:number,cacheMiss:number,output:number,flat?:boolean}} price
 * @returns {{ hit: number, miss: number, output: number }} 元
 */
export function costByTokenKind(split, price) {
  const offUnit = { cacheHit: price.cacheHit, cacheMiss: price.cacheMiss, output: price.output }
  const peakUnit = peakPriceOf(price)
  let hit = 0
  let miss = 0
  let output = 0
  for (const slot of ['peak', 'off']) {
    const part = split?.[slot]
    if (!part) continue
    const unit = slot === 'peak' ? peakUnit : offUnit
    hit += (part.cacheRead * unit.cacheHit) / 1_000_000
    miss += (part.input * unit.cacheMiss) / 1_000_000
    output += (part.output * unit.output) / 1_000_000
  }
  return { hit, miss, output }
}

/**
 * 把一次计费拆成「高峰那部分」和「空闲那部分」。
 *
 * 面板要分别展示两个时段的金额与占比：只留总额看不出「钱花在贵时段还是
 * 便宜时段」，而同样的 token 量高峰是空闲的两倍价，这个比例才是省钱的抓手。
 * 与 costOfSplit 共用同一套单价解析（`peakPriceOf`），避免两份口径漂移。
 *
 * @param {ReturnType<typeof createSplit>} split
 * @param {{cacheHit:number,cacheMiss:number,output:number,flat?:boolean}} price
 * @returns {{ peak: number, off: number }} 元
 */
export function costOfSplitParts(split, price) {
  const offUnit = { cacheHit: price.cacheHit, cacheMiss: price.cacheMiss, output: price.output }
  const peakUnit = peakPriceOf(price)
  const amountOf = (part, unit) => {
    if (!part) return 0
    // DSH 的 TokenUsage 是 DISJOINT：`inputTokens` 只含未命中缓存的输入，
    // 缓存命中单独放在 `cacheReadTokens`，所以这里不能再相减。
    return (part.input * unit.cacheMiss + part.cacheRead * unit.cacheHit + part.output * unit.output) / 1_000_000
  }
  return { peak: amountOf(split?.peak, peakUnit), off: amountOf(split?.off, offUnit) }
}

/**
 * 解析 DeepSeek 官方价格页（HTML）。
 *
 * 页面结构（2026-12）：
 *   <td rowspan="2">百万tokens输入<br>（缓存命中）</td><td>空闲时段</td><td>0.02元</td><td>0.15元</td>
 *   <tr><td>高峰时段</td><td>0.04元</td><td>0.30元</td></tr>
 *   … 未命中、输出同理 …
 * 列顺序由表头里 deepseek-flash 与 deepseek-v4-pro 的先后决定。
 *
 * @param {string} html
 * @returns {Record<string, { off: object, peak: object }> | null}
 */
export function parseOfficialPricing(html) {
  if (typeof html !== 'string') return null
  if (!html.includes('缓存命中') || !html.includes('deepseek-flash') || !html.includes('deepseek-v4-pro')) {
    return null
  }
  const rows = html.split(/<tr[^>]*>/i)
  const off = {}
  const peak = {}
  let category = null
  for (const row of rows) {
    const text = row.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
    if (!text) continue
    // 注意「缓存未命中」也包含「缓存命中」子串，必须先判断未命中。
    if (/缓存未命中/.test(text)) category = 'cacheMiss'
    else if (/缓存命中/.test(text)) category = 'cacheHit'
    else if (/tokens输出/.test(text)) category = 'output'
    if (!category) continue
    const amounts = [...text.matchAll(/(\d+(?:\.\d+)?)\s*元/g)].map((match) => Number(match[1]))
    if (amounts.length < 2) continue
    if (/空闲/.test(text) && !off[category]) off[category] = amounts
    else if (/高峰/.test(text) && !peak[category]) peak[category] = amounts
  }
  if (!off.cacheHit || !off.cacheMiss || !off.output) return null
  if (!peak.cacheHit || !peak.cacheMiss || !peak.output) return null

  const flashAt = html.indexOf('deepseek-flash')
  const proAt = html.indexOf('deepseek-v4-pro')
  if (flashAt < 0 || proAt < 0) return null
  const order = flashAt < proAt ? ['deepseek-flash', 'deepseek-v4-pro'] : ['deepseek-v4-pro', 'deepseek-flash']

  const models = {}
  for (const [index, model] of order.entries()) {
    const pick = (list) => list[index]
    const entry = {
      off: { cacheHit: pick(off.cacheHit), cacheMiss: pick(off.cacheMiss), output: pick(off.output) },
      peak: { cacheHit: pick(peak.cacheHit), cacheMiss: pick(peak.cacheMiss), output: pick(peak.output) },
    }
    // 自校验：高峰价不应低于空闲价，否则说明解析错位。
    if (
      !(entry.peak.cacheHit >= entry.off.cacheHit) ||
      !(entry.peak.cacheMiss >= entry.off.cacheMiss) ||
      !(entry.peak.output >= entry.off.output)
    ) {
      return null
    }
    models[model] = entry
  }
  return models
}
