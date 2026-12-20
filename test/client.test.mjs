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
  // composer.dock 三次注册：先覆盖官方 activity/usage 两个 cell，再挂自己的入口。
  const dockIds = registrations
    .filter((item) => item.spec?.name === 'conversation.composer.dock')
    .map((item) => item.spec.id)
  assert.deepEqual(dockIds, ['activity', 'usage', 'balance-meter'])
  for (const id of ['activity', 'usage']) {
    const entry = registrations.find((item) => item.spec?.id === id)
    assert.equal(entry?.component(), null)
    // list 槽「lowest renders」：同 id cell 里只有 priority 最低的条目渲染。官方药丸是默认
    // priority 0，要用 null 隐藏它，priority 必须比 0 低（负值）；用更高值（如以前的 100）
    // 反而被官方的 0 遮蔽，药丸永远藏不掉。
    assert.ok(entry?.spec?.priority < 0, `${id} replacement priority must be < 0 to shadow the native pill`)
  }
  for (const item of registrations.filter((entry) => entry.spec)) {
    // activity 是刻意复用的官方 cell id，其余是自己的 id。
    assert.match(item.spec.id, /^(activity$|usage$|balance-meter)/)
    assert.equal(typeof item.component, 'function')
  }
  for (const dispose of disposers) dispose()
  ctx.effect = originalEffect
})

function recordingReact() {
  return {
    // 函数组件当成普通函数直接调用：这样嵌套的子组件（图例、柱组）也会被渲染出来，
    // 否则只能断言外层那一圈的文案，图表内部等于没测。
    createElement: (type, props, ...children) => {
      if (typeof type === 'function') return type({ ...(props ?? {}), children })
      return { type, props: props ?? {}, children: children.flat() }
    },
    useReducer: (init) => [init, () => {}],
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect() {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  }
}

/** 当前日期往前 offset 天的 YYYY-MM-DD：图表窗口按「今天」起算，测试数据不能写死。 */
function recentDate(offset) {
  const d = new Date()
  d.setDate(d.getDate() - offset)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 当前日期往前 offset 天的月/日标签（如 12/17）。 */
function recentLabel(offset) {
  const d = new Date()
  d.setDate(d.getDate() - offset)
  return `${d.getMonth() + 1}/${d.getDate()}`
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
    // 默认收起：紧凑金额触发按钮（¥x ▾，无边框），aria-label 标明「本轮计费」；不平铺长明细。
    assert.match(tree, /data-balance-step-trigger/)
    assert.match(tree, /本轮计费/)
    assert.match(tree, /¥/)
    assert.ok(!tree.includes('data-balance-step-menu'), '收起时不应渲染下拉菜单')
    assert.ok(!tree.includes('未命中'), '收起时不应平铺明细文字')
  }
  // 不存在的消息安静返回 null。
  assert.equal(stepUsage({ messageId: 'nope', sessionId: 's1' }), null)
})

