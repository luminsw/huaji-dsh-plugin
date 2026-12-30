# huaji-dsh-plugin

花记（Huaji）↔ DeepSeek Harness（DSH）远程交互插件。

装到电脑端 DSH Desktop 后，插件会主动把本机注册到花阁中继（出站 WebSocket，不需要公网 IP / 端口映射），花记 App 输入配对码即可：

- 看到已配对的 DSH 列表与在线状态；
- 向 DSH 发消息（驱动本机 DSH agent 会话，和 GUI 里新建的会话同款：带预设与默认模型）；
- 实时看到输出：流式文本、工具调用/结果时间线、轮次结束与错误；
- 中途停止当前轮次；
- **查看 DSH 桌面端会话列表并接管任意已有会话**（含历史回灌、后续消息继续发到同一会话）；
- **查看模型提供商 / 模型 / 推理档位并切换**（有会话改当前会话，与桌面 GUI 同步；无会话改新会话默认）；
- 远程新建的会话自动挂到对应工作区，出现在 DSH Desktop 侧栏。

配套组件：

| 组件 | 仓库 | 说明 |
| --- | --- | --- |
| DSH 插件（本仓库） | `luminsw/huaji-dsh-plugin` | 注册 + 出站 WS + 驱动本地 DSH agent + 设置页卡片 |
| 中继服务 `HuaGe.DshRelay` | `mdyj-cloud/services/HuaGe.DshRelay` | 设备/配对/会话/事件存储与双向 WS 转发，独立 systemd 服务 `hg-dshrelay`，nginx 前缀 `/dsh-relay/` |
| 花记客户端 | `huaji-ios`、`kotlin`（Android）、`arkts`（鸿蒙） | 配对、设备列表、聊天页、会话列表/接管、模型切换 |

协议文档见 `docs/PLAN.md`（v1）与 `docs/P0_SESSION_MODEL_PLAN.md`（P0 扩展：会话列表/接管、模型列表/切换）。

## 安装

要求：DSH Desktop 0.3.x；Node 22+（DSH 自带运行时即可）。本插件**零第三方运行时依赖**（不 import `@deepseek-ai/*`，用 Node 内置 `fetch` / `WebSocket`），从 GitHub 直接装不需要编译。

```bash
# 方式 A：从 GitHub 安装
dsh plugin --profile desktop add github:luminsw/huaji-dsh-plugin

# 方式 B：本地开发（link 当前目录，改完重启 DSH 即生效）
dsh plugin --profile desktop add link:/Users/yanglumin/Developer/huaji-dsh-plugin
```

装完后确认 profile 的 `package.json` 的 `dsh.profile.bundles` 里出现 `huaji-dsh-plugin`；如果没有，手动加进数组。

## 配置

在 `~/.dsh/profiles/desktop/cordis.patch.yml` 里按 id 覆盖（后应用的层胜出）：

```yaml
- id: dsh-huaji-remote
  config:
    relayUrl: 'https://www.shzhengji.com/dsh-relay'   # 默认值
    enrollKey: '<花阁服务器 /opt/hg/config/dshrelay.env 里的 DSH_RELAY_ENROLL_KEY>'
    name: 'Mac Mini'                                   # 显示名，默认主机名
    cwd: '~/Developer'                                 # 远程新建会话的默认工作目录，默认 ~
    enabled: true
    fallbackProvider: deepseek-official                # 没有默认模型选择时的回退
    fallbackModel: deepseek-flash
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `relayUrl` | `https://www.shzhengji.com/dsh-relay` | 中继根地址；留空 = 不连中继 |
| `enrollKey` | `""` | 注册密钥；必须与服务器 `DSH_RELAY_ENROLL_KEY` 一致（服务端为空时允许开放注册） |
| `name` | 主机名 | 花记里看到的设备名 |
| `cwd` | `~` | 远程新建会话的默认工作目录（支持 `~`） |
| `enabled` | `true` | `false` 关闭远程功能 |
| `fallbackProvider` / `fallbackModel` | `deepseek-official` / `deepseek-flash` | DSH 没有 `agentDefaultModel.currentSelection()` 时的回退模型 |

设备身份（`dshId` / `agentToken`）保存在 `~/.dsh/huaji-remote/state.json`（0600）；删掉它等于重新注册一台设备。

## 使用

1. 启动 DSH Desktop，插件自动连中继。
2. DSH 设置 → 插件 → **花记远程** 卡片：可看到连接状态、8 位配对码（默认 10 分钟有效）与「换一个新配对码」按钮、已配对客户端列表。
3. 打开花记 App → DSH 远程 → 输入配对码。
4. 配对后在花记里选这台 DSH 发消息即可；回复会流式出现，含工具调用时间线；运行中可点停止。

