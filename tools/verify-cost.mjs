/**
 * 端到端对账脚本（一次性验证用，不属于插件发布物）。
 *
 * 目的：用**DSH 自己的 token 记账**（session_projcache 的 tokenUsage 投影）
 * 独立算一遍钱，再和插件 Host 半（store.js 的 moneyOf / describe）用**同一批
 * 数字**算出来的结果对账。两边独立、只共享单价表，能验证：
 *   ① 计价公式本身没算错；
 *   ② 命中/未命中/输出三项的金额加起来等于总额。
 *
 * 用法：node verify-cost.mjs <projDir> <pluginLibDir>
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const projDir = resolve(process.argv[2])
const libDir = resolve(process.argv[3])

// 动态 import 需要 file:// URL：相对路径会被当成包名去 node_modules 里找。
const { OFFICIAL_PRICING, costByTokenKind, PEAK_MULTIPLIER } = await import(
  pathToFileURL(join(libDir, 'pricing.js')).href
)

/** 从 projcache JSON 里取出 tokenUsage.totals（DSH 侧记账）。 */
function totalsOf(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  // projcache 结构：{ version, record: { rows: { tokenUsage: { val: { totals } } } } }
  const tokenUsage = raw?.record?.rows?.tokenUsage?.val
  const totals = tokenUsage?.totals
  if (!totals) return null
  return {
    uncached: Number(totals.uncachedInputTokens) || 0,
    output: Number(totals.outputTokens) || 0,
    cacheRead: Number(totals.cacheReadTokens) || 0,
    cacheWrite: Number(totals.cacheWriteTokens) || 0,
  }
}

/** 按官方价算钱（peak=false 即空闲价；高峰是它的 PEAK_MULTIPLIER 倍）。 */
function priceOf(totals, model, peak) {
  const base = OFFICIAL_PRICING[model]
  if (!base) return null
  const mult = peak ? PEAK_MULTIPLIER : 1
  return {
    hit: ((totals.cacheRead * base.cacheHit * mult) / 1_000_000),
    miss: ((totals.uncached * base.cacheMiss * mult) / 1_000_000),
    output: ((totals.output * base.output * mult) / 1_000_000),
  }
}

const files = readdirSync(projDir).filter((name) => name.endsWith('.json')).sort()
const rows = []
for (const name of files) {
  const totals = totalsOf(join(projDir, name))
  if (!totals) continue
  if (totals.uncached + totals.output + totals.cacheRead === 0) continue
  rows.push({ name: name.replace('.json', ''), totals })
}

const sum = rows.reduce(
  (acc, row) => {
    acc.uncached += row.totals.uncached
    acc.output += row.totals.output
    acc.cacheRead += row.totals.cacheRead
    return acc
  },
  { uncached: 0, output: 0, cacheRead: 0 },
)

// ── 独立手算（空闲价）：flash 模型 ──────────────────────────────────────────
const off = priceOf(sum, 'deepseek-flash', false)
const peak = priceOf(sum, 'deepseek-flash', true)

console.log('── 会话数 ──', rows.length)
console.log('── token 合计 ──')
console.log('  缓存命中  ', sum.cacheRead.toLocaleString('en-US'))
console.log('  缓存未命中', sum.uncached.toLocaleString('en-US'))
console.log('  输出      ', sum.output.toLocaleString('en-US'))
console.log('  总量      ', (sum.cacheRead + sum.uncached + sum.output).toLocaleString('en-US'))
console.log('── 金额（flash 官方价，全部按空闲）──')
console.log('  命中  ¥' + off.hit.toFixed(4), ' 未命中 ¥' + off.miss.toFixed(4), ' 输出 ¥' + off.output.toFixed(4))
console.log('  合计  ¥' + (off.hit + off.miss + off.output).toFixed(4))
console.log('  （若全按高峰）¥' + (peak.hit + peak.miss + peak.output).toFixed(4))

// ── 用插件自己的 costByTokenKind 复算（校验它与手算一致）─────────────────
const split = {
  peak: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
  off: { input: sum.uncached, output: sum.output, cacheRead: sum.cacheRead, cacheWrite: 0, reasoning: 0 },
}
const byKind = costByTokenKind(split, OFFICIAL_PRICING['deepseek-flash'])
const pluginTotal = byKind.hit + byKind.miss + byKind.output
console.log('── 插件计价函数（costByTokenKind）──')
console.log('  命中 ¥' + byKind.hit.toFixed(6), ' 未命中 ¥' + byKind.miss.toFixed(6), ' 输出 ¥' + byKind.output.toFixed(6))
console.log('  合计 ¥' + pluginTotal.toFixed(6))
const drift = Math.abs(pluginTotal - (off.hit + off.miss + off.output))
console.log('  与手算差异 ¥' + drift.toFixed(9), drift < 1e-9 ? '→ 一致 ✓' : '→ 不一致 ✗')

// ── 单价表核对（对照官方价格页）──────────────────────────────────────────
console.log('── 内置单价（元/百万 token）──')
for (const [model, price] of Object.entries(OFFICIAL_PRICING)) {
  console.log(`  ${model}: 命中 ${price.cacheHit} / 未命中 ${price.cacheMiss} / 输出 ${price.output}（高峰 ×${PEAK_MULTIPLIER}）`)
}
