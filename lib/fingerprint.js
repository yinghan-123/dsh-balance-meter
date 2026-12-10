/**
 * 模型指纹：判断「这个模型到底是什么、该按谁的价格算」。
 *
 * 为什么要它：插件原本只按**模型名**匹配官方价表。但同名模型在不同渠道上
 * 价格可以完全不同——`deepseek/deepseek-flash` 如果走的是第三方中转，
 * 官方价就估不准；反过来，一个不认识的名字走官方直连，则根本查不到价。
 * 光看名字分不出来，得看**行为特征**。
 *
 * 三组指纹信号（全部来自插件已经在算的用量，不需要额外请求）：
 *
 *   ① 渠道指纹：`provider/model` 的 provider 段。官方直连是 `deepseek`，
 *      其它多半是中转/自建网关。**这是最强也最诚实的信号**——它由宿主
 *      报上来，不是我们猜的。
 *   ② 身份指纹：模型名命中官方价表（现行名）还是命中官方脚注里的旧名别名，
 *      还是完全不认识。
 *   ③ 能力指纹：缓存命中率（官方直连在 agent 场景里命中率极高，因为每一步
 *      都要重发整个上下文，前缀天然命中磁盘缓存）与推理 token 占比。
 *
 * 判定结果只用于**提示与建议**，不改变计费口径：价格仍按官方价表走，
 * 不确定时宁可标出来让人补 `priceOverrides`，也不擅自换价。
 *
 * @module dsh-balance-meter/fingerprint
 */

import { MODEL_ALIASES, OFFICIAL_PRICING, canonicalModel } from './pricing.js'

/**
 * 官方直连的 provider 名。
 *
 * 只认这一个：`deepseek`。其它名字（自建网关、中转、OpenRouter 兼容层）
 * 一律算第三方——**宁可标成第三方，也不要把第三方当成官方**。
 */
export const OFFICIAL_PROVIDERS = new Set(['deepseek'])

/** 缓存命中的判定门槛：命中率达到这个比例才算「缓存特征明显」。 */
export const STRONG_CACHE_RATE = 0.5

/**
 * 输入量超过这个数、却一次缓存都没命中，才值得提示「可能被转发」。
 * 小输入没有可命中的前缀，零命中完全正常。
 */
export const SUSPECT_INPUT_FLOOR = 10_000

/**
 * 把 `provider/model` 拆开。
 * @param {string} key
 */
export function splitModelKey(key) {
  const text = typeof key === 'string' ? key : ''
  const slash = text.indexOf('/')
  if (slash < 0) return { provider: 'unknown', model: text || 'unknown' }
  return { provider: text.slice(0, slash), model: text.slice(slash + 1) }
}

/**
 * 一个模型的指纹判定。
 *
 * @param {string} key `provider/model`
 * @param {{input?:number, output?:number, cacheRead?:number, cacheWrite?:number,
 *          reasoning?:number, calls?:number}} stats 该模型的累计用量
 * @returns {{
 *   key: string, provider: string, model: string,
 *   channel: 'official'|'third-party'|'unknown',
 *   identity: 'official-model'|'alias'|'unknown-model',
 *   canonical: string,
 *   priced: boolean,
 *   capabilities: {
 *     cacheRate: number|null, caching: 'strong'|'partial'|'none'|'unknown',
 *     reasoning: 'on'|'off'|'unknown', reasoningShare: number|null,
 *     outputPerCall: number|null,
 *   },
 *   verdict: 'official'|'alias'|'third-party'|'unknown-model'|'suspect-forwarded',
 *   label: string, tone: 'ok'|'warn'|'muted',
 *   evidence: string[],
 * }}
 */