## 本地同源接口（给 DSH 设置页卡片用）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/huaji-remote/status` | `{ok, enabled, relayUrl, connected, dshId, name, cwd, pairing:{code,expiresAt}, clients:[...], lastError, version}` |
| POST | `/huaji-remote/pairing/refresh` | 让中继换一个新配对码（结果经 WS `agent.pairing` 回来，稍后再拉 status） |

只注册在 DSH 本机 `webServer`，不额外监听端口。

## 工作方式

```
花记 App ──HTTPS/WS──▶ 花阁中继 HuaGe.DshRelay ──出站WS──▶ 本插件（DSH Desktop 内）
                         (配对码→clientToken)              (agentToken)
```

- 插件 → 中继帧：`agent.hello`、`pairing.refresh`、`conv.bound {convId,sessionId}`、`conv.event {convId,event}`、`conv.status {convId,status,error?}`、`reply {reqId,ok,data|error}`、`pong`
- 中继 → 插件帧：`agent.hello.ok {pairing,clients}`、`agent.pairing`、`agent.clients`、`chat.send {convId,text,sessionId?,clientName}`、`chat.cancel {convId}`、`session.list {reqId,limit}`、`session.attach {reqId,convId,sessionId}`、`session.history {reqId,sessionId,limit}`、`model.list {reqId}`、`model.select {reqId,sessionId?,provider,model,reasoningEffort?}`、`ping`
- `convId`（花记侧会话）↔ DSH `sessionId`（`session-<uuid>`）一一对应：
  - 首次 `chat.send` 无 `sessionId` → `ctx.agents.create({sessionId, meta:{cwd, agentPreset}, setup})`，`setup` 里 `agentPresets.mount(...)` + `agent.model.select(默认模型)`，创建后回报 `conv.bound`；
  - 之后 `chat.send` 带 `sessionId` → `ctx.agents.get` / `ctx.agents.resume`，DSH 重启也能续聊；
  - 恢复失败自动新建并在 `conv.bound` 里更新 `sessionId`。
- 事件映射（`src/events.js`）：`turn/*`、`assistant/chunk`、`assistant/message`、`tool/call`、`tool/result` → `turn.start/end`、`assistant.chunk`、`assistant.message`、`tool.call`、`tool.result`；`user/message` 由中继在发消息时落库，插件不重复转发。
- 轮次状态：监听 `agent/status`（`running`/`idle`）、`agent/error`、`session/disposed` 上报 `conv.status`。
- 会话列表/接管（`src/dsh-ops.js`）：`sessionQuery.listSessions()` + 投影缓存读取标题/模型，过滤子代理与归档；接管已有会话走 `bindExisting` 登记映射（不立即新建/恢复），首次继续发消息时 `agents.get` → `agents.resume`；历史读取优先 live 会话事件，否则 `sessionQuery.readSession()`。
- 模型（`src/dsh-ops.js`）：`llm.listProviders()` / `listModels()` / `resolveModelInfo()` 返回模型与 `reasoning.efforts/defaultEffort`；切换走 `sessionController.selectModel()`，无会话时走 `agentDefaultModel.saveSelection()`。

## 开发

```bash
node --check src/index.js && node --check client.js
node --test "test/*.test.mjs"     # 44 个用例，全部不依赖 DSH 包
```

模块划分：

| 文件 | 说明 |
| --- | --- |
| `src/index.js` | Cordis 插件入口：配置归一化、连接中继、DSH 事件接线、本地同源接口 |
| `src/relay-client.js` | 注册 + 出站 WebSocket（1s→30s 退避重连、未打开即失败则强制重注册、ping→pong）；可注入 fetch/WebSocket 便于单测 |
| `src/agent-bridge.js` | `convId ↔ sessionId` 映射、创建/恢复 agent、接管已有会话、工作区挂载、投递消息、取消；零 `@deepseek-ai/*` 依赖（结构化调用 `ctx.get(...)`） |
| `src/dsh-ops.js` | 会话列表、历史读取、模型目录、模型/推理档位切换（纯 ESM，可桩 ctx 单测） |
| `src/events.js` | DSH `session/event` → 协议事件映射（纯函数） |
| `src/store.js` | `~/.dsh/huaji-remote/state.json` 原子读写 |
| `client.js` | DSH 设置页「花记远程」卡片（`plugins.bundle.config` / `plugins.row.config` 槽位） |

## 排障

- 卡片显示「未连接」：看 `lastError`。`enroll failed: invalid_enroll_key` → `enrollKey` 与服务器不一致；`enroll network error` → 本机网络/中继地址不通。
- `GET https://www.shzhengji.com/dsh-relay/health` 应返回 `{"ok":true,"service":"huaji-dsh-relay",...}`。
- 花记发消息报 `device_offline`：DSH 没开或插件没连上中继（卡片应显示未连接）。
- 改完配置需重启 DSH Desktop（或用 DSH 的插件重载）。