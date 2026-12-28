<h1><img src="assets/codex-logo.svg" alt="Codex on DSH" width="282"></h1>

> **在 DSH 中直接使用本机 Codex，也可接入 OpenCode 等 Agent。**

在 DeepSeek Harness Web 中浏览 Codex 项目和会话、查看历史，或接着处理 CLI 中的任务。

<img src="assets/readme-preview.png" alt="Codex on DSH 的侧栏、示例会话和文件变更" width="880">

<sub>界面示意，使用模拟会话。</sub>

## 核心功能

- 浏览项目、会话、归档和子智能体，搜索历史并实时查看消息与工具记录。
- 在原会话发送消息、转发审批与问答、查看和管理队列与后台任务。
- 在「设置 → ACP Agents」添加 OpenCode，与终端和官方网页共用原生会话、执行和队列。
- 用模型左侧的闪电切换速度，也可在「Codex on DSH」设置中指定默认速度。可用档位取决于模型和账号，加速会增加用量。
- 使用 DSH 原生界面预览工作区文件、查看差异、粘贴图片和引用路径。
- 在网页选择 Codex 技能、管理插件与 MCP、选择 Git 工作树，并导出完整会话 Markdown。
- 为已有 Codex 会话创建定时任务，查看投递记录。DSH Host 和 Codex App Server 在线时可以关闭浏览器。

## 运行边界

Codex 持有项目、会话历史、模型、权限和执行状态。网页通过本机共享 Codex App Server 读取这些状态并提交操作。DSH Host 保存定时计划和投递记录。本地存储也用于界面设置、草稿、列表缓存和用户上传的附件。

使用 Codex 需要已有登录和共享服务。OpenCode 使用自己的配置和本机共享后台，首次连接时可自动启动。网页默认只监听本机回环地址。

## 已验证版本

- **Codex App Server** `0.177.1`、`0.180.0`
- **OpenCode** `2.6.7`（Linux，原生共享服务）
- **DeepSeek Harness（DSH）** `0.3.0-rc.2`、`0.4.0-rc.1`（标准包与极简包）

[安装与使用](manual/guide.md) · [给 AI 助手的安装指南](manual/ai-install.md) · [架构](https://github.com/DshWorkspace/dsh-for-codex/blob/master/docs/architecture.md)
