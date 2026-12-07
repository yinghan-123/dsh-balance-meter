import test from 'node:test'
import assert from 'node:assert/strict'

import {
  addUsage,
  createBucket,
  dayKey,
  estimateCost,
  monthKey,
  sumFlat,
  usageOfEvent,
} from '../lib/aggregate.js'
import { createUsageStore, normalizeConfig } from '../lib/store.js'

function assistantEvent(seq, time, input, output, extra = {}, meta = {}) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: {
      turn: meta.turn ?? 1,
      step: meta.step ?? 1,
      usage: { inputTokens: input, outputTokens: output, ...extra },
      message: {
        id: meta.id ?? `msg-${seq}`,
        source: { provider: 'deepseek', model: 'deepseek-chat' },
      },
    },
  }
}

test('addUsage 累加 token 并按模型归类', () => {
  const bucket = createBucket()
  addUsage(bucket, { provider: 'deepseek', model: 'deepseek-chat', usage: { inputTokens: 100, outputTokens: 20 } })
  addUsage(bucket, { provider: 'deepseek', model: 'deepseek-chat', usage: { inputTokens: 50, outputTokens: 5 } })
  addUsage(bucket, { provider: 'other', model: 'm1', usage: { inputTokens: 7, outputTokens: 3 } })

  assert.equal(bucket.input, 157)
  assert.equal(bucket.output, 28)
  assert.equal(bucket.calls, 3)
  assert.equal(bucket.byModel['deepseek/deepseek-chat'].input, 150)
  assert.equal(bucket.byModel['other/m1'].output, 3)
})

test('usageOfEvent 只认 assistant/message 且带 usage 的事件', () => {
  assert.equal(usageOfEvent({ type: 'tool/result', data: {} }), null)
  assert.equal(usageOfEvent({ type: 'assistant/message', data: {} }), null)
  const entry = usageOfEvent(assistantEvent(3, 1_000, 10, 2))
  assert.equal(entry.provider, 'deepseek')
  assert.equal(entry.model, 'deepseek-chat')
  assert.equal(entry.seq, 3)
})

test('dayKey / monthKey 用本地日期', () => {
  const noon = new Date(2026, 11, 6, 12, 0, 0).getTime()
  assert.equal(dayKey(noon), '2026-12-06')
  assert.equal(monthKey('2026-12-06'), '2026-12')
})

test('estimateCost 按未命中/命中/输出分别计价（互斥口径）', () => {
  const cost = estimateCost(
    { input: 1_000_000, output: 1_000_000, cacheRead: 400_000, cacheWrite: 0 },
    { cacheHit: 0.2, cacheMiss: 2, output: 3 },
  )
  // input 只含未命中：1M*2 + 400k 命中*0.2 + 1M*3 = 2 + 0.08 + 3 = 5.08
  assert.equal(cost, 5.08)
})

test('store 扫描后能给出今日/全部/会话与模型拆分', async () => {
  const now = Date.now()
  const sessions = {
    s1: [assistantEvent(1, now, 1_000_000, 100_000)],
    s2: [assistantEvent(1, now - 3 * 24 * 3600 * 1000, 500_000, 50_000)],
  }
  const query = {
    async listSessions() {
      return Object.keys(sessions).map((id) => ({ header: { id }, live: false, persisted: true }))
    },
    async readSession(id) {
      return { session: { id }, events: sessions[id] }
    },
  }
  const store = createUsageStore({
    getSessionQuery: () => query,
    getAccount: () => undefined,
    config: normalizeConfig({}),
  })

  const summary = await store.summary({ sessionId: 's1' })
  assert.equal(summary.session.input, 1_000_000)
  assert.equal(summary.session.output, 100_000)
  assert.equal(summary.total.input, 1_500_000)
  assert.equal(summary.today.input, 1_000_000)
  assert.equal(summary.byModel[0].key, 'deepseek/deepseek-chat')
  assert.equal(summary.byModel[0].input, 1_500_000)
  assert.equal(summary.balance.status, 'signed-out')
  assert.equal(summary.history.length, 2)
  // 现在按 DeepSeek 官方价（deepseek-chat 归一为 flash）+ 峰谷计费：
  // 金额随事件时间落在峰/谷而不同，所以只断言「有价且都算到了」。
  assert.equal(summary.total.costComplete, true)
  assert.ok(summary.total.cost > 0)
  assert.equal(summary.pricing.unified, false)
})

