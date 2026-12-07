import test from 'node:test'
import assert from 'node:assert/strict'

import { createPriceSync } from '../lib/price-sync.js'
import { parseOfficialPricing } from '../lib/pricing.js'

/** 真实官方页面的价格表片段（2026-12）。 */
const HTML = `
<table><thead><tr><th>模型</th><th>deepseek-flash</th><th>deepseek-v4-pro</th></tr></thead>
<tbody><tr><td rowspan="6">价格</td><td rowspan="2">百万tokens输入<br>（缓存命中）</td><td>空闲时段</td><td>0.02元</td><td>0.15元</td></tr>
<tr><td>高峰时段</td><td>0.04元</td><td>0.30元</td></tr>
<tr><td rowspan="2">百万tokens输入<br>（缓存未命中）</td><td>空闲时段</td><td>1元</td><td>4.5元</td></tr>
<tr><td>高峰时段</td><td>2元</td><td>9.0元</td></tr>
<tr><td rowspan="2">百万tokens输出</td><td>空闲时段</td><td>4元</td><td>13.5元</td></tr>
<tr><td>高峰时段</td><td>8元</td><td>27.0元</td></tr>
<tr><td colspan="3">并发限制</td><td>2500</td><td>500</td></tr></tbody></table>`

test('解析官方价格页：两模型 × 空闲/高峰', () => {
  const models = parseOfficialPricing(HTML)
  assert.ok(models)
  assert.deepEqual(models['deepseek-flash'].off, { cacheHit: 0.02, cacheMiss: 1, output: 4 })
  assert.deepEqual(models['deepseek-flash'].peak, { cacheHit: 0.04, cacheMiss: 2, output: 8 })
  assert.deepEqual(models['deepseek-v4-pro'].off, { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 })
  assert.deepEqual(models['deepseek-v4-pro'].peak, { cacheHit: 0.3, cacheMiss: 9, output: 27 })
})

test('列顺序颠倒时按表头对齐模型', () => {
  const swapped = HTML
    .replace('<th>deepseek-flash</th><th>deepseek-v4-pro</th>', '<th>deepseek-v4-pro</th><th>deepseek-flash</th>')
    .replace(/<td>(0\.02|0\.04|1|2|4|8)元<\/td><td>([\d.]+)元<\/td>/g, '<td>$2元</td><td>$1元</td>')
  const models = parseOfficialPricing(swapped)
  assert.ok(models)
  assert.equal(models['deepseek-flash'].off.output, 4)
  assert.equal(models['deepseek-v4-pro'].off.output, 13.5)
})

test('页面结构不认识时返回 null', () => {
  assert.equal(parseOfficialPricing('<html>nothing here</html>'), null)
  assert.equal(parseOfficialPricing(''), null)
  assert.equal(parseOfficialPricing(null), null)
})

test('sync 成功时用实时价', async () => {
  const priceSync = createPriceSync({
    getWeb: () => ({ async fetch() { return { body: { kind: 'html', content: HTML } } } }),
  })
  const state = await priceSync.refresh()
  assert.equal(state.ok, true)
  assert.equal(state.models['deepseek-flash'].off.cacheHit, 0.02)
  assert.ok(state.fetchedAt > 0)
})

test('抓取失败时保留上一次成功的价格并记录错误', async () => {
  const realFetch = globalThis.fetch
  // 让 Node fetch 也失败，避免测试真的去抓外网。
  globalThis.fetch = async () => {
    throw new Error('node fetch down')
  }
  let fail = false
  const priceSync = createPriceSync({
    getWeb: () => ({
      async fetch() {
        if (fail) throw new Error('network down')
        return { body: { kind: 'html', content: HTML } }
      },
    }),
  })
  const first = await priceSync.refresh()
  assert.equal(first.ok, true)

  fail = true
  const second = await priceSync.refresh()
  assert.equal(second.ok, false)
  assert.match(String(second.error), /network down|fetch-failed/)
  // 旧价格仍在，计费不会突然失效。
  assert.equal(second.models['deepseek-flash'].off.cacheHit, 0.02)
  assert.equal(second.fetchedAt, first.fetchedAt)
  globalThis.fetch = realFetch
})

test('宿主没有 web 服务且 Node fetch 也失败时给出结构化状态', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('node fetch down')
  }
  const priceSync = createPriceSync({ getWeb: () => undefined })
  const state = await priceSync.refresh()
  assert.equal(state.ok, false)
  assert.equal(state.models, null)
  assert.ok(state.error)
  globalThis.fetch = realFetch
})
