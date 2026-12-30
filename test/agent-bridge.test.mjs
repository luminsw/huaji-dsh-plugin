import test from "node:test";
import assert from "node:assert/strict";
import { createAgentBridge, createUserMessage, mintSessionId, resolveCwd } from "../src/agent-bridge.js";

function fakeCtx(overrides = {}) {
  const created = [];
  const resumed = [];
  const liveAgents = new Map();
  const presetMounts = [];
  const ctx = {
    created,
    resumed,
    liveAgents,
    presetMounts,
    get(service) {
      if (service === "agents") {
        return {
          get: (id) => liveAgents.get(id),
          create: async (opts) => {
            created.push(opts);
            const agent = overrides.makeAgent ? overrides.makeAgent(opts.sessionId) : makeAgent(opts.sessionId, opts.meta);
            liveAgents.set(opts.sessionId, agent);
            if (typeof opts.setup === "function") await opts.setup({}, agent);
            return { agent };
          },
          resume: async (opts) => {
            resumed.push(opts);
            if (overrides.resumeError) throw new Error(overrides.resumeError);
            const agent = overrides.makeAgent ? overrides.makeAgent(opts.resumeSessionId) : makeAgent(opts.resumeSessionId);
            liveAgents.set(opts.resumeSessionId, agent);
            if (typeof opts.setup === "function") await opts.setup({}, agent);
            return { agent };
          },
        };
      }
      if (service === "agentDefaultModel") {
        return { currentSelection: () => overrides.selection ?? { provider: "deepseek-account", model: "deepseek-flash" } };
      }
      if (service === "agentPresets") {
        return {
          defaultId: overrides.preset ?? "standard",
          mount: async (_agentCtx, presetId) => {
            presetMounts.push(presetId);
          },
        };
      }
      return undefined;
    },
  };
  return ctx;
}

function makeAgent(sessionId, meta) {
  const agent = {
    id: sessionId,
    followups: [],
    cancels: [],
    model: (() => {
      let current;
      return {
        current: () => current,
        select: (sel) => {
          current = sel;
        },
      };
    })(),
    session: { header: { id: sessionId, ...(meta?.agentPreset ? { agentPreset: meta.agentPreset } : {}) }, requestHeader: () => null },
    followup(msg) {
      agent.followups.push(msg);
    },
    cancel(reason) {
      agent.cancels.push(reason);
    },
  };
  return agent;
}

function setup(overrides = {}, config = {}) {
  const ctx = overrides.ctx ?? fakeCtx(overrides);
  const events = { bound: [], events: [], status: [] };
  const bridge = createAgentBridge({
    ctx,
    config: { cwd: "/tmp/huaji-work", ...config },
    onBound: (convId, sessionId) => events.bound.push([convId, sessionId]),
    onEvent: (convId, event) => events.events.push([convId, event]),
    onStatus: (convId, status, error) => events.status.push([convId, status, error]),
  });
  return { ctx, bridge, events };
}

test("mintSessionId uses session-<uuid> shape", () => {
  assert.match(mintSessionId(), /^session-[0-9a-f-]{36}$/);
});

test("resolveCwd expands ~ and defaults to home", () => {
  assert.equal(resolveCwd(""), process.env.HOME ?? resolveCwd(""));
  assert.equal(resolveCwd("~"), process.env.HOME ?? resolveCwd(""));
  assert.equal(resolveCwd("~/x"), `${process.env.HOME ?? resolveCwd("")}/x`);
  assert.equal(resolveCwd("/opt/work"), "/opt/work");
});

test("createUserMessage freezes a user message with an id", () => {
  const msg = createUserMessage({ content: [{ type: "text", text: "hi" }], source: { kind: "user" } });
  assert.equal(msg.role, "user");
  assert.match(msg.id, /^[0-9a-f-]{36}$/);
  assert.equal(Object.isFrozen(msg), true);
  assert.equal(Object.isFrozen(msg.content[0]), true);
  assert.deepEqual(msg.source, { kind: "user" });
});

