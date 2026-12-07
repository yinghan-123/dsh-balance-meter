import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PEAK_MULTIPLIER,
  canonicalModel,
  costOfSplit,
  createSplit,
  addToSplit,
  isPeakHour,
  nextSwitch,
  peakState,
  priceFor,
} from '../lib/pricing.js'

/** 北京时间 → epoch ms（避免受宿主时区影响）。 */
function bj(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month - 1, day, hour - 8, minute)
}

test('高峰时段：北京时间工作日 9-12、14-18，其余空闲', () => {
  // 2026-12-07 是周一
  assert.equal(isPeakHour(bj(2026, 12, 7, 9, 0)), true)
  assert.equal(isPeakHour(bj(2026, 12, 7, 11, 59)), true)
  assert.equal(isPeakHour(bj(2026, 12, 7, 12, 0)), false) // 午休
  assert.equal(isPeakHour(bj(2026, 12, 7, 14, 0)), true)
  assert.equal(isPeakHour(bj(2026, 12, 7, 18, 0)), false)
  assert.equal(isPeakHour(bj(2026, 12, 7, 3, 0)), false)
  // 2026-12-05 是周六
  assert.equal(isPeakHour(bj(2026, 12, 5, 10, 0)), false)
  // 法定节假日整天算空闲
  assert.equal(isPeakHour(bj(2026, 12, 7, 10, 0), ['2026-12-07']), false)
})

test('模型名归一：旧名并入现行模型，未知模型不猜价', () => {
  assert.equal(canonicalModel('deepseek/deepseek-chat'), 'deepseek-flash')
  assert.equal(canonicalModel('deepseek/deepseek-reasoner'), 'deepseek-flash')
  assert.equal(canonicalModel('deepseek/deepseek-v4-flash'), 'deepseek-flash')
  assert.equal(canonicalModel('deepseek/deepseek-v4-pro'), 'deepseek-v4-pro')
  assert.equal(canonicalModel('moonshot/kimi-k2'), 'kimi-k2')

  const flash = priceFor('deepseek/deepseek-chat', {})
  assert.equal(flash.cacheHit, 0.02)
  assert.equal(flash.cacheMiss, 1)
  assert.equal(flash.output, 4)
  assert.equal(priceFor('moonshot/kimi-k2', {}), null)
})

test('按峰谷拆分计价：高峰是空闲的两倍', () => {
  const split = createSplit()
  // 谷时：1M 未命中输入 + 1M 输出
  addToSplit(split, 'off', { inputTokens: 1_000_000, outputTokens: 1_000_000 })
  // 峰时：0.5M 未命中输入
  addToSplit(split, 'peak', { inputTokens: 500_000 })

  const price = { cacheHit: 0.02, cacheMiss: 1, output: 4 }
  // 谷：1*1 + 1*4 = 5；峰：0.5*1*2 = 1；合计 6
  assert.equal(costOfSplit(split, price), 6)
  assert.equal(PEAK_MULTIPLIER, 2)
})

test('缓存命中按命中价、未命中按未命中价（两字段互斥）', () => {
  const split = createSplit()
  // DSH 的 inputTokens 只含未缓存输入，cacheReadTokens 是另一份命中量。
  addToSplit(split, 'off', { inputTokens: 1_000_000, cacheReadTokens: 400_000, outputTokens: 0 })
  const price = { cacheHit: 0.02, cacheMiss: 1, output: 4 }
  // 1M 未命中 * 1 + 400k 命中 * 0.02 = 1 + 0.008
  assert.equal(costOfSplit(split, price), 1.008)
})

test('显式统一价不分峰谷', () => {
  const split = createSplit()
  addToSplit(split, 'peak', { inputTokens: 1_000_000, outputTokens: 0 })
  addToSplit(split, 'off', { inputTokens: 1_000_000, outputTokens: 0 })
  const price = priceFor('deepseek/deepseek-chat', { price: { cacheHit: 0, cacheMiss: 3, output: 0 } })
  assert.equal(price.flat, true)
  assert.equal(costOfSplit(split, price), 6) // 2M * 3 / 1M，不乘峰谷
})

test('峰谷状态与下次切换时间', () => {
  // 2026-12-07 周一 10:00 北京时间（UTC 02:00）——高峰，下次切到 12:00
  const t1 = Date.UTC(2026, 11, 7, 2, 0)
  const st1 = peakState(t1)
  assert.equal(st1.isPeak, true)
  assert.equal(st1.nextSwitchAt, Date.UTC(2026, 11, 7, 4, 0))
  assert.equal(st1.remainMs, 2 * 3600 * 1000)

  // 周一 12:30 ——午休空闲，下次 14:00 进高峰
  const t2 = Date.UTC(2026, 11, 7, 4, 30)
  const st2 = peakState(t2)
  assert.equal(st2.isPeak, false)
  assert.equal(st2.nextSwitchAt, Date.UTC(2026, 11, 7, 6, 0))

  // 周五 20:00 ——空闲，下一次切换要等到下周一 09:00
  const t3 = Date.UTC(2026, 11, 11, 12, 0)
  const st3 = peakState(t3)
  assert.equal(st3.isPeak, false)
  assert.equal(st3.nextSwitchAt, Date.UTC(2026, 11, 14, 1, 0))
})

test('节假日整天算空闲，切换顺延到工作日', () => {
  // 2026-12-07 周一 10:00，若当天是法定节假日 → 空闲，下次切到 12-08 周二 09:00
  const t = Date.UTC(2026, 11, 7, 2, 0)
  const st = peakState(t, ['2026-12-07'])
  assert.equal(st.isPeak, false)
  assert.equal(st.nextSwitchAt, Date.UTC(2026, 11, 8, 1, 0))
  assert.equal(nextSwitch(t, ['2026-12-07']), Date.UTC(2026, 11, 8, 1, 0))
})