test('单条消息口径：下拉菜单打开后显示输入 = 未命中 + 缓存命中与命中率', async () => {
  const record = await loadClientBundle()
  // 打开态：useState 直接给 true（open=true，定位状态 pos 也会是 true，但定位缺省值仍可用）。
  const openReact = {
    ...recordingReact(),
    useState: (init) => [typeof init === 'function' ? init() : true, () => {}],
  }
  const exports = record.factory((id) => {
    if (id === 'react') return openReact
    throw new Error(`unexpected require: ${id}`)
  })

  assert.deepEqual(exports.__stepSplit({ input: 300, cacheRead: 700, output: 120 }), {
    input: 1000,
    miss: 300,
    cached: 700,
    output: 120,
    calls: 0,
    rate: 0.7,
  })
  assert.equal(exports.__stepSplit({ output: 5 }).rate, null)

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify(
        payloadWith([], [{ messageId: 'm1', turn: 1, input: 300, output: 120, cost: 0.002, cacheRead: 700 }]),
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
  await new Promise((resolve) => setTimeout(resolve, 30))
  for (const dispose of disposers) dispose()

  const stepUsage = components.get('conversation.chat.assistant-actions')
  const tree = JSON.stringify(stepUsage({ messageId: 'm1', sessionId: 's1' }))
  // 触发按钮 + 打开的下拉菜单（无 document 时退化为原地渲染，便于断言）。
  assert.match(tree, /data-balance-step-trigger/)
  assert.match(tree, /data-balance-step-menu/)
  assert.match(tree, /"role":"menu"/)
  assert.match(tree, /本轮计费/)
  assert.match(tree, /命中/)
  assert.match(tree, /未命中/)
  assert.match(tree, /缓存命中率/)
  assert.match(tree, /70\.0%/)
  assert.match(tree, /¥0\.002/)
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
  // 0.23.1 的图表增强：时间窗切换、图例、最大值标注、点击看明细。
  for (const text of ['按日趋势', '7 天', '30 天', '点柱子看', '缓存命中', '峰值']) {
    assert.ok(source.includes(text), `图表应包含「${text}」`)
  }
})

test('图表口径：分段相加等于总量，摘要取合计/日均/最高', async () => {
  const record = await loadClientBundle()
  const exports = record.factory(fakeRequire())
  const chart = exports.__chart
  assert.equal(typeof chart?.stackOf, 'function')
  assert.equal(typeof chart?.seriesSummary, 'function')

  assert.deepEqual(chart.stackOf({ input: 10, cacheRead: 20, output: 5 }), {
    hit: 20,
    miss: 10,
    output: 5,
    total: 35,
  })
  // 缺字段一律当 0，不能让柱子高度变成 NaN。
  assert.deepEqual(chart.stackOf(undefined), { hit: 0, miss: 0, output: 0, total: 0 })

  const summary = chart.seriesSummary([
    { date: '2026-12-07', input: 10, cacheRead: 70, output: 20, cost: 0.5, calls: 2 },
    { date: '2026-12-08', input: 0, cacheRead: 0, output: 0, cost: 0, calls: 0 },
  ])
  assert.equal(summary.tokens, 100)
  assert.equal(summary.cost, 0.5)
  assert.equal(summary.calls, 2)
  assert.equal(summary.avgTokens, 50)
  assert.equal(summary.max.date, '2026-12-07')
  assert.equal(summary.maxTokens, 100)

  // 日期标签：12/08 + 星期几
  assert.match(chart.labelOfDay('2026-12-08'), /^12\/08 周[一二三四五六日]$/)
  assert.equal(chart.labelOfDay(''), '')

  // 图例按段汇总：三段之和就是总量
  assert.deepEqual(chart.sumStacks([{ input: 1, cacheRead: 2, output: 3 }]), {
    hit: 2,
    miss: 1,
    output: 3,
    total: 6,
  })
  assert.deepEqual(chart.sumStacks([]), { hit: 0, miss: 0, output: 0, total: 0 })

  // 纵轴刻度取整齐上界：5500 → 0/2000/4000/6000，1050 → 0/500/1000/1500
  assert.deepEqual(chart.niceScale(5500, 4), { upper: 6000, step: 2000, ticks: [0, 2000, 4000, 6000] })
  assert.deepEqual(chart.niceScale(1050, 4), { upper: 1500, step: 500, ticks: [0, 500, 1000, 1500] })
  assert.deepEqual(chart.niceScale(0, 4), { upper: 1, step: 1, ticks: [0, 1] })
})

test('图表组件能渲染：有数据/空数据都不抛错、不吐 NaN', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const { DailyTrend, HourlyTrend } = exports.__chart

  const day = recentDate(2)
  const history = [
    { date: day, input: 1000, cacheRead: 4000, output: 500, cost: 0.02, calls: 3, hitRate: 0.8 },
  ]
  const trend = DailyTrend({ history, days: 7, onDays: () => {}, selected: day, onSelect: () => {} })
  const trendTree = JSON.stringify([trend])
  assert.match(trendTree, /按日趋势/)
  assert.ok(trendTree.includes(recentLabel(2)), `按日趋势应画出今天附近的日期 ${recentLabel(2)}`)
  assert.match(trendTree, /峰值/)
  assert.ok(!trendTree.includes('NaN'), '图表里不能出现 NaN')
  assert.ok(!trendTree.includes('Infinity'), '图表里不能出现 Infinity')

  const hours = [{ hour: 10, input: 100, cacheRead: 900, output: 50, cost: 0.01, calls: 2, hitRate: 0.9 }]
  const hourTree = JSON.stringify([HourlyTrend({ hours, selected: 10, onSelect: () => {} })])
  assert.match(hourTree, /最忙 10:00/)
  assert.match(hourTree, /缓存命中/)
  assert.ok(!hourTree.includes('NaN'))

  // 纵轴：按 1.5k 上界铺 0/500/1000/1500 四档刻度
  assert.match(hourTree, /"y-1500"/)
  assert.match(hourTree, /1\.5k/)

  // 图例要同时给绝对量与占比，且占比保留 1 位小数：命中 900/1050 → 85.7%
  assert.match(hourTree, /未命中/)
  assert.match(hourTree, /输出/)
  assert.match(hourTree, /85\.7%/)
  // 有数据的那一行：input 1000 / cacheRead 4000 / output 500
  assert.match(trendTree, /缓存命中/)
  assert.match(trendTree, /72\.7%/)

  // 空序列的图例显示 '—' 而不是 0%（没数据与全未命中是两件事）
  const emptyLegend = JSON.stringify([exports.__chart.ChartLegend({ totals: { hit: 0, miss: 0, output: 0, total: 0 } })])
  assert.match(emptyLegend, /—/)

  // 空数据走的是「今日暂无用量」，同样不能崩。
  assert.match(JSON.stringify([HourlyTrend({ hours: [], selected: null, onSelect: () => {} })]), /今日暂无用量/)
})