test('增量事件按 seq 去重，不会重复计费', async () => {
  const now = Date.now()
  const events = [assistantEvent(1, now, 100, 10)]
  const query = {
    async listSessions() {
      return [{ header: { id: 's1' } }]
    },
    async readSession() {
      return { events }
    },
  }
  const store = createUsageStore({
    getSessionQuery: () => query,
    getAccount: () => undefined,
    config: normalizeConfig({}),
  })
  await store.summary({})
  // 同一条事件再来一次（扫描 + 增量竞态）不应该重复累加
  store.onSessionEvent({ id: 's1' }, events[0])
  // 新的一条应该累加
  store.onSessionEvent({ id: 's1' }, assistantEvent(2, now, 200, 20))
  const summary = await store.summary({})
  assert.equal(summary.total.input, 300)
  assert.equal(summary.total.output, 30)
})

test('store 记录每轮与每条消息的用量', async () => {
  const now = Date.now()
  const events = [
    assistantEvent(1, now, 100, 10, {}, { turn: 1, step: 1, id: 'msg-a' }),
    assistantEvent(2, now, 200, 20, {}, { turn: 1, step: 2, id: 'msg-b' }),
    assistantEvent(3, now, 300, 30, {}, { turn: 2, step: 1, id: 'msg-c' }),
  ]
  const query = {
    async listSessions() {
      return [{ header: { id: 's1' } }]
    },
    async readSession() {
      return { events }
    },
  }
  const store = createUsageStore({
    getSessionQuery: () => query,
    getAccount: () => undefined,
    config: normalizeConfig({}),
  })
  const summary = await store.summary({ sessionId: 's1' })
  assert.equal(summary.turns.length, 2)
  assert.equal(summary.turns[0].turn, 1)
  assert.equal(summary.turns[0].input, 300)
  assert.equal(summary.turns[1].input, 300)
  assert.equal(summary.steps.length, 3)
  assert.equal(summary.steps[0].messageId, 'msg-a')
  assert.equal(summary.steps[0].input, 100)
  assert.ok(summary.steps[0].cost > 0)
  // 不传 session 时不返回逐轮/逐条明细（胶囊用不到）。
  const global = await store.summary({})
  assert.deepEqual(global.turns, [])
  assert.deepEqual(global.steps, [])
})

test('normalizeConfig 默认按官方价，显式价才覆盖', () => {
  const fallback = normalizeConfig({ maxSessions: 0 })
  assert.equal(fallback.price, null)
  assert.equal(fallback.maxSessions, 800)
  assert.equal(fallback.historyDays, 30)
  assert.deepEqual(fallback.holidays, [])

  const custom = normalizeConfig({ price: { output: 5 } })
  assert.equal(custom.price.output, 5)
  assert.equal(custom.price.cacheHit, 0)

  const holidays = normalizeConfig({ holidays: ['2026-10-01', 3] })
  assert.deepEqual(holidays.holidays, ['2026-10-01'])
})

test('sumFlat 汇总多个账本', () => {
  const a = createBucket()
  addUsage(a, { usage: { inputTokens: 10, outputTokens: 1 } })
  const b = createBucket()
  addUsage(b, { usage: { inputTokens: 20, outputTokens: 2 } })
  assert.deepEqual(sumFlat(a, b), {
    input: 30,
    output: 3,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    calls: 2,
  })
})
