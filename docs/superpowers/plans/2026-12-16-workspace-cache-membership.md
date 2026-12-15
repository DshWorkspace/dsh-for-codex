# 工作目录缓存与会话归属实施计划

> **For agentic workers:** 使用 superpowers:executing-plans 或 superpowers:subagent-driven-development 逐项验证。

**目标** 首屏复用已知工作目录。首次消息确认后只向实际来源登记。旧 DeepSeek 历史只在用户点开载入后归入一条。
**架构** 复用现有 DSH 工作区登记、单条会话挂接和 ACP 每个 Agent 的目录存储。目录缓存只进入侧栏显示，保留真实会话导航、权限和项目管理的原始数据。
**技术栈** Node.js、DSH Web 0.3.0-rc.2、Cordis、React、Playwright。

---

- [ ] 在 `test/aggregate-acp-source.test.mjs` 验证未发送、首次拒绝、成功及延迟确认，`src/client/native-acp/session.js` 与 `adapter.js` 在已核对的首次接收时复用目录登记，保留原生工作目录和附加目录的边界。
- [ ] 在 `test/dsh-workspace-membership.test.mjs` 验证接收、主动打开与自动恢复的区别。客户端使用原生接收回执和导航，Host 通过会话身份查实际目录，复用原生工作区及单条挂接。用 `node --test test/dsh-workspace-membership.test.mjs` 做前后对照。
- [ ] 扩充 `test/aggregate-workspace-paths.test.mjs` 验证已有路径、在途请求、路径变化与失败。修改 `src/client/native-dsh/aggregate-workspace-paths.js` 实现增量核对。为工作区清单的缓存、来源隔离和重连写行为测试，复用 `project-workspaces.js` 在侧栏加载阶段合并已知目录。
- [ ] 同步 `manual/guide.md` 和 `docs/architecture.md`。使用 `npm run build`、`npm test` 和 `npm run package:dev`。隔离 DSH Profile 和 App Server 中验证登记与刷新、独立插件的安装顺序、视图菜单、图钉、工作区来源选择、缓存和清理。完成后检查改动并提交。
