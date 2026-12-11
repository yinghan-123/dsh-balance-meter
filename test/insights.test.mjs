/**
 * 0.23.0 新增的「更细的账」：小时分布、会话排行、峰谷金额、逐轮时间轴、导出。
 *
 * 这些字段全部由 store 的纯逻辑算出，所以能脱离宿主直接跑：
 * 界面只负责画画，口径错了必须在这里先红。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildCsv } from '../lib/aggregate.js'
import { fingerprintOf } from '../lib/fingerprint.js'
import { DISCLAIMER, alertsOf, createUsageStore, normalizeConfig, spentFromSamples } from '../lib/store.js'
import { registerExportRoute } from '../lib/route.js'

/** 一条助手消息事件（带 usage）。 */
function message(seq, time, usage, meta = {}) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: {
      turn: meta.turn ?? 1,
      step: meta.step ?? 1,
      usage,
      message: {
        id: meta.id ?? `msg-${seq}`,
        source: { provider: 'deepseek', model: meta.model ?? 'deepseek-flash' },
      },
    },
  }
}

/** 一条会话标题事件。 */
function title(seq, time) {
  return { type: 'session/title', seq, time, data: { title: '改插件面板' } }
}

/** 假 sessionQuery：按 id 返回事件列表，listSessions 给 header。 */
function makeQuery(sessions) {
  return {
    async listSessions() {
      return Object.keys(sessions).map((id) => ({ header: { id }, live: false, persisted: true }))
    },
    async readSession(id) {
      return { session: { id }, events: sessions[id] ?? [] }
    },
  }
}

function makeStore(sessions, config = {}) {
  return createUsageStore({
    getSessionQuery: () => makeQuery(sessions),
    getAccount: () => undefined,
    config: normalizeConfig(config),
    version: '0.0.0-test',
  })
}

test('describe 增补：总量、命中率、均次成本、峰谷拆分', async () => {
  const now = Date.now()
  const store = makeStore({
    s1: [
      message(1, now, { inputTokens: 300, cacheReadTokens: 700, outputTokens: 100, reasoningTokens: 20 }),
      message(2, now, { inputTokens: 0, cacheReadTokens: 0, outputTokens: 50 }),
    ],
  })
  const summary = await store.summary({ sessionId: 's1' })
  const today = summary.today

  assert.equal(today.tokens, 300 + 700 + 100 + 50, '总量 = 未命中 + 命中 + 输出')
  // 命中率 = 命中 / (命中 + 未命中) = 700 / 1000
  assert.equal(Math.round(today.hitRate * 1000) / 1000, 0.7)
  assert.equal(today.calls, 2)
  assert.ok(today.avgCostPerCall > 0)
  // 峰谷两段金额之和必须等于总额（否则面板上的占比条会骗人）
  assert.ok(Math.abs(today.peak.cost + today.off.cost - today.cost) < 1e-9)
  // 两段 token 之和等于总量：同一份 usage 只被分到峰/谷其中一个槽位
  assert.equal(today.peak.tokens + today.off.tokens, today.tokens)
})

test('今日按小时：固定 24 项，且合计与今日账本一致', async () => {
  const now = Date.now()
  const store = makeStore({
    s1: [message(1, now, { inputTokens: 120, outputTokens: 30 })],
  })
  const summary = await store.summary({})
  assert.equal(summary.hours.length, 24)
  assert.deepEqual(
    summary.hours.map((item) => item.hour),
    Array.from({ length: 24 }, (_, hour) => hour),
  )
  const sumTokens = summary.hours.reduce((acc, item) => acc + item.tokens, 0)
  assert.equal(sumTokens, summary.today.tokens)
})

