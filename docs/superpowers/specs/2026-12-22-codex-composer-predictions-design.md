# Codex 输入预测（Composer Predictions）

## 目标与范围

为 DSH 上的 Codex 主会话接入实时输入预测。在一轮对话正常结束后，于空输入框占位处展示下一条消息建议。用户可以通过发送按钮或原有发送快捷键直接发送，也可以在桌面端按 `Tab`、移动端按 `Space` 先填入草稿编辑。

- 仅作用于 Codex 持久主会话。不作用于 DSH 原生会话、ACP / Grok 会话、Codex 子智能体、临时会话、归档会话与只读会话。
- 不提供独立预测模型选项，模型与推理强度全部沿用官方配置默认值（配置未指定独立模型时继承当前会话模型）。
- 仅在活跃会话完成新轮次时实时触发（`live`），不对历史会话、冷会话或已压缩的会话触发。

## 设置项

在「设置 → Codex on DSH → 会话设置」新增「输入预测」（`Composer predictions`）开关，复用 DSH 原生 `PreferenceRow` 与 `Switch`，默认开启，切换后自动保存并立即生效，不设保存按钮。

- 偏好保存在当前 Profile 的 Host 配置中（独立页与聚合页共用），便于 Host 侧与浏览器侧按同一开关判断是否允许发起预测。
- 设置说明注明建议可直接发送或先接受编辑，保留 OpenAI 计费策略提示。

## 远程配置与计费安全边界

Host 侧复用本机 Codex 登录文件（`CODEX_HOME/auth.json`）只读获取官方预测配置 `GET https://chatgpt.com/backend-api/wham/predictions/config`：

- 仅当 `auth_mode === 'chatgpt'` 且存在有效 `access_token` 时拉取；API Key 模式、未登录、配置返回 `is_enabled !== true` 或请求失败时静默跳过，绝不退回按 API 计费的普通请求。
- 请求保持 Codex CLI 自身的 `User-Agent` 与凭据，不伪装 Desktop 客户端身份。
- 在 Host 内存中缓存配置（成功缓存 15 分钟、失败冷却 2 分钟；当 `auth.json` 变更时失效重读）。
- 提示词优先使用配置中的 `prompt_with_schema`；为空时按官方约定在 `prompt` 后附加 `{"suggestion": string | null}` 严格 JSON Schema 约束。
- 遵循配置中的 `live_sample_rate`、`prediction_reasoning_effort`、`prediction_model`（空则继承会话模型）与 `unsupported_models`。

## 触发条件与排除规则

采用 **Host 端驱动**的后台实时触发机制，配合现有 `live-watch` SSE 推送给前端：

- **跟踪范围**：仅跟踪在 DSH 中**打开过（建立 `live-watch`）或发送过消息**的 Codex 持久主会话。不跟踪未在 DSH 交互过的纯外部 CLI / VSCode 会话。
- **状态跃迁触发**：Host 维护一条轻量的 App Server 旁路通知连接（首次跟踪会话时懒启动），仅在已跟踪会话观察到真实的 `active → idle` 状态跃迁时入队采样。启动时已存在的历史会话、冷会话（`notLoaded`）绝不触发。
- **并发与排队**：同时最多执行 **4** 个 `thread/sample` 请求，超出部分进入 FIFO 队列等待空位。
- **取消策略**：切走会话或用户临时输入草稿**不取消**已在途或排队的后台预测，生成后直接写入 `web-predictions.json` 供切回或删空后复用；仅在新轮次开始（`active`）、会话归档/删除、检测到压缩、或关闭「输入预测」开关时取消对应作业（向 App Server 发送 `thread/sample/cancel`）并移除排队项。
- **轮次核对与去重**：出队执行时先确认 `thread/read` 状态仍为 `idle`（若极少数情况已被卸载为 `notLoaded`，严格跳过且绝不调用 `thread/resume`），再读取最新轮次确认 `status === 'completed'` 且含有效最终助手回复；若该 `turnId` 已在持久化缓存中或已采样过则跳过。