test("send creates an agent session, seeds model + preset, reports bound and running", async () => {
  const { ctx, bridge, events } = setup();
  const sessionId = await bridge.send("conv_1", "你好", undefined);
  assert.match(sessionId, /^session-/);
  assert.equal(ctx.created.length, 1);
  assert.equal(ctx.created[0].sessionId, sessionId);
  assert.deepEqual(ctx.created[0].meta, { cwd: "/tmp/huaji-work", agentPreset: "standard" });
  assert.deepEqual(ctx.presetMounts, ["standard"]);
  const agent = ctx.liveAgents.get(sessionId);
  assert.deepEqual(agent.model.current(), { provider: "deepseek-account", model: "deepseek-flash" });
  assert.equal(agent.followups.length, 1);
  assert.deepEqual(agent.followups[0].content, [{ type: "text", text: "你好" }]);
  assert.deepEqual(events.bound, [["conv_1", sessionId]]);
  assert.deepEqual(events.status, [["conv_1", "running", undefined]]);
  assert.equal(bridge.convForSession(sessionId), "conv_1");
});

test("same convId reuses the in-memory agent and appends followups", async () => {
  const { ctx, bridge } = setup();
  const first = await bridge.send("conv_1", "one");
  const second = await bridge.send("conv_1", "two");
  assert.equal(second, first);
  assert.equal(ctx.created.length, 1);
  assert.equal(ctx.created[0] && ctx.liveAgents.get(first).followups.length, 2);
});

test("sessionId hint resumes an existing persisted session", async () => {
  const { ctx, bridge, events } = setup();
  const sessionId = await bridge.send("conv_1", "resume me", "session-persisted");
  assert.equal(sessionId, "session-persisted");
  assert.equal(ctx.created.length, 0);
  assert.equal(ctx.resumed.length, 1);
  assert.equal(ctx.resumed[0].resumeSessionId, "session-persisted");
  assert.deepEqual(events.bound, []); // 恢复不重新绑定
  assert.equal(ctx.liveAgents.get("session-persisted").followups.length, 1);
});

test("falls back to a new session when resume fails", async () => {
  const { ctx, bridge, events } = setup({ resumeError: "corrupt session" });
  const sessionId = await bridge.send("conv_1", "hi", "session-broken");
  assert.notEqual(sessionId, "session-broken");
  assert.equal(ctx.created.length, 1);
  assert.equal(events.bound.length, 1);
  assert.equal(ctx.liveAgents.get(sessionId).followups.length, 1);
});

test("reuses a live agent returned by agents.get without creating", async () => {
  const ctx = fakeCtx();
  ctx.liveAgents.set("session-live", makeAgent("session-live"));
  const { bridge } = setup({ ctx });
  const sid = await bridge.send("conv_live", "hello", "session-live");
  assert.equal(sid, "session-live");
  assert.equal(ctx.created.length + ctx.resumed.length, 0);
  assert.equal(ctx.liveAgents.get("session-live").followups.length, 1);
  assert.equal(bridge.convForSession("session-live"), "conv_live");
});

test("model selection falls back to config when no default service", async () => {
  const ctx = fakeCtx({ selection: undefined });
  // 模拟 agentDefaultModel 缺失
  const originalGet = ctx.get.bind(ctx);
  ctx.get = (svc) => (svc === "agentDefaultModel" ? undefined : originalGet(svc));
  const { bridge } = setup({ ctx }, { fallbackProvider: "deepseek-official", fallbackModel: "deepseek-flash" });
  const sid = await bridge.send("conv_fb", "hi");
  assert.deepEqual(ctx.liveAgents.get(sid).model.current(), { provider: "deepseek-official", model: "deepseek-flash" });
});

test("handleSessionEvent forwards only mapped events of bound sessions", async () => {
  const { ctx, bridge, events } = setup();
  const sid = await bridge.send("conv_1", "hi");
  bridge.handleSessionEvent({ id: sid }, { type: "assistant/chunk", data: { chunk: { type: "text", text: "流式" } } });
  bridge.handleSessionEvent({ header: { id: sid } }, { type: "user/message", data: {} });
  bridge.handleSessionEvent({ id: "session-unbound" }, { type: "turn/start", data: {} });
  assert.equal(events.events.length, 1);
  assert.deepEqual(events.events[0], ["conv_1", { type: "assistant.chunk", data: { chunkType: "text", text: "流式" } }]);
  assert.ok(ctx.liveAgents.get(sid));
});