test('会话排行：带标题、按 token 降序，并区分今日/本月', async () => {
  const now = Date.now()
  const store = makeStore({
    bigger: [title(0, now), message(1, now, { inputTokens: 900_000, outputTokens: 100_000 })],
    smaller: [title(0, now), message(1, now, { inputTokens: 1_000, outputTokens: 100 })],
  })
  const summary = await store.summary({})
  assert.equal(summary.topSessions.length, 2)
  assert.equal(summary.topSessions[0].sessionId, 'bigger')
  assert.equal(summary.topSessions[0].title, '改插件面板')
  assert.ok(summary.topSessions[0].tokens > summary.topSessions[1].tokens)
  assert.equal(summary.todaySessions.length, 2)
  assert.equal(summary.monthSessions.length, 2)
  // topSessions 条数受 config.topSessions 约束
  const limited = makeStore({ a: [message(1, now, { inputTokens: 1, outputTokens: 1 })], b: [message(1, now, { inputTokens: 1, outputTokens: 1 })] }, { topSessions: 1 })
  const limitedSummary = await limited.summary({})
  assert.equal(limitedSummary.topSessions.length, 1)
})

test('逐轮明细带时间轴与模型列表', async () => {
  const now = Date.now()
  const store = makeStore({
    s1: [
      message(1, now - 1000, { inputTokens: 10, outputTokens: 1 }, { turn: 1, step: 1, model: 'deepseek-flash' }),
      message(2, now, { inputTokens: 20, outputTokens: 2 }, { turn: 1, step: 2, model: 'deepseek-v4-pro' }),
    ],
  })
  const summary = await store.summary({ sessionId: 's1' })
  assert.equal(summary.turns.length, 1)
  const turn = summary.turns[0]
  assert.equal(turn.turn, 1)
  assert.equal(turn.at, now - 1000)
  assert.equal(turn.lastAt, now)
  assert.deepEqual(turn.models.sort(), ['deepseek/deepseek-flash', 'deepseek/deepseek-v4-pro'])
})

test('buildCsv：表头 + RFC4180 转义 + BOM', () => {
  const csv = buildCsv(
    [
      { label: '模型', value: (row) => row.key },
      { label: '金额(元)', value: (row) => row.cost },
    ],
    [{ key: 'deepseek/含,逗号"引号"', cost: 0.5 }],
  )
  assert.ok(csv.startsWith('\ufeff'), '带 BOM，Excel 打开不乱码')
  const [header, line] = csv.replace('\ufeff', '').trim().split('\r\n')
  assert.equal(header, '"模型","金额(元)"')
  assert.equal(line, '"deepseek/含,逗号""引号""",0.5')
})

test('exportSnapshot：全量不截断，且包含按日/模型/会话/小时', async () => {
  const now = Date.now()
  const store = makeStore(
    {
      s1: [title(0, now), message(1, now, { inputTokens: 500, cacheReadTokens: 500, outputTokens: 100 })],
      s2: [message(1, now, { inputTokens: 10, outputTokens: 1 }, { model: 'deepseek-v4-pro' })],
    },
    { topModels: 1, topSessions: 1 },
  )
  const snapshot = await store.exportSnapshot({ sessionId: 's1' })
  assert.equal(snapshot.models.length, 2, '导出不受 topModels 裁剪')
  assert.equal(snapshot.sessions.length, 2, '导出不受 topSessions 裁剪')
  assert.equal(snapshot.hours.length, 24)
  assert.ok(snapshot.days.length >= 1)
  assert.equal(snapshot.turns.length, 1)
  assert.equal(snapshot.steps.length, 1)
  assert.equal(snapshot.totals.tokens, 500 + 500 + 100 + 10 + 1)
  assert.equal(snapshot.pricing.source.length > 0, true)
  // 导出文件自带免责声明：CSV 被单独转发时也没人会把估算当账单
  assert.equal(snapshot.note, DISCLAIMER)
})

