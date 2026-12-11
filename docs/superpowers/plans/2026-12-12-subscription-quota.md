# 订阅额度实现计划

**目标** 在会话输入栏复用现有额度入口，独立显示 5 小时与 7 天额度，并在第三方读数缺失时按窗口降级。

**实现顺序**

- [x] Host 在 `subscription-quota-providers.mjs` 读取各来源的账户快照。Grok 复用 `x.ai/billing` 账户查询，缺少该方法时尝试 CLI。Antigravity 使用 `agy usage --json`，Claude Code 使用单个 `get_usage` 控制请求。将每个来源映射为统一额度窗口，错误诊断停留在 Host。
- [x] 在 `subscription-quota.mjs` 合并同一来源的并发刷新并缓存读数。由 `acp/routes.mjs` 的来源生命周期取消旧配置查询。Codex 继续从目录订阅读取。
- [x] 在 `account-quota.jsx` 使用一个来源感知的 DSH 插槽。更新 `plugin.jsx`、Codex 和 ACP 适配器接合页面入口。双周期独立渲染，共用当前进度颜色、提示和浮层。第三方会话在可见时订阅读数并处理过期。
- [x] 用实际路由测试验证源身份、已确认缺失、临时失败、并发与更换配置。验证静态渲染或浏览器中双弧各自填充、单弧回退以及模型组详情。
- [x] 更新用户指南，执行仓库现有构建和测试命令。将功能、规格、用户指南和验收测试作为一个提交交付。
