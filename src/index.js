/**
 * dsh-huaji-remote — 花记（Huaji）远程交互插件（DSH host 侧入口）。
 *
 * 挂载后：
 *  - 向花阁中继（默认 https://www.shzhengji.com/dsh-relay）注册本机并按需重连；
 *  - 收到 chat.send → 创建/恢复本地 DSH agent 会话并投递消息，session/event 流式回传；
 *  - 收到 chat.cancel → 取消当前轮次；
 *  - 在 DSH webServer 上暴露同源只读状态接口，供设置页卡片显示连接状态/配对码/已配对客户端：
 *      GET  /huaji-remote/status
 *      POST /huaji-remote/pairing/refresh
 *
 * 零 @deepseek-ai/* 运行时依赖：服务通过 ctx.get(...) 获取，消息/模型/预设走结构化调用
 * （与 dsh-wechat 0.3 适配同款策略），因此 engines 只声明 DSH 0.3 线。
 */
import os from "node:os";
import { createAgentBridge } from "./agent-bridge.js";
import { createDshOps } from "./dsh-ops.js";
import { mapStreamFrame } from "./events.js";
import { RelayClient, normalizeRelayUrl } from "./relay-client.js";
import { defaultStatePath, loadState, saveState } from "./store.js";

export const name = "dsh-huaji-remote";
export const PLUGIN_VERSION = "0.2.0";

/** 不静态声明 inject：所有服务用 ctx.get(...) 惰性获取，缺服务时不阻塞 DSH 启动。 */
export const inject = [];

export const DEFAULT_RELAY_URL = "https://www.shzhengji.com/dsh-relay";

export function normalizeConfig(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  const enabledRaw = c.enabled;
  const enabled = !(enabledRaw === false || enabledRaw === "false" || enabledRaw === 0 || enabledRaw === "0");
  const name = String(c.name ?? "").trim() || os.hostname();
  return {
    relayUrl: normalizeRelayUrl(c.relayUrl === undefined ? DEFAULT_RELAY_URL : c.relayUrl),
    enrollKey: String(c.enrollKey ?? ""),
    name,
    cwd: String(c.cwd ?? "").trim(),
    enabled,
    fallbackProvider: String(c.fallbackProvider ?? "deepseek-official"),
    fallbackModel: String(c.fallbackModel ?? "deepseek-flash"),
    statePath: String(c.statePath ?? "").trim() || defaultStatePath(),
  };
}