test('导出路由：CSV 文本、文件名头、save=1 落盘', async () => {
  const now = Date.now()
  const store = makeStore({ s1: [message(1, now, { inputTokens: 100, outputTokens: 10 })] })

  // 端侧 node 是 --jitless：碰全局 Response/Request 会加载 undici 的 llhttp（WebAssembly）
  // 而直接抛错。路由把响应构造做成了可注入项，这里传一个最小替身；
  // 生产路径仍走原生 Response，行为不变。
  class FakeResponse {
    constructor(body, init = {}) {
      this.bodyText = String(body)
      this.status = init.status ?? 200
      const headers = new Map(Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
      this.headers = { get: (key) => headers.get(String(key).toLowerCase()) ?? null }
    }
    async text() {
      return this.bodyText
    }
    async json() {
      return JSON.parse(this.bodyText)
    }
  }
  const makeResponse = (body, init) => new FakeResponse(body, init)

  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  registerExportRoute({
    webServer,
    exportSnapshot: (query) => store.exportSnapshot(query),
    makeResponse,
  })
  const route = [...routes.values()][0]
  assert.ok(route)
  assert.equal(route.auth, 'required')

  // 路由只读 request.url，所以给一个最小请求对象即可。
  const request = (url) => ({ url })
  const response = await route.resource(
    request('http://local/dsh-balance-meter/api/export?format=csv&scope=models'),
  )
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/csv/)
  assert.match(response.headers.get('x-dsh-export-filename'), /^dsh-balance-meter-models-.*\.csv$/)
  const text = await response.text()
  assert.match(text, /模型/)
  assert.match(text, /deepseek\/deepseek-flash/)

  // save=1：写进临时目录，返回真实路径与字节数
  const dir = mkdtempSync(join(tmpdir(), 'bm-export-'))
  const previous = process.env.DSHM_PUBLIC_DOWNLOAD
  process.env.DSHM_PUBLIC_DOWNLOAD = dir
  try {
    const saved = await route.resource(
      request('http://local/dsh-balance-meter/api/export?format=json&save=1'),
    )
    const body = await saved.json()
    assert.equal(body.ok, true)
    assert.ok(body.path.startsWith(dir))
    assert.ok(body.bytes > 0)
    const written = JSON.parse(readFileSync(body.path, 'utf8'))
    assert.equal(written.totals.tokens, 110)
  } finally {
    if (previous === undefined) delete process.env.DSHM_PUBLIC_DOWNLOAD
    else process.env.DSHM_PUBLIC_DOWNLOAD = previous
  }
})

test('提醒：余额与花费越过阈值各给一条，0 表示关闭', () => {
  const balance = { status: 'ready', wallets: [{ currency: 'CNY', balance: '3.20', kind: 'recharge' }] }
  const config = { alertBalanceBelow: 5, alertDailyCostAbove: 5, alertMonthlyCostAbove: 50 }
  const alerts = alertsOf(balance, { cost: 6 }, { cost: 60 }, config)
  assert.deepEqual(
    alerts.map((alert) => alert.code),
    ['balance-low', 'daily-cost-high', 'month-cost-high'],
  )
  assert.match(alerts[0].detail, /3\.20/)
  assert.match(alerts[0].detail, /5\.00/)
  assert.match(alerts[1].detail, /6\.00/)
  assert.match(alerts[2].detail, /60\.00/)

  // 没越线就没有提醒（余额用充足的，否则余额那一条会先触发）
  const rich = { status: 'ready', wallets: [{ currency: 'CNY', balance: '100.00', kind: 'recharge' }] }
  assert.deepEqual(alertsOf(rich, { cost: 1 }, { cost: 10 }, config), [])

  // 阈值 0 = 关闭该条
  assert.deepEqual(
    alertsOf(balance, { cost: 6 }, { cost: 60 }, { alertBalanceBelow: 0, alertDailyCostAbove: 0, alertMonthlyCostAbove: 0 }),
    [],
  )

  // 余额还没拿到就不知道是否偏低：不猜
  assert.deepEqual(alertsOf({ status: 'signed-out' }, { cost: 0 }, { cost: 0 }, config), [])
  assert.deepEqual(alertsOf({ status: 'failed' }, { cost: 0 }, { cost: 0 }, config), [])
})

test('summary 里带上 alerts，并把今日/本月账本复用给提醒判定', async () => {
  const now = Date.now()
  const store = makeStore(
    { s1: [message(1, now, { inputTokens: 900_000, outputTokens: 500_000 })] },
    { alertBalanceBelow: 0, alertDailyCostAbove: 0.0001, alertMonthlyCostAbove: 0 },
  )
  const summary = await store.summary({})
  assert.equal(Array.isArray(summary.alerts), true)
  assert.equal(summary.alerts.length, 1)
  assert.equal(summary.alerts[0].code, 'daily-cost-high')
  // 提醒与卡片用的是同一份账本（口径不可能对不上）
  assert.match(summary.alerts[0].detail, new RegExp(`¥${summary.today.cost.toFixed(2)}`))
})

