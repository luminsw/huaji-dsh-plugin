# 花记 × DSH 远程交互 · 方案与实施计划

> 状态：计划稿（2026-12-29 先行提交，实现以此为准）。插件部分已实现 v0.1.0 并推送（commit `13903de`）；与计划稿的差异（零 `@deepseek-ai/*` 运行时依赖、监听 `agent/assistant-stream` 产生 `assistant.chunk`、本地接口 `auth: "anonymous"`、`/huaji-remote/status` 与 `/huaji-remote/pairing/refresh`）以仓库 `README.md` 与源码为准，并已用真实 DSH 0.3 运行时验证 配对/发消息/流式/工具调用/取消 全链路。
> 相关仓库：`luminsw/huaji-dsh-plugin`（本仓库，DSH 插件）、`mdyj-cloud`（花阁云端，中继服务 `HuaGe.DshRelay`）、`huaji-ios`（花记 iOS 客户端）

## 1. 目标

在花记 App 里远程操控电脑端 DSH Desktop（DeepSeek Harness）：

- 与一台或多台 DSH **配对**（输入/刷新配对码）；
- 显示**已配对的 DSH 列表**及各自**在线状态**；
- 向 DSH **发消息**（进入一段会话）；
- **实时显示 DSH 的输出**：流式文本、工具调用时间线、轮次结束/错误状态；
- DSH 端通过一个新插件接入，插件发布到 GitHub（`luminsw/huaji-dsh-plugin`）。

约束：

- DSH Desktop 在家庭/公司内网，花记在蜂窝网络，需要公网中转；
- 中转可借助花阁所在的服务器（`www.shzhengji.com`，阿里云 ECS）；
- 不把高权限的 DSH 控制通道混进花阁面向公众的业务里。

## 2. 总体架构

```
┌──────────────────────┐     HTTPS REST + WebSocket      ┌─────────────────────────────┐     WebSocket（DSH 插件主动外连）    ┌───────────────────────────┐
│ 花记 App (iOS/Android/ │ ─── Bearer clientToken ───────▶ │ 花阁服务器 · 独立服务         │ ◀── Bearer agentToken ───────────── │ 本机 DSH Desktop 插件       │
│ 鸿蒙，本期先落 iOS)     │ ◀── 事件流 / 在线状态推送 ──── │ HuaGe.DshRelay :7900         │ ── chat.send / chat.cancel ──────▶ │ huaji-dsh-plugin           │
└──────────────────────┘                                 │ nginx /dsh-relay/ → 127.0.0.1 │                                     │ 驱动本地 DSH agent 会话      │
                                                         │ 数据：relay.json（独立）       │                                     └───────────────────────────┘
                                                         └─────────────────────────────┘
```

### 2.1 中转服务放哪：独立服务（采纳），不塞进花阁 MobileGateway

**决定：在花阁服务器上部署一个独立于花阁现有业务的新服务 `HuaGe.DshRelay`**（源码在 `mdyj-cloud/services/HuaGe.DshRelay`，独立进程 / 独立端口 `127.0.0.1:7900` / 独立数据文件 `/opt/hg/data/dshrelay/relay.json` / 独立 systemd 单元 `hg-dshrelay.service`），nginx 增加 `location /dsh-relay/` 反代；复用 `www.shzhengji.com` 的 TLS 与 nginx。

理由：

1. **安全隔离**：DSH agent 能在宿主机执行命令，权限极高。这条通道不应并进面向公众的 `MobileGateway` / 花阁主库；也不能用打包在 App 里的半公开 `HUAGE_MOBILE_CLIENT_SECRET` 做保护。独立服务用「配对码 → 客户端随机 token + 插件随机 agentToken」的独立鉴权模型，出问题可单独 `systemctl stop hg-dshrelay`，不影响花记的云同步。
2. **部署复用**：同一台 ECS、同一套 nginx/TLS、同一套 .NET 11 运行时（native 部署已安装，不需要在服务器上再装 Node/Docker）。服务纳入 `docs/build.txt`（`dotnet publish` 到 `native-dist/dshrelay`）与 `native/deploy.sh`（env 生成、systemd 启动、健康检查、回滚），随云效流水线发布。
3. **独立演进**：单用户数据量极小（设备数 ≤ 几台、会话数几十、每会话事件保留数百条），JSON 文件原子写足够，不引入数据库迁移耦合。

