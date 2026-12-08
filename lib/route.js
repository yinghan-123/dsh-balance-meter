/**
 * 浏览器半唯一的取数入口：一条只读 JSON 路由。
 * 走 `webServer.register` 而不是 typert Remote，是为了让这个插件不依赖
 * 宿主的 Remote 生成器，装在任意 0.2.x 上都能跑。
 *
 * @module dsh-balance-meter/route
 */

import { buildCsv } from './aggregate.js'

/** 路由路径；浏览器半硬编码同一常量（lib/client.js）。 */
export const SUMMARY_PATH = '/dsh-balance-meter/api/summary'

/** 导出路由：账本落成 CSV/JSON，既可回给浏览器也可直接写进下载目录。 */
export const EXPORT_PATH = '/dsh-balance-meter/api/export'

/**
 * 默认响应构造器：真机上就是原生 `Response`。
 *
 * 做成可注入是为了单测——端侧那份 node 是 `--jitless`，访问全局 `Response`
 * 会去加载 undici 的 llhttp（WebAssembly）而直接抛错。测试传一个最小替身即可，
 * 生产路径仍然走原生实现，行为不变。
 */
function defaultMakeResponse(body, init) {
  return new Response(body, init)
}

function jsonResponse(body, status = 200, makeResponse = defaultMakeResponse) {
  return makeResponse(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/**
 * @param {{
 *   webServer: { register: (route: object) => () => void },
 *   summary: (query: { sessionId?: string }) => Promise<unknown>,
 *   logger?: { warn: (...args: unknown[]) => void },
 * }} deps
 */
export function registerSummaryRoute({ webServer, summary, logger, makeResponse = defaultMakeResponse }) {
  const route = {
    kind: 'exact',
    path: SUMMARY_PATH,
    // 只给已认证的浏览器页面看；余额属于账户数据。
    auth: 'required',
    async resource(request) {
      let sessionId
      try {
        sessionId = new URL(request.url).searchParams.get('session') ?? undefined
      } catch {
        sessionId = undefined
      }
      try {
        return jsonResponse(await summary({ sessionId }), 200, makeResponse)
      } catch (error) {
        logger?.warn?.('dsh-balance-meter: summary failed', error)
        return jsonResponse(
          { error: 'summary-failed', message: String(error?.message ?? error) },
          500,
          makeResponse,
        )
      }
    },
  }
  return webServer.register(route)
}

/** 导出范围：每个 scope 对应一种标尺（按日/按模型/按会话/按小时/按轮）。 */
const EXPORT_SCOPES = ['days', 'models', 'sessions', 'hours', 'turns']

/** 各 scope 的账本列：前缀列 + 公共的 token/金额列。 */
const SCOPE_HEAD = {
  days: [{ label: '日期', value: (row) => row.date }],
  models: [{ label: '模型', value: (row) => row.key }],
  sessions: [
    { label: '会话标题', value: (row) => row.title ?? '' },
    { label: '会话 ID', value: (row) => row.sessionId },
    { label: '最后活跃', value: (row) => (row.lastAt ? new Date(row.lastAt).toISOString() : '') },
  ],
  hours: [{ label: '小时', value: (row) => `${String(row.hour).padStart(2, '0')}:00` }],
  turns: [
    { label: '轮', value: (row) => row.turn },
    { label: '时间', value: (row) => (row.at ? new Date(row.at).toISOString() : '') },
    { label: '模型', value: (row) => (row.models ?? []).join(' ') },
  ],
}

/** 公共账本列：顺序固定，表格软件里好对照。 */
const LEDGER_COLUMNS = [
  { label: '总数 tokens', value: (row) => row.tokens },
  { label: '未命中输入', value: (row) => row.input },
  { label: '缓存命中输入', value: (row) => row.cacheRead },
  { label: '缓存写入', value: (row) => row.cacheWrite },
  { label: '输出', value: (row) => row.output },
  { label: '推理', value: (row) => row.reasoning },
  { label: '请求数', value: (row) => row.calls },
  // 命中率按官方口径 hit/(hit+miss)，写成百分比数值方便直接做图。
  { label: '命中率%', value: (row) => (row.hitRate === null || row.hitRate === undefined ? '' : Math.round(row.hitRate * 1000) / 10) },
  { label: '金额(元)', value: (row) => row.cost },
  { label: '高峰金额(元)', value: (row) => row.peak?.cost ?? 0 },
  { label: '空闲金额(元)', value: (row) => row.off?.cost ?? 0 },
  { label: '高峰 tokens', value: (row) => row.peak?.tokens ?? 0 },
  { label: '空闲 tokens', value: (row) => row.off?.tokens ?? 0 },
]

/** 文件名里的时间戳：20261208-1930。 */
function stampOf(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
}

/**
 * 导出落盘目录。
 *
 * 端侧唯一「用户能看见」的目录由 ArkTS 侧认领后经 `DSHM_PUBLIC_DOWNLOAD` 传进来；
 * 没有它时退到会话工作目录，再不行退到临时目录——**每一步都是真实存在的路径**，
 * 不拼一个不存在的目录然后报一个看不懂的 ENOENT。
 */
function exportDir() {
  const candidates = [process.env.DSHM_PUBLIC_DOWNLOAD, process.env.DSHM_WORKSPACE_DIR, process.cwd()]
  return candidates.find((dir) => typeof dir === 'string' && dir.length > 0) ?? '.'
}

/**
 * 把导出文本写进用户可见目录。用 `fs/promises.writeFile` 直写，不做 chmod：
 * 端侧 hmdfs 上 chmod 会 EPERM（见 DSHM 的 fs 后端注释），而这里只是一次性产物。
 */
async function saveExportFile(filename, text) {
  const { writeFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const dir = exportDir()
  const path = join(dir, filename)
  await writeFile(path, text, 'utf8')
  return { path, bytes: Buffer.byteLength(text, 'utf8') }
}

/**
 * @param {{
 *   webServer: { register: (route: object) => () => void },
 *   exportSnapshot: (query: { sessionId?: string }) => Promise<any>,
 *   logger?: { warn: (...args: unknown[]) => void },
 * }} deps
 */
export function registerExportRoute({ webServer, exportSnapshot, logger, makeResponse = defaultMakeResponse }) {
  const route = {
    kind: 'exact',
    path: EXPORT_PATH,
    auth: 'required',
    async resource(request) {
      let params
      try {
        params = new URL(request.url).searchParams
      } catch {
        params = new URLSearchParams()
      }
      const format = params.get('format') === 'json' ? 'json' : 'csv'
      const rawScope = params.get('scope') ?? 'days'
      const scope = EXPORT_SCOPES.includes(rawScope) ? rawScope : 'days'
      const save = params.get('save') === '1'
      const sessionId = params.get('session') ?? undefined

      try {
        const snapshot = await exportSnapshot({ sessionId })
        const filename = `dsh-balance-meter-${format === 'json' ? 'all' : scope}-${stampOf()}.${format === 'json' ? 'json' : 'csv'}`
        const text =
          format === 'json'
            ? JSON.stringify(snapshot, null, 2)
            : buildCsv([...(SCOPE_HEAD[scope] ?? []), ...LEDGER_COLUMNS], snapshot[scope] ?? [])

        if (save) {
          try {
            const saved = await saveExportFile(filename, text)
            return jsonResponse({ ok: true, ...saved, filename }, 200, makeResponse)
          } catch (error) {
            logger?.warn?.('dsh-balance-meter: export save failed', error)
            return jsonResponse({ ok: false, error: String(error?.message ?? error) }, 200, makeResponse)
          }
        }

        return makeResponse(text, {
          status: 200,
          headers: {
            'content-type': format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
            'cache-control': 'no-store',
            // 自定义头给浏览器半读文件名（它比解析 content-disposition 稳）。
            'x-dsh-export-filename': filename,
            'content-disposition': `attachment; filename="${filename}"`,
          },
        })
      } catch (error) {
        logger?.warn?.('dsh-balance-meter: export failed', error)
        return jsonResponse({ ok: false, error: String(error?.message ?? error) }, 500, makeResponse)
      }
    },
  }
  return webServer.register(route)
}