test('费用构成：命中 + 未命中 + 输出 恒等于总额', async () => {
  const now = Date.now()
  const store = makeStore({
    s1: [message(1, now, { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500 })],
  })
  const summary = await store.summary({})
  const today = summary.today
  const sum = today.hitCost + today.missCost + today.outputCost
  // 三项相加必须等于总额：这是面板上「可对账」的前提（数字差一点用户就会发现）
  assert.ok(Math.abs(sum - today.cost) < 1e-6, `三项之和 ${sum} 应等于总额 ${today.cost}`)
  assert.ok(today.hitCost > 0, '命中部分也有钱，只是单价低')
  assert.ok(today.missCost > 0)
  assert.ok(today.outputCost > 0)
  // 9000 命中 vs 1000 未命中：命中量是未命中的 9 倍，但金额更低（单价 1/50）
  assert.ok(today.hitCost < today.missCost)
})

test('未认识的模型：不猜价，只统计 token，并列出是哪些模型', async () => {
  const now = Date.now()
  const store = makeStore({
    s1: [
      message(1, now, { inputTokens: 1000, outputTokens: 200 }, { model: 'some-unknown-model' }),
      message(2, now, { inputTokens: 500, outputTokens: 100 }, { model: 'deepseek-flash' }),
    ],
  })
  const summary = await store.summary({})
  const total = summary.total
  // 未知模型的 token 照常统计
  assert.equal(total.tokens, 1000 + 200 + 500 + 100)
  assert.equal(total.costComplete, false, '有未定价模型时金额不完整')
  assert.deepEqual(total.unpricedModels, ['deepseek/some-unknown-model'])
  assert.ok(total.unpricedTokens > 0)
  // 已知模型那部分仍然算出金额；未知部分不参与
  assert.ok(total.cost > 0)

  // 全都未知：金额为 0 且明确标记未定价（不是「免费」）
  const onlyUnknown = makeStore({
    s1: [message(1, now, { inputTokens: 10, outputTokens: 1 }, { model: 'mystery' })],
  })
  const summary2 = await onlyUnknown.summary({})
  assert.equal(summary2.total.cost, 0)
  assert.equal(summary2.total.costComplete, false)
  assert.deepEqual(summary2.total.unpricedModels, ['deepseek/mystery'])
  assert.equal(summary2.total.avgCostPerCall, null)
})

test('按模型分组：按日与按小时都能拆出模型', async () => {
  const now = Date.now()
  const store = makeStore({
    s1: [
      message(1, now, { inputTokens: 100, outputTokens: 10 }, { model: 'deepseek-flash' }),
      message(2, now, { inputTokens: 200, cacheReadTokens: 300, outputTokens: 20 }, { model: 'deepseek-v4-pro' }),
      message(3, now, { inputTokens: 50, outputTokens: 5 }, { model: 'other-x' }),
    ],
  })
  const summary = await store.summary({})
  const today = summary.today.date ?? new Date(now).toISOString().slice(0, 10)
  const row = summary.byDayModel.find((item) => item.models.length > 0)
  assert.ok(row, '应有按日 × 模型的分组')
  const keys = row.models.map((model) => model.key)
  assert.deepEqual(keys.sort(), ['deepseek/deepseek-flash', 'deepseek/deepseek-v4-pro', 'deepseek/other-x'])
  // 各模型的 token 之和必须等于当日总量（分组不能少算或多算）
  const sum = row.models.reduce((acc, model) => acc + model.input + model.cacheRead + model.output, 0)
  assert.equal(sum, summary.today.tokens)
  // 按小时同样能拆
  const hourRow = summary.hoursByModel.find((item) => item.models.length > 0)
  assert.ok(hourRow)
  const hourSum = hourRow.models.reduce((acc, model) => acc + model.input + model.cacheRead + model.output, 0)
  assert.equal(hourSum, summary.today.tokens)
})