满足以下任一条件时直接跳过：

1. 「输入预测」开关关闭；
2. 非 Codex 持久主会话（子智能体、临时会话、归档会话、只读会话、本地未建线程草稿）；
3. 冷会话（App Server 中线程状态为 `notLoaded` 时直接跳过，绝不为了预测触发 `thread/resume`）；
4. **已压缩的会话**：Host 侧通过线程历史与 rollout 核对（或浏览器已知轮次）发现该会话存在压缩记录（`compacted` / `context_compacted` / `contextCompaction`）时，整条会话跳过预测；
5. 会话非空闲、存在排队消息、存在未决审批或问答（展示侧）、或处于 Plan 模式；
6. 提供商不是 `openai`，或当前会话模型位于 `unsupported_models` 列表中；
7. 展示侧：输入框非空、处于发送锁定或工作区选择状态时暂时隐藏已获得的预测。

## Host 接口与 App Server 调用

新增受保护路由：

- `GET / POST /api/codex/prediction-settings`：读写 Profile 的 `{ enabled: boolean }` 偏好（默认 `{ enabled: true }`）。关闭开关时会中止当前在途与排队的所有后台预测作业。
- `GET / POST /api/codex/predictions-cache`：读取或清除 Host 端持久化的单条会话预测（Profile 目录下 `web-predictions.json`，按原生 `threadId -> { turnId, text, updatedAt }` 原子存储；`POST` 传入 `turnId` 时仅在轮次匹配时删除，并向同一会话的所有实时订阅者广播清除事件）。
- `live-watch` SSE 推送：网页为会话监听传入 `predictions=1`，普通历史订阅和目录订阅不接收预测帧。建立预测监听时登记跟踪并立即推送当前持久预测 `{ type: 'prediction', prediction }`；后台预测生成或清除时实时推送更新。
- `POST /api/codex/predictions`：保留手动触发兼容入口，与后台自动采样共用同一套校验、`thread/sample` 调用与持久化写入逻辑。
  - `threadId`、`expectedTurnId`、`prompt`、`effort`、`disableMcp: true`
  - `threadSource: 'composer_predictions'`、`turnTrigger: 'composer_predictions'`
  - `responsesapiClientMetadata: { prediction_source_thread_id: threadId, prediction_source_turn_id: expectedTurnId, prediction_trigger: 'live' }`
  - 仅在配置显式指定 `prediction_model` 时传入 `model`
- 为 `thread/sample` 提供 30 秒请求超时（与 Codex App Server 内置超时一致）。当浏览器中止请求（用户开始输入、发送、切换会话、新轮次开始或关闭开关）时，Host 向 App Server 发送 `thread/sample/cancel` 并清理请求。
- 严格解析返回文本中的 JSON `suggestion` 字段；`null`、空串、格式非法、不支持 `thread/sample` 或线程已变化时统一返回 `{ suggestion: null }`，不向用户弹错。

## 输入框展示与交互

- **占位显示**：注册到 DSH 原生 `conversation.input.placeholder` 链式插槽。仅当当前会话存在有效预测、输入框为空且可编辑时渲染预测文本与按键提示；其余情况返回 `null`，沿用 DSH 原生占位文案。
- **按键提示**：桌面端在右侧显示 `Tab`，移动端（依据触屏模态 / `pointer: coarse`）显示 `Space`，复用 DSH 原生 `ShortcutKeys`（默认 `variant="plain"`，无深色 tooltip 底色）。
- **桌面端**：维持单行省略，右侧保留 `Tab` 提示。
- **移动端**：沿用显示 `Space` 的设备判断。短预测保持输入框原有高度，长预测按输入框可用宽度自动换行并撑高，连续长串也能断行。宽度或字号变化时重新排版，超过原生输入区高度上限后在原输入区滚动查看。右侧保留 `Space` 提示。
  - DSH 原生占位层绝对定位且单行截断，无法撑高输入框。仅在移动端预测展示时补充必要的布局规则，让占位层和编辑器共享同一块空间，沿用原生字体、行高、颜色和滚动容器。预测隐藏后恢复原生高度，不预填草稿、不抢焦点。
