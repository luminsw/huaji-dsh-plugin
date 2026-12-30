# P0：DSH 会话列表 / 会话接管 + 模型列表 / 模型切换

> 2026-12-30 计划稿（先提交，再实现）。**状态：已实现、已推送、生产端到端验收通过（2026-12-30）。**范围：`huaji-dsh-plugin`（DSH 插件）、`mdyj-cloud`（中继 `HuaGe.DshRelay`）、花记三端（iOS / Android / 鸿蒙）。

## 目标

解决 v0.1 的三个限制（均为当时主动未做，不是 DSH 限制）：

1. 花记只能看到/进入自己创建的远程会话，看不到 DSH 桌面端全部会话，也无法接管其它会话；
2. 模型只在建会话时取一次默认值，没有提供商/模型列表，不能切换模型或推理档位；
3. 远程新建的会话不出现在 DSH Desktop 侧栏（未挂到工作区）。

## DSH 官方服务（本机 `dsh-wechat` 0.17.2 源码验证）

- `sessionQuery.listSessions()` / `readTitle(sessionId)` / `readSession(sessionId)`（完整事件含 data）
- `agents.get(sessionId)` / `agents.resume({ resumeSessionId })`：接管已有会话
- `workspaceRegistry.resolveByPath(cwd)` / `create(cwd)` / `workspace.attachSession(sessionId)`：让远程建会话进入桌面侧栏
- `sessionController.selectModel({ sessionId, provider, model, reasoningEffort? })`：与 DSH GUI 共用的会话模型切换
- `llm.listProviders()` / `llm.listModels(provider)` / `llm.resolveModelInfo(provider, model)`
- `agentDefaultModel.currentSelection()` / `saveSelection(selection)`
- `sessionProjections.getProjectionsFromCache(header, ["title","sessionListMetadata","modelSelection"])`（只读缓存提示）

## 中继协议扩展（向后兼容 v1）

中继新增「请求-应答」转发：中继给插件帧带唯一 `reqId`，插件回 `{type:"reply", reqId, ok:true, data}` 或 `{type:"reply", reqId, ok:false, error:{code,message}}`；超时 15s 返回 `504 agent_timeout`。