function errorText(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && typeof error.message === "string") return error.message;
  return String(error ?? "unknown_error");
}

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const log = (msg) => {
    try {
      console.log(`[dsh-huaji-remote] ${msg}`);
    } catch {
      /* noop */
    }
  };

  const stateFile = config.statePath;
  const store = {
    load: () => loadState(stateFile),
    save: (state) => {
      try {
        saveState(stateFile, state);
      } catch (err) {
        log(`save state failed: ${errorText(err)}`);
      }
    },
  };

  /** 供设置页卡片展示的运行时状态（只读快照）。 */
  const runtime = {
    connected: false,
    pairing: null, // { code, expiresAt }
    clients: [], // [{ clientId, clientName, platform, pairedAt }]
    lastError: "",
  };

  let relay = null;
  let bridge = null;

  const statusSnapshot = () => ({
    ok: true,
    enabled: config.enabled,
    relayUrl: config.relayUrl,
    connected: runtime.connected,
    dshId: relay?.dshId ?? "",
    name: config.name,
    cwd: config.cwd,
    platform: process.platform,
    pairing: runtime.pairing,
    clients: runtime.clients,
    lastError: runtime.lastError || relay?.lastError || "",
    version: PLUGIN_VERSION,
  });

  if (config.enabled && config.relayUrl) {
    bridge = createAgentBridge({
      ctx,
      config,
      log,
      onBound: (convId, sessionId) => {
        relay?.send({ type: "conv.bound", convId, sessionId });
      },
      onEvent: (convId, event) => {
        relay?.send({ type: "conv.event", convId, event });
      },
      onStatus: (convId, status, error) => {
        const frame = { type: "conv.status", convId, status };
        if (error) frame.error = String(error);
        relay?.send(frame);
      },
    });

    const ops = createDshOps({ ctx, log });
    const replyOk = (reqId, data) => {
      if (reqId) relay?.send({ type: "reply", reqId, ok: true, data: data ?? {} });
    };
    const replyErr = (reqId, code, message) => {
      if (reqId) relay?.send({ type: "reply", reqId, ok: false, error: { code, message } });
    };
    /** 异步处理中继请求：成功后回 reply(data)，失败回 reply(error)，不会阻塞帧循环。 */
    const handleRequest = (frame, run) => {
      const reqId = typeof frame.reqId === "string" ? frame.reqId : "";
      if (!reqId) return;
      Promise.resolve()
        .then(run)
        .then((data) => replyOk(reqId, data))
        .catch((err) => {
          const code = err && typeof err.code === "string" ? err.code : "request_failed";
          log(`${frame.type} failed: ${errorText(err)}`);
          replyErr(reqId, code, errorText(err));
        });
    };

    const handleFrame = (frame) => {
      if (!frame || typeof frame !== "object") return;
      switch (frame.type) {
        case "agent.hello.ok": {
          runtime.connected = true;
          runtime.pairing = frame.pairing && frame.pairing.code ? frame.pairing : null;
          runtime.clients = Array.isArray(frame.clients) ? frame.clients : [];
          runtime.lastError = "";
          break;
        }
        case "agent.pairing": {
          if (frame.code) runtime.pairing = { code: frame.code, expiresAt: frame.expiresAt };
          break;
        }
        case "agent.clients": {
          runtime.clients = Array.isArray(frame.clients) ? frame.clients : [];
          break;
        }
        case "chat.send": {
          const convId = String(frame.convId ?? "");
          const text = String(frame.text ?? "");
          if (!convId || !text) break;
          Promise.resolve()
            .then(() => bridge.send(convId, text, frame.sessionId))
            .catch((err) => {
              log(`chat.send failed: ${errorText(err)}`);
              relay?.send({ type: "conv.status", convId, status: "error", error: errorText(err) });
            });
          break;
        }
        case "chat.cancel": {
          const convId = String(frame.convId ?? "");
          if (convId) bridge.cancel(convId);
          break;
        }
        case "session.list": {
          handleRequest(frame, () => ops.listSessions({ limit: Number(frame.limit) || 50 }));
          break;
        }
        case "session.attach": {
          handleRequest(frame, () => {
            const convId = String(frame.convId ?? "").trim();
            const sessionId = String(frame.sessionId ?? "").trim();
            if (!convId || !sessionId) {
              const err = new Error("convId 和 sessionId 不能为空");
              err.code = "invalid_session";
              throw err;
            }
            bridge.bindExisting(convId, sessionId);
            return { convId, sessionId };
          });
          break;
        }
        case "session.history": {
          handleRequest(frame, () =>
            ops.getHistory({ sessionId: frame.sessionId, limit: Number(frame.limit) || 200 }),
          );
          break;
        }
        case "model.list": {
          handleRequest(frame, () => ops.listModels());
          break;
        }
        case "model.select": {
          handleRequest(frame, () =>
            ops.selectModel({
              sessionId: frame.sessionId,
              provider: frame.provider,
              model: frame.model,
              reasoningEffort: frame.reasoningEffort,
            }),
          );
          break;
        }
        default:
          break;
      }
    };

    relay = new RelayClient({
      relayUrl: config.relayUrl,
      enrollKey: config.enrollKey,
      device: {
        name: config.name,
        platform: process.platform,
        arch: process.arch,
        hostname: os.hostname(),
        pluginVersion: PLUGIN_VERSION,
      },
      store,
      log,
      onFrame: handleFrame,
      onStatus: (s) => {
        runtime.connected = !!s.connected;
        if (!s.connected) runtime.pairing = null;
      },
    });

    // ─── DSH 事件 → 远程会话 ───
    ctx.on("session/event", (session, event) => {
      bridge.handleSessionEvent(session, event);
    });
    ctx.on("agent/status", (payload) => {
      const convId = bridge.convForSession(payload?.agent?.id);
      const status = payload?.status;
      if (!convId) return;
      if (status === "idle" || status === "running") {
        relay.send({ type: "conv.status", convId, status });
      }
    });
    // 实时流式增量：DSH 0.3 的流式 token 走 agent/assistant-stream（不进 session 日志），
    // 帧形状 { agent, frame: { type: "start"|"chunk"|"end", attemptId, revision, index, chunk } }。
    // chunk.type: "text-delta" | "reasoning-delta" | "block-end" | ...
    const streamState = new Map(); // convId → { attemptId, revision }
    ctx.on("agent/assistant-stream", (payload) => {
      const convId = bridge.convForSession(payload?.agent?.id);
      if (!convId) return;
      const frame = payload?.frame;
      if (!frame || typeof frame !== "object") return;
      if (frame.type === "start") {
        streamState.set(convId, { attemptId: frame.attemptId, revision: frame.revision ?? 0 });
        return;
      }
      if (frame.type === "end") {
        streamState.delete(convId);
        return;
      }
      if (frame.type !== "chunk" || !frame.chunk || typeof frame.chunk !== "object") return;
      const prev = streamState.get(convId);
      if (prev && prev.attemptId === frame.attemptId && typeof frame.revision === "number" && frame.revision <= prev.revision) {
        return; // 重复帧
      }
      streamState.set(convId, {
        attemptId: frame.attemptId,
        revision: typeof frame.revision === "number" ? frame.revision : 0,
      });
      const mapped = mapStreamFrame(frame);
      if (mapped) relay.send({ type: "conv.event", convId, event: mapped });
    });
    ctx.on("agent/error", (payload) => {
      const convId = bridge.convForSession(payload?.agent?.id);
      if (!convId) return;
      runtime.lastError = errorText(payload?.error);
      relay.send({ type: "conv.status", convId, status: "error", error: errorText(payload?.error) });
    });
    ctx.on("session/disposed", (session) => {
      const sid =
        session?.id ?? session?.header?.id ?? session?.session?.header?.id ?? session?.session?.id ?? "";
      if (!sid) return;
      const convId = bridge.convForSession(sid);
      if (convId) {
        relay.send({ type: "conv.status", convId, status: "error", error: "session_disposed" });
      }
      bridge.forgetSession(sid);
    });

    relay.start();
    log(`relay client started → ${config.relayUrl} (name=${config.name})`);
  } else {
    log(config.enabled ? "relayUrl 为空，远程功能未启动" : "已禁用（enabled=false）");
  }

  // ─── 本地同源接口（DSH 设置页卡片用）───
  // webServer 在 webStartup 之后才可用，按 0.3 惯用方式条件注入。
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (httpCtx) => {
      const webServer = httpCtx.get("webServer");
      if (!webServer?.register) return;
      webServer.register({
        kind: "exact",
        path: "/huaji-remote/status",
        auth: "anonymous",
        handler: (_req, res) => {
          sendJson(res, 200, statusSnapshot());
        },
      });
      webServer.register({
        kind: "exact",
        path: "/huaji-remote/pairing/refresh",
        auth: "anonymous",
        handler: (req, res) => {
          if (req?.method && req.method !== "POST") {
            sendJson(res, 405, { ok: false, error: "method_not_allowed" });
            return;
          }
          if (!relay || !runtime.connected) {
            sendJson(res, 409, { ok: false, error: "relay_offline", status: statusSnapshot() });
            return;
          }
          relay.requestPairingRefresh();
          sendJson(res, 200, { ok: true, status: statusSnapshot() });
        },
      });
    });
  }

  // 插件卸载时停掉连接（ctx.effect 提供 disposer；无 effect 时退化为 no-op）。
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      try {
        relay?.stop();
      } catch {
        /* noop */
      }
    });
  }
}