test('提醒：面板出提醒条，底部入口变红并前置 ⚠', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })

  const AlertBlock = exports.__alertBlock
  const alert = { code: 'balance-low', level: 'warn', title: '余额偏低', detail: '余额 ¥3.20，低于提醒线 ¥5.00' }
  const tree = JSON.stringify([AlertBlock({ alerts: [alert] })])
  assert.match(tree, /余额偏低/)
  assert.match(tree, /3\.20/)
  assert.match(tree, /⚠/)
  // 没提醒时整块不渲染（不留空壳）
  assert.equal(AlertBlock({ alerts: [] }), null)
  assert.equal(AlertBlock({}), null)

  // 底部入口：有提醒时把余额文本换成 ⚠ + 提醒标题
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        ...payloadWith([], []),
        alerts: [alert],
        pricing: { peak: { isPeak: false }, live: false },
      }),
  })
  const components = new Map()
  const disposers = []
  const ctx = {
    slots: {
      inject: (_name, callback) => callback(),
      register: (spec, component) => {
        components.set(spec.id ?? spec.name, component)
        return () => {}
      },
    },
    effect: (callback) => {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  exports.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 30))
  for (const dispose of disposers) dispose()

  const dock = components.get('balance-meter')
  assert.equal(typeof dock, 'function')
  const dockTree = JSON.stringify(dock({}))
  assert.match(dockTree, /⚠ 余额偏低/)
  assert.match(dockTree, /本会话/)
})

test('费用构成行：命中 + 未命中 + 输出 = 总额（可逐项核对）', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const row = exports.__costBreakdown
  const tree = JSON.stringify([
    row({ label: '今日', entry: { cost: 2.15, hitCost: 1.28, missCost: 0.19, outputCost: 0.68 } }),
  ])
  assert.match(tree, /今日/)
  assert.match(tree, /命中 ¥1\.28/)
  assert.match(tree, /未命中 ¥0\.190/)
  assert.match(tree, /输出 ¥0\.680/)
  assert.match(tree, /= ¥2\.15/)
  // 没有金额（未定价）时整行不渲染
  assert.equal(row({ label: '今日', entry: null }), null)
  assert.equal(row({ label: '今日', entry: { cost: null } }), null)
})

test('面板是居中弹窗：不再贴右侧，宽度随屏幕（桌面上限 680px）', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(payloadWith([], [])) })

  const Panel = exports.__panel
  assert.equal(typeof Panel, 'function')
  // 关着的时候不渲染任何东西。
  assert.equal(Panel({ open: false, onClose: () => {} }), null)

  const tree = JSON.stringify([Panel({ open: true, onClose: () => {} })])
  assert.match(tree, /data-balance-panel/)
  assert.match(tree, /"justifyContent":"center"/)
  assert.match(tree, /"alignItems":"center"/)
  assert.match(tree, /min\(680px, 94vw\)/)
  assert.match(tree, /"maxHeight":"88vh"/)

  // 只看外壳节点：面板内部（柱状图底部对齐）本来就有 flex-end，不能拿来判错。
  const root = Panel({ open: true, onClose: () => {} })
  assert.equal(root.props['data-balance-panel'], true)
  assert.equal(root.props.style.justifyContent, 'center')
  assert.equal(root.props.style.alignItems, 'center')
  const shell = root.children[0]
  assert.equal(shell.props.style.width, 'min(680px, 94vw)')
  assert.equal(shell.props.style.borderLeft, undefined, '居中卡片不该再留右侧抽屉的左边框')
  assert.ok(!JSON.stringify(shell.props.style).includes('flex-end'))
})

