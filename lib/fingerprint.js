/**
 * 模型指纹：判断「这个模型到底是什么、该按谁的价格算」。
 *
 * 为什么要它：插件原本只按**模型名**匹配官方价表。但同名模型在不同渠道上
 * 价格可以完全不同——`deepseek/deepseek-flash` 如果走的是第三方中转，
 * 官方价就估不准；反过来，一个不认识的名字走官方直连，则根本查不到价。
 * 光看名字分不出来，得看**行为特征**与**实测事实**。
 *
 * 判定证据分两层，优先级从高到低：
 *
 *   第一层 · 实测事实（`lib/identity.js` 从宿主问来的）
 *     ① 端点主机：这条路由实际打到哪个主机？官方域名 = 官方直连。
 *     ② 端点目录：端点自己公布的型号清单里有没有它？
 *     ③ 端点元数据：端点解析出的真名、上下文窗口、推理档位。
 *     这一层是**事实**，不是推断；拿不到时如实标「未实测」。
 *
 *   第二层 · 行为特征（插件已经在算的用量，不需要额外请求）
 *     ④ 缓存命中率：官方直连在 agent 场景里命中率极高（每一步都要重发整个
 *        上下文，前缀天然命中磁盘缓存）。
 *     ⑤ 推理 token 占比、每请求输出量。
 *     这一层是**推断**，所以只在实测事实缺失时用来兜底。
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
 * `deepseek-account` 是 DSH 里 DeepSeek 官方账户服务注册的 provider id（宿主报上来
 * 的就是这个）；`deepseek` 是兼容写法。其它名字（自建网关、中转、OpenRouter 兼容层）
 * 一律算第三方——**宁可标成第三方，也不要把第三方当成官方**。
 *
 * 注意：这一组**只是没有实测事实时的兜底**。有实测事实时以端点主机为准，
 * 因为名字可以被任何人配置。
 */