test('运行态诊断：把版本号与按模型分组写进文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-diag-'))
  const file = join(dir, 'diag.json')
  const now = Date.now()
  const store = makeStore(
    { s1: [message(1, now, { inputTokens: 100, outputTokens: 10 }, { model: 'deepseek-flash' })] },
    { debugFile: file },
  )
  await store.summary({})
  // 写盘是异步的：等一拍再读
  await new Promise((resolve) => setTimeout(resolve, 120))
  const payload = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(payload.kind, 'summary-diagnostics')
  assert.equal(payload.version, '0.0.0-test')
  assert.equal(payload.hasByDayModel, true)
  assert.equal(payload.dayModelEntries, 1)
  assert.ok(payload.totalTokens > 0)
})

test('余额差分反推实测扣费：下降算消耗、上升算充值', () => {
  // 100 → 94（消耗 6）→ 120（充值 26）：净消耗只有 6，充值不算消耗。
  const result = spentFromSamples([
    { at: 1, total: 100 },
    { at: 2, total: 94 },
    { at: 3, total: 120 },
  ])
  assert.equal(result.spent, 6)
  assert.equal(result.samples, 2)
  assert.equal(result.available, true)
  assert.equal(result.recharged, true, '期间充值要标出来')

  // 只有一个样本时没有差分可言
  const single = spentFromSamples([{ at: 1, total: 100 }])
  assert.equal(single.available, false)
  assert.equal(single.spent, 0)

  // 连续下降累加
  const down = spentFromSamples([
    { at: 1, total: 100 },
    { at: 2, total: 95 },
    { at: 3, total: 90 },
  ])
  assert.equal(down.spent, 10)
  assert.equal(down.recharged, false)
})

test('模型指纹：渠道、身份、能力三组判定', () => {
  // ① 官方直连 + 现行模型名 + 高缓存命中 → 官方
  const official = fingerprintOf('deepseek/deepseek-flash', {
    input: 200_000, cacheRead: 60_000_000, output: 150_000, calls: 200,
  })
  assert.equal(official.channel, 'official')
  assert.equal(official.identity, 'official-model')
  assert.equal(official.verdict, 'official')
  assert.equal(official.priced, true)
  assert.equal(official.capabilities.caching, 'strong')
  assert.ok(official.capabilities.cacheRate > 0.99)

  // ② 官方旧名 → 别名，按脚注计入 flash
  const alias = fingerprintOf('deepseek/deepseek-chat', { input: 100, cacheRead: 900, output: 50 })
  assert.equal(alias.identity, 'alias')
  assert.equal(alias.canonical, 'deepseek-flash')
  // 别名也是真的（官方旧名按脚注计入），但标签要说清它其实是 flash
  assert.equal(alias.authenticity, 'genuine')
  assert.equal(alias.verdict, 'official')
  assert.match(alias.label, /官方别名 → deepseek-flash/)

  // ③ 第三方渠道却挂着 DeepSeek 的名字：算「冒名」（名字是真的，来源不可信）
  const thirdParty = fingerprintOf('openrouter/deepseek/deepseek-flash', {
    input: 1000, cacheRead: 0, output: 500,
  })
  assert.equal(thirdParty.channel, 'third-party')
  assert.equal(thirdParty.authenticity, 'claimed')
  assert.equal(thirdParty.verdict, 'claimed')
  assert.equal(thirdParty.tone, 'warn')

  // ④ 官方渠道但型号不认识 → 没价
  const unknownModel = fingerprintOf('deepseek/some-new-model', { input: 100, output: 10 })
  assert.equal(unknownModel.identity, 'unknown-model')
  assert.equal(unknownModel.priced, false)
  assert.equal(unknownModel.verdict, 'unknown-model')

  // ⑤ 官方渠道 + 输入很大却零命中 → 疑似转发
  const suspect = fingerprintOf('deepseek/deepseek-flash', {
    input: 50_000, cacheRead: 0, output: 1000,
  })
  assert.equal(suspect.verdict, 'suspect-forwarded')
  assert.equal(suspect.capabilities.caching, 'none')

  // ⑥ 小输入零命中不算可疑：没有可命中的前缀很正常
  const small = fingerprintOf('deepseek/deepseek-flash', { input: 100, cacheRead: 0, output: 10 })
  assert.notEqual(small.verdict, 'suspect-forwarded')

  // ⑦ 推理 token 占比与每请求输出
  const reasoning = fingerprintOf('deepseek/deepseek-v4-pro', {
    input: 100, output: 1000, reasoning: 400, calls: 10,
  })
  assert.equal(reasoning.capabilities.reasoning, 'on')
  assert.equal(reasoning.capabilities.reasoningShare, 0.4)
  assert.equal(reasoning.capabilities.outputPerCall, 100)
})