test('百分比保留 1 位小数，空值仍是破折号', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const { formatPercent } = exports.__chart
  assert.equal(formatPercent(0.7734), '77.3%')
  assert.equal(formatPercent(0.005), '0.5%')
  assert.equal(formatPercent(1), '100.0%')
  assert.equal(formatPercent(null), '—')
  assert.equal(formatPercent(undefined), '—')
})

test('新增图表：费用构成环形、模型占比环形、命中率折线', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const { DonutChart, DonutLegend, LineChart, ModelShare, HitRateTrend } = exports.__chart
  const segments = [
    { key: 'hit', label: '缓存命中', value: 1.28, color: '#1a7f37' },
    { key: 'miss', label: '缓存未命中', value: 0.19, color: '#0969da' },
    { key: 'output', label: '输出', value: 0.68, color: '#8250df' },
  ]

  const donut = JSON.stringify([DonutChart({ segments, centerTop: '¥2.15', centerBottom: '今日' })])
  assert.match(donut, /strokeDasharray/)
  assert.match(donut, /¥2\.15/)
  assert.match(donut, /rotate\(-90/)

  // 1.28 / 2.15 = 59.5%（不是 59% 或 60%）
  const legend = JSON.stringify([DonutLegend({ segments, formatValue: (value) => `¥${value}` })])
  assert.match(legend, /59\.5%/)
  assert.match(legend, /缓存命中/)

  const line = JSON.stringify([
    LineChart({
      points: [
        { label: '1/1', value: 10 },
        { label: '1/2', value: 30 },
      ],
      maxOverride: 100,
      valueLabel: (value) => `${value}%`,
    }),
  ])
  assert.match(line, /polyline/)
  assert.match(line, /non-scaling-stroke/)
  assert.match(JSON.stringify([LineChart({ points: [{ label: 'x', value: 1 }] })]), /数据不足/)

  // 命中率趋势：700/(300+700) = 70.0%
  const trend = JSON.stringify([
    HitRateTrend({ history: [{ date: recentDate(2), input: 300, cacheRead: 700, output: 10 }], days: 7, onDays: () => {} }),
  ])
  assert.match(trend, /70\.0%/)
  assert.match(trend, /缓存命中率趋势/)

  // 模型占比：有定价按费用（3/(1+3) = 75.0%），无定价退回 token
  const share = JSON.stringify([
    ModelShare({ models: [{ key: 'a', cost: 1, tokens: 100 }, { key: 'b', cost: 3, tokens: 200 }] }),
  ])
  assert.match(share, /按费用/)
  assert.match(share, /75\.0%/)
  const shareTokens = JSON.stringify([ModelShare({ models: [{ key: 'a', cost: 0, tokens: 100 }] })])
  assert.match(shareTokens, /按 token/)
})

test('未认识的模型：显示「未定价」而不是 ¥0.000，并给补价指引', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })

  // 按模型列表：未定价标出来，不能显示成免费
  const rows = JSON.stringify([
    exports.__modelRows({
      models: [
        { key: 'other/mystery', input: 900, output: 100, cost: 0, pricedModels: 0 },
        { key: 'deepseek/deepseek-flash', input: 10, output: 5, cost: 0.5, pricedModels: 1, costComplete: false },
      ],
    }),
  ])
  assert.match(rows, /未定价（仅 token）/)
  assert.match(rows, /部分未定价/)
  assert.ok(!rows.includes('¥0.000'), '未定价不能渲染成 ¥0.000')

  // 费用构成：全未定价时如实说，并交代还有多少 token 没折钱
  const breakdown = JSON.stringify([
    exports.__costBreakdown({
      label: '今日',
      entry: { cost: 0, costComplete: false, unpricedTokens: 1000, hitCost: 0, missCost: 0, outputCost: 0 },
    }),
  ])
  assert.match(breakdown, /未定价（仅统计 token）/)
  assert.match(breakdown, /没有价格的模型/)

  // 提示条：列出模型名 + priceOverrides 示例
  const notice = JSON.stringify([exports.__unpricedNotice({ entry: { unpricedModels: ['other/mystery'] } })])
  assert.match(notice, /1 个模型没有价格/)
  assert.match(notice, /other\/mystery/)
  assert.match(notice, /priceOverrides/)
  // 没有未定价模型时整块不渲染
  assert.equal(exports.__unpricedNotice({ entry: { unpricedModels: [] } }), null)
  assert.equal(exports.__unpricedNotice({ entry: {} }), null)
})