放弃的备选：

- **塞进 MobileGateway**：写入会挤占 SQLite 单写锁（花阁 / 花记同步共用），故障域耦合，且受客户端共享密钥保护，安全等级不够。
- **独立 Node 服务**：服务器没有常驻 Node 运行时（native 部署已把 Docker 容器退场），要额外引运行时或容器，运维成本高。插件侧是 Node，中继侧用 .NET 并不影响协议——两端只讲 JSON。

### 2.2 组件职责

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| DSH 插件 `huaji-dsh-plugin` | 本仓库（GitHub `luminsw/huaji-dsh-plugin`） | 注册到中继；维持出站 WS；把 `chat.send` 变成本地 DSH agent 会话并流式回传 `session/event`；在 DSH 设置页展示中继状态 / 配对码 / 已配对客户端 |
| 中继 `HuaGe.DshRelay` | `mdyj-cloud/services/HuaGe.DshRelay` | 设备注册与在线状态、配对码、客户端身份与配对、会话与事件存储、REST + 双向 WS 转发 |
| 花记客户端 | 本期 `huaji-ios`（Android/鸿蒙按同一协议后续对齐） | 配对、设备列表与在线状态、聊天页（发消息、流式输出、工具调用、停止/新对话） |

## 3. 配对与鉴权

### 3.1 DSH 插件 → 中继（agent 侧）

- 插件配置（`cordis.patch.yml` 的 `dsh-huaji-remote` 行）：
  - `relayUrl`：中继根地址，默认 `https://www.shzhengji.com/dsh-relay`
  - `enrollKey`：注册密钥（机密，对应服务端 `DSH_RELAY_ENROLL_KEY`；服务端未配置时允许开放注册）
  - `name`：设备显示名，默认主机名
  - `cwd`：新建远程会话的默认工作目录，默认 `~`
  - `enabled`：默认 `true`（`relayUrl` 为空时不建连，卡片提示未配置）
- 注册：`POST {relayUrl}/v1/agent/enroll`
  `{enrollKey, dshId?, name, platform, arch, hostname, pluginVersion}`
  → `{dshId, agentToken}`。`dshId`/`agentToken` 持久化在 `~/.dsh/huaji-remote/state.json`；WS 401 时自动重新注册。
- 连接：`GET {relayUrl}/v1/agent/ws`，`Authorization: Bearer <agentToken>`（或 `?token=`）。
  - 中继每 25s 发 `ping`，插件回 `pong`；60s 无响应断开。
  - 连接即在线；断开即离线并记录 `lastSeenAt`，向已连客户端广播 `device.status`。
- 配对码：连接建立后中继发 `agent.hello.ok {pairing:{code,expiresAt}, clients:[...]}`。
  - 配对码 8 位大写字母数字（去掉 `0/O/1/I/L` 等易混字符），默认 TTL 10 分钟；过期或刷新会下发新的 `agent.pairing`。
  - 插件卡片可调用本地 `POST /huaji-remote/pairing/refresh` 让中继换新码。
  - 配对成功/解除后中继推送 `agent.clients {clients:[...]}` 给插件展示。

### 3.2 花记 → 中继（client 侧）

- `POST {relayUrl}/v1/pair` `{code, clientId, clientName, platform}`
  - 校验配对码（存在、未过期）→ 建立 `clientId ↔ dshId` 配对（幂等）→ 若 `clientId` 首次出现则创建客户端并签发 `clientToken`（32 字节随机，服务端只存 sha256 哈希）。
  - 返回 `{dshId, name, clientToken, pairedAt}`。花记把 `clientToken` 存 Keychain，`clientId` 存 UserDefaults。
  - 无效/过期码返回 `404 {error:"invalid_code"}`。
- 之后所有请求带 `Authorization: Bearer <clientToken>`；客户端 WS 用 `?token=<clientToken>`。
- `DELETE /v1/devices/{dshId}` 解除配对（并通知插件刷新已配对客户端列表）。

安全要点：