- **持久化与缓存保留**：已获得的预测由 Host 在 `POST /api/codex/predictions` 成功时直接原子写入 Profile 的 `web-predictions.json`（按原生 `threadId` 键存储，独立模式与聚合模式以及跨设备/浏览器共用，不占浏览器 `localStorage` 配额也不设 100 条上限），浏览器仅保留同标签页内存缓存并按需通过 `GET /api/codex/predictions-cache` 恢复。切走会话、刷新页面、会话后台自动卸载为 `notLoaded`、输入文字后删空、或临时切进 Plan 模式再切回时均保留同一轮次的预测（仅暂时隐藏，恢复空输入可编辑状态后重新显示），且打开已有同轮预测的会话时不再重复请求。
- **直接发送**：仅当当前会话的预测实际显示、草稿完全为空且没有附件时，启用原生发送按钮。点击按钮或使用 DSH 原有发送快捷键，等同于接受预测后立刻发送完整文本，包括被省略号截断的部分。展示预测本身不写草稿。
  - 两个入口共用原生提交逻辑。提交前核对当前会话、轮次、可见预测及输入状态，沿用 DSH 的权限、发送锁、输入法、补全菜单与换行规则。隐藏或过期的预测不能代替用户输入。
  - 填入草稿、等待发送回执期间只隐藏预测。发送失败或送达未确认时保留同轮预测，删空草稿即可恢复原文。原生队列确认接纳消息或新轮次开始后清除旧预测。没有可见预测时，发送、停止、继续等原生行为保持不变。
- **键盘交互**：在空输入框、存在有效预测、非输入法组合态且无补全菜单消费该键时：
  - 桌面端无修饰键 `Tab`、移动端无修饰键 `Space`：将预测文本写入草稿并保持聚焦可编辑，不自动发送。与普通输入一样只隐藏预测，编辑后删空仍可再次填入；
  - 手机软键盘可能只通过 `beforeinput` 提交空格。仅在满足上述接受条件且 `insertText` 为单个半角空格时，在捕获阶段拦截该事件，避免 Lexical 另写入空格。粘贴、输入法选词和外接键盘的组合键沿用原生行为；
  - `Esc`：忽略并清除当前预测及缓存；
  - 键入其他字符、粘贴、添加附件、切换 Plan 模式或关闭开关时暂时隐藏预测，保留已获得的同轮预测。进入新轮次、出现新 `turnId` 或会话归档、移除、压缩时清除对应预测及缓存。

## 验证计划

- **Host 单元测试**：验证默认开关读写、非 ChatGPT/API Key 静默跳过、远程配置缓存与失效、`unsupported_models` 过滤、冷会话（`notLoaded`）与已压缩会话（rollout 含压缩记录）拒绝触发、`thread/sample` 完整 `composer_predictions` 参数与非伪装身份、请求中止触发 `thread/sample/cancel`、JSON 解析边界。
- **Client 单元测试**：验证预测展示条件、同轮缓存复用、桌面端 `Tab` 与移动端 `Space` 接受为草稿（不自动发送、不抢占补全菜单与 IME）、`Esc` 清除、键入隐藏与删空恢复、设置页开关默认开启与即时生效。
- **直接发送验证**：按钮和快捷键均只提交一次完整预测，失败后可编辑重试或删空恢复。验证入队未确认时保留缓存，确认发送后清除。覆盖有草稿、附件、忽略、切换会话、预测失效、输入法组合及换行，确认不会误发。
- **移动端布局验证**：核对短句、长中文、连续长串、屏幕宽度变化及超长预测滚动。确认键入、接受、忽略和发送后输入框按真实草稿调整高度，桌面布局保持不变。
- **页面联调验证**：在本地 DSH Web 中核对占位预测、末尾按键提示、按钮与快捷键直接发送、接受编辑、忽略与关闭开关行为。