test('免责声明：面板与导出都带同一句', async () => {
  const source = await readFile(clientPath, 'utf8')
  const { DISCLAIMER } = await import('../lib/store.js')
  // 两端各写一份（浏览器半不能 import Host 模块），这里守着它们一字不差。
  assert.ok(source.includes(DISCLAIMER), '浏览器半的声明必须与 Host 一致')

  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const tree = JSON.stringify([exports.__panel({ open: true, onClose: () => {} })])
  assert.match(tree, /本插件统计的数据仅供参考，以实际为准/)
  assert.match(tree, /没有读取账户扣费流水/)
})

test('按模型分段：图表可切分段口径，模型颜色稳定', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const { modelSegmentsOf, colorIndexOf, DailyTrend, HourlyTrend } = exports.__chart
  const ModelRows = exports.__modelRows

  // 同一模型在不同柱子里颜色一致（按 key 哈希取模，与出现顺序无关）
  assert.equal(colorIndexOf('deepseek/deepseek-flash'), colorIndexOf('deepseek/deepseek-flash'))
  assert.ok(colorIndexOf('a') !== colorIndexOf('b'))

  // 模型分段：按 token 降序，超过 5 个并成「其他」
  const models = [
    { key: 'm1', input: 100, cacheRead: 0, output: 10 },
    { key: 'm2', input: 50, cacheRead: 0, output: 5 },
    { key: 'm3', input: 40, cacheRead: 0, output: 4 },
    { key: 'm4', input: 30, cacheRead: 0, output: 3 },
    { key: 'm5', input: 20, cacheRead: 0, output: 2 },
    { key: 'm6', input: 10, cacheRead: 0, output: 1 },
    { key: 'm7', input: 5, cacheRead: 0, output: 1 },
  ]
  const segments = modelSegmentsOf({ models })
  assert.equal(segments.length, 6, '前 5 个 + 其他')
  assert.equal(segments[0].key, 'm1')
  assert.equal(segments[5].key, 'other-models')
  assert.equal(segments[5].value, 11 + 6) // m6(10+1) + m7(5+1)

  // 切换到「按模型」时，柱子按模型分段
  const byDayModel = [{ date: recentDate(2), models: [{ key: 'deepseek/flash', input: 100, cacheRead: 0, output: 10 }] }]
  const tree = JSON.stringify([
    DailyTrend({
      history: [{ date: recentDate(2), input: 100, cacheRead: 0, output: 10, cost: 0.01, calls: 1 }],
      byDayModel,
      days: 7,
      onDays: () => {},
      selected: null,
      onSelect: () => {},
      segmentMode: 'model',
      onSegmentMode: () => {},
    }),
  ])
  assert.match(tree, /按模型/)
  assert.match(tree, /deepseek\/flash/)

  // 「按模型」列表行拆细：命中/未命中/输出/请求数/命中率/占比
  const rows = JSON.stringify([
    ModelRows({
      models: [{ key: 'deepseek/flash', input: 300, cacheRead: 700, output: 100, calls: 5, cost: 0.2, pricedModels: 1 }],
    }),
  ])
  assert.match(rows, /命中 700/)
  assert.match(rows, /未命中 300/)
  assert.match(rows, /输出 100/)
  assert.match(rows, /5 次/)
  assert.match(rows, /命中率 70\.0%/)
  assert.match(rows, /占比 100\.0%/)
})

test('实测 vs 估算：并列显示并标出偏差与充值提示', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const block = exports.__actualVsEstimated
  const tree = JSON.stringify([
    block({
      actual: {
        today: { spent: 2.4, samples: 5, available: true, recharged: false },
        month: { spent: 7.8, samples: 5, available: true, recharged: true },
        samples: 5,
      },
      today: { cost: 2.0 },
      month: { cost: 8.5 },
    }),
  ])
  assert.match(tree, /实测扣费 vs 估算/)
  assert.match(tree, /今日：实测 ¥2\.40 · 估算 ¥2\.00/)
  assert.match(tree, /偏差 ¥0\.40/)
  assert.match(tree, /20\.0%/)
  // 充值提示必须出现
  assert.match(tree, /期间有充值/)

  // 没有样本时说明原因，而不是显示 0
  const empty = JSON.stringify([block({ actual: { today: { available: false }, month: { available: false } } })])
  assert.match(empty, /还没有足够的余额样本/)
})

