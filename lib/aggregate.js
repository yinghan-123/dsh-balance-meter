/**
 * 纯聚合逻辑：不接触 DSH 运行时，只把 `assistant/message` 事件里的 usage
 * 折算成「按日 / 按模型 / 按会话」的 token 账本。这样这一层可以脱离宿主
 * 单测（见 test/aggregate.test.mjs），Host 侧只负责喂事件。
 *
 * 每条账本（bucket）形状一致：
 *   { input, output, cacheRead, cacheWrite, reasoning, calls, byModel }
 *   byModel: { "<provider>/<model>": 同形状但无 byModel }
 */

import { addToSplit, createSplit, isPeakHour } from './pricing.js'

/** 建一个空账本。`split` 记录峰/谷两个时段各自的 token，用于按官方峰谷价算钱。 */
export function createBucket() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    calls: 0,
    byModel: Object.create(null),
    split: createSplit(),
  }
}

function addInto(target, usage) {
  const input = num(usage?.inputTokens)
  const output = num(usage?.outputTokens)
  const cacheRead = num(usage?.cacheReadTokens)
  const cacheWrite = num(usage?.cacheWriteTokens)
  const reasoning = num(usage?.reasoningTokens)
  target.input += input
  target.output += output
  target.cacheRead += cacheRead
  target.cacheWrite += cacheWrite
  target.reasoning += reasoning
  target.calls += 1
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * 把一条用量事件累加进账本。
 * @param {ReturnType<typeof createBucket>} bucket
 * @param {{ provider?: string, model?: string, usage?: object, time?: number }} entry
 * @param {readonly string[]} holidays 法定节假日（北京时间 YYYY-MM-DD）
 */
export function addUsage(bucket, entry, holidays = []) {
  if (!entry || !entry.usage) return false
  addInto(bucket, entry.usage)
  const slot = isPeakHour(entry.time, holidays) ? 'peak' : 'off'
  addToSplit(bucket.split, slot, entry.usage)

  const key = modelKey(entry.provider, entry.model)
  const model = (bucket.byModel[key] ??= {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    calls: 0,
    split: createSplit(),
  })
  addInto(model, entry.usage)
  addToSplit(model.split, slot, entry.usage)
  return true
}

/** 模型标识：`provider/model`，缺失时用 unknown 占位，保证可归类。 */
export function modelKey(provider, model) {
  const p = typeof provider === 'string' && provider !== '' ? provider : 'unknown'
  const m = typeof model === 'string' && model !== '' ? model : 'unknown'
  return `${p}/${m}`
}

/**
 * 从一条 DSH 会话事件里取用量。
 * 只有 `assistant/message` 带 usage；其它事件返回 null。
 * @param {{ type?: string, time?: number, data?: any }} event
 */
export function usageOfEvent(event) {
  if (!event || event.type !== 'assistant/message') return null
  const usage = event.data?.usage
  if (!usage) return null
  const source = event.data?.message?.source
  const data = event.data ?? {}
  const messageId = data.message?.id ?? data.message?.messageId
  return {
    provider: source?.provider,
    model: source?.model,
    usage,
    turn: typeof data.turn === 'number' ? data.turn : undefined,
    step: typeof data.step === 'number' ? data.step : undefined,
    messageId: typeof messageId === 'string' ? messageId : undefined,
    time: typeof event.time === 'number' ? event.time : Date.now(),
    seq: event.seq,
  }
}

/** 本地时区的 YYYY-MM-DD。 */
export function dayKey(timeMs, now = timeMs) {
  const d = new Date(typeof timeMs === 'number' ? timeMs : now)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 本月前缀：YYYY-MM。 */
export function monthKey(day) {
  return day.slice(0, 7)
}

/**
 * 本地时区的小时（0-23）。与 dayKey 用同一套本地时间解释，
 * 避免「日归属」与「小时归属」在跨零点时落到不同的日子。
 * @param {number} timeMs
 */
export function hourOf(timeMs) {
  const d = new Date(typeof timeMs === 'number' ? timeMs : Date.now())
  return d.getHours()
}

/**
 * 面板口径的「总 token」：未命中输入 + 缓存命中输入 + 输出。
 * 命中与未命中互斥（见 pricing.js 的 DISJOINT 说明），所以是相加而不是取大。
 */
export function tokensOf(b) {
  return (b?.input ?? 0) + (b?.cacheRead ?? 0) + (b?.output ?? 0)
}

/**
 * 缓存命中率，对应 DeepSeek 官方 `prompt_cache_hit_tokens / (hit + miss)`。
 * 没有输入时返回 null 而不是 0：0% 与「没发生请求」是两件事。
 */
export function hitRateOf(b) {
  const hit = b?.cacheRead ?? 0
  const miss = b?.input ?? 0
  const total = hit + miss
  return total > 0 ? hit / total : null
}

/**
 * 账本扁平化：去掉 byModel（汇总时用）。
 * @param {ReturnType<typeof createBucket>} b
 */
export function flat(b) {
  return {
    input: b.input,
    output: b.output,
    cacheRead: b.cacheRead,
    cacheWrite: b.cacheWrite,
    reasoning: b.reasoning,
    calls: b.calls,
  }
}

/** 两账本相加（返回扁平结果，不合并 byModel 以外的嵌套）。 */
export function sumFlat(...buckets) {
  const out = flat(createBucket())
  for (const b of buckets) {
    if (!b) continue
    out.input += b.input
    out.output += b.output
    out.cacheRead += b.cacheRead
    out.cacheWrite += b.cacheWrite
    out.reasoning += b.reasoning
    out.calls += b.calls
  }
  return out
}

/**
 * 合并多个账本，保留 byModel 与峰谷 split —— 算钱必须走它，不能只加扁平数字。
 * @param {...any} buckets
 */
export function mergeBuckets(...buckets) {
  const out = createBucket()
  for (const bucket of buckets) {
    if (!bucket) continue
    out.input += bucket.input
    out.output += bucket.output
    out.cacheRead += bucket.cacheRead
    out.cacheWrite += bucket.cacheWrite
    out.reasoning += bucket.reasoning
    out.calls += bucket.calls
    for (const slot of ['peak', 'off']) {
      const target = out.split[slot]
      const source = bucket.split?.[slot]
      if (!source) continue
      target.input += source.input
      target.output += source.output
      target.cacheRead += source.cacheRead
      target.cacheWrite += source.cacheWrite
      target.reasoning += source.reasoning
    }
    for (const [key, model] of Object.entries(bucket.byModel ?? {})) {
      const target = (out.byModel[key] ??= {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0, split: createSplit(),
      })
      target.input += model.input
      target.output += model.output
      target.cacheRead += model.cacheRead
      target.cacheWrite += model.cacheWrite
      target.reasoning += model.reasoning
      target.calls += model.calls
      for (const slot of ['peak', 'off']) {
        const part = model.split?.[slot]
        if (!part) continue
        const to = target.split[slot]
        to.input += part.input
        to.output += part.output
        to.cacheRead += part.cacheRead
        to.cacheWrite += part.cacheWrite
        to.reasoning += part.reasoning
      }
    }
  }
  return out
}

/** 账本里 `input` 是未命中输入、`cacheRead` 是命中输入，两者互斥；总量要把它们相加。 */
export function totalTokens(b) {
  return b.input + b.output
}

/**
 * 估算费用（人民币）。价格单位是「元 / 百万 token」，由 config 传入，
 * 默认值取 DeepSeek 官方 2026 年的标准价（缓存命中 0.2、未命中 2、输出 3）。
 * `input` 视为未命中输入；命中量单独按 cacheRead 计。
 * @param {{ input:number, output:number, cacheRead:number, cacheWrite:number }} b
 * @param {{ cacheHit:number, cacheMiss:number, output:number }} price
 */
export function estimateCost(b, price) {
  // TokenUsage 的 input 与 cacheRead 互斥（见 pricing.js 的说明）。
  const c = (b.input * price.cacheMiss + b.cacheRead * price.cacheHit + b.output * price.output) / 1_000_000
  return Math.round(c * 1e6) / 1e6
}

/** CSV 单元格：数字原样，其余统一加引号并把内部引号翻倍（RFC 4180）。 */
function csvCell(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  const text = String(value)
  return `"${text.replace(/"/g, '""')}"`
}

/**
 * 把账本行渲染成 CSV。放在这一层（而不是 route.js）是为了能脱离宿主单测：
 * 导出格式一旦错位，用户在表格软件里看到的数字就是错的，比界面错更难发现。
 *
 * @param {{ label: string, value: (row: any) => unknown }[]} columns
 * @param {any[]} rows
 * @returns {string} 带 BOM 的 CSV 文本（Excel 打开中文不乱码）
 */
export function buildCsv(columns, rows) {
  const header = columns.map((column) => csvCell(column.label)).join(',')
  const body = rows.map((row) => columns.map((column) => csvCell(column.value(row))).join(','))
  return `\ufeff${[header, ...body].join('\r\n')}\r\n`
}