export const OFFICIAL_PROVIDERS = new Set(['deepseek-account', 'deepseek'])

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
 * @param {object} [facts] 实测事实（见 lib/identity.js 的 factsFor）：
 *   `{ registered, routeName, endpointHost, endpointKind, endpointSource,
 *      catalogHit, catalogKnown, catalogSize, resolved }`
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
export function fingerprintOf(key, stats = {}, facts = {}) {
  const { provider, model } = splitModelKey(key)
  const input = Number(stats.input) || 0
  const output = Number(stats.output) || 0
  const cacheRead = Number(stats.cacheRead) || 0
  const cacheWrite = Number(stats.cacheWrite) || 0
  const reasoning = Number(stats.reasoning) || 0
  const calls = Number(stats.calls) || 0

  // ── 身份指纹（模型名本身）──────────────────────────────────────────────
  const canonical = canonicalModel(model)
  const isAlias = Boolean(MODEL_ALIASES[model])
  const priced = Object.hasOwn(OFFICIAL_PRICING, canonical)
  const identity = priced ? (isAlias ? 'alias' : 'official-model') : 'unknown-model'

  // ── 能力指纹（行为特征）────────────────────────────────────────────────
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

  // ── 实测事实：端点主机 ────────────────────────────────────────────────
  /**
   * 端点类型优先看实测主机：官方域名就是官方直连，与 provider 叫什么无关。
   * 没有实测主机时退回 provider 名这一组（属于推断，证据里会注明）。
   */
  const endpointKind = facts?.endpointKind
  const endpointHost = facts?.endpointHost ?? null
  const endpointKnown = endpointKind === 'official' || endpointKind === 'third-party'
  const channel = endpointKnown ? endpointKind : provider === 'unknown' ? 'unknown' : OFFICIAL_PROVIDERS.has(provider) ? 'official' : 'third-party'

  // ── 综合判定 ──────────────────────────────────────────────────────────
  const evidence = []
  let verdict
  let label
  let tone
  /**
   * 真伪维度：模型**自称**什么，与它**实际**来自哪里，是不是一致。
   * 这一层比渠道更贴近用户的问题「这真是 DeepSeek 的模型吗」：
   *   第三方完全可以把一个自研模型挂在 `deepseek/deepseek-flash` 这个名字下，
   *   光看名字完全看不出来——但端点主机与端点目录会露馅。
   */
  let authenticity

  // 实测事实的证据先写：它们决定结论，顺序也反映权重。
  if (endpointKnown) {
    evidence.push(
      `端点实测：${endpointHost}（${facts?.endpointSource ?? '宿主配置'}）→ ${channel === 'official' ? '官方域名' : '非官方域名'}`,
    )
  } else if (facts && Object.keys(facts).length > 0) {
    evidence.push('端点主机未实测（无端点信息），渠道判定来自 provider 名与用量特征')
  } else {
    evidence.push('未实测端点（宿主未提供目录/元数据接口），渠道判定来自 provider 名与用量特征')
  }
  if (facts?.registered === false) {
    evidence.push('该 provider 在本机未注册（可能是历史会话里的旧路由）')
  }
  if (facts?.catalogKnown) {
    evidence.push(
      facts.catalogHit
        ? `端点目录实测：命中（该端点公布 ${facts.catalogSize ?? '?'} 个型号）`
        : `端点目录实测：未命中（该端点公布 ${facts.catalogSize ?? '?'} 个型号，没有这个 id）`,
    )
  } else if (facts?.catalogError) {
    evidence.push(`端点目录未实测：${facts.catalogError}`)
  }
  const resolved = facts?.resolved
  if (resolved) {
    const bits = []
    if (typeof resolved.name === 'string' && resolved.name && resolved.name !== model) {
      bits.push(`端点给的正式名 ${resolved.name}`)
    }
    if (typeof resolved.context?.contextWindow === 'number') {
      bits.push(`上下文窗口 ${resolved.context.contextWindow.toLocaleString('zh-CN')}`)
    }
    if (Array.isArray(resolved.reasoning?.efforts) && resolved.reasoning.efforts.length > 0) {
      bits.push(`推理档位 ${resolved.reasoning.efforts.map((effort) => effort.id).join('/')}`)
    }
    if (bits.length > 0) evidence.push(`端点元数据：${bits.join(' · ')}`)
  } else if (facts?.resolvedError) {
    evidence.push(`端点元数据未实测：${facts.resolvedError}`)
  }

  if (channel === 'official') {
    if (identity !== 'unknown-model') {
      authenticity = 'genuine'
      evidence.push(`模型名命中${isAlias ? '官方旧名（按官方脚注计入' : '现行价表'}：${canonical}）`)
      if (facts?.catalogHit === false) {
        // 官方域名 + 官方型号名，但端点自己的目录里没有：多半是老名/被下线的 id。
        evidence.push('官方域名上的官方型号名，但端点目录里没有这个 id：可能是旧名或已下线的型号')
      }
    } else {
      authenticity = 'official-new'
      evidence.push(`模型名 ${model} 不在官方价表里，可能是尚未收录的新型号`)
    }
  } else if (channel === 'third-party') {
    if (identity !== 'unknown-model') {
      authenticity = 'claimed'
      evidence.push(`端点不是官方域名，却自称 ${canonical}：名字是真的，来源不可信——计费未必按官方价`)
    } else {
      authenticity = 'foreign'
      evidence.push('端点不是官方域名，且型号名不在官方价表里：第三方模型')
    }
  } else {
    authenticity = 'unknown'
    evidence.push(`provider 是 ${provider}，无法判断来源`)
  }

  if (authenticity === 'genuine') {
    verdict = 'official'
    // 别名也是真的（官方旧名按脚注计入），但要在标签里说出来——
    // 用户看到「deepseek-chat」时应该知道它其实是 flash。
    label = isAlias ? `官方别名 → ${canonical}` : '官方直连'
    tone = 'ok'
  } else if (authenticity === 'claimed') {
    verdict = 'claimed'
    label = '冒名 · 第三方自称'
    tone = 'warn'
  } else if (authenticity === 'official-new') {
    verdict = 'unknown-model'
    label = '官方新型号'
    tone = 'warn'
  } else if (authenticity === 'foreign') {
    verdict = 'third-party'
    label = '第三方模型'
    tone = 'warn'
  } else {
    verdict = 'unknown-model'
    label = '来源未知'
    tone = 'muted'
  }

  // 官方渠道、输入量不小、却一次都没命中缓存：值得提示可能被转发。
  if (channel === 'official' && caching === 'none' && input >= SUSPECT_INPUT_FLOOR) {
    verdict = 'suspect-forwarded'
    label = '疑似转发'
    tone = 'warn'
    authenticity = 'suspect'
    evidence.push(
      `官方渠道下 ${formatCount(input)} 输入 token 一次都没命中缓存：官方直连在 agent 场景里几乎必然命中，可能是转发`,
    )
  }

  // 第三方渠道但缓存命中率高：说明它背后确实接的是有缓存的服务，
  // 但仍不能证明「真是那个模型」，所以只作为补充证据，不改判定。
  if (channel === 'third-party' && caching === 'strong') {
    evidence.push('缓存命中很高：背后接的有缓存服务，但仍无法据此确认是官方模型')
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
    authenticity,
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
    // 实测事实原样带给界面：面板要能显示「这条结论有没有实测支撑」。
    measured: {
      endpointKnown,
      endpointHost,
      endpointKind: endpointKind ?? null,
      endpointSource: facts?.endpointSource ?? null,
      catalogKnown: Boolean(facts?.catalogKnown),
      catalogHit: facts?.catalogHit ?? null,
      registered: facts?.registered ?? null,
      routeName: facts?.routeName ?? null,
    },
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
 * @param {Record<string, object>} [factsByKey] 实测事实（键为 `provider/model`）
 */
export function fingerprintsOf(byModel, factsByKey = {}) {
  return Object.entries(byModel ?? {})
    .map(([key, stats]) => fingerprintOf(key, stats, factsByKey[key]))
    .sort((a, b) => (b.capabilities.cacheRate ?? -1) - (a.capabilities.cacheRate ?? -1))
}
