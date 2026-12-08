import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const clientPath = fileURLToPath(new URL('../lib/client.js', import.meta.url))

/**
 * 不引入真 React：浏览器半的 apply 只做槽位注册，组件在渲染时才用到 React。
 * 这里用最小 stub 拿到 factory，验证「注册了哪些槽位」。
 */
async function loadClientBundle() {
  const source = await readFile(clientPath, 'utf8')
  let captured
  globalThis.window = {
    __ModuleLoader__: {
      load(record) {
        captured = record
      },
    },
  }
  // 顶层是经典脚本（IIFE）：用 Function 在主上下文执行，保证 factory 闭包
  // 里能拿到 setInterval / fetch 等宿主全局（真实浏览器里同样如此）。
  const run = new Function('window', source)
  run(globalThis.window)
  assert.ok(captured, 'bundle 必须调用 window.__ModuleLoader__.load')
  return captured
}

function fakeRequire() {
  const reactStub = {
    createElement() {},
    useReducer: (init) => [init, () => {}],
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect() {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  }
  return (id) => {
    if (id === 'react') return reactStub
    throw new Error(`unexpected require: ${id}`)
  }
}

test('client bundle 注册为 dsh-balance-meter', async () => {
  const record = await loadClientBundle()
  assert.equal(record.id, 'dsh-balance-meter')
  assert.equal(typeof record.factory, 'function')
})

test('apply 注册每条用量、覆盖原生统计、底部入口与面板', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) })
  const record = await loadClientBundle()
  const exports = record.factory(fakeRequire())
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(exports.inject, ['slots'])

  const registrations = []
  const ctx = {
    slots: {
      inject(name, callback) {
        registrations.push({ hook: name })
        return callback()
      },
      register(spec, component) {
        registrations.push({ spec, component })
        return () => {}
      },
    },
    effect(callback) {
      const dispose = callback()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
  }

  const disposers = []
  const originalEffect = ctx.effect
  ctx.effect = (callback) => {
    const dispose = callback()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  }
  exports.apply(ctx)
  const specs = registrations.filter((item) => item.spec).map((item) => item.spec.name)
  assert.deepEqual(specs, [
    'conversation.chat.assistant-actions',
    'conversation.composer.dock',
    'conversation.composer.dock',
    'conversation.composer.dock',
    'shell.overlay',
  ])
  // composer.dock 三次注册：先覆盖官方 stats/usage 两个 cell，再挂自己的入口。
  const dockIds = registrations
    .filter((item) => item.spec?.name === 'conversation.composer.dock')
    .map((item) => item.spec.id)
  assert.deepEqual(dockIds, ['stats', 'usage', 'balance-meter'])
  for (const id of ['stats', 'usage']) {
    const component = registrations.find((item) => item.spec?.id === id)?.component
    assert.equal(component(), null)
  }
  for (const item of registrations.filter((entry) => entry.spec)) {
    // stats 是刻意复用的官方 cell id，其余是自己的 id。
    assert.match(item.spec.id, /^(stats$|usage$|balance-meter)/)
    assert.equal(typeof item.component, 'function')
  }
  for (const dispose of disposers) dispose()
  ctx.effect = originalEffect
})

function recordingReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useReducer: (init) => [init, () => {}],
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect() {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  }
}

function payloadWith(turns, steps) {
  const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0, cost: 0 }
  return {
    turns,
    steps,
    session: empty,
    today: empty,
    month: empty,
    total: empty,
    history: [],
    byModel: [],
    balance: { status: 'signed-out', source: 'none' },
    price: { cacheHit: 0.2, cacheMiss: 2, output: 3 },
    debug: { services: { version: 'test' } },
  }
}

test('每条消息的用量组件在无数据时安静返回 null', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) })

  const components = new Map()
  const disposers = []
  const ctx = {
    slots: {
      inject: (_name, callback) => callback(),
      register: (spec, component) => {
        components.set(spec.name, component)
        return () => {}
      },
    },
    effect: (callback) => {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  exports.apply(ctx)
  for (const dispose of disposers) dispose()

  const stepUsage = components.get('conversation.chat.assistant-actions')
  assert.equal(stepUsage({ messageId: 'msg-a', sessionId: 's1' }), null)
  // 缺失 messageId 也不能抛错。
  assert.equal(stepUsage({ sessionId: 's1' }), null)
})