REST（都需 clientToken + 已配对）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/devices/{dshId}/sessions?limit=50` | 转发 `session.list`；返回 `{sessions:[{id,title,cwd,createdAt,updatedAt,running,pinned,provider?,model?,reasoningEffort?,convId?}]}`（`convId` 由中继按已绑定会话补上） |
| POST | `/v1/devices/{dshId}/conversations` `{sessionId,title?}` | 把花记会话绑定到已有 DSH 会话（幂等）；通知插件 `session.attach {convId,sessionId}`；返回 conversation DTO（含 `sessionId`） |
| GET | `/v1/conversations/{convId}/history?limit=200` | 转发 `session.history {sessionId}`；返回 `{convId,sessionId,events:[{type,data,ts?}]}`（DSH 历史折叠为协议事件，无 seq） |
| GET | `/v1/devices/{dshId}/models` | 转发 `model.list`；返回 `{providers:[{id,name,models:[{id,name,description?,reasoning?:{efforts:[{id,name,description?}],defaultEffort?}}]}],default:{provider,model,reasoningEffort?}}` |
| POST | `/v1/devices/{dshId}/model` `{sessionId?,convId?,provider,model,reasoningEffort?}` | 转发 `model.select`；有会话走 `sessionController.selectModel`，无会话则改新会话默认 `agentDefaultModel.saveSelection` |

v1 existing `GET /v1/devices/{dshId}/conversations` DTO 增加 `sessionId` 字段；`POST messages` 对已绑定会话继续透传 `sessionId`，插件 `ensureAgent` 走 `agents.get` → `agents.resume` → 找不到才新建。

## 插件实现（`huaji-dsh-plugin`）

- 新模块 `src/dsh-ops.js`：`listSessions(limit)`、`listModels()`、`selectModel(...)`、`getHistory(sessionId, limit)`、`bindSession(convId, sessionId)`、`attachToWorkspace(cwd, sessionId)`。
- `agent-bridge.js`：`bindExisting(convId, sessionId)`（只登记 bySession/active，不立刻 resume）；新建会话后 `attachToWorkspace`；`ensureAgent` 支持接管已有 live/resume 会话。
- `index.js`：处理 `session.list` / `session.attach` / `session.history` / `model.list` / `model.select`，统一 `reply` 回执。
- 测试 `test/ops.test.mjs`：桩 ctx 覆盖会话列表过滤/归档/运行态、模型目录与切换路由、历史映射、接管后事件转发。

## 花记三端（iOS / Android / 鸿蒙）

- 聊天页工具栏/顶部增加两个入口：
  - **会话**：列出 DSH 会话（标题、目录、最近更新、运行中、当前模型、置顶）；点击「接管」→ `POST conversations {sessionId}` → 加载 `history` 作为历史消息 → 后续消息发给该会话；另有「新对话」。
  - **模型**：列出 provider / model / 推理档位；点击切换 → `POST model`，刷新当前模型与模型目录；新会话未发消息前切换时更新新会话默认。
- 会话选择与模型选择均走已有 `DshRemoteService` / `DshRemoteManager` 模式，保持零新依赖；各端补单测并编译验证。

## 验收

1. 中继 `dotnet test tests/HuaGe.DshRelay.Tests` 全绿并部署。
2. 插件 `node --test` 全绿并推送 GitHub。
3. 生产环境：花记（至少 iOS 模拟器 / 安卓真机 / 鸿蒙真机按本机可用条件）能看到 DSH 桌面端会话列表、接管一个已有会话继续对话并回显历史、能看到模型列表并切换模型。


## 实现状态（2026-12-30 回填）

- 插件 v0.2.0：commit `3e75125`（计划 `c02ddb7`），`npm test` 44/44 通过；本机 DSH Desktop 重启后状态接口显示 `version: "0.2.0"`、已连中继。
- 中继：`mdyj-cloud` commit `68f161d`，`dotnet test` 21/21 通过；云效流水线已部署，生产 `version.env` 为 `HG_BUILD_COMMIT=68f161d`，`/health` 200。
- 客户端：
  - iOS `huaji-ios` commit `7cb0b89`，`HuajiTests` 292/292 通过；模拟器 `iPhone 18 Pro Max` 安装启动正常。
  - Android `kotlin` commit `4f08bb1`，DSH 单测 65/65 通过、`assembleDebug` 成功；真机 `MTN-AN80` 验证 DSH 远程页显示「Mac Mini 在线 · macOS · v0.2.0」，聊天页「会话」列出桌面会话，点击「连通性测试确认」成功接管并回灌历史（用户/回复/工具输出），「模型」列出 4 个提供商及 `Off/Low/High/Max` 推理档位。
  - 鸿蒙 `arkts` commit `fd20a24`，`verify-dsh-remote.mjs` 28 项通过、`assembleHap` 成功；真机验证设置 → DSH 远程显示「v0.2.0 在线」，聊天页「会话」列表、接管历史回灌、「模型」面板与推理档位显示正常。
- 生产 REST 端到端（不修改用户会话内容）：`GET sessions` 返回 5 条桌面会话（含模型/置顶/运行态/convId）；`GET models` 返回 4 个提供商 6 个模型（DeepSeek 两款带四档推理，默认 `deepseek-account/deepseek-flash`）；已有会话 `history` 返回 16 条；对未绑定 Greeting 会话 `POST conversations` 幂等绑定成功并 `history` 返回 4 条；`POST model` 同值默认切换返回 `scope:"default"` 且默认值未变；未知会话 `history` 返回 404 `conversation_not_found`。

- 补充端到端写路径验收：对已接管的 Greeting 会话调用会话级 `POST /model`（同模型同档位无变更）返回 `scope:"session"`；随后 `POST messages` 发消息返回 `seq:1`，轮询 `/events` 看到 `running:false`、`lastSeq:9`，历史中出现 `user.message` 与 `assistant.message: "pong"`，确认接管后能继续对话。README 已同步 v0.2 能力/协议说明（commit `92c8cb6`）。
