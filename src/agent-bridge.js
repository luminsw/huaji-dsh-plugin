/**
 * AgentBridge：把花记会话（convId）映射到本地 DSH agent 会话（sessionId），
 * 负责创建/恢复 agent、投递用户消息、取消当前轮次，并把 session/event 转成协议事件。
 *
 * 设计上与 dsh-wechat 同款「零运行时依赖」结构：不 import @deepseek-ai/*，
 * 全部通过 ctx.get(...) 拿服务、按结构化能力调用（agent.model.select / agentPresets.mount /
 * agent.followup / agent.cancel），因此可以在 node --test 里用桩 ctx 直接覆盖。
 *
 * 纯 ESM。
 */
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { mapSessionEvent, sessionIdOf } from "./events.js";

/** 与 DSH GUI 一致的会话 id 形状：session-<uuid>。 */
export function mintSessionId() {
  return `session-${crypto.randomUUID()}`;
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/** 与 @deepseek-ai/dsh-llm 的 createUserMessage 等价（本地 vendored，冻结前结构化克隆）。 */
export function createUserMessage(input) {
  return deepFreeze(
    structuredClone({
      ...input,
      id: crypto.randomUUID(),
      role: "user",
    }),
  );
}

/** 展开 ~ 并解析默认工作目录。 */
export function resolveCwd(cwd) {
  const s = String(cwd ?? "").trim();
  if (!s) return os.homedir();
  if (s === "~") return os.homedir();
  if (s.startsWith("~/")) return path.join(os.homedir(), s.slice(2));
  return s;
}

function messageOf(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {object} options
 * @param {any} options.ctx Cordis 上下文
 * @param {{cwd: string, fallbackProvider?: string, fallbackModel?: string}} options.config
 * @param {(convId: string, sessionId: string) => void} [options.onBound]
 * @param {(convId: string, event: {type: string, data: any}) => void} [options.onEvent]
 * @param {(convId: string, status: "running"|"idle"|"error", error?: string) => void} [options.onStatus]
 * @param {(msg: string) => void} [options.log]
 */
export function createAgentBridge(options) {
  const { ctx, config } = options;
  const onBound = options.onBound ?? (() => {});
  const onEvent = options.onEvent ?? (() => {});
  const onStatus = options.onStatus ?? (() => {});
  const log = options.log ?? (() => {});

  /** convId → { convId, sessionId, agent } */
  const active = new Map();
  /** sessionId → convId */
  const bySession = new Map();
  /** convId → 正在进行的 ensure Promise（串行化同一会话的创建/恢复） */
  const ensuring = new Map();

  function bind(entry) {
    active.set(entry.convId, entry);
    bySession.set(entry.sessionId, entry.convId);
  }

  function agentsService() {
    return ctx.get?.("agents");
  }

  function seedModelSelection(_agentCtx, agent) {
    const model = agent?.model;
    if (!model || typeof model.current !== "function" || typeof model.select !== "function") return;
    try {
      if (model.current() !== undefined) return;
      const logged = agent?.session?.requestHeader?.()?.config;
      const defaults = ctx.get?.("agentDefaultModel")?.currentSelection?.();
      const fallback =
        config.fallbackProvider && config.fallbackModel
          ? { provider: config.fallbackProvider, model: config.fallbackModel }
          : undefined;
      const candidate =
        logged?.provider && logged?.model
          ? {
              provider: logged.provider,
              model: logged.model,
              ...(logged.reasoningEffort ? { reasoningEffort: logged.reasoningEffort } : {}),
            }
          : (defaults ?? fallback);
      if (!candidate?.provider || !candidate.model) return;
      model.select(candidate);
    } catch (err) {
      log(`seed model selection failed: ${messageOf(err)}`);
    }
  }

  function agentSetup(agentCtx, agent) {
    const live = agent ?? agentCtx?.agent;
    const presets = ctx.get?.("agentPresets");
    const mount = (async () => {
      if (presets?.mount) {
        try {
          await presets.mount(agentCtx, live?.session?.header?.agentPreset);
        } catch (err) {
          log(`preset mount failed: ${messageOf(err)}`);
        }
      }
      seedModelSelection(agentCtx, live);
    })();
    return mount;
  }

  async function ensureNow(convId, sessionIdHint) {
    const agents = agentsService();
    if (!agents) throw new Error("DSH agents 服务不可用");
    const hinted = typeof sessionIdHint === "string" ? sessionIdHint.trim() : "";
    if (hinted) {
      const live = typeof agents.get === "function" ? agents.get(hinted) : undefined;
      if (live) {
        const entry = { convId, sessionId: hinted, agent: live };
        bind(entry);
        return entry;
      }
      try {
        const handle = await agents.resume({ resumeSessionId: hinted, setup: agentSetup });
        if (handle?.agent) {
          const entry = { convId, sessionId: hinted, agent: handle.agent };
          bind(entry);
          return entry;
        }
        log(`resume ${hinted} returned no agent`);
      } catch (err) {
        log(`resume ${hinted} failed: ${messageOf(err)}`);
      }
    }
    const sessionId = mintSessionId();
    const meta = { cwd: resolveCwd(config.cwd) };
    const preset = ctx.get?.("agentPresets")?.defaultId;
    if (preset) meta.agentPreset = preset;
    const handle = await agents.create({ sessionId, meta, setup: agentSetup });
    if (!handle?.agent) throw new Error("DSH agents.create 未返回 agent");
    const entry = { convId, sessionId, agent: handle.agent };
    bind(entry);
    try {
      onBound(convId, sessionId);
    } catch (err) {
      log(`onBound failed: ${messageOf(err)}`);
    }
    await attachToWorkspace(sessionId, meta.cwd);
    return entry;
  }

  /**
   * 把远程新建的会话挂到 DSH 桌面工作区（resolveByPath 不存在则 create），
   * 这样会话会出现在 DSH Desktop 侧栏，而不是「未分组」。失败不影响远程使用。
   */
  async function attachToWorkspace(sessionId, cwd) {
    const registry = ctx.get?.("workspaceRegistry");
    if (!registry || typeof registry.resolveByPath !== "function" || typeof registry.create !== "function") return;
    try {
      let ws = await registry.resolveByPath(cwd);
      if (!ws) ws = await registry.create(cwd);
      if (ws && typeof ws.attachSession === "function") {
        await ws.attachSession(sessionId);
      }
    } catch (err) {
      log(`attachToWorkspace ${sessionId} failed: ${messageOf(err)}`);
    }
  }

  /**
   * 只登记「花记 convId ↔ 已有 DSH 会话」的绑定（不立刻 resume agent）。
   * 之后该会话的实时事件会被转发；一旦从花记发消息，ensureAgent 会走 agents.get/resume 接管。
   */
  function bindExisting(convId, sessionId) {
    const cid = String(convId ?? "").trim();
    const sid = String(sessionId ?? "").trim();
    if (!cid || !sid) throw new Error("convId 和 sessionId 不能为空");
    const agents = agentsService();
    const live = typeof agents?.get === "function" ? agents.get(sid) : undefined;
    const entry = { convId: cid, sessionId: sid, agent: live };
    bind(entry);
    return entry;
  }

  /** 为 convId 取得可用的本地 agent：内存已有 → 复用；给了 sessionId → 恢复；否则新建。 */
  async function ensureAgent(convId, sessionIdHint) {
    const existing = active.get(convId);
    if (existing?.agent) return existing;
    const pending = ensuring.get(convId);
    if (pending) return pending;
    const run = ensureNow(convId, sessionIdHint);
    ensuring.set(convId, run);
    try {
      return await run;
    } finally {
      if (ensuring.get(convId) === run) ensuring.delete(convId);
    }
  }

  /** 投递一条用户消息（不等待本轮结束，过程通过 session/event 流式回传）。 */
  async function send(convId, text, sessionIdHint) {
    const entry = await ensureAgent(convId, sessionIdHint);
    const message = createUserMessage({
      content: [{ type: "text", text }],
      source: { kind: "user" },
    });
    entry.agent.followup(message);
    try {
      onStatus(convId, "running");
    } catch (err) {
      log(`onStatus failed: ${messageOf(err)}`);
    }
    return entry.sessionId;
  }

  /** 取消当前轮次；会话不在内存时返回 false。 */
  function cancel(convId) {
    const entry = active.get(convId);
    if (!entry?.agent) return false;
    try {
      entry.agent.cancel({ kind: "user" });
      return true;
    } catch (err) {
      log(`cancel failed: ${messageOf(err)}`);
      return false;
    }
  }

  /** 处理一条 session/event；只转发属于远程会话的事件。 */
  function handleSessionEvent(session, event) {
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    const convId = bySession.get(sessionId);
    if (!convId) return;
    const mapped = mapSessionEvent(event);
    if (!mapped) return;
    try {
      onEvent(convId, mapped);
    } catch (err) {
      log(`onEvent failed: ${messageOf(err)}`);
    }
  }

  function convForSession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return undefined;
    return bySession.get(sessionId);
  }

  function forgetSession(sessionId) {
    const convId = bySession.get(sessionId);
    if (!convId) return;
    bySession.delete(sessionId);
    if (active.get(convId)?.sessionId === sessionId) active.delete(convId);
  }

  function entryFor(convId) {
    return active.get(convId);
  }

  return {
    ensureAgent,
    bindExisting,
    attachToWorkspace,
    send,
    cancel,
    handleSessionEvent,
    convForSession,
    forgetSession,
    entryFor,
  };
}