test("cancel calls agent.cancel({kind:'user'}) and returns false for unknown conv", async () => {
  const { ctx, bridge } = setup();
  assert.equal(bridge.cancel("conv_unknown"), false);
  const sid = await bridge.send("conv_1", "long task");
  assert.equal(bridge.cancel("conv_1"), true);
  assert.deepEqual(ctx.liveAgents.get(sid).cancels, [{ kind: "user" }]);
});

test("forgetSession clears both mappings", async () => {
  const { bridge } = setup();
  const sid = await bridge.send("conv_1", "hi");
  bridge.forgetSession(sid);
  assert.equal(bridge.convForSession(sid), undefined);
  assert.equal(bridge.entryFor("conv_1"), undefined);
});

test("concurrent sends for the same conv create a single session", async () => {
  let creates = 0;
  const ctx = fakeCtx({
    makeAgent: (id) => {
      creates += 1;
      return makeAgent(id);
    },
  });
  const { bridge } = setup({ ctx });
  const [a, b] = await Promise.all([bridge.send("conv_race", "1"), bridge.send("conv_race", "2")]);
  assert.equal(a, b);
  assert.equal(ctx.created.length, 1);
  assert.equal(creates, 1);
});

test("chat.send on agents service missing rejects with a clear error", async () => {
  const ctx = fakeCtx();
  ctx.get = () => undefined;
  const { bridge } = setup({ ctx });
  await assert.rejects(() => bridge.send("conv_x", "hi"), /agents 服务不可用/);
});
test("bindExisting forwards events for an adopted session without creating or resuming an agent", async () => {
  const { ctx, bridge, events } = setup();
  bridge.bindExisting("conv_gui", "session-gui");
  assert.equal(ctx.created.length, 0);
  assert.equal(ctx.resumed.length, 0);
  bridge.handleSessionEvent(
    { header: { id: "session-gui" } },
    { type: "assistant/message", data: { message: { content: [{ type: "text", text: "来自桌面" }] } } },
  );
  assert.equal(events.events.length, 1);
  assert.equal(events.events[0][0], "conv_gui");
  assert.equal(events.events[0][1].type, "assistant.message");
});

test("send on a bound existing session resumes it instead of minting a new session", async () => {
  const { ctx, bridge, events } = setup();
  bridge.bindExisting("conv_gui", "session-gui");
  const sid = await bridge.send("conv_gui", "继续", "session-gui");
  assert.equal(sid, "session-gui");
  assert.equal(ctx.created.length, 0);
  assert.equal(ctx.resumed.length, 1);
  assert.equal(ctx.resumed[0].resumeSessionId, "session-gui");
  assert.equal(ctx.liveAgents.get("session-gui").followups.length, 1);
  assert.equal(events.bound.length, 0);
});

test("new remote session attaches to its workspace so it shows up in DSH Desktop", async () => {
  const attached = [];
  const createdWorkspaces = [];
  const ctx = fakeCtx();
  const origGet = ctx.get.bind(ctx);
  ctx.get = (name) => {
    if (name === "workspaceRegistry") {
      return {
        resolveByPath: async (p) => (p === "/tmp/huaji-work" ? { attachSession: async (sid) => attached.push(sid) } : undefined),
        create: async (p) => {
          createdWorkspaces.push(p);
          return { attachSession: async (sid) => attached.push(sid) };
        },
      };
    }
    return origGet(name);
  };
  const bridge = createAgentBridge({ ctx, config: { cwd: "/tmp/huaji-work" } });
  const sid = await bridge.send("conv_ws", "hi", undefined);
  assert.equal(attached.length, 1);
  assert.equal(attached[0], sid);
  assert.equal(createdWorkspaces.length, 0);
});

test("workspace attach failure does not break session creation", async () => {
  const ctx = fakeCtx();
  const origGet = ctx.get.bind(ctx);
  ctx.get = (name) => {
    if (name === "workspaceRegistry") {
      return {
        resolveByPath: async () => ({ attachSession: async () => { throw new Error("boom"); } }),
        create: async () => ({ attachSession: async () => {} }),
      };
    }
    return origGet(name);
  };
  const bridge = createAgentBridge({ ctx, config: { cwd: "/tmp/huaji-work" } });
  const sid = await bridge.send("conv_ws2", "hi", undefined);
  assert.match(sid, /^session-/);
});