- `agentToken` / `clientToken` 均为高熵随机串，服务端只存哈希；`enrollKey` 只用于插件注册。
- 中继只存 `dshId`、名称、平台、版本、在线时间等元数据与会话事件文本；不存宿主机凭据。
- nginx `/dsh-relay/` 复用 TLS，限制请求体（默认即可）与连接数（全局 `limit_conn` 已存在）。

## 4. 协议（v1）

所有 JSON 均为 `camelCase`；时间用毫秒时间戳；错误统一 `{error: "机器码", message?: "..."}`。

### 4.1 REST（前缀 `{relayUrl}`）

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 无 | `{ok:true, service:"huaji-dsh-relay", version, time}` |
| POST | `/v1/agent/enroll` | enrollKey | 注册/重注册 DSH 设备 → `{dshId, agentToken}` |
| POST | `/v1/pair` | 配对码 | 花记用配对码换取 clientToken → `{dshId, name, clientToken, pairedAt}` |
| GET | `/v1/devices` | clientToken | 已配对 DSH 列表：`{devices:[{dshId, name, online, lastSeenAt, platform, version, pairedAt}]}` |
| DELETE | `/v1/devices/{dshId}` | clientToken | 解除配对 |
| GET | `/v1/devices/{dshId}/conversations?limit=20` | clientToken | 最近会话（`{conversations:[{convId, dshId, title, createdAt, updatedAt, running, lastSeq}]}`） |
| GET | `/v1/conversations/{convId}/events?afterSeq=0&limit=300` | clientToken | 事件增量（`{convId, sessionId?, running, events:[{seq, ts, type, data}], nextSeq}`） |
| POST | `/v1/devices/{dshId}/messages` | clientToken | 发消息 `{convId?, text}` → `{convId, seq, sessionId?}`；设备离线 `409 {error:"device_offline"}` |
| POST | `/v1/conversations/{convId}/cancel` | clientToken | 取消当前轮次（转发 `chat.cancel`） |

### 4.2 WebSocket

**插件侧 `GET /v1/agent/ws`**（Bearer agentToken）

- 中继 → 插件：
  - `agent.hello.ok {dshId, pairing:{code, expiresAt}, clients:[{clientId, clientName, platform, pairedAt}]}`
  - `agent.pairing {code, expiresAt}`
  - `agent.clients {clients:[...]}`
  - `chat.send {convId, text, sessionId?, clientName?}`
  - `chat.cancel {convId}`
  - `ping {}`
- 插件 → 中继：
  - `agent.hello {dshId, name, platform, arch, hostname, pluginVersion}`（连接后首帧）
  - `conv.bound {convId, sessionId}`（新建会话后绑定 DSH sessionId）
  - `conv.event {convId, event:{type, data, time?}}`
  - `conv.status {convId, status:"running"|"idle"|"error", error?}`
  - `pong {}`

**花记侧 `GET /v1/client/ws?token=<clientToken>`**

- 中继 → 花记：
  - `hello {clientId, devices:[{dshId, name, online, lastSeenAt}]}`
  - `device.status {dshId, online, lastSeenAt}`
  - `conv.event {convId, dshId, event:{seq, ts, type, data}}`
  - `conv.status {convId, dshId, status, error?}`
  - `ping {}`
- 花记 → 中继：`pong {}`

### 4.3 事件类型（`conv.event.event`，由插件事件映射而来）

| type | data | 说明 |
| --- | --- | --- |
| `user.message` | `{text}` | 用户消息（中继落库并广播） |
| `turn.start` / `turn.end` | `{}` / `{reason?}` | 一轮开始/结束 |
| `assistant.chunk` | `{chunkType, text?}` | 流式增量（`chunkType` 常见 `text`、`reasoning`） |
| `assistant.message` | `{text, toolCalls?: [{id,name,arguments}]}` | 一步的完整助手消息 |
| `tool.call` | `{callId, name, arguments}` | 工具调用 |
| `tool.result` | `{callId, text, isError}` | 工具结果 |
| `conv.status` | `{status:"running"|"idle"|"error", error?}` | 由插件按 agent 状态上报；中继也以 `conv.status` WS 消息广播 |

每条事件由中继分配会话内单调递增 `seq`（从 1 开始），持久化后广播。

## 5. DSH 插件设计（本仓库）