test('每条最终回复都显示自己的用量', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify(
        payloadWith(
          [
            { turn: 1, input: 100, output: 10, cost: 0.001, calls: 1 },
            { turn: 2, input: 300, output: 30, cost: 0.003, calls: 2 },
          ],
          [
            { messageId: 'm1', turn: 1, input: 100, output: 10, cost: 0.001 },
            { messageId: 'm2', turn: 2, input: 200, output: 20, cost: 0.002 },
            { messageId: 'm3', turn: 2, input: 100, output: 10, cost: 0.001 },
          ],
        ),
      ),
  })

  const components = new Map()
  const disposers = []
  const ctx = {
    slots: {
      inject: (_name, callback) => callback(),
      register: (spec, component) => {
        components.set(spec.name, component)
        return () => {}
      },
    },
    effect: (callback) => {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  exports.apply(ctx)
  // 等 dataStore 的首轮 fetch 落地。
  await new Promise((resolve) => setTimeout(resolve, 30))
  for (const dispose of disposers) dispose()

  const stepUsage = components.get('conversation.chat.assistant-actions')
  // 不论该轮有几条回复，每条都有自己的数字；轮级合计不再单独占一行。
  for (const messageId of ['m1', 'm2', 'm3']) {
    const tree = JSON.stringify(stepUsage({ messageId, sessionId: 's1' }))
    assert.match(tree, /data-balance-step-usage/)
    assert.match(tree, /tok/)
  }
  // 不存在的消息安静返回 null。
  assert.equal(stepUsage({ messageId: 'nope', sessionId: 's1' }), null)
})

test('会话统计折叠：轮/步/耗时/命中率/上下文', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  assert.equal(typeof exports.__computeSessionStats, 'function')

  const conversation = {
    turnTimings: new Map([
      [1, { startTime: 0 }],
      [2, { startTime: 0 }],
    ]),
    nodes: [
      { kind: 'user' },
      { kind: 'assistant', timing: { stepStartTime: 1000, completedTime: 3000 } },
      { kind: 'assistant', timing: { stepStartTime: 5000, completedTime: 6000 } },
    ],
  }
  const tokenUsage = { uncachedInputTokens: 1000, cacheReadTokens: 3000, cacheWriteTokens: 0, outputTokens: 500 }
  const pressure = { projectedTokens: 40_000, contextWindow: 100_000 }

  const stats = exports.__computeSessionStats({ conversation, tokenUsage, pressure })
  assert.equal(stats.turns, 2)
  assert.equal(stats.steps, 2)
  assert.equal(stats.llmMs, 3000)
  assert.deepEqual(stats.tokens, { uncached: 1000, cacheRead: 3000, cacheWrite: 0, output: 500, total: 4500 })
  assert.equal(stats.hitRate, 0.75)
  assert.deepEqual(stats.context, { used: 40_000, window: 100_000 })

  // 没有投影时不应崩，命中率与上下文为 null。
  const empty = exports.__computeSessionStats({ conversation: undefined, tokenUsage: undefined, pressure: undefined })
  assert.equal(empty.turns, 0)
  assert.equal(empty.hitRate, null)
  assert.equal(empty.context, null)
})

test('面板明细：导出路径与 Host 常量一致，六块新明细都在', async () => {
  const source = await readFile(clientPath, 'utf8')
  const { EXPORT_PATH } = await import('../lib/route.js')
  // 两端各写一份路径常量（浏览器半手写、不经构建），漂移了导出就 404。
  assert.ok(source.includes(`'${EXPORT_PATH}'`), `浏览器半的导出路径应等于 Host 常量 ${EXPORT_PATH}`)
  // 0.23.0 新增的六块：文案是用户确认「新版真的挂上了」的锚点。
  for (const text of ['峰谷花费', '今日按小时', '会话排行', '明细', '导出', '保存到下载目录']) {
    assert.ok(source.includes(text), `面板应包含「${text}」`)
  }
})