test('模型指纹：列表行带徽章，详情块列出证据与补价建议', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const { FingerprintBadge, FingerprintBlock } = exports.__fingerprint
  const prints = [
    {
      key: 'deepseek/deepseek-flash',
      provider: 'deepseek',
      model: 'deepseek-flash',
      channel: 'official',
      identity: 'official-model',
      canonical: 'deepseek-flash',
      priced: true,
      capabilities: { cacheRate: 0.99, caching: 'strong', reasoning: 'on', reasoningShare: 0.2, outputPerCall: 500 },
      verdict: 'official',
      label: '官方直连',
      tone: 'ok',
      evidence: ['渠道 deepseek：官方直连', '缓存命中 99.0%'],
    },
    {
      key: 'openrouter/deepseek/deepseek-flash',
      provider: 'openrouter',
      model: 'deepseek/deepseek-flash',
      channel: 'third-party',
      identity: 'unknown-model',
      canonical: 'deepseek/deepseek-flash',
      priced: false,
      capabilities: { cacheRate: 0, caching: 'none', reasoning: 'off', reasoningShare: 0, outputPerCall: 100 },
      verdict: 'third-party',
      label: '第三方渠道',
      tone: 'warn',
      evidence: ['provider 是 openrouter，不是官方直连'],
    },
  ]

  // 徽章：文案与颜色级别
  const badge = JSON.stringify([FingerprintBadge({ fingerprint: prints[0] })])
  assert.match(badge, /官方直连/)
  const warnBadge = JSON.stringify([FingerprintBadge({ fingerprint: prints[1] })])
  assert.match(warnBadge, /第三方渠道/)

  // 详情块：两行模型 + 证据 + 没价的补价建议
  const tree = JSON.stringify([FingerprintBlock({ fingerprints: prints })])
  assert.match(tree, /模型指纹/)
  assert.match(tree, /1 个需要留意/)
  assert.match(tree, /缓存命中 99\.0%/)
  assert.match(tree, /priceOverrides/)

  // 空数据时整块不渲染
  assert.equal(FingerprintBlock({ fingerprints: [] }), null)
  assert.equal(FingerprintBadge({}), null)

  // 按模型列表行也带徽章
  const rows = JSON.stringify([
    exports.__modelRows({
      models: [{ key: 'deepseek/deepseek-flash', input: 100, cacheRead: 900, output: 50, cost: 0.01, pricedModels: 1 }],
      fingerprints: prints,
    }),
  ])
  assert.match(rows, /官方直连/)
})