- 入口 `src/index.js`：`export const name = "dsh-huaji-remote"`、`inject = ["agents", "sessions", "webServer"]`，配置用 `@deepseek-ai/schemastery` 定义（沿同生态插件惯例）；不安装任何 DSH 工具、不改模型/权限。
- 纯逻辑拆分（可 `node --test` 无 DSH 依赖直接跑）：
  - `src/events.js` — `eventToJson` 精简映射（参考 `baihua-dsh-plugin`，去掉花记不需要的字段）
  - `src/store.js` — `~/.dsh/huaji-remote/state.json` 读写（dshId / agentToken）
  - `src/relay-client.js` — 注册 + WS 重连（1s→2s→…→30s 退避）+ 心跳 + 消息分发（注入 `fetch`/`WebSocket` 工厂便于测试）
  - `src/agent-bridge.js` — `ensureAgent` / `followup` / `cancel`（参考 `baihua-dsh-plugin` 的 `ctx.agents.create/resume` + `installModelSelection` + `createUserMessage`），注入 ctx 便于桩测
- `src/index.js` 组装：配置 → 状态 → relay-client → agent-bridge → 本地 `webServer` 路由：
  - `GET /huaji-remote/status`（同源）：`{enabled, relayUrl, connected, dshId, name, pairing:{code, expiresAt}, clients:[...], lastError, version}`
  - `POST /huaji-remote/pairing/refresh`（同源）：请求中继换新码并返回
- `client.js`：DSH 设置页「插件」区的 `huaji` 卡片（`plugins.bundle.config` / `plugins.row.config`，key = `huaji-dsh-plugin` / `huaji-dsh-plugin#dsh-huaji-remote`），轮询 `/huaji-remote/status` 显示：中继连接状态、配对码 + 倒计时、已配对客户端、刷新按钮。
- 远程会话模型：每个花记 `convId` 对应一个 DSH session；新建时 `cwd = config.cwd`、model 取 `agentDefaultModel.currentSelection()`（缺失回退 `deepseek-official/deepseek-flash`）；收到 `chat.send` 时如 `sessionId` 已存在则 `agents.resume`，失败则新建并 `conv.bound` 回报。

## 6. 中继服务设计（`mdyj-cloud/services/HuaGe.DshRelay`）

- ASP.NET Core 11 最小 Web API（`net11.0`），单文件 `Program.cs` + `RelayStore.cs` + `RelayHub.cs`（连接/路由/配对逻辑，便于单测）+ `Models.cs`。
- 持久化：`/opt/hg/data/dshrelay/relay.json`（可用 `DSH_RELAY_DATA_DIR` 覆盖），写入走「防抖 500ms + 临时文件 rename」原子写；启动加载。结构：
  - `agents: {dshId: {dshId, name, platform, arch, hostname, version, tokenHash, createdAt, lastSeenAt}}`
  - `clients: {clientId: {clientId, name, platform, tokenHash, createdAt, lastSeenAt}}`
  - `pairings: [{clientId, dshId, pairedAt}]`
  - `pairingCodes: {dshId: {code, expiresAt}}`
  - `conversations: {convId: {convId, dshId, sessionId, title, createdAt, updatedAt, lastSeq, running}}`
  - `events: {convId: [{seq, ts, type, data}]}`（每会话保留最近 500 条）
- 关键逻辑全部在 `RelayHub`（不依赖 ASP.NET，构造函数接收 `TimeProvider` / `HttpContext` 无关），`Program.cs` 负责：
  - `/v1/agent/ws`、`/v1/client/ws` 的 `UseWebSockets` 升级与文本帧分发
  - REST 端点：少量参数校验后调用 `RelayHub`
