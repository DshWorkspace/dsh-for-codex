# ACP Agent 功能对照与接入设计

## 范围

2026-12-12 用户确认，所有 Agent 使用同一标准。查清 Agent 实际提供的协议能力，只要 Codex 已经接过或 DSH 有对应入口，就在原入口接入。两边都没有入口的功能保留清单。极简、共存、聚合和独立来源使用同一套实现。维持当前插件版本。

下表是设计和验收范围。表中的方法是候选协议，不能据此宣称已上线。以安装版本返回的能力、会话选项、命令及具体请求结果为准。某项没有原生操作时，保留 DSH 能独立完成的展示和本地操作，不能把只改网页状态当作已修改原生会话。

## 核对依据

| 来源 | 直接验证 | 资料与边界 |
| --- | --- | --- |
| Antigravity | 本机 `agy acp` 1.5.25 协商到 v1，声明图片、嵌入上下文、追加目录、分支、列表、加载、续接、关闭，以及 `agentCapabilities._meta.antigravity` 的 `tier`、`systemPrompt.append`、`autoReview`。隔离账户新建返回需登录 | [编辑器接入](https://antigravity.google/docs/ide/extensions/acp/)和[更新记录](https://antigravity.google/docs/changelog/)说明运行中插话、模式、命令、上下文、子任务和审批。不把桌面端菜单当作 ACP 接口 |
| Grok | 本机 1.0.96 的预设 stdio 协商到 v1。顶层 `_meta` 包含 `grokShell`、`modelState`、`availableCommands`。隔离实测命令、模型、搜索、更新、MCP、终端和工作树查询。空账户建会话需要登录 | [Grok 入口](https://docs.x.ai/build/cli/headless-scripting#acp)、[请求分派](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/agent/mvp_agent/acp_agent.rs)和[扩展实现](https://github.com/xai-org/grok-build/tree/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/extensions)。公开源码与安装版不是同一构建，方法在 JSON-RPC 上传输时带前导下划线。部分响应直接返回对象，部分套有 `result` |
| Claude Code | 用官方 `claude-agent-acp` 0.117.1 和系统 Claude Code 2.1.153 在隔离目录实测 v1、v2 初始化及新建。v1 返回模型、推理强度、Fast、Ultracode、权限模式及异步命令更新。v2 在新建结果中返回命令 | [适配器](https://github.com/agentclientprotocol/claude-agent-acp)、[AIR 扩展](https://github.com/agentclientprotocol/claude-agent-acp/blob/2a7e145bf8440fb7bca378b5f40c2a595101758d/docs/air-extensions.md)、[只读历史](https://github.com/agentclientprotocol/claude-agent-acp/blob/2a7e145bf8440fb7bca378b5f40c2a595101758d/docs/session-read.md)。v1 协商后才有回退与目标控制，v2 的 prompt 回执和轮次结束分离 |

## 设计选择

沿用现有 ACP 连接、会话记录、订阅和 DSH 控制器。在 Host 的协议边界适配不同请求、通知和结果。只给网页发送当前来源和会话可用的操作及对应数据。这样可以共享回执、重连和审批处理，避免按品牌复制三套控制器。单纯把 SDK 切到 v2 会漏掉两家返回 v1 的 Agent，且损失 Claude v1 独有的会话操作。

- 通用 v1 保留兼容。Claude 默认使用可协商扩展的 v1，兼容只提供 v2 的配置。v2 使用对应的握手和轮次事件。优先使用会话返回的标准字段，缺失时才读已核实的扩展。仅协商已经接好接收端的能力，客户端仍报告 DSH 的真实身份。
- 识别依据是握手和协议响应。来源 ID、菜单名、品牌和版本号不能单独决定方法可用性。Grok 未逐项声明能力，使用已核实的只读查询或用户发起的具体操作确定支持性。不探测写操作，不把任意方法、命令、凭据或完整握手暴露给网页。
- 命令菜单按来源动态更新，普通文本、附件、命令、排队和插话沿用同一提交及去重流程。分支、删除、回退、安装、授权和执行命令都沿用对应入口的显式操作、确认和访问限制。禁止用多个写方法试错或因等待回执超时重复投递。

## 对照表

| 已有入口 | Antigravity | Grok | Claude Code |
| --- | --- | --- | --- |
| 模型、推理强度、权限和新会话偏好 | 模型、思考档、default、accept-edits、plan、auto，以选项和模式为准 | `modelState`、`models/list`、`model`、`reasoning_effort` 和实际支持的模式 | 会话选项、推荐值、模型支持的努力等级、模式、Fast、Ultracode，随模型更新 |
| 发送、粘贴图片、文件与 @ 引用 | 图片、内嵌文件、资源链接，按实际版本支持媒体 | 图片、内嵌上下文和引用 | 图片、内嵌上下文和 @ 引用 |
| 队列、插话、停止 | 运行中再发 `session/prompt` 插话 | `interject`、队列变更、编辑、移除和插话，按原生 ID 对账 | v1 的 `claudeCode.promptQueueing` 和 `_session/steering`。v2 按运行状态处理 |
| 审批、问答、计划确认、MCP 表单 | 原审批、自动审查信息、表单和子任务转发 | `ask_user_question`、`exit_plan_mode`、原审批和权限模式更新 | 表单、URL 授权、可选答案、权限范围、编辑预览和计划确认 |
| 状态、额度与错误 | `tier`、上下文、轮次用量、已有额度查询 | `session/info`、`session/usage`、上下文及 `billing` | `quota/status`、模型用量、限流及结构化错误。已有额度读取保留作回退 |
| 命令、计划、目标与审查 | 实际公布的命令、技能、计划和压缩 | 命令目录、计划、目标、压缩、审查和状态 | 命令更新、计划、压缩、`_session/goal` 与目标更新 |
| 工具过程、任务、差异和子会话 | 工具、位置、差异、清单和后台唤醒 | `session/update` 扩展流、任务清单、hunk、子 Agent 查询、消息与停止 | 工具层级、计划、补丁、变更报告、子会话、异步任务与停止 |
| 历史、跨端更新、搜索和导出 | `list/load/resume` 和会话流，按已加载记录检索 | `session/search`、`session/updates` 按轮分页、`session/state`、重放与实时通知 | 会话索引、目录订阅、批量正文、`_session/read` 增量游标和写入保护 |
| 改名、归档、删除、标记和置顶 | 此版本握手没有声明原生改名或删除 | `session/rename`、`session/delete` | 标准标题和删除，索引扩展的改名、归档和取消归档 |
| 分支、回退、编辑重发 | `session/fork`，仅在有精确锚点时提供指定轮次分支 | `session/fork`、`rewind/points`、`rewind/execute`，显式指定 `conversation_only` | `session/fork`、消息锚点和 `_session/rewind`，按游标声明开放 |
| 工作区、文件、右栏终端、后台进程 | 绑定会话目录和附加目录，使用 DSH 文件与终端服务 | 工作区、文件、搜索、工作树、终端和 `task/list`、`task/kill` | 绑定会话目录和附加目录，识别工作树、终端和异步任务 |
| 技能、插件、MCP 与授权 | 使用 Agent 实际发布的技能和命令、客户提供的 MCP | 技能、插件、市场、服务及工具查询、启停、安装卸载、重载和授权 | 已发布的技能、`/plugin`、`/mcp` 及授权交互，遵循托管策略 |
| 其余项目及 DSH 入口 | 三家共同核对工作区项目管理、未读和排序、完整 Markdown 导出、定时投递、会话引用、文件下载和预览、标题、反馈等 | 能由 DSH 直接提供的能力沿用已有服务，按来源隔离。只接实际匹配的 Agent 操作 | 不向 Codex 发送其他来源的会话 ID。缺少对等接口时注明限制，不能模拟成功 |

表中 Grok 私有方法省略 `_x.ai/`。三家都区分账户额度、窗口占用、轮次消耗。只读历史和正在运行的会话共用投影，重放不能触发写入或重复显示首发。只读请求成功后提交游标，失效时从头重读。外部写入占用时仍能阅读，不能抢占另一端。历史加载期间和后台任务发来的交互也必须能被处理，取消或断线后旧请求失效。

## 只有新入口才能承载的能力

先记录，后续 DSH 或 Codex 增加对应入口时再核对。已有命令菜单可直接使用的 Agent 命令仍应正常列出。

- DSH 的系统提示词行用于查看，未发现自由编辑系统提示词的入口。记录 Antigravity 的 `systemPrompt.append` 和 Claude 的系统指令覆盖，不能拼到用户消息里。Antigravity 的独立 IDE 工具端口、子进程隔离策略、套餐升级和企业登录流程不新建页面。
- Grok 的全套 Git 暂存、提交、丢弃、stash、JJ 管理、存储修复与跨主机导入、工作树数据库维护、私有凭据、自动充值、遥测、调试、Hook 编排、记忆维护及共享发布。已有文件、工作树、审查、反馈、设置与命令入口覆盖的部分仍按上表接入。
- Claude 的 AIR 专有展示提示、写入者接管、任意开发调试消息、独立供应商路由管理、预测下一条输入。DSH 的新建推荐卡片和对话中的下一条输入建议用途不同。

## 验收

1. 通过真实 SDK 和可控 stdio 会话检查握手、请求参数、反向请求、通知、响应、失败及取消，覆盖缺失扩展、来源改名、同 ID 多来源、后台交互、重连、晚到回执和停用。检查已有通用 Agent、DSH 和 Codex 的兼容性。
2. 用已有 DSH 控件验证来源切换、入口可见性、操作结果、失败保留草稿、分页搜索及附件回显。相同来源在聚合页和独立页的操作一致。没有可复用组件时遵守项目约定，先说明具体缺口。
3. 用隔离目录做真实 Agent 协议验证，按实际返回值和原生历史核对。区分握手、只读查询、隔离会话、夹具和真实模型轮次的证据。未经确认不操作用户的原有会话、账户或工作区文件。
4. 实现同步维护架构说明与用户手册，逐项区分已接入、当前 Agent 不支持和两边无入口。同一批代码用项目脚本执行一次测试和构建。

## 2026-12-12 接入与实测结果

- **真实模型**。在项目内的隔离工作区使用现有环境变量，通过 Grok 自定义 OpenAI 兼容模型和 Claude Code 的 [Anthropic 兼容接口](https://api-docs.deepseek.com/guides/anthropic_api/) 连接 DeepSeek Flash。Grok、Claude v1 和 Claude v2 都完成了新建、流式回复与轮次结束。用新进程打开原生记录，Grok 与 Claude v1 均通过了正文查询、原 ID 续聊、分支、改名和删除测试分支。两家实测计划模式写入成功。Claude 也通过归档、取消归档、加载和再次切换模式。
- **真实协议**。Grok 1.0.96 未在新建响应中列出 modes，实际接受 session/set_mode 并回传 current_mode_update。当前模式未确认时不预选。Grok 的状态面板可读取当前进程的用量、上下文和 hunk-tracker 报告的 Agent 改动。Grok 的 review 扩展处理审查意见，不把它当成启动模型代码审查的命令。仅在命令目录提供相应入口时交由 Agent 执行。
- **Antigravity**。1.5.25 验证了初始化、能力字段、登录错误和不支持的接口。该版本在隔离配置下未登录，未跑真实模型轮次。[自定义端点](https://antigravity.google/docs/install/?tab=cli) 需要 Gemini 兼容接口，没有向它传入 DeepSeek 密钥。第二次 prompt 插话、模式和审批由行为测试覆盖。
- **网页验证**。用极简实例的独立页和聚合页打开真实 Grok 和 Claude 历史，查看命令菜单、状态和模型列表。用隔离 SDK Agent 验证网页收发和多选表单。验证 ACP 默认值配置、MCP 设置和 Grok 反馈草稿，不提交任何真实反馈。普通共存版的跨来源转发用控制器和路由测试覆盖。
- **边界**。可编辑的网页排队由 Host 负责，只有 Grok 广播的原生队列支持按原生条目标识操作。已落盘的消息和仅在 Host 内存中的待发项生命周期不同。Grok 按轮分页读取后补齐并发布完整快照。子会话内容随根会话展示，直接输入依赖 Agent 提供可路由地址。工作树切换在目标目录另开同来源会话。原生项目归属重写、Codex 专属标题模型和 Visualize 渲染没有在三家 ACP 中找到等价操作。未测试真实插件安装、账户授权、任务停止或文件回退。没有改写用户常用的 CLI 配置。

## 2026-12-21 Antigravity CLI 1.6.1 共享服务实测

在 Linux 上由官方 CLI 使用本机登录，隔离工作目录、会话库和服务目录。用 `agy server run` 启动测试服务，核对 `agy server status` 的进程、版本和登录状态。只操作新建的空会话，未发起模型轮次。

### 两种连接的边界

| 入口 | 实测行为 |
| --- | --- |
| `agy --server agentview`、`agy --server --conversation <id>` | [DSH 侧栏终端](2026-11-24-codex-sidebar-terminal-design.md)和独立终端可同时连到同一服务。经 Gateway 断开再连接能恢复屏幕，关闭 DSH 终端不影响另一端和服务。 |
| `agy --server acp` | 没有共享服务也能握手。服务运行时用 DSH 的 ACP 传输新建会话，未观察到连接共享服务。另一次在握手和列出会话后停止测试服务，原连接仍能新建、接收更新和关闭会话。加 `--process-per-session` 也未观察到共享连接。 |
| `agy acp --server`、`agy --server --hub` | 前者不接受该参数，后者明确拒绝同时启用。 |
| `--server` 配合 `-p` 或双向 `stream-json` | CLI 提示仅支持本地交互式会话。只设 `--output-format stream-json` 仍进入交互终端。 |

保留现有 `agy acp` 预设。把 `--server` 放在 `acp` 前面还会使 DSH 无法按首参数识别 Antigravity 本机历史目录。共享历史和共享执行应分别验证。

### 会话与状态核对

1. 用 ACP 新建、关闭空会话。通过共享终端按原 ID 打开。仅凭空会话未出现在 Agent View 列表中，无法判断能否按 ID 连接。
2. 从 DSH 的终端执行本地 `/rename`。原生 `agy conversations list` 和新 ACP 连接的 `session/list` 均读到新标题。另一共享终端通过本次启动的 `--settings` 配置[状态行命令](https://antigravity.google/docs/cli/statusline/)，收到匹配的会话 ID、新标题和 `idle`。回调还包含模型、推理强度、上下文及账户信息，验证时只核对必要字段。状态行没有提供审批应答句柄。
3. 核对 Linux 的 `presence/<id>.lock`。共享会话由服务进程持锁，即使没有在途轮次也会显示占用。最后一个连接该空闲会话的终端执行 `/detach` 后，服务仍在，锁文件仍在，锁已释放。此时普通 ACP 可按原 ID 执行 `session/load` 和 `session/close`。
4. 反向验证占用冲突。先用 `--no-server --conversation <id>` 持有会话，再用 `--server --conversation <id>` 打开。共享客户端能进入输入界面，退出提示也给出相同 ID，锁仍由独立终端持有。在共享服务此前未打开过的第二条会话上也复现。不能根据能打开界面、ID 相同或服务在线就允许另一路写入。

[官方共享服务说明](https://antigravity.google/blog/agent-view-in-antigravity-cli/)描述了终端和 Agent View 的接入。[ACP 文档](https://antigravity.google/docs/ide/extensions/acp/)及[维护者对外部审批的说明](https://github.com/google-antigravity/antigravity-cli/issues/2053#issuecomment-7276575602)没有提供让第三方客户端接管外部终端审批的接口。本次没有调用内部语言服务。未验证运行中分离、增量回复、审批、停止、后台唤醒及浏览器端交互。
