# dsh-balance-meter

DeepSeek Harness 的**余额与用量**插件：输入框下方一条常驻胶囊，侧栏底部一个入口，点开右侧面板看明细。

- **余额**：优先复用 DSH 已登录的 DeepSeek 账户（`deepseekAccount.getBalance`），显示充值余额与赠送余额；没登录时可以配对 `apiKey` 走官方 `/user/balance`。
- **用量**：本会话 / 今日 / 本月 / 全部历史，token 分输入、输出、缓存命中、缓存写入、推理；按模型拆分；近 14 天柱状图。
- **费用**：按可配置单价估算（默认缓存命中 ¥0.2/M、未命中 ¥2/M、输出 ¥3/M），面板里会写明这是估算值。

数据全部本地计算：Host 侧启动时扫一遍本地会话日志（`sessionQuery`），之后靠 `session/event` 增量累加，**不联网、不上传**；唯一的外呼是余额查询（账户服务或你配的 API Key）。

## 界面

| 位置 | 内容 |
| --- | --- |
| 输入框下方胶囊 | `¥12.34 · 会话 12.3k tok · ≈¥0.02` |
| 每轮对话尾部 | `本轮 12.3k tok · ≈¥0.02`（该轮所有请求合计） |
| 每条助手消息的动作行 | `3.1k tok · ¥0.004`（这一条消息的用量，悬停看输入/输出/缓存明细） |
| 侧栏底部「¥ 余额」 | 打开右侧用量面板 |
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
  price:
    cacheHit: 0.2                # 元 / 百万 token
    cacheMiss: 2
    output: 3
```

全部字段都有默认值，`config: {}` 即可用。

## 结构

```
lib/index.js      Host 入口（cordis 插件）：预热扫描、增量监听、注册路由
lib/store.js      用量账本：扫描会话日志、seq 去重、余额解析、summary 组装
lib/aggregate.js  纯函数：usage 提取、按日/模型累加、费用估算
lib/route.js      只读路由 GET /dsh-balance-meter/api/summary?session=<id>
lib/client.js     浏览器半（手写 __ModuleLoader__ CJS 形态，无构建）：胶囊、每轮尾部、每条消息动作行、侧栏入口与面板
test/             node --test：账本逻辑 + 客户端注册/渲染
```

## 口径

- `input` 按 provider 给的 `inputTokens` 原样累加；估算费用时把 `cacheReadTokens` 视作命中部分、其余视作未命中。
- 「全部历史」只覆盖本机保留的会话日志；`maxSessions` 默认 800，超出部分不参与统计。
- 会话被归档/删除后，下次启动扫描就不再计入。

## 测试

```bash
node --test test/*.test.mjs
```

## License

MIT
