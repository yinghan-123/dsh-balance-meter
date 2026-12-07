# dsh-balance-meter

DeepSeek Harness 的**余额与用量**插件：输入框下方一条常驻胶囊，侧栏底部一个入口，点开右侧面板看明细。

- **余额**：优先复用 DSH 已登录的 DeepSeek 账户（`deepseekAccount.getBalance`），显示充值余额与赠送余额；没登录时可以配对 `apiKey` 走官方 `/user/balance`。
- **用量**：本会话 / 今日 / 本月 / 全部历史，token 分输入、输出、缓存命中、缓存写入、推理；按模型拆分；近 14 天柱状图。
- **官方资料搜索**：面板里可直接搜 DeepSeek 官方价格、峰谷、账单规则（复用 DSH 的联网搜索，只保留 deepseek 官方域名的结果）。
- **费用**：优先用**从官方价格页实时抓取**的价格（启动后自动同步、每 6 小时刷新、面板里可手动「同步官方价格」）；抓取失败才回退到内置价，面板会写明当前来源。
- **费用口径**：按 **DeepSeek 官方现价** 计费 —— 不同模型不同单价、缓存命中/未命中/输出分开算，并按北京时间区分高峰/空闲（空闲价 = 高峰价的一半，高峰为工作日 9:00-12:00、14:00-18:00，其余时段含周末与法定节假日全天空闲）。没有价格的第三方模型只统计 token，不编金额。

数据全部本地计算：Host 侧启动时扫一遍本地会话日志（`sessionQuery`），之后靠 `session/event` 增量累加，**不联网、不上传**；唯一的外呼是余额查询（账户服务或你配的 API Key）。

## 界面

| 位置 | 内容 |
| --- | --- |
| 每轮对话尾部 | `本轮 12.3k tok · ≈¥0.02`（该轮所有请求合计） |
| 每条助手消息的动作行 | `3.1k tok · ¥0.004`（这一条消息的用量，悬停看输入/输出/缓存明细） |
| ~~输入框上方胶囊~~ | 0.12.0 起移除：余额与会话用量只在底部入口显示一次 |
| 会话页最底部入口 | 一行小条：余额 · 本会话 tok，点击打开整合面板（用量 + 官方资料搜索） |
| 右侧面板 | 余额卡片、本会话/今日/本月/全部四格、近 14 天柱状图、按模型拆分、刷新 |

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
  topModels: 8
  holidays: []                   # 法定节假日（北京时间 YYYY-MM-DD），按空闲价
  priceOverrides:                # 覆盖单个模型的官方价（元/百万 token，不分峰谷）
    deepseek/deepseek-flash: { cacheHit: 0.02, cacheMiss: 1, output: 4 }
  # price:                       # 可选：显式统一价，覆盖所有模型且不分峰谷
  #   cacheHit: 0.2
  #   cacheMiss: 2
  #   output: 3
```

全部字段都有默认值，`config: {}` 即可用。

## 结构

```
lib/index.js      Host 入口（cordis 插件）：预热扫描、增量监听、注册路由
lib/store.js      用量账本：扫描会话日志、seq 去重、余额解析、summary 组装
lib/aggregate.js  纯函数：usage 提取、按日/模型累加、费用估算
lib/route.js      只读路由 GET /dsh-balance-meter/api/summary?session=<id>
lib/docs.js       只读路由 GET /dsh-balance-meter/api/docs?q=<关键词>（联网搜索 + 官方域名过滤）
lib/client.js     浏览器半（手写 __ModuleLoader__ CJS 形态，无构建）：胶囊、每条消息用量、会话页底部入口与整合面板
test/             node --test：账本逻辑 + 客户端注册/渲染
```

## 口径

- `input` 按 provider 给的 `inputTokens` 原样累加；计费时把 `cacheReadTokens` 视作命中部分、其余视作未命中。
- 价格默认来自 DeepSeek 官方「模型 & 价格」页的**实时抓取**（`lib/price-sync.js` 解析表格；内置表只是兜底）：`deepseek-flash` 空闲 0.02/1/4、`deepseek-v4-pro` 空闲 0.15/4.5/13.5（缓存命中/未命中/输出，元每百万 token），高峰 ×2。旧模型名（`deepseek-chat`、`deepseek-reasoner`、`deepseek-v4-flash`）按官方脚注并入 flash。
- 每条消息按它**自己发生的时间**判定峰谷，所以同一天的金额会随峰谷变化；法定节假日列表默认空，可自行配置。
- 「全部历史」只覆盖本机保留的会话日志；`maxSessions` 默认 800，超出部分不参与统计。
- 会话被归档/删除后，下次启动扫描就不再计入。

## 测试

```bash
node --test test/*.test.mjs
```

## License

MIT
