/**
 * 模型指纹的实测事实：端点主机、端点目录、端点元数据。
 *
 * 这些是这个插件最核心的改动——指纹不再是「按名字猜」，而是问宿主拿事实。
 * 事实拿不到时退回行为特征推断，并如实标「未实测」。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createIdentityProbe, endpointKindOf, hostOf } from '../lib/identity.js'
import { fingerprintOf, splitModelKey } from '../lib/fingerprint.js'

test('hostOf：取主机名，非法输入不抛错', () => {
  assert.equal(hostOf('https://api.deepseek.com'), 'api.deepseek.com')
  assert.equal(hostOf('https://API.DeepSeek.COM/v1'), 'api.deepseek.com')
  assert.equal(hostOf('not a url'), null)
  assert.equal(hostOf(''), null)
  assert.equal(hostOf(undefined), null)
})

test('endpointKindOf：只有官方域名算官方', () => {
  assert.equal(endpointKindOf('api.deepseek.com'), 'official')
  assert.equal(endpointKindOf('platform.deepseek.com'), 'official')
  assert.equal(endpointKindOf('api.example.com'), 'third-party')
  assert.equal(endpointKindOf(null), 'unknown')
})

test('splitModelKey：拆 provider 与 model', () => {
  assert.deepEqual(splitModelKey('deepseek-account/deepseek-flash'), {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
  })
  assert.deepEqual(splitModelKey('bare'), { provider: 'unknown', model: 'bare' })
})

test('实测：端点主机为官方域名时，即使 provider 名不官方也判官方直连', () => {
  const facts = {
    registered: true,
    endpointHost: 'api.deepseek.com',
    endpointKind: 'official',
    endpointSource: '用户配置的 baseURL',
  }
  const print = fingerprintOf('my-gateway/deepseek-flash', { input: 100, cacheRead: 900, output: 50 }, facts)
  assert.equal(print.channel, 'official')
  assert.equal(print.authenticity, 'genuine')
  assert.equal(print.verdict, 'official')
  assert.equal(print.measured.endpointKnown, true)
  assert.equal(print.measured.endpointHost, 'api.deepseek.com')
  assert.ok(print.evidence.some((line) => line.includes('端点实测')))
})

test('实测：第三方域名挂着官方型号名 → 判冒名', () => {
  const facts = {
    registered: true,
    endpointHost: 'api.relay.example.com',
    endpointKind: 'third-party',
    endpointSource: '用户配置的 baseURL',
  }
  const print = fingerprintOf('my-gateway/deepseek-flash', { input: 100, cacheRead: 900, output: 50 }, facts)
  assert.equal(print.channel, 'third-party')
  assert.equal(print.authenticity, 'claimed')
  assert.equal(print.verdict, 'claimed')
  assert.equal(print.tone, 'warn')
  assert.ok(print.evidence.some((line) => line.includes('非官方域名')))
})

test('实测：端点目录未命中会写进证据，但不改判定', () => {
  const facts = {
    registered: true,
    endpointHost: 'api.deepseek.com',
    endpointKind: 'official',
    endpointSource: '内置默认端点',
    catalogKnown: true,
    catalogHit: false,
    catalogSize: 2,
  }
  const print = fingerprintOf('deepseek-account/deepseek-flash', { input: 10, output: 5 }, facts)
  assert.equal(print.authenticity, 'genuine')
  assert.ok(print.evidence.some((line) => line.includes('端点目录实测：未命中')))
})

test('实测：目录命中与端点元数据都写进证据', () => {
  const facts = {
    registered: true,
    endpointHost: 'api.deepseek.com',
    endpointKind: 'official',
    endpointSource: '账户路由 origin',
    catalogKnown: true,
    catalogHit: true,
    catalogSize: 3,
    resolved: { name: 'DeepSeek-V4.1-Flash-1017', context: { contextWindow: 1000000 }, reasoning: { efforts: [{ id: 'off' }, { id: 'max' }] } },
  }
  const print = fingerprintOf('deepseek-account/deepseek-flash', { input: 10, output: 5 }, facts)
  assert.ok(print.evidence.some((line) => line.includes('端点目录实测：命中')))
  assert.ok(print.evidence.some((line) => line.includes('DeepSeek-V4.1-Flash-1017')))
  assert.ok(print.evidence.some((line) => line.includes('上下文窗口 1,000,000')))
  assert.ok(print.evidence.some((line) => line.includes('推理档位 off/max')))
})

test('未实测：没有事实时退回 provider 名推断，并标明未实测', () => {
  const print = fingerprintOf('deepseek-account/deepseek-flash', { input: 100, cacheRead: 900, output: 50 })
  assert.equal(print.channel, 'official')
  assert.equal(print.measured.endpointKnown, false)
  assert.ok(print.evidence.some((line) => line.includes('未实测')))
})

test('实测优先于名字：provider 名写着 deepseek，但端点是第三方 → 判第三方', () => {
  const facts = {
    registered: true,
    endpointHost: 'gateway.internal.local',
    endpointKind: 'third-party',
    endpointSource: '用户配置的 baseURL',
  }
  const print = fingerprintOf('deepseek/deepseek-flash', { input: 10, output: 5 }, facts)
  assert.equal(print.channel, 'third-party')
  assert.equal(print.authenticity, 'claimed')
})

test('身份探测器：路由事实走本地，不需要网络', async () => {
  const probe = createIdentityProbe({
    getLlm: () => ({
      listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek Account' }],
      listConfigurableProviders: () => [
        { provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: 'ns', settingsPath: ['providers', 'x'] },
      ],
    }),
    getSettings: () => ({
      describe: () => [{ ns: 'ns', value: { providers: { x: { baseURL: 'https://api.deepseek.com/v1' } } } }],
    }),
    getAccount: () => ({ inferenceOrigin: 'https://api.deepseek.com' }),
  })
  const route = probe.routeFacts('deepseek-account')
  assert.equal(route.registered, true)
  assert.equal(route.routeName, 'DeepSeek Account')
  assert.equal(route.endpointHost, 'api.deepseek.com')
  assert.equal(route.endpointKind, 'official')
  assert.equal(route.endpointSource, '用户配置的 baseURL')
})

test('身份探测器：目录探测失败按「拿不到」处理，不当否定证据', async () => {
  const probe = createIdentityProbe({
    getLlm: () => ({
      listProviders: () => [{ id: 'x', name: 'X' }],
      listConfigurableProviders: () => [],
      listModels: async () => {
        throw new Error('未登录')
      },
    }),
  })
  const catalog = await probe.catalogOf('x')
  assert.equal(catalog.names, null)
  assert.match(catalog.error, /未登录/)
  const facts = probe.cachedFacts('x', 'm')
  assert.equal(facts.catalogKnown, false)
  assert.equal(facts.catalogHit, null)
})

test('身份探测器：端点目录为空时按拿不到处理', async () => {
  const probe = createIdentityProbe({
    getLlm: () => ({
      listProviders: () => [{ id: 'x', name: 'X' }],
      listConfigurableProviders: () => [],
      listModels: async () => [],
    }),
  })
  const catalog = await probe.catalogOf('x')
  assert.equal(catalog.names, null)
  assert.match(catalog.error, /可用目录/)
})

test('身份探测器：目录命中时给出真实命中结果', async () => {
  const probe = createIdentityProbe({
    getLlm: () => ({
      listProviders: () => [{ id: 'x', name: 'X' }],
      listConfigurableProviders: () => [],
      listModels: async () => [{ id: 'deepseek-flash' }, { id: 'other' }],
    }),
  })
  const facts = await probe.factsFor('x', 'deepseek-flash')
  assert.equal(facts.catalogKnown, true)
  assert.equal(facts.catalogHit, true)
  assert.equal(facts.catalogSize, 2)
})
