# ACP Agent 扩展实施计划

**目标** 按已确认的[能力对照](../specs/2026-12-12-acp-agent-extensions-design.md)打通 Agent 实际支持的 DSH 入口。

**架构** Host 在原连接和会话上协商扩展，分开处理来源、历史、轮次和工作区。聚合和独立页面共用 ACP 适配器。客户端只使用原生 DSH 控件，所有写操作由 Host 解析来源。

**技术栈** Node.js、ACP SDK、DSH、React、node:test。按独立领域分工，整体联调后一起提交文档与代码。

- [x] 协议和会话。以 test/acp-host.test.mjs 的 stdio 夹具验证初始化元数据、忙时发送、表单应答、取消、重连和 v2 空闲事件。在 src/host/acp/transport.mjs、session.mjs 和 routes.mjs 接入声明、按会话路由通知和反向请求、接纳回执及状态变更。未声明的操作不投递。
- [x] 历史和目录。在 src/host/acp/ 的目录、历史模块和 src/client/native-acp/adapter.js 处理搜索、回放、分支、改名、归档、删除、回退、置顶、标记和工作区。验证调用参数、游标失效、分支锚点和身份隔离。
- [x] 工作区与附件。复用 src/host/file-uploads.mjs、工作区文件、终端及客户端原生上传，核对跨来源拒绝、字节读回、工作树、引用和导出。附件走原生收据。
- [x] Agent 管理。在 src/host/acp/ 与 src/client/native-acp/ 对接技能、插件、MCP、后台任务、子会话、工作树及其显式操作。验证 Grok 数据外层和不支持的动作，保持来源和目录归属。
- [x] 输入和显示。src/client/native-acp/session.js、events.js、controls.jsx 和 src/client/plugin.jsx 接通命令、选项、计划、用量、差异和交互。核对 DSH 实际消费的事件与投影，聚合和独立入口共享操作。
- [x] 联调。检查各来源实际可用入口、文档与缺口，执行 npm run build 和 npm test，预期构建通过，测试无失败。隔离环境复核三家协议和网页行为，清理临时产物。

验证通过。执行 npm run build 和 npm test，571 项通过，0 项失败、跳过或取消。真实协议、浏览器和外部账户的验证边界见能力对照文末。
