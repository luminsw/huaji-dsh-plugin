/**
 * DshOps：通过 ctx.get(...) 读取 DSH 的会话 / 历史 / 模型目录，并执行模型切换。
 *
 * 与 agent-bridge 同款「零运行时依赖」结构：不 import @deepseek-ai/*，
 * 全部按结构化能力调用（与 dsh-wechat 0.17 适配的 DSH 0.2/0.3 服务面一致）：
 *   - sessionQuery.listSessions / readTitle / readSession
 *   - agents.get（运行态与 live session 日志）
 *   - workspaceRegistry.archivedSessionIds / pinnedSessionIds
 *   - sessionProjections.getProjectionsFromCache（标题、最近活动、模型选择缓存）
 *   - llm.listProviders / listModels / resolveModelInfo
 *   - sessionController.selectModel / agentDefaultModel.saveSelection
 * 纯 ESM，可在 node --test 里用桩 ctx 直接覆盖。
 */

function messageOf(err) {
  return err instanceof Error ? err.message : String(err);
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

function pickSelection(candidate) {
  if (!candidate || typeof candidate !== "object") return undefined;
  if (typeof candidate.provider !== "string" || typeof candidate.model !== "string") return undefined;
  if (!candidate.provider || !candidate.model) return undefined;
  const out = { provider: candidate.provider, model: candidate.model };
  if (typeof candidate.reasoningEffort === "string" && candidate.reasoningEffort) {
    out.reasoningEffort = candidate.reasoningEffort;
  }
  return out;
}

/** 兼容投影 `{next,lastUsed}`、直接 `{provider,model}`、以及 requestHeader `config`。 */
export function selectionFromValue(value) {
  if (!value || typeof value !== "object") return undefined;
  return pickSelection(value.next) ?? pickSelection(value.lastUsed) ?? pickSelection(value);
}

function cleanTitle(raw, fallbackId) {
  const s = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (s) return s.length <= 80 ? s : s.slice(0, 80) + "…";
  return String(fallbackId ?? "").slice(0, 16) || "会话";
}

function sessionEventsOf(session) {
  if (!session || typeof session !== "object") return [];
  try {
    if (typeof session.snapshotEvents === "function") {
      const evs = session.snapshotEvents();
      if (Array.isArray(evs)) return evs;
    }
    if (Array.isArray(session.events)) return session.events;
  } catch {
    /* ignore */
  }
  return [];
}

function sourceKindOf(data) {
  const direct = data?.source?.kind;
  const nested = data?.message?.source?.kind;
  return direct !== undefined ? direct : nested;
}

/**
 * 把一条 DSH 持久化日志事件映射成花记协议事件（用于历史回灌，不带 seq）。
 * 仅转发用户/助手消息、工具调用/结果与轮次边界；合成用户消息（plugin/goal 等）跳过。
 */
export function mapHistoryEvent(ev) {
  if (!ev || typeof ev !== "object" || typeof ev.type !== "string") return null;
  const data = ev.data && typeof ev.data === "object" ? ev.data : {};
  const ts = typeof ev.time === "number" ? ev.time : undefined;
  const wrap = (type, d) => {
    const out = { type, data: d };
    if (ts !== undefined) out.ts = ts;
    return out;
  };
  switch (ev.type) {
    case "user/message": {
      const kind = sourceKindOf(data);
      if (kind !== undefined && kind !== "user") return null;
      const blocks = data.content ?? data.message?.content ?? [];
      const text = textOfBlocks(blocks);
      if (!text) return null;
      return wrap("user.message", { text });
    }
    case "assistant/message": {
      const blocks = data.message?.content ?? data.content ?? [];
      const text = textOfBlocks(blocks);
      const toolCalls = (Array.isArray(blocks) ? blocks : [])
        .filter((b) => b && b.type === "tool-call")
        .map((b) => ({ id: String(b.id ?? b.callId ?? ""), name: b.name ?? "", arguments: b.arguments }));
      if (!text && toolCalls.length === 0) return null;
      return wrap("assistant.message", { text, ...(toolCalls.length ? { toolCalls } : {}) });
    }
    case "tool/call":
      return wrap("tool.call", {
        callId: String(data.callId ?? ""),
        name: data.name ?? "",
        arguments: data.arguments,
      });
    case "tool/result": {
      const blocks = (data.message?.content ?? []).filter(
        (b) => b && (b.type === "text" || b.type === "reasoning"),
      );
      const text = blocks.map((b) => b.text ?? "").join("");
      const callId = String(data.callId ?? data.message?.source?.callId ?? "");
      return wrap("tool.result", { callId, text, isError: data.error != null || data.message?.isError === true });
    }
    case "turn/start":
      return wrap("turn.start", {});
    case "turn/end":
      return wrap("turn.end", data.reason !== undefined ? { reason: data.reason } : {});
    default:
      return null;
  }
}

/**
 * @param {object} options
 * @param {any} options.ctx Cordis 上下文
 * @param {(msg: string) => void} [options.log]
 */
export function createDshOps({ ctx, log = () => {} }) {
  const get = (name) => {
    try {
      return ctx.get?.(name);
    } catch {
      return undefined;
    }
  };

  function readCachedProjections(header) {
    if (!header) return {};
    try {
      const projections = get("sessionProjections");
      if (projections?.getProjectionsFromCache) {
        const snap = projections.getProjectionsFromCache(
          header,
          ["title", "sessionListMetadata", "modelSelection"],
          { acceptLowerFormatVersion: true },
        );
        return snap?.values ?? {};
      }
      const cache = get("sessionProjectionCache");
      if (cache?.cachedSnapshot) return cache.cachedSnapshot(header)?.values ?? {};
    } catch {
      /* ignore */
    }
    return {};
  }

  function scanLiveSession(session) {
    const facts = {};
    const events = sessionEventsOf(session);
    for (const ev of events) {
      if (!ev || typeof ev !== "object") continue;
      if (ev.type === "session/title") {
        const t = ev.data?.title;
        if (typeof t === "string" && t.trim()) facts.title = t;
      } else if (ev.type === "user/message") {
        const kind = sourceKindOf(ev.data);
        if ((kind === undefined || kind === "user") && typeof ev.time === "number") {
          facts.lastPromptAt = Math.max(facts.lastPromptAt ?? 0, ev.time);
        }
      } else if (ev.type === "agent-preset/selected") {
        const p = ev.data?.agentPreset;
        if (typeof p === "string" && p) facts.preset = p;
      }
    }
    return facts;
  }

  function liveSelection(agent) {
    try {
      const snap = get("sessionProjections")?.snapshot?.(agent?.session, ["modelSelection"]);
      const fromProjection = selectionFromValue(snap?.values?.modelSelection);
      if (fromProjection) return fromProjection;
    } catch {
      /* ignore */
    }
    try {
      const cfg = agent?.session?.requestHeader?.()?.config;
      const fromHeader = pickSelection(cfg);
      if (fromHeader) return fromHeader;
    } catch {
      /* ignore */
    }
    return undefined;
  }

  async function sessionRow(record, agents, archivedSet, pinnedSet, defaultSelection) {
    const header = record?.header ?? record ?? {};
    const id = String(header.id ?? "").trim();
    if (!id) return null;
    const liveAgent = agents?.get?.(id);
    const cached = readCachedProjections(header);
    const liveFacts = scanLiveSession(liveAgent?.session);

    let title = liveFacts.title ?? (typeof cached.title === "string" && cached.title.trim() ? cached.title : "");
    if (!title) {
      const query = get("sessionQuery");
      if (typeof query?.readTitle === "function") {
        try {
          const t = await query.readTitle(id);
          if (typeof t?.title === "string" && t.title.trim()) title = t.title;
        } catch {
          /* ignore */
        }
      }
    }

    const meta = cached.sessionListMetadata;
    const lastPromptAt =
      liveFacts.lastPromptAt ??
      (typeof meta?.lastPromptAt === "number" ? meta.lastPromptAt : undefined) ??
      (typeof header.updatedAt === "number" ? header.updatedAt : undefined);
    const created = typeof header.createdAt === "number" ? header.createdAt : 0;
    const updatedAt = Math.max(created, lastPromptAt ?? header.updatedAt ?? 0) || Date.now();

    let selection =
      selectionFromValue(cached.modelSelection) ??
      (liveAgent ? liveSelection(liveAgent) : undefined) ??
      defaultSelection;

    const preset =
      liveFacts.preset ??
      (typeof header.agentPreset === "string" && header.agentPreset ? header.agentPreset : undefined);

    return {
      id,
      title: cleanTitle(title, id),
      cwd: typeof header.cwd === "string" ? header.cwd : "",
      createdAt: created,
      updatedAt,
      running: liveAgent?.status === "running",
      pinned: pinnedSet.has(id),
      ...(preset ? { preset } : {}),
      ...(selection ? selection : {}),
    };
  }

  /** DSH 会话列表：过滤子代理/归档会话，置顶优先、其余按最近活动倒序。 */
  async function listSessions({ limit = 50 } = {}) {
    const query = get("sessionQuery");
    if (typeof query?.listSessions !== "function") {
      throw fail("session_list_unsupported", "DSH sessionQuery.listSessions 不可用");
    }
    const agents = get("agents");
    const registry = get("workspaceRegistry");
    let archived = [];
    let pinned = [];
    try {
      archived = Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : [];
    } catch {
      archived = [];
    }
    try {
      pinned = Array.isArray(registry?.pinnedSessionIds) ? registry.pinnedSessionIds : [];
    } catch {
      pinned = [];
    }
    const archivedSet = new Set(archived);
    const pinnedSet = new Set(pinned);
    const all = await query.listSessions();
    const filtered = (Array.isArray(all) ? all : []).filter((r) => {
      const header = r?.header ?? {};
      if (header.origin === "subagent") return false;
      const id = String(header.id ?? "");
      return id.length > 0 && !archivedSet.has(id);
    });
    let defaultSelection;
    try {
      defaultSelection = pickSelection(get("agentDefaultModel")?.currentSelection?.());
    } catch {
      defaultSelection = undefined;
    }
    const max = Math.max(1, Math.min(200, Number(limit) || 50));
    // 只对窗口内会话读标题，避免对全部历史会话逐个 I/O。
    const preliminary = filtered
      .map((record) => {
        const header = record?.header ?? {};
        const cached = readCachedProjections(header);
        const meta = cached.sessionListMetadata;
        const live = agents?.get?.(header.id);
        const liveFacts = scanLiveSession(live?.session);
        const activity = Math.max(
          Number(header.createdAt) || 0,
          liveFacts.lastPromptAt ?? (typeof meta?.lastPromptAt === "number" ? meta.lastPromptAt : 0) ?? 0,
          typeof header.updatedAt === "number" ? header.updatedAt : 0,
        );
        return { record, id: String(header.id), pinned: pinnedSet.has(header.id), activity };
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.activity - a.activity)
      .slice(0, max);
    const rows = await Promise.all(
      preliminary.map((p) => sessionRow(p.record, agents, archivedSet, pinnedSet, defaultSelection)),
    );
    return { sessions: rows.filter(Boolean) };
  }

  /** 读取会话持久化/内存日志并折叠成协议历史事件（旧→新，最多 limit 条）。 */
  async function getHistory({ sessionId, limit = 200 } = {}) {
    const sid = String(sessionId ?? "").trim();
    if (!sid) throw fail("invalid_session_id", "sessionId 不能为空");
    let events = [];
    try {
      const live = get("agents")?.get?.(sid);
      const liveEvents = sessionEventsOf(live?.session);
      if (liveEvents.length > 0) events = liveEvents;
    } catch {
      /* fall through */
    }
    if (events.length === 0) {
      const query = get("sessionQuery");
      if (typeof query?.readSession === "function") {
        try {
          const snap = await query.readSession(sid);
          events = Array.isArray(snap?.events) ? snap.events : [];
        } catch (err) {
          log(`readSession ${sid} failed: ${messageOf(err)}`);
        }
      }
    }
    const mapped = [];
    for (const ev of events) {
      const item = mapHistoryEvent(ev);
      if (item) mapped.push(item);
    }
    const max = Math.max(1, Math.min(1000, Number(limit) || 200));
    return { sessionId: sid, events: mapped.slice(-max) };
  }

  /** 模型目录：providers → models（含推理档位） + 默认选择。 */
  async function listModels() {
    const llm = get("llm");
    if (!llm) throw fail("model_list_unsupported", "DSH llm 服务不可用");
    let providers = [];
    try {
      providers = typeof llm.listProviders === "function" ? llm.listProviders() : [];
    } catch (err) {
      throw fail("model_list_failed", `listProviders 失败: ${messageOf(err)}`);
    }
    const out = [];
    for (const p of providers ?? []) {
      const providerId = String(p?.id ?? p ?? "");
      if (!providerId) continue;
      let models = [];
      try {
        models = typeof llm.listModels === "function" ? await llm.listModels(providerId) : [];
      } catch (err) {
        log(`listModels ${providerId} failed: ${messageOf(err)}`);
        models = [];
      }
      const mapped = [];
      for (const m of models ?? []) {
        const modelId = String(m?.id ?? "");
        if (!modelId) continue;
        let reasoning;
        if (typeof llm.resolveModelInfo === "function") {
          try {
            const info = await llm.resolveModelInfo(providerId, modelId);
            if (info?.reasoning && Array.isArray(info.reasoning.efforts)) {
              reasoning = {
                efforts: info.reasoning.efforts.map((e) => ({
                  id: String(e?.id ?? ""),
                  name: String(e?.name ?? e?.id ?? ""),
                  ...(e?.description ? { description: String(e.description) } : {}),
                })).filter((e) => e.id),
                ...(info.reasoning.defaultEffort ? { defaultEffort: String(info.reasoning.defaultEffort) } : {}),
              };
            }
          } catch {
            /* ignore per-model metadata errors */
          }
        }
        mapped.push({
          id: modelId,
          name: String(m?.name ?? modelId),
          provider: providerId,
          ...(m?.description ? { description: String(m.description) } : {}),
          ...(reasoning && reasoning.efforts.length ? { reasoning } : {}),
        });
      }
      out.push({ id: providerId, name: String(p?.name ?? providerId), models: mapped });
    }
    let def;
    try {
      def = pickSelection(get("agentDefaultModel")?.currentSelection?.());
    } catch {
      def = undefined;
    }
    return { providers: out, ...(def ? { default: def } : {}) };
  }

  /** 切换模型：有会话走 sessionController.selectModel（与 GUI 同一份持久化选择）；无会话改新会话默认。 */
  async function selectModel({ sessionId, provider, model, reasoningEffort } = {}) {
    const p = String(provider ?? "").trim();
    const m = String(model ?? "").trim();
    if (!p || !m) throw fail("invalid_model", "provider 和 model 不能为空");
    const effort = typeof reasoningEffort === "string" && reasoningEffort.trim() ? reasoningEffort.trim() : undefined;
    const selection = { provider: p, model: m, ...(effort ? { reasoningEffort: effort } : {}) };
    const sid = String(sessionId ?? "").trim();
    if (sid) {
      const controller = get("sessionController");
      if (typeof controller?.selectModel === "function") {
        try {
          await controller.selectModel({ sessionId: sid, ...selection });
        } catch (err) {
          throw fail("model_select_failed", messageOf(err));
        }
        return { sessionId: sid, selection, scope: "session" };
      }
      const live = get("agents")?.get?.(sid);
      if (live?.model && typeof live.model.select === "function") {
        live.model.select(selection);
        return { sessionId: sid, selection, scope: "session" };
      }
      throw fail("model_select_unsupported", "DSH sessionController.selectModel 不可用");
    }
    const svc = get("agentDefaultModel");
    if (typeof svc?.saveSelection !== "function") {
      throw fail("model_default_unsupported", "DSH agentDefaultModel.saveSelection 不可用");
    }
    try {
      await svc.saveSelection(selection);
    } catch (err) {
      throw fail("model_select_failed", messageOf(err));
    }
    return { selection, scope: "default" };
  }

  return { listSessions, getHistory, listModels, selectModel };
}