test('分页与头像：列表分页可翻，头像由 Host 下发的 data URI 渲染', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const { FingerprintBadge, FingerprintBlock } = exports.__fingerprint
  const prints = Array.from({ length: 20 }, (_, index) => ({
    key: `deepseek-account/model-${index}`,
    provider: 'deepseek-account',
    model: `model-${index}`,
    channel: 'official',
    identity: 'official-model',
    authenticity: 'genuine',
    canonical: 'deepseek-flash',
    priced: true,
    capabilities: { cacheRate: 0.9, caching: 'strong', reasoning: 'off', reasoningShare: 0, outputPerCall: 100 },
    verdict: 'official',
    label: '官方直连',
    tone: 'ok',
    avatar: 'https://raw.githubusercontent.com/Small-tailqwq/dsh-deep-whale/main/orca-link/assets/source/status-character/neutral.png',
    avatarFrame: null,
    avatarBadge: { bg: '#eaf3ff', fg: '#2b4c7e', text: 'DS' },
    evidence: ['渠道 deepseek-account：官方直连'],
  }))

  // 20 条、每页 8 条 → 3 页；第一页只出 8 行
  const tree = JSON.stringify([FingerprintBlock({ fingerprints: prints })])
  assert.match(tree, /1 \/ 3 页/)
  assert.match(tree, /下一页/)
  assert.match(tree, /"src":"https:\/\/raw\.githubusercontent\.com\//)
  // 头像要真的渲染出来
  // 形象用真实图片 URL（背景图），不再是 SVG data URI
  assert.match(tree, /"src":"https:\/\/raw\.githubusercontent\.com\//)

  // 少于一页时**分页条仍然渲染**（按钮置灰但存在）——之前直接退化成「共 N 条」，
  // 按钮根本不进 DOM，而模型指纹每页 8 条，日常只有 1～3 个模型，
  // 于是「分页按钮」从来就没出现过。
  const small = JSON.stringify([FingerprintBlock({ fingerprints: prints.slice(0, 3) })])
  assert.match(small, /共 3 条/)
  assert.match(small, /仅 1 页/)
  assert.match(small, /1 \/ 1 页/)
  assert.match(small, /上一页/)
  assert.match(small, /下一页/)
  // 两颗按钮都是 disabled（不可点，但看得见）
  assert.equal((small.match(/"disabled":true/g) ?? []).length, 2)
  // 置灰也要看得见：opacity 不能低到等于隐形
  assert.ok(!small.includes('"opacity":0.45'))
})

test('面板分标签页：五个标签 + 角色卡 + 娘化形象', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const tree = JSON.stringify([exports.__panel({ open: true, onClose: () => {} })])
  // 五个标签页
  for (const label of ['概览', '图表', '模型', '会话', '导出']) {
    assert.match(tree, new RegExp(label))
  }
  // 标签栏存在，且当前页高亮
  assert.match(tree, /"aria-pressed":true/)

  // 角色卡：84px 大图 + 设定文字
  const card = JSON.stringify([
    exports.__characterCard({
      modelKey: 'deepseek-account/deepseek-flash',
      fingerprint: {
        key: 'deepseek-account/deepseek-flash',
        provider: 'deepseek-account',
        authenticity: 'genuine',
        verdict: 'official',
        label: '官方直连',
        tone: 'ok',
        avatar: 'https://raw.githubusercontent.com/Small-tailqwq/dsh-deep-whale/main/orca-link/assets/source/status-character/neutral.png',
    avatarFrame: null,
    avatarBadge: { bg: '#eaf3ff', fg: '#2b4c7e', text: 'DS' },
        lore: '蓝渐变长发、呆毛与鲸鱼头鳍的「鲸鱼娘」；主吃白饭，聪明但懒、傲娇嘴甜，不许被叫胖。',
      },
    }),
  ])
  assert.match(card, /鲸鱼娘/)
  assert.match(card, /"src":"https:\/\/raw\.githubusercontent\.com\//)
  assert.match(card, /"width":84/)
})

test('分页条始终可见：单页也渲染置灰按钮，折叠标题里带页数', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })

  // 详情表：3 轮（不足一页）时，折叠标题就写明页数，展开后分页条也在
  const turns = [1, 2, 3].map((turn) => ({ turn, input: 10, output: 1, cost: 0.001 }))
  const tree = JSON.stringify([exports.__detailTable({ turns, steps: [], open: true })])
  assert.match(tree, /1 \/ 1 页/)
  assert.match(tree, /上一页/)
  assert.match(tree, /下一页/)
  assert.match(tree, /仅 1 页/)

  // 折叠状态下标题里也有页数（否则用户不知道展开后有分页）
  const collapsed = JSON.stringify([exports.__detailTable({ turns, steps: [], open: false })])
  assert.match(collapsed, /1 页/)
  assert.match(collapsed, /明细（3 轮/)
})

test('分页条在窄屏不裁切：Grid 三列、按钮不可压扁、统计文字独占一行', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })

  const tree = JSON.stringify([exports.__pager({ total: 20, page: 1, pageSize: 8, onPage: () => {} })])
  // Grid 三列：按钮 / 可收缩页码 / 按钮。auto 列永不被压扁，minmax(0,1fr) 只让页码收缩。
  assert.match(tree, /"display":"grid"/)
  assert.match(tree, /"gridTemplateColumns":"auto minmax\(0, 1fr\) auto"/)
  // 按钮与页码不换行
  assert.match(tree, /"whiteSpace":"nowrap"/)
  // 页码可收缩并省略号截断
  assert.match(tree, /"textOverflow":"ellipsis"/)
  // 「共 N 条」独占第二行，不与导航抢宽度
  assert.match(tree, /"gridColumn":"1 \/ -1"/)
  // 容器允许收缩，避免撑破父级
  assert.match(tree, /"minWidth":0/)
  assert.match(tree, /"maxWidth":"100%"/)

  // 明细页：分页条**不吸附**（sticky 会被面板圆角切掉顶部），首尾各一份
  const detail = JSON.stringify([
    exports.__detailTable({
      turns: [1, 2, 3].map((turn) => ({ turn, input: 10, output: 1, cost: 0.001 })),
      steps: [],
      open: true,
    }),
  ])
  assert.ok(!detail.includes('"position":"sticky"'), '分页条不应吸附（会被面板圆角切掉）')
  // 首尾各一个分页条：翻到列表底部也能翻页
  const pagerCount = (detail.match(/data-balance-pager/g) ?? []).length
  assert.equal(pagerCount, 2)

  // 面板本体横向不滚动：宽内容不会把右侧分页按钮推出可视区
  const panel = JSON.stringify([exports.__panel({ open: true, onClose: () => {} })])
  assert.match(panel, /"overflowX":"hidden"/)
})

