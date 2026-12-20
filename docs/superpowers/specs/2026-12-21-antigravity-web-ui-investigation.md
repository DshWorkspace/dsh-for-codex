# Antigravity 官方扩展与 Web UI 接入实测

2026-12-21，Linux，Antigravity CLI 1.6.1，Google.google-antigravity 1.14.0。本文记录可行性和风险，未实现 DSH 入口。

**可以按原会话 ID 在 ACP 与官方 Web UI 之间接力。** 对 DSH 来说，最适合复用的是独立的 `agy --hub`。官方网页可以负责交互，DSH 可以跟随历史。没有验证到一个让独立 ACP 连接订阅、审批或控制 Hub 在途轮次的公开接口。

## 区分三种入口

| 入口 | 实际行为 | 对 DSH 的意义 |
| --- | --- | --- |
| [VS Code 扩展](https://antigravity.google/docs/ide/extensions/vscode/) | 每个窗口启动自己的 Hub，Webview 通过 iframe 承载网页，另有编辑器桥接。所查版本指定 `--app_data_dir=antigravity`。 | 适合跳回编辑器。不能假定扩展能看到 CLI 默认库中的会话。 |
| [CLI Web UI](https://antigravity.google/docs/changelog/?tab=cli) | `agy --hub` 在本机提供网页，默认使用 `antigravity-cli`，与同配置的 `agy acp` 共用已保存的 CLI 会话。 | 可在已有会话上打开官方交互界面，适合常驻。 |
| [共享 CLI 服务](https://antigravity.google/blog/agent-view-in-antigravity-cli/) | `agy --server --conversation <id>` 和 Agent View 可连接同一服务。CLI 明确拒绝 `--server --hub`。 | 运行在共享终端中的轮次沿用[共享终端方案](2026-12-21-antigravity-shared-terminal-design.md)。不能让另一个 Hub 代答。 |

检查了 [Marketplace 扩展包](https://marketplace.visualstudio.com/items?itemName=Google.google-antigravity)的清单、命令注册和激活返回值，未在 VS Code 内实跑。URI 处理器支持 `/open-conversation` 的 `cascadeId`。`antigravity.openConversation` 按 ID 打开，`addContext` 向主面板填入内容，`triggerSend` 对主面板执行无参发送。动态命令包括 `interruptAgent`，只传命令名。切换面板或并发操作时，这些调用无法保证目标始终相同。扩展内部有会话变更事件，未向其他扩展导出逐会话消息流、审批和取消句柄。

隔离验证中，分别指定 `antigravity` 和 `antigravity-cli` 创建的 ACP 测试会话互不列出。这个实验只验证目录分离。[官方 ACP 文档](https://antigravity.google/docs/ide/extensions/acp/)也限制了其他产品保存的会话。不能据此把 IDE 数据目录交给 ACP 来接管 IDE 会话。

## 双向接力与断线

使用项目内临时工作区、独立会话库和浏览器上下文，由官方程序沿用只读的本机登录。Chromium 在本机其他端口的测试页内加载官方网页，使用真实模型和项目现有的 `watchAntigravity`、`readAntigravityHistory`、`terminalOwnsSession` 核对行为。未在日常 DSH 实例或手机上测试。

1. **Hub 到 ACP**。网页发出新消息，DSH 历史先读到输入和运行状态，再收到模型回复及空闲状态。网页地址 `/c/<id>` 与 CLI 会话 ID 相同。Hub 退出后，新 ACP 进程按原 ID 加载两条消息，下一轮未提供原答案，模型正确复述了上轮的测试字符串。
2. **ACP 到 Hub**。ACP 完成首轮并关闭会话后启动 Hub。首页列出原会话。保留完整启动地址的认证信息，将路径换为 `/c/<id>` 可直达原对话。CLI 拒绝组合使用 `--hub` 与 `--conversation`、`--continue` 或 `--project`。支持 `--add-dir`，但空库首页仍可能显示未选择项目。该网页路径是实测行为，未找到稳定的公开路由约定。
3. **交互重连**。Hub 发起 `ask_question` 后关闭网页，重新打开原路径仍可作答，最终回复同时包含 ACP 上一轮的信息与本次所选答案。另用工作区外的临时测试文件触发读取审批。重连后分别验证了拒绝和停止，历史能看到工具结果或取消状态。以上动作由官方页面执行。
4. **Hub 保持运行**。在网页完成一轮工具调用、关闭页面且占用解除后，新 ACP 进程可以加载原会话和新回复。另用本地模拟模型在普通 ACP 和 `agy --server acp` 上分别复现旧连接重放缺失。另一 CLI 进程续聊后，在原连接 `session/load` 只看到第一轮，换新连接可看到两轮。回切前须核对新进度。

## 接入前必须解决的占用误判

| 本次读取审批测试 | DSH 历史 | `antigravityPendingStep` | `terminalOwnsSession` |
| --- | --- | --- | --- |
| 保持审批网页打开 | 运行中 | true | true |
| 关掉所有网页，Hub 仍等同一审批 | 运行中 | true | **false** |
| 重开并拒绝，回复结束，网页仍开着 | 空闲 | false | true |
| 完成后关闭网页并等锁释放 | 空闲 | false | false |

检查时的实现（`0a9627f`）在 `presence` 释放后，只有共享 CLI 服务持有 `daemon/cli-server.lock` 才检查运行摘要和在途步骤。独立 Hub 没有这个服务锁。关页后实测摘要仍为 `CASCADE_RUN_STATUS_RUNNING`，`not_fully_idle=1`，原审批可恢复。仅凭锁释放放行 ACP 有并发写入风险。本次没有在审批悬而未决时发送第二路消息。

建议由管理 Hub 的服务记录来源、进程和交给该实例的会话，结合原生步骤、摘要和页面占用核实交接。Hub 允许用户在网页内切换会话，启动时选中的 ID 不能覆盖所有后续操作。进程退出、失联、重启和旧的未完步骤需分别处理。接入前还要验证多个网页、旧 ACP 缓存及服务异常退出，避免误投和永久占用。

## 部署选择

- **同机浏览器**。使用官方启动地址，本机 `localhost` 和 `127.0.0.1` 父页面可跨端口嵌入，真实对话在 `localhost` 下验证。单独打开端口根地址会缺少初始化信息。完整启动地址应只交给 Host 所有者，不写入日志、持久化链接或会话历史。不同端口受[浏览器同源策略](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy)限制，父页面无法直接读写聊天 DOM。
- **远程 DSH**。普通域名父页面实测被 Hub 的 `frame-ancestors` 拒绝。手机的本机地址也指向手机自身。可评估在 Host 侧保留独立浏览器，通过受控的远程显示传递画面和输入。另一选择是 [Google Remote Control](https://antigravity.google/docs/remote-control/)。两种远程部署均未启用或实测。
- **保留 DSH 原生聊天**。继续使用 ACP 的反向请求处理本连接的交互。Host 侧浏览器也能按网页操作发送消息、回答问题和停止，但控件、焦点、路由和确认结果都可能变化。自动转发需要独立验证目标会话、请求身份及断线后是否已经提交。未验证可靠的并发和去重，不能把点击成功当作送达。参见[官方第三方接入说明](https://antigravity.google/docs/faq/)和[维护者对外部审批的说明](https://github.com/google-antigravity/antigravity-cli/issues/2053#issuecomment-7276575602)。
