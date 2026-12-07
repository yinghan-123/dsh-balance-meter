/**
 * 官方价格同步：抓 DeepSeek 官方价格页 → 解析成模型单价 → 供计费使用。
 *
 * 抓取优先走 DSH 自带的 `ctx.web.fetch`（可能带代理/账号鉴权），失败再退回
 * Node 的全局 fetch。解析失败时保留上一次成功的结果，从未成功过就用内置价，
 * 界面上会明确标注当前用的是哪一套。
 *
 * @module dsh-balance-meter/price-sync
 */

import { writeFile } from 'node:fs/promises'

import { parseOfficialPricing } from './pricing.js'

/** 官方价格页。 */
export const PRICING_URL = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/'

/** 价格查询/同步路由。 */
export const PRICING_PATH = '/dsh-balance-meter/api/pricing'

/** 自动刷新间隔：6 小时。 */
const REFRESH_MS = 6 * 3600 * 1000

/**
 * @param {{
 *   getWeb: () => any,
 *   logger?: { warn: (...a: unknown[]) => void },
 * }} deps
 */
export function createPriceSync({ getWeb, logger, debugFile }) {
  /** 把一次同步的完整诊断写到文件，方便外部排查（写失败就算了）。 */
  async function dumpDebug(record) {
    if (!debugFile) return
    try {
      await writeFile(debugFile, JSON.stringify({ at: Date.now(), ...record }, null, 2), 'utf8')
    } catch {
      /* 调试文件写不了不影响功能 */
    }
  }

  /** @type {{ models: any, fetchedAt: number, sourceUrl: string, ok: boolean, error: string | null, fetching: boolean }} */
  let state = {
    models: null,
    fetchedAt: 0,
    sourceUrl: PRICING_URL,
    ok: false,
    error: null,
    fetching: false,
    // 分步诊断：web 抓取 / Node 抓取 / 字节数 / 解析结果，失败时据此定位。
    details: { web: null, node: null, bytes: 0, parse: null },
  }
  let inflight = null
  let timer = null

  async function fetchViaWeb() {
    const web = getWeb()
    if (!web || typeof web.fetch !== 'function') return null
    const result = await web.fetch(
      { url: PRICING_URL },
      typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(30_000) : undefined,
    )
    const body = result?.body
    if (!body || typeof body.content !== 'string') return null
    return body.content
  }

  async function fetchViaNode() {
    if (typeof fetch !== 'function') return null
    const response = await fetch(PRICING_URL, {
      headers: { 'user-agent': 'dsh-balance-meter (dsh plugin)', accept: 'text/html' },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(30_000) : undefined,
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.text()
  }

  /** 抓一次并解析；成功与否都返回最新状态。 */
  function refresh() {
    if (inflight) return inflight
    state = { ...state, fetching: true }
    inflight = (async () => {
      const startedAt = Date.now()
      const details = { web: null, node: null, bytes: 0, parse: null }
      let html = null
      try {
        html = await fetchViaWeb()
        details.web = html ? 'ok' : 'empty'
      } catch (cause) {
        details.web = `error:${cause?.code ?? cause?.message ?? cause}`
      }
      if (!html) {
        try {
          html = await fetchViaNode()
          details.node = html ? 'ok' : 'empty'
        } catch (cause) {
          details.node = `error:${cause?.message ?? cause}`
        }
      }
      if (html) details.bytes = html.length

      const models = html ? parseOfficialPricing(html) : null
      details.parse = Boolean(models)
      if (models) {
        state = {
          models,
          fetchedAt: Date.now(),
          sourceUrl: PRICING_URL,
          ok: true,
          error: null,
          fetching: false,
          details,
        }
      } else {
        const error = `web=${details.web ?? 'skip'} · node=${details.node ?? 'skip'} · bytes=${details.bytes} · parse=${details.parse}`
        state = {
          ...state,
          // 解析失败时保留上一次成功的 models（fetchedAt 不变），只记录诊断。
          ok: false,
          error,
          fetching: false,
          details,
        }
        logger?.warn?.('dsh-balance-meter: official pricing sync failed', error)
      }
      await dumpDebug({ phase: 'refresh', ms: Date.now() - startedAt, ok: state.ok, details, error: state.error })
      inflight = null
      return state
    })()
    return inflight
  }

  function current() {
    return state
  }

  /** 定时刷新：启动后 4s 跑第一次，此后每 6 小时一次。 */
  function start() {
    if (timer !== null) return () => {}
    const first = setTimeout(() => {
      refresh().catch(() => {})
    }, 4_000)
    first.unref?.()
    timer = setInterval(() => {
      refresh().catch(() => {})
    }, REFRESH_MS)
    timer.unref?.()
    return () => {
      clearTimeout(first)
      clearInterval(timer)
      timer = null
    }
  }

  /** 记录浏览器发来的价格请求，便于区分「按钮没到」与「抓取失败」。 */
  async function noteRequest(method, refreshRequested) {
    await dumpDebug({ phase: 'http', method, refreshRequested, state: { ok: state.ok, error: state.error } })
  }

  return { refresh, current, start, noteRequest, url: PRICING_URL }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * 价格查询（GET）与手动同步（POST）。
 * @param {{ webServer: { register: (route: object) => () => void }, priceSync: ReturnType<typeof createPriceSync> }} deps
 */
export function registerPricingRoute({ webServer, priceSync }) {
  return webServer.register({
    kind: 'exact',
    path: PRICING_PATH,
    auth: 'required',
    async resource(request) {
      try {
        // 按钮用 GET ?refresh=1 触发，POST 也兼容（有些宿主对非 GET 路由更严格）。
        let refreshRequested = request.method === 'POST'
        try {
          if (new URL(request.url).searchParams.get('refresh') === '1') refreshRequested = true
        } catch {
          /* 忽略 URL 解析失败 */
        }
        await priceSync.noteRequest?.(request.method ?? 'GET', refreshRequested)
        if (refreshRequested) await priceSync.refresh()
        const state = priceSync.current()
        return jsonResponse({
          ok: state.ok,
          fetchedAt: state.fetchedAt,
          sourceUrl: state.sourceUrl,
          error: state.error,
          fetching: state.fetching,
          models: state.models,
        })
      } catch (error) {
        return jsonResponse({ ok: false, error: String(error?.message ?? error) }, 500)
      }
    },
  })
}
