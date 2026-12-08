# dsh-balance-meter

DeepSeek Harness 的**余额与用量**插件：会话页底部一行小条，点开右侧整合面板，看余额、用量明细与 DeepSeek 官方资料。

- **余额**：优先复用 DSH 已登录的 DeepSeek 账户（`deepseekAccount.getBalance`），显示充值余额与赠送余额；没登录时可以配对 `apiKey` 走官方 `/user/balance`。
- **用量**：本会话 / 今日 / 本月 / 全部历史，token 分未命中输入、缓存命中输入、缓存写入、输出、推理；按模型拆分；近 14 天柱状图。0.23.0 起再给出**今日按小时分布**、**会话排行 Top N**、**逐轮 / 逐消息明细表**。
- **缓存命中率**：按官方口径 `prompt_cache_hit_tokens / (hit + miss)`，四张卡片与导出里都有百分比。
- **峰谷花费拆分**：分别给出高峰时段与空闲时段各花了多少钱、占多少 token（同一份用量只会落进其中一个时段）。
- **导出**：按日 / 按模型 / 按会话 / 按小时 / 按轮的 CSV，以及全量 JSON；可直接保存进用户可见的下载目录。
- **官方资料搜索**：面板里可直接搜 DeepSeek 官方价格、峰谷、账单规则（复用 DSH 的联网搜索，只保留 deepseek 官方域名的结果）。
- **费用**：优先用**从官方价格页实时抓取**的价格（启动后自动同步、每 6 小时刷新、面板里可手动「同步官方价格」）；抓取失败才回退到内置价，面板会写明当前来源。
- **费用口径**：按 **DeepSeek 官方现价** 计费 —— 不同模型不同单价、缓存命中/未命中/输出分开算，并按北京时间区分高峰/空闲（空闲价 = 高峰价的一半，高峰为周一至周五 9:00-12:00、14:00-18:00，其余时段含周末与法定节假日全天空闲）。没有价格的第三方模型只统计 token，不编金额。

数据全部本地计算：Host 侧启动时扫一遍本地会话日志（`sessionQuery`），之后靠 `session/event` 增量累加，**不联网、不上传**；唯一的外呼是余额查询（账户服务或你配的 API Key）。

## 界面

| 位置 | 内容 |
| --- | --- |
| 每轮对话尾部 | `本轮 12.3k tok · ≈¥0.02`（该轮所有请求合计） |
| 每条助手消息的动作行 | `3.1k tok · ¥0.004`（这一条消息的用量，悬停看输入/输出/缓存明细） |
| ~~输入框上方胶囊~~ | 0.12.0 起移除：余额与会话用量只在底部入口显示一次 |
| 会话页最底部入口 | 一行小条：余额 · 本会话 tok · 当前高峰/空闲，点击打开整合面板 |
| 右侧面板 | 余额卡片 → 会话统计（上下文/命中率/轮步耗时）→ 诊断 → 本会话/今日/本月/全部四张卡（每张再拆「命中 · 未命中 · 输出 · 次数」与「命中率 · 均次成本」）→ 峰谷花费 → 今日按小时（分段柱 + 最忙小时 + 点柱看明细）→ 按日趋势（7/14/30 天可切）→ 会话排行（今日/本月/全部）→ 按模型 / 计费单价 / 官方资料 → 逐轮与逐消息明细 → 导出 |

### 图表

两张图都是**堆叠柱**：一根柱按「缓存命中 / 未命中 / 输出」三段上色，高度是 token 总量。

- **今日按小时**：24 格，轴标每 6 小时；柱顶摘要给出`累计 · 金额 · 最忙小时 · 当前小时`；当前小时高亮；点柱展开该小时的 token 拆分、命中率、峰谷金额。
- **按日趋势**：7 / 14 / 30 天可切（数据来自 `historyDays` 窗口）；摘要给出`合计 · 金额 · 日均 · 最高那天`；虚线是均值水平；每根柱子点开看该日明细，再点一次收起。
- 图例固定三段色；柱子上的 `title` 在桌面端悬停可见完整明细（日期、tok、命中/未命中/输出、金额、命中率、请求数、峰谷）。

## 安装

插件包只有源码 ESM + 一个手写的浏览器半，没有构建步骤、没有 native 依赖。

```bash
# npm 包（发布后）
dsh plugin --profile ondevice add dsh-balance-meter

# 或 GitHub 仓库
dsh plugin --profile ondevice add github:<owner>/dsh-balance-meter
```

装完**重启 DSHM** 才会挂载（重启前插件列表里看不到它属于正常现象）。

## 配置

`cordis.patch.yml` 顶层行带 `config`，可以在「设置 → 插件」里改：

```yaml
config:
  apiKey: ""                     # 没登录账户时用它查 /user/balance
  apiBase: "https://api.deepseek.com"
  maxSessions: 800               # 首次全量扫描最多读多少个会话
  historyDays: 30                # 面板「近 14 天」以外的历史窗口
  topModels: 8                   # 按模型拆分最多显示几个
  topSessions: 8                 # 会话排行最多显示几个（0.23.0）
  holidays: []                   # 法定节假日（北京时间 YYYY-MM-DD），按空闲价
  priceOverrides:                # 覆盖单个模型的官方价（元/百万 token，不分峰谷）
    deepseek/deepseek-flash: { cacheHit: 0.02, cacheMiss: 1, output: 4 }
  # price:                       # 可选：显式统一价，覆盖所有模型且不分峰谷
  #   cacheHit: 0.2
  #   cacheMiss: 2
  #   output: 3
```