test('模型指纹：官方 provider 是 deepseek-account，第三方冒名能识别', () => {
  // 真实数据里的 provider 名是 deepseek-account（DSH 的官方账户服务），
  // 之前只认 deepseek，把官方误判成了第三方。
  const official = fingerprintOf('deepseek-account/deepseek-flash', {
    input: 200_000, cacheRead: 60_000_000, output: 150_000, calls: 200,
  })
  assert.equal(official.channel, 'official')
  assert.equal(official.authenticity, 'genuine')
  assert.equal(official.verdict, 'official')
  assert.equal(official.tone, 'ok')

  // 第三方挂着 DeepSeek 的名字：名字是真的，来源不可信 —— 这就是「真假」
  const claimed = fingerprintOf('skay-ai/deepseek-flash', {
    input: 1000, cacheRead: 0, output: 500,
  })
  assert.equal(claimed.channel, 'third-party')
  assert.equal(claimed.authenticity, 'claimed')
  assert.equal(claimed.verdict, 'claimed')
  assert.equal(claimed.tone, 'warn')
  assert.match(claimed.label, /冒名/)

  // 第三方 + 非 DeepSeek 型号：纯第三方模型
  const foreign = fingerprintOf('skay-ai/minimax-m3.1-flash-free', {
    input: 1000, cacheRead: 0, output: 500,
  })
  assert.equal(foreign.authenticity, 'foreign')
  assert.equal(foreign.verdict, 'third-party')

  // 官方渠道的陌生型号：官方新型号，不是第三方
  const officialNew = fingerprintOf('deepseek-account/brand-new', { input: 10, output: 1 })
  assert.equal(officialNew.authenticity, 'official-new')
  assert.equal(officialNew.verdict, 'unknown-model')
})

test('形象用真实图片：DeepSeek 用官方像素鲸鱼图集，用户配图优先', async () => {
  const { avatarKindOf, avatarOf, whaleFrameStyle, WHALE_GIRL_ART, OFFICIAL_WHALE_ATLAS } = await import('../lib/avatars.js')
  // DeepSeek 官方 → 官方像素鲸鱼图集（真实 webp）
  const whale = avatarKindOf({ provider: 'deepseek-account', model: 'deepseek-flash', authenticity: 'genuine' })
  assert.equal(whale, 'whale')
  const shape = avatarOf('deepseek-account/deepseek-flash', { provider: 'deepseek-account', authenticity: 'genuine' })
  // 默认形象是鲸鱼娘立绘（社区二创真实图片，raw 直链引用）
  assert.equal(shape.image, WHALE_GIRL_ART)
  assert.match(WHALE_GIRL_ART, /dsh-deep-whale.*neutral\.png$/)
  assert.equal(shape.frame, null, '立绘是整张图，不是图集帧')

  // MiniMax → 月半猫族，但没有内置图片（版权），显示文字徽标
  const cat = avatarKindOf({ provider: 'skay-ai', model: 'minimax-m3.1-flash-free', authenticity: 'foreign' })
  assert.equal(cat, 'cat')
  const catShape = avatarOf('skay-ai/minimax-m3.1-flash-free', { provider: 'skay-ai', model: 'minimax-m3.1-flash-free' })
  assert.equal(catShape.image, null)
  assert.ok(catShape.badge.text.length > 0)

  // 用户配的图优先
  const custom = avatarOf('skay-ai/minimax-m3.1-flash-free', { provider: 'skay-ai' }, { 'skay-ai/minimax-m3.1-flash-free': 'https://example.com/cat.png' })
  assert.equal(custom.image, 'https://example.com/cat.png')

  // 图集裁帧：CSS sprite 定位
  const style = whaleFrameStyle(0)
  assert.match(style.backgroundImage, /breach-atlas.*\.webp/)
  assert.equal(style.backgroundSize, '1200% 1200%')
  assert.equal(style.backgroundPosition, '0% 0%')
})