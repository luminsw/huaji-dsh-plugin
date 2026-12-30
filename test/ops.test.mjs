import test from "node:test";
import assert from "node:assert/strict";
import { createDshOps, mapHistoryEvent, selectionFromValue } from "../src/dsh-ops.js";

function makeOps(overrides = {}) {
  const cached = overrides.cached ?? {};
  const titles = overrides.titles ?? {};
  const liveAgents = overrides.liveAgents ?? new Map();
  const selected = overrides.selected ?? [];
  const savedDefaults = overrides.savedDefaults ?? [];
  const readSessions = overrides.readSessions ?? {};
  const ctx = {
    get(name) {
      switch (name) {
        case "sessionQuery":
          return {
            listSessions: async () => overrides.list ?? [],
            readTitle: async (id) => titles[id],
            readSession: async (id) => {
              if (overrides.readSessionError) throw new Error(overrides.readSessionError);
              return readSessions[id] ?? { events: [] };
            },
          };
        case "agents":
          return { get: (id) => liveAgents.get(id) };
        case "workspaceRegistry":
          return {
            archivedSessionIds: overrides.archived ?? [],
            pinnedSessionIds: overrides.pinned ?? [],
          };
        case "sessionProjections":
          return {
            getProjectionsFromCache: (header) => ({ values: cached[header.id] ?? {} }),
          };
        case "agentDefaultModel":
          return {
            currentSelection: () => overrides.defaultSelection ?? { provider: "deepseek-account", model: "deepseek-flash" },
            saveSelection: async (sel) => {
              savedDefaults.push(sel);
            },
          };
        case "llm":
          return {
            listProviders: () => overrides.providers ?? [
              { id: "deepseek-account", name: "DeepSeek" },
              { id: "openrouter", name: "OpenRouter" },
            ],
            listModels: async (p) => (overrides.models ?? {
              "deepseek-account": [{ id: "deepseek-flash", name: "DeepSeek Flash" }, { id: "deepseek-reasoner", name: "DeepSeek Reasoner", description: "推理" }],
              openrouter: [{ id: "x/y:free", name: "Y Free" }],
            })[p] ?? [],
            resolveModelInfo: async (p, m) => {
              if (p === "deepseek-account" && m === "deepseek-reasoner") {
                return { reasoning: { efforts: [{ id: "high", name: "高" }, { id: "low", name: "低" }], defaultEffort: "high" } };
              }
              return {};
            },
          };
        case "sessionController":
          if (!overrides.noController) {
            return {
              selectModel: async (args) => {
                if (overrides.selectError) throw new Error(overrides.selectError);
                selected.push(args);
              },
            };
          }
          return undefined;
        default:
          return undefined;
      }
    },
  };
  const ops = createDshOps({ ctx });
  return { ops, ctx, selected, savedDefaults };
}

test("listSessions filters subagent/archived, sorts pinned first, reads title/activity/model", async () => {
  const liveAgents = new Map([
    [
      "s-live",
      {
        status: "running",
        session: {
          snapshotEvents: () => [
            { type: "session/title", data: { title: "运行中的会话" } },
            { type: "user/message", data: { content: [{ type: "text", text: "hi" }], source: { kind: "user" } }, time: 500 },
          ],
        },
      },
    ],
  ]);
  const { ops } = makeOps({
    liveAgents,
    archived: ["s-archived"],
    pinned: ["s-pin"],
    titles: { "s-pin": { title: "置顶会话" } },
    cached: {
      "s-cached": {
        title: "缓存标题",
        sessionListMetadata: { lastPromptAt: 900 },
        modelSelection: { next: { provider: "openrouter", model: "x/y:free" }, lastUsed: null },
      },
    },
    list: [
      { header: { id: "s-live", createdAt: 100, cwd: "/work/a" } },
      { header: { id: "s-cached", createdAt: 200, cwd: "/work/b" } },
      { header: { id: "s-pin", createdAt: 50, cwd: "/work/c" } },
      { header: { id: "s-archived", createdAt: 300 } },
      { header: { id: "s-sub", origin: "subagent", createdAt: 400 } },
      { header: { id: "s-default", createdAt: 150, cwd: "/work/d" } },
    ],
  });
  const { sessions } = await ops.listSessions({ limit: 10 });
  assert.deepEqual(sessions.map((s) => s.id), ["s-pin", "s-cached", "s-live", "s-default"]);
  assert.equal(sessions[0].pinned, true);
  assert.equal(sessions[0].title, "置顶会话");
  assert.equal(sessions[1].title, "缓存标题");
  assert.equal(sessions[1].updatedAt, 900);
  assert.deepEqual(
    { provider: sessions[1].provider, model: sessions[1].model },
    { provider: "openrouter", model: "x/y:free" },
  );
  assert.equal(sessions[2].title, "运行中的会话");
  assert.equal(sessions[2].running, true);
  assert.equal(sessions[2].updatedAt, 500);
  assert.equal(sessions[3].provider, "deepseek-account");
  assert.equal(sessions[3].model, "deepseek-flash");
  assert.equal(sessions[3].running, false);
});