test('指纹实测徽标：端点主机显示、推断显示「推断」', async () => {
  const record = await loadClientBundle()
  const exports = record.factory((id) => {
    if (id === 'react') return recordingReact()
    throw new Error(`unexpected require: ${id}`)
  })
  const { MeasuredBadge, FingerprintBlock } = exports.__fingerprint

  const official = JSON.stringify([
    MeasuredBadge({ measured: { endpointKnown: true, endpointHost: 'api.deepseek.com', endpointKind: 'official' } }),
  ])
  assert.match(official, /api\.deepseek\.com/)

  const inferred = JSON.stringify([MeasuredBadge({ measured: { endpointKnown: false } })])
  assert.match(inferred, /推断/)

  // 指纹区标题写明有几条经端点实测
  const block = JSON.stringify([
    FingerprintBlock({
      fingerprints: [
        { key: 'a/m1', tone: 'ok', label: '官方直连', measured: { endpointKnown: true, endpointHost: 'api.deepseek.com' }, evidence: [] },
        { key: 'b/m2', tone: 'warn', label: '第三方模型', measured: { endpointKnown: false }, evidence: [] },
      ],
    }),
  ])
  assert.match(block, /1\/2 条经端点实测/)
})

test('窄屏显示：助手用量条可换行，底部入口按钮不再溢出', async () => {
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
          [{ turn: 1, input: 100, output: 10, cost: 0.001, calls: 1 }],
          [{ messageId: 'm1', turn: 1, input: 100, output: 10, cost: 0.001 }],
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
  await new Promise((resolve) => setTimeout(resolve, 30))
  for (const dispose of disposers) dispose()

  // 助手消息动作行里的用量条：容器允许换行、不超出可用宽度；各段不拆词。
  const stepUsage = components.get('conversation.chat.assistant-actions')
  const stepTree = JSON.stringify(stepUsage({ messageId: 'm1', sessionId: 's1' }))
  assert.match(stepTree, /"flexWrap":"wrap"/)
  assert.match(stepTree, /"maxWidth":"100%"/)
  assert.match(stepTree, /"minWidth":0/)
  assert.match(stepTree, /"whiteSpace":"nowrap"/)

  // 底部入口：不能 width:100% 把 dock 挤到两侧溢出；尾部只有可收缩的主文案，
  // 版本号改为窄屏可隐藏的节点，冗余的「用量 · 官方资料」标签已移除。
  assert.equal(typeof exports.__dockEntry, 'function')
  const dockTree = JSON.stringify(exports.__dockEntry({}))
  assert.match(dockTree, /data-balance-dock-entry/)
  assert.match(dockTree, /"flex":"1 1 auto"/)
  assert.match(dockTree, /"minWidth":0/)
  assert.match(dockTree, /"maxWidth":"100%"/)
  assert.match(dockTree, /data-balance-dock-version/)
  assert.ok(!dockTree.includes('"width":"100%"'), '底部入口不能写死 width:100%')
  assert.ok(!dockTree.includes('用量 · 官方资料'), '窄屏不再渲染冗余的尾部标签')
})

test('窄屏显示：只给包含本插件用量条的动作行注入换行样式', async () => {
  const record = await loadClientBundle()
  const styles = []
  const originalDocument = globalThis.document
  globalThis.document = {
    head: { appendChild: (element) => styles.push(element) },
    createElement: (tag) => ({ tagName: tag, dataset: {}, textContent: '' }),
  }
  try {
    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) })
    const exports = record.factory((id) => {
      if (id === 'react') return recordingReact()
      throw new Error(`unexpected require: ${id}`)
    })
    const ctx = {
      slots: {
        inject: (_name, callback) => callback(),
        register: () => () => {},
      },
      effect: (callback) => {
        const dispose = callback()
        if (typeof dispose === 'function') dispose()
      },
    }
    exports.apply(ctx)
    assert.equal(styles.length, 1)
    assert.match(styles[0].textContent, /div:has\(> \[data-balance-step-usage\]\)/)
    assert.match(styles[0].textContent, /flex-wrap:wrap!important/)
    assert.match(styles[0].textContent, /data-balance-dock-version/)
  } finally {
    if (originalDocument === undefined) delete globalThis.document
    else globalThis.document = originalDocument
  }
})