- 环境变量：`DSH_RELAY_ENROLL_KEY`（注册密钥；空则开放注册）、`DSH_RELAY_DATA_DIR`、`DSH_RELAY_PUBLIC_URL`（可选，日志用）。
- systemd：`native/systemd/hg-dshrelay.service`（`ASPNETCORE_URLS=http://127.0.0.1:7900`，`EnvironmentFile=/opt/hg/config/dshrelay.env`，`ReadWritePaths=/opt/hg/data/dshrelay`）。
- nginx：`location /dsh-relay/ { proxy_pass http://127.0.0.1:7900/; ... Upgrade/Connection; proxy_read_timeout 86400; proxy_buffering off; }`（与 `/mg/` 同款 WebSocket 头）。
- 流水线：`docs/build.txt` 增加 `dotnet publish services/HuaGe.DshRelay/HuaGe.DshRelay.csproj -c Release -o native-dist/dshrelay`；`native/deploy.sh` 增加 env 生成（缺失时随机生成并保留 `DSH_RELAY_ENROLL_KEY`）、产物切换、启动、健康检查与回滚。
- 测试：`tests/HuaGe.DshRelay.Tests`（xUnit）：注册/重注册、配对码过期/刷新/非法码、clientToken 哈希校验、会话创建与发消息、设备离线 409、事件 seq 递增与裁剪、取消转发、解绑。

## 7. 花记 iOS 客户端设计

- `Sources/Models/DshRemoteModels.swift`：`DshDevice`、`DshConversation`、`DshEvent`、`DshPairResult`、`DshRemoteError`。
- `Sources/Services/DshRemoteStore.swift`：`clientId`（UserDefaults）、`clientToken`（Keychain，service `com.huaji.dshremote`）、设备列表缓存（离线可显示）、`relayBaseURL`（默认 `https://www.shzhengji.com/dsh-relay`，可注入）。
- `Sources/Services/DshRemoteService.swift`：基于 `BaihuaHttpTransport` 的 REST 封装；
- `Sources/Services/DshRemoteSocket.swift`：`URLSessionWebSocketTask` 封装（重连退避 1s→30s、`didReceive` 回调）。
- `Sources/Services/DshRemoteViewModel.swift`（`@MainActor ObservableObject`）：
  - 设备页：`refresh()`（5s 定时 + 手动下拉）、`pair(code:)`、`unpair(dshId:)`、在线状态更新；
  - 会话页：`open(device:)` → 最近会话或新会话、`loadEvents()`、`send(text:)`、`cancel()`、`newConversation()`、WS 事件合并（`assistant.chunk` 追加到当前助手消息，`tool.call/result` 生成工具行，`turn.start/end`、`conv.status` 更新 running）。
- 视图：
  - `Sources/Views/DshRemoteView.swift`：入口页（已配对 DSH 列表 + 在线绿点/离线灰点 + 最近在线时间 + 添加/配对码 sheet + 滑动解绑）；
  - `Sources/Views/DshChatView.swift`：消息流（用户/助手/工具调用/错误）、运行中指示、输入栏、发送、停止、新对话；
  - `ProfileView`「功能」区新增入口「DSH 远程」（`accessibilityIdentifier = "profile-dsh-remote-entry"`）。
- 测试：`Tests/HuajiTests/DshRemoteTests.swift`（模型解码、REST 桩测、ViewModel 流式合并、在线状态/错误分支）。

## 8. 里程碑

1. **计划文档**：本文件 + `huaji-ios/docs/DSH_REMOTE_PLAN.md` + `mdyj-cloud/docs/DSH_RELAY.md`，先提交推送。
2. **中继服务**：`HuaGe.DshRelay` 实现 + 单测 + nginx/systemd/build/deploy 接线。
3. **DSH 插件**：`huaji-dsh-plugin` 实现 + 单测 + `client.js` + README + CI；推送 GitHub。
4. **花记 iOS**：模型/服务/VM/视图 + 单测；`xcodebuild` 编译与测试通过。
5. **部署与联调**：中继部署到花阁服务器；本机 DSH Desktop 装入插件；用模拟花记客户端 + 真实插件跑通「注册 → 配对码 → 配对 → 设备在线 → 发消息 → 流式事件 → 取消」链路。
6. **收尾**：文档、交接说明、提交推送（三仓库）。

## 9. 后续（不在本期）

- 花记 Android / 鸿蒙按本协议对齐（同一套 REST/WS，界面复用现有设置与聊天模式）。
- 配对二维码（DP 扫一扫）：协议预留 `huaji-dsh://pair?relay=...&code=...`。
- 多会话列表页、消息搜索、附件/图片（需扩展事件模型与中继体积限制）。
- 中继限流细化（按 token 的每分钟消息数）与审计日志。