全部字段都有默认值，`config: {}` 即可用。

## 路由

| 路由 | 说明 |
| --- | --- |
| `GET /dsh-balance-meter/api/summary?session=<id>` | 面板与底部入口的数据源（余额、四张卡、小时、排行、明细、导出入口） |
| `GET /dsh-balance-meter/api/export?format=csv\|json&scope=days\|models\|sessions\|hours\|turns` | 导出文本；`&save=1` 时直接写进下载目录并返回真实路径 |
| `GET /dsh-balance-meter/api/docs?q=<关键词>` | 官方资料搜索（联网搜索 + 官方域名过滤） |
| `GET /dsh-balance-meter/api/pricing` | 当前价格与来源；`?refresh=1` 立即抓一次官方价格页 |
| `GET /dsh-balance-meter/api/health` | 自检：路由是否活着、宿主有没有联网搜索服务 |

导出写盘目录按顺序取 `DSHM_PUBLIC_DOWNLOAD`（端侧认领的用户可见目录）→ `DSHM_WORKSPACE_DIR` → 进程 cwd，取第一个存在的路径；都不存在时如实报错，不拼一个假目录。

## 结构

```
lib/index.js      Host 入口（cordis 插件）：预热扫描、增量监听、注册路由
lib/store.js      用量账本：扫描会话日志、seq 去重、余额解析、summary/export 组装
lib/aggregate.js  纯函数：usage 提取、按日/小时/模型/会话/轮累加、命中率、CSV 渲染
lib/pricing.js    官方价表、峰谷判定、按 split 计价（总额与峰谷两段）
lib/price-sync.js 抓官方价格页并解析（失败回退内置价）
lib/route.js      只读路由：summary + export（CSV/JSON，可落盘）
lib/docs.js       只读路由：docs（联网搜索 + 官方域名过滤）、health
lib/client.js     浏览器半（手写 __ModuleLoader__ CJS 形态，无构建）：底部入口、每条消息用量、整合面板
test/             node --test：账本逻辑、峰谷计价、导出、客户端注册与渲染
```

## 口径

- `input` 按 provider 给的 `inputTokens` 原样累加；计费时把 `cacheReadTokens` 视作命中部分、其余视作未命中（DSH 的 TokenUsage 是互斥口径）。
- **命中率** = `cacheRead / (input + cacheRead)`；没有输入时显示 `—` 而不是 0%（没发生请求与全未命中是两件事）。
- **峰谷金额**由每个模型各自的峰谷单价分别累加得出，所以「高峰金额 + 空闲金额」恒等于总额；同为 1k token，高峰时段花的是空闲时段的两倍。
- 价格默认来自 DeepSeek 官方「模型 & 价格」页的**实时抓取**（`lib/price-sync.js` 解析表格；内置表只是兜底）：`deepseek-flash` 空闲 0.02/1/4、`deepseek-v4-pro` 空闲 0.15/4.5/13.5（缓存命中/未命中/输出，元每百万 token），高峰 ×2。旧模型名（`deepseek-chat`、`deepseek-reasoner`、`deepseek-v4-flash`）按官方脚注并入 flash。
- 每条消息按它**自己发生的时间**判定峰谷，所以同一天的金额会随峰谷变化；法定节假日列表默认空，可自行配置。
- **今日按小时**只保留最近 3 天的小时桶（`HOUR_DAYS_KEPT`）：小时粒度比按日大 24 倍，留几天够跨天展示即可。
- **会话排行**按累计 token 降序；「今日 / 本月」按每个会话的**最后活跃时间**切分，不是按用量发生时间切分（会话桶本身不按日拆分）。
- **明细表**只保留最近 500 条消息（`MAX_STEPS_PER_SESSION`），面板上按轮折叠、最多展开最近 40 轮。
- **导出**不裁剪：`topModels` / `topSessions` / `historyDays` 只是界面限制，导出的 CSV/JSON 是全量。
- 「全部历史」只覆盖本机保留的会话日志；`maxSessions` 默认 800，超出部分不参与统计。会话被归档/删除后，下次启动扫描就不再计入。

## 测试

```bash
node --test test/*.test.mjs
```

## 变更

- **0.23.1**：图表换成堆叠分段柱（命中/未命中/输出三色）+ 图例；按日趋势支持 7/14/30 天切换；每张图加摘要（合计/金额/日均或最忙小时/峰值）与均值虚线；点柱子看该日或该小时的明细；`__chart` 辅助函数可单测。
- **0.23.0**：四张卡拆出命中/未命中/输出/次数与命中率、均次成本；今日按小时分布；峰谷花费拆分；会话排行 Top N（带会话标题，取自日志里的 `session/title` 事件）；逐轮/逐消息明细表；CSV/JSON 导出（可直存下载目录）。新增 `topSessions` 配置。
- **0.12.0**：移除输入框上方胶囊，余额与会话用量只在底部入口显示一次。

## License

MIT
