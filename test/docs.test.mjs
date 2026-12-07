import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_QUERY, isOfficialUrl, registerHealthRoute, searchDocs } from '../lib/docs.js'

test('只认 deepseek 官方域名', () => {
  assert.equal(isOfficialUrl('https://api-docs.deepseek.com/zh-cn/quick_start/pricing/'), true)
  assert.equal(isOfficialUrl('https://platform.deepseek.com/usage'), true)
  assert.equal(isOfficialUrl('https://www.deepseek.com/'), true)
  assert.equal(isOfficialUrl('https://deepseek.com/faq'), true)
  assert.equal(isOfficialUrl('https://blog.example.com/deepseek-pricing'), false)
  assert.equal(isOfficialUrl('https://deepseek.com.evil.example/'), false)
  assert.equal(isOfficialUrl('not a url'), false)
})

test('搜索只保留官方站点结果', async () => {
  const web = {
    async search(request) {
      assert.match(request.query, /DeepSeek 官方$/)
      return {
        truncated: false,
        sources: [
          { url: 'https://api-docs.deepseek.com/quick_start/pricing/', title: '模型 & 价格', snippet: '价格表' },
          { url: 'https://blog.example.com/x', title: '第三方解读', snippet: '不算' },
        ],
      }
    },
  }
  const result = await searchDocs({ getWeb: () => web }, '价格')
  assert.equal(result.ok, true)
  assert.equal(result.sources.length, 1)
  assert.equal(result.fallback, false)
  assert.equal(result.sources[0].title, '模型 & 价格')
})

test('官方结果为空时回退通用结果并标记 fallback', async () => {
  const web = {
    async search() {
      return {
        truncated: true,
        sources: [{ url: 'https://blog.example.com/x', title: '第三方解读', snippet: '内容' }],
      }
    },
  }
  const result = await searchDocs({ getWeb: () => web }, '峰谷')
  assert.equal(result.ok, true)
  assert.equal(result.fallback, true)
  assert.equal(result.truncated, true)
  assert.equal(result.sources.length, 1)
})

test('空关键词用默认检索词', async () => {
  let seen
  const web = {
    async search(request) {
      seen = request.query
      return { truncated: false, sources: [] }
    },
  }
  await searchDocs({ getWeb: () => web }, '   ')
  assert.equal(seen, `${DEFAULT_QUERY} DeepSeek 官方`)
})

test('宿主没有 web 服务时返回结构化错误', async () => {
  const result = await searchDocs({ getWeb: () => undefined }, '价格')
  assert.equal(result.ok, false)
  assert.equal(result.error, 'web-unavailable')
})

test('健康检查路由注册为需要认证的精确路由', () => {
  let route
  registerHealthRoute({ webServer: { register: (r) => { route = r; return () => {} } }, getWeb: () => ({ search() {} }) })
  assert.equal(route.kind, 'exact')
  assert.equal(route.auth, 'required')
  assert.equal(typeof route.resource, 'function')
})
