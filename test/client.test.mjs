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

test('apply 把胶囊、侧栏入口、面板三处注册进对应槽位', async () => {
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
    'conversation.input.dock',
    'conversation.chat.turnTail',
    'conversation.chat.assistant-actions',
    'sidebar.footer.action',
    'shell.overlay',
  ])
  for (const item of registrations.filter((entry) => entry.spec)) {
    assert.match(item.spec.id, /^balance-meter/)
    assert.equal(typeof item.component, 'function')
  }
  for (const dispose of disposers) dispose()
  ctx.effect = originalEffect
})

test('每轮与每条消息的用量组件在无数据时给出占位', async () => {
  const record = await loadClientBundle()
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useReducer: (init) => [init, () => {}],
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect() {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  }
  const exports = record.factory((id) => {
    if (id === 'react') return React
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

  const turnUsage = components.get('conversation.chat.turnTail')
  const stepUsage = components.get('conversation.chat.assistant-actions')
  const turnTree = JSON.stringify(turnUsage({ turn: 1, seq: 10, sessionId: 's1' }))
  assert.match(turnTree, /本轮 —/)
  assert.match(turnTree, /第 1 轮未匹配/)
  const stepTree = JSON.stringify(stepUsage({ messageId: 'msg-a', sessionId: 's1' }))
  assert.match(stepTree, /data-balance-step-usage/)
  // TurnLocation 也可能是对象形态，不能抛错。
  assert.match(JSON.stringify(turnUsage({ turn: { turn: 2 }, seq: 11, sessionId: 's1' })), /第 2 轮/)
})

test('胶囊组件能渲染出余额与用量文本', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) })
  const record = await loadClientBundle()
  // 用一个记录型 createElement，把渲染树压平成字符串便于断言。
  const React = {
    createElement: (type, props, ...children) => {
      if (typeof type === 'function') return type(props ?? {})
      return { type, props: props ?? {}, children: children.flat().filter((c) => c !== null && c !== undefined) }
    },
    useReducer: (init) => [init, () => {}],
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect() {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  }
  const exports = record.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require: ${id}`)
  })

  let capsule
  const ctx = {
    slots: {
      inject: (_name, callback) => callback(),
      register: (spec, component) => {
        if (spec.name === 'conversation.input.dock') capsule = component
        return () => {}
      },
    },
    effect: (callback) => {
      callback()
    },
  }
  const disposers = []
  ctx.effect = (callback) => {
    const dispose = callback()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  }
  exports.apply(ctx)
  assert.equal(typeof capsule, 'function')

  // 数据层还没拉到数据：胶囊应渲染占位而不会抛错。
  const tree = capsule({ sessionId: 'session-x' })
  const text = JSON.stringify(tree)
  assert.match(text, /会话 0 tok/)
  assert.match(text, /data-balance-capsule/)
  for (const dispose of disposers) dispose()
})
