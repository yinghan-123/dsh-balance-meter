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
 * 这里只内置「空闲价」，高峰统一 ×2；旧模型名按官方脚注并入 flash。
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
 * 解析一个模型的单价。优先用户覆盖，其次官方表；都没有返回 null（不猜）。
 * @param {string} modelKey `provider/model`
 * @param {{ price?: {cacheHit:number,cacheMiss:number,output:number}|null, priceOverrides?: Record<string, any> }} config
 */
export function priceFor(modelKey, config = {}) {
  // 显式统一价：不参与峰谷（用户自己知道自己买的是什么价）。
  if (config.price) return { ...config.price, flat: true }
  const overrides = config.priceOverrides ?? {}
  const override = overrides[modelKey] ?? overrides[canonicalModel(modelKey)]
  if (override) return { ...override, flat: false }
  const official = OFFICIAL_PRICING[canonicalModel(modelKey)]
  return official ? { ...official, flat: false } : null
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
  let total = 0
  for (const slot of ['peak', 'off']) {
    const part = split?.[slot]
    if (!part) continue
    const multiplier = price.flat ? 1 : slot === 'peak' ? PEAK_MULTIPLIER : 1
    // DSH 的 TokenUsage 是 DISJOINT：`inputTokens` 只含未命中缓存的输入，
    // 缓存命中单独放在 `cacheReadTokens`，所以这里不能再相减。
    total += (part.input * price.cacheMiss + part.cacheRead * price.cacheHit + part.output * price.output) * multiplier
  }
  return total / 1_000_000
}