export function fingerprintOf(key, stats = {}) {
  const { provider, model } = splitModelKey(key)
  const input = Number(stats.input) || 0
  const output = Number(stats.output) || 0
  const cacheRead = Number(stats.cacheRead) || 0
  const cacheWrite = Number(stats.cacheWrite) || 0
  const reasoning = Number(stats.reasoning) || 0
  const calls = Number(stats.calls) || 0

  // ── 渠道指纹 ──────────────────────────────────────────────────────────
  let channel = 'unknown'
  if (OFFICIAL_PROVIDERS.has(provider)) channel = 'official'
  else if (provider !== 'unknown') channel = 'third-party'

  // ── 身份指纹 ──────────────────────────────────────────────────────────
  const canonical = canonicalModel(model)
  const isAlias = Boolean(MODEL_ALIASES[model])
  const priced = Object.hasOwn(OFFICIAL_PRICING, canonical)
  const identity = priced ? (isAlias ? 'alias' : 'official-model') : 'unknown-model'

  // ── 能力指纹 ──────────────────────────────────────────────────────────
  const inputTotal = cacheRead + input
  const cacheRate = inputTotal > 0 ? cacheRead / inputTotal : null
  let caching = 'unknown'
  if (cacheRate === null) caching = 'unknown'
  else if (cacheRate === 0) caching = 'none'
  else if (cacheRate >= STRONG_CACHE_RATE) caching = 'strong'
  else caching = 'partial'
  const reasoningShare = output > 0 ? reasoning / output : null
  const reasoningState = reasoning > 0 ? 'on' : output > 0 ? 'off' : 'unknown'
  const outputPerCall = calls > 0 ? output / calls : null

  // ── 综合判定 ──────────────────────────────────────────────────────────
  const evidence = []
  let verdict
  let label
  let tone
  if (channel === 'official' && identity === 'official-model') {
    verdict = 'official'
    label = '官方直连'
    tone = 'ok'
    evidence.push(`渠道 ${provider}：官方直连`)
    evidence.push(`模型名命中现行价表：${canonical}`)
  } else if (channel === 'official' && identity === 'alias') {
    verdict = 'alias'
    label = `官方别名 → ${canonical}`
    tone = 'ok'
    evidence.push(`渠道 ${provider}：官方直连`)
    evidence.push(`模型名是官方旧名，按官方脚注计入 ${canonical}`)
  } else if (channel === 'official' && identity === 'unknown-model') {
    verdict = 'unknown-model'
    label = '官方渠道 · 未知型号'
    tone = 'warn'
    evidence.push(`渠道 ${provider}：官方直连`)
    evidence.push(`模型名 ${model} 不在官方价表里，没有可用的单价`)
  } else if (channel === 'third-party') {
    verdict = 'third-party'
    label = '第三方渠道'
    tone = 'warn'
    evidence.push(`provider 是 ${provider}，不是官方直连：模型名可能相同，但计费未必按官方价`)
  } else {
    verdict = 'unknown-model'
    label = '来源未知'
    tone = 'muted'
    evidence.push(`provider 是 ${provider}，无法判断渠道`)
  }

  // 官方渠道、输入量不小、却一次都没命中缓存：值得提示可能被转发。
  if (channel === 'official' && caching === 'none' && input >= SUSPECT_INPUT_FLOOR) {
    verdict = 'suspect-forwarded'
    label = '疑似转发'
    tone = 'warn'
    evidence.push(
      `官方渠道下 ${formatCount(input)} 输入 token 一次都没命中缓存：官方直连在 agent 场景里几乎必然命中，可能是转发`,
    )
  }

  // 能力特征的说明
  if (cacheRate !== null) {
    evidence.push(
      `缓存命中 ${formatPercent(cacheRate)}（命中 ${formatCount(cacheRead)} / 输入 ${formatCount(inputTotal)}）`,
    )
  }
  if (reasoning > 0) {
    evidence.push(`推理 token ${formatCount(reasoning)}，占输出 ${formatPercent(reasoningShare)}`)
  }
  if (cacheWrite > 0) {
    evidence.push(`缓存写入 ${formatCount(cacheWrite)}`)
  }
  if (outputPerCall !== null) {
    evidence.push(`平均每次输出 ${formatCount(Math.round(outputPerCall))} token`)
  }

  return {
    key,
    provider,
    model,
    channel,
    identity,
    canonical,
    priced,
    capabilities: {
      cacheRate,
      caching,
      reasoning: reasoningState,
      reasoningShare,
      outputPerCall,
    },
    verdict,
    label,
    tone,
    evidence,
  }
}

/** 千分位；小数只留两位。 */
function formatCount(value) {
  const number = Number(value) || 0
  return number.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
}

/** 百分比，一位小数。 */
function formatPercent(value) {
  if (value === null || value === undefined) return '—'
  const number = Number(value)
  if (!Number.isFinite(number)) return '—'
  return `${(number * 100).toFixed(1)}%`
}

/**
 * 给一组模型用量算指纹，按用量从大到小排。
 * @param {Record<string, any>} byModel
 */
export function fingerprintsOf(byModel) {
  return Object.entries(byModel ?? {})
    .map(([key, stats]) => fingerprintOf(key, stats))
    .sort((a, b) => (b.capabilities.cacheRate ?? -1) - (a.capabilities.cacheRate ?? -1))
}
