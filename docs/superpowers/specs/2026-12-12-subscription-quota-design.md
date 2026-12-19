# 订阅额度显示

## 输入栏

Codex、Grok、Claude Code 和 Antigravity 会话共用现有 DSH 输入栏额度按钮和浮层。按当前会话的来源绑定额度，独立来源页面和聚合页面使用相同规则。

- 同时有可用的 5 小时和 7 天余量时，圆环在两侧留固定缺口。上方短弧显示 5 小时余量，下方长弧显示 7 天余量。各段按各自的 0–100% 填充并应用低余量颜色，悬停提示和无障碍名称分别报出两个周期。中心沿用圆点，低于 10% 时沿用现有数字，显示两段中的较低余量。
- 只有一个可显示的周期，或可用数据无法凑齐 5 小时和 7 天窗口时，沿用现有单弧及低余量刻度。多个模型组共用一个入口时，每个周期取该周期各组中最低的已知百分比。浮层按模型组展示原始周期和余量。
- 浮层继续显示各窗口的重置倒计时和余量。百分比可直接读取，或由已知的总量和余量计算。只有数量时，浮层显示数量和单位，该行省略进度横条。所有可用条目都只有数量时，入口沿用现有圆形轨道和中心点，提示文字改为「查看账户额度」。入口在至少有一项可显示的额度时出现。

## 数据来源

Codex 继续使用 App Server 的账户额度快照和现有目录订阅。其余来源由 DSH Host 按已保存的 Agent 启动配置识别，并在相同登录环境中查询。前端通过 DSH 同源接口获取用于展示的窗口、模型组和时间，复用同一套额度组件。额度查询在会话读写流程之外运行，故障独立处理。

- Grok ACP 优先从现有 Agent 读取 `_x.ai/billing` 账户快照。Agent 缺少该查询时，以及使用 Agent Host 时，使用 `grok usage --json`，沿用相同可执行文件和后台服务配置。Grok Build 2.0.21 返回顶层 `usedPercent`、`period` 和 `resetsAt`。兼容旧版 `creditUsagePercent` 和月度用量，按量付费部分不计入订阅窗口。Grok 查询允许 15 秒，给后台服务留出启动时间。 [Grok 订阅限额](https://docs.grok.com/build/agents-window/help/models-and-usage/usage-limits) · [Grok 账户查询](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/extensions/billing.rs)
- Antigravity 使用 `agy usage --json` 读取模型组及各周期，沿用同一个 `agy` 可执行文件。 [Antigravity 额度命令](https://antigravity.google/docs/cli/commands/usage/)
- Claude Code 验证 Claude Agent SDK 的 `get_usage` 控制请求，并通过 Agent 所用的 Claude Code 读取订阅窗口。该查询使用控制请求读取额度，全程零条模型提示。优先使用 Agent 显式配置的 `CLAUDE_CODE_EXECUTABLE`。读取不到有效数据时沿用统一的缺失处理。 [Claude Agent SDK 更新记录](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md)

## 刷新和失败处理

可见会话请求当前来源的额度。Host 合并同一来源的并发请求，以有超时的进程执行查询并限制刷新频率。初次读取和到达已知重置时间时刷新，浮层打开时也可以触发受限刷新。

首次读取缺失、未登录、版本无对应命令或返回不可用时，隐藏缺失项，全部缺失则隐藏入口。成功返回部分数据时直接使用有效部分。短暂失败且仍有未过期读数时，最多保留最近 5 分钟内的成功读数，在浮层注明更新时间。窗口到达重置时刻且没有新数据时隐藏该旧窗口。确认登出、账户切换或来源启动配置变化时清除关联旧读数，丢弃旧查询的迟到结果。

## 验收

验证 5 小时和 7 天均可用、仅返回任意一个周期和无额度三个场景。双周期样例用不同且可明显区分的百分比，核对弧长、低余量颜色与详情行各自匹配。验证模型组、跨来源会话切换、并发读、超时、仅部分数据、重置过期及配置切换后的重查。检查聚合和独立页面的额度入口，并同步更新用户指南。