test("getHistory prefers live events, maps turns and filters synthetic user messages", async () => {
  const liveAgents = new Map([
    [
      "s-live",
      {
        session: {
          snapshotEvents: () => [
            { type: "turn/start", time: 1, data: { turn: 1 } },
            { type: "user/message", time: 2, data: { content: [{ type: "text", text: "问" }], source: { kind: "user" } } },
            { type: "user/message", time: 3, data: { content: [{ type: "text", text: "插件注入" }], source: { kind: "plugin", plugin: "x" } } },
            { type: "assistant/message", time: 4, data: { message: { content: [{ type: "text", text: "答" }] } } },
            { type: "tool/call", time: 5, data: { callId: "c1", name: "read", arguments: "{}" } },
            { type: "tool/result", time: 6, data: { message: { content: [{ type: "text", text: "ok" }], source: { callId: "c1" } } } },
            { type: "turn/end", time: 7, data: { reason: "stop" } },
            { type: "session/title", time: 8, data: { title: "x" } },
          ],
        },
      },
    ],
  ]);
  const { ops } = makeOps({ liveAgents });
  const { events } = await ops.getHistory({ sessionId: "s-live", limit: 20 });
  assert.deepEqual(events.map((e) => e.type), [
    "turn.start",
    "user.message",
    "assistant.message",
    "tool.call",
    "tool.result",
    "turn.end",
  ]);
  assert.equal(events[1].data.text, "问");
  assert.equal(events[2].data.text, "答");
  assert.equal(events[4].data.callId, "c1");
  assert.equal(events[4].data.isError, false);
});

test("getHistory falls back to sessionQuery.readSession and slices to limit", async () => {
  const readSessions = {
    "s-disk": {
      events: [
        { type: "user/message", time: 1, data: { content: [{ type: "text", text: "a" }] } },
        { type: "assistant/message", time: 2, data: { message: { content: [{ type: "text", text: "b" }] } } },
        { type: "user/message", time: 3, data: { content: [{ type: "text", text: "c" }] } },
      ],
    },
  };
  const { ops } = makeOps({ readSessions });
  const { events } = await ops.getHistory({ sessionId: "s-disk", limit: 2 });
  assert.deepEqual(events.map((e) => e.data.text), ["b", "c"]);
});

test("listModels returns providers, models, reasoning metadata and default selection", async () => {
  const { ops } = makeOps();
  const catalog = await ops.listModels();
  assert.equal(catalog.providers.length, 2);
  assert.equal(catalog.providers[0].models.length, 2);
  const reasoner = catalog.providers[0].models[1];
  assert.equal(reasoner.description, "推理");
  assert.deepEqual(reasoner.reasoning.efforts.map((e) => e.id), ["high", "low"]);
  assert.equal(reasoner.reasoning.defaultEffort, "high");
  assert.equal(catalog.providers[0].models[0].reasoning, undefined);
  assert.deepEqual(catalog.default, { provider: "deepseek-account", model: "deepseek-flash" });
});

test("selectModel routes to sessionController for sessions and saveSelection for default", async () => {
  const { ops, selected, savedDefaults } = makeOps();
  const forSession = await ops.selectModel({
    sessionId: "s-1",
    provider: "deepseek-account",
    model: "deepseek-reasoner",
    reasoningEffort: "high",
  });
  assert.equal(forSession.scope, "session");
  assert.deepEqual(selected, [
    { sessionId: "s-1", provider: "deepseek-account", model: "deepseek-reasoner", reasoningEffort: "high" },
  ]);
  const forDefault = await ops.selectModel({ provider: "openrouter", model: "x/y:free" });
  assert.equal(forDefault.scope, "default");
  assert.deepEqual(savedDefaults, [{ provider: "openrouter", model: "x/y:free" }]);
});

test("selectModel reports controller errors as model_select_failed", async () => {
  const { ops } = makeOps({ selectError: "unknown model" });
  await assert.rejects(
    () => ops.selectModel({ sessionId: "s-1", provider: "p", model: "m" }),
    (err) => err.code === "model_select_failed" && /unknown model/.test(err.message),
  );
});

test("selectionFromValue accepts next/lastUsed/direct shapes", () => {
  assert.deepEqual(selectionFromValue({ next: { provider: "a", model: "b", reasoningEffort: "high" } }), {
    provider: "a",
    model: "b",
    reasoningEffort: "high",
  });
  assert.deepEqual(selectionFromValue({ lastUsed: { provider: "a", model: "b" } }), { provider: "a", model: "b" });
  assert.deepEqual(selectionFromValue({ provider: "a", model: "b" }), { provider: "a", model: "b" });
  assert.equal(selectionFromValue({ next: null }), undefined);
  assert.equal(mapHistoryEvent({ type: "session/title" }), null);
});
