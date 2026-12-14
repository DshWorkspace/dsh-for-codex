# Codex 实时文字实施计划

**目标**　在选中会话内，进度说明与最终答复生成期间即可阅读，正式历史接手后只显示一份。

**架构**　复用 App Server 问答连接、会话订阅和 DSH 的临时助手事件。只在临时预览中维护尚未保存的文字，保持历史顺序、回执和用量独立。

**技术栈**　Node.js、WebSocket、Codex App Server、DSH 会话与聊天组件、node:test。

## 1. 核对协议和订阅

- [x] 用隔离的 Codex App Server 和本地分段响应，核对原客户端与后加入客户端收到的消息 ID、前缀和结束顺序，验证原客户端仍能处理请求。
- [x] 在 `test/question-bridge.test.mjs` 使用现有原生 WebSocket 夹具。观察者执行 `update({ type: 'active', activeFlags: [] })` 后发送两批文字，中途加入第二名观察者，验证只有一次恢复、第二人获得完整开头、最后一人离开释放连接。用 `node --test test/question-bridge.test.mjs` 确认旧行为缺少文字。
- [x] 扩展 `src/host/question-bridge.mjs` 的订阅周期。独立处理原生助手事件，复核运行状态、合并短时间增量、结束后释放。保留原生请求 ID 和历史独立重连。

## 2. 投影到聊天

- [x] 在 `test/native-chat-live-session.test.mjs` 通过真实 DSH 聊天组装器验证临时内容、工具后新步骤和最终消息，覆盖重连、中断、历史与通知交错。运行 `node --test --test-name-pattern='实时文字' test/native-chat-live-session.test.mjs` 确认未实现时失败。
- [x] 在 `src/client/native-chat/events.js` 复用步骤分配，`src/client/native-dsh/session-events.js` 绑定临时文字生命周期。首段打开步骤，后续仅追加原生文字增量，正式条目按消息 ID 接手。退订和回退丢弃旧预览。

## 3. 交付

- [x] 更新 `docs/architecture.md` 和 `manual/guide.md`，说明触发条件、中途加入限制和历史补齐。
- [x] 执行 `npm run build`、`npm test` 和 `git diff --check`，确认构建成功、测试通过和差异干净。按项目要求合并为一个功能提交，不改版本，不带入并行升级。

## 验收记录

- Node.js 26.13.1、DSH 0.3.0-rc.2 构建成功，613 项测试通过。
- 使用隔离的 App Server 0.177.4、本地模拟模型和 Chromium。极简页与共存 Codex 页都在消息完成前显示进度和答复。第二个窗口接续开头，另一个窗口刷新后仍能跟随。网页发送的新一轮正常显示，刷新后无重复。
- 极简页长回复按每段 5 字符推送，分别在 500、3,000、5,785 字符处暂停并检查已显示的完整前缀。完成和刷新后正文仍只有一份。
- 原生客户端回答问答或拒绝命令审批后，Host 均收到解决通知，网页订阅撤下请求并继续接收文字。首次中途加入且没有共享前缀时，原生只发送后半段，网页等待本条历史写入。
