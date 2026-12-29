import test from "node:test";
import assert from "node:assert/strict";
import { RelayClient, normalizeRelayUrl } from "../src/relay-client.js";

class FakeWs {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.listeners = {};
    this.sent = [];
    this.closed = false;
    FakeWs.instances.push(this);
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  send(text) {
    if (this.closed) throw new Error("ws closed");
    this.sent.push(text);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", {});
  }
  emit(type, ev) {
    for (const fn of this.listeners[type] || []) fn(ev);
  }
  open() {
    this.emit("open", {});
  }
  message(obj) {
    this.emit("message", { data: typeof obj === "string" ? obj : JSON.stringify(obj) });
  }
  frames() {
    return this.sent.map((s) => JSON.parse(s));
  }
}

class FakeStore {
  constructor(initial = {}) {
    this.state = { ...initial };
    this.saves = 0;
  }
  load() {
    return { ...this.state };
  }
  save(state) {
    this.state = { ...state };
    this.saves += 1;
  }
}

const DEVICE = {
  name: "Mac Mini",
  platform: "darwin",
  arch: "arm64",
  hostname: "mac-mini",
  pluginVersion: "0.1.0",
};

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, label = "condition", timeoutMs = 1000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await tick(2);
  }
}

function makeClient(overrides = {}) {
  const fetches = [];
  const fetchImpl = async (url, init) => {
    fetches.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    if (overrides.fetch) return overrides.fetch(url, init);
    return jsonResponse(200, { dshId: "dsh_test", agentToken: "tok_new" });
  };
  const store = overrides.store ?? new FakeStore();
  const frames = [];
  const statuses = [];
  const client = new RelayClient({
    relayUrl: overrides.relayUrl ?? "https://relay.example/dsh-relay/",
    enrollKey: overrides.enrollKey ?? "k1",
    device: DEVICE,
    store,
    fetchImpl,
    WebSocketImpl: FakeWs,
    onFrame: (f) => frames.push(f),
    onStatus: (s) => statuses.push(s.connected),
    backoffStart: 1,
    backoffMax: 5,
    log: () => {},
  });
  return { client, fetches, frames, statuses, store };
}

test("normalizeRelayUrl trims trailing slashes", () => {
  assert.equal(normalizeRelayUrl(" https://a.b/x/// "), "https://a.b/x");
  assert.equal(normalizeRelayUrl(undefined), "");
});

test("enrolls, opens ws, sends agent.hello, routes frames and answers ping", async () => {
  FakeWs.instances = [];
  const { client, fetches, frames, statuses, store } = makeClient();
  client.start();
  await waitFor(() => FakeWs.instances.length === 1, "ws created");
  const ws = FakeWs.instances[0];
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].url, "https://relay.example/dsh-relay/v1/agent/enroll");
  assert.deepEqual(fetches[0].body, { enrollKey: "k1", ...DEVICE });
  assert.equal(ws.url, "wss://relay.example/dsh-relay/v1/agent/ws?token=tok_new");
  assert.deepEqual(store.state, { dshId: "dsh_test", agentToken: "tok_new" });

  ws.open();
  assert.deepEqual(ws.frames()[0], { type: "agent.hello", ...DEVICE });
  assert.deepEqual(statuses, [true]);

  ws.message({ type: "ping" });
  assert.deepEqual(ws.frames()[1], { type: "pong" });

  ws.message({ type: "agent.hello.ok", dshId: "dsh_test", pairing: { code: "ABCD2345", expiresAt: 1 }, clients: [] });
  ws.message("not-json");
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, "agent.hello.ok");

  client.stop();
  await tick(10);
  assert.deepEqual(statuses, [true, false]);
  assert.equal(client.connected, false);
});

test("reuses stored token without enrolling again", async () => {
  FakeWs.instances = [];
  const store = new FakeStore({ dshId: "dsh_old", agentToken: "tok_old" });
  const { client, fetches } = makeClient({ store });
  client.start();
  await waitFor(() => FakeWs.instances.length === 1, "ws created");
  assert.equal(fetches.length, 0);
  assert.match(FakeWs.instances[0].url, /token=tok_old/);
  assert.equal(client.dshId, "dsh_old");
  client.stop();
  await tick(10);
});

test("reconnects with backoff after close and clears token on 401 enroll", async () => {
  FakeWs.instances = [];
  let calls = 0;
  const { client, store } = (() => {
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) return jsonResponse(200, { dshId: "dsh_a", agentToken: "tok_a" });
      return jsonResponse(403, { error: "invalid_enroll_key" });
    };
    const store = new FakeStore();
    const client = new RelayClient({
      relayUrl: "https://relay.example/dsh-relay",
      enrollKey: "bad",
      device: DEVICE,
      store,
      fetchImpl,
      WebSocketImpl: FakeWs,
      backoffStart: 1,
      backoffMax: 3,
      log: () => {},
    });
    return { client, store };
  })();

  client.start();
  await waitFor(() => FakeWs.instances.length === 1, "first ws");
  const ws = FakeWs.instances[0];
  ws.open();
  ws.close(); // 连接后断开 → 用同一 token 重连，不重新注册
  await waitFor(() => FakeWs.instances.length === 2, "second ws");
  assert.equal(calls, 1);
  assert.match(FakeWs.instances[1].url, /token=tok_a/);

  // 第二次连接尚未打开就断开（模拟中继 401）→ 下一轮强制重新注册
  FakeWs.instances[1].close();
  await waitFor(() => calls >= 2, "re-enroll");
  assert.ok(!client.state.agentToken);
  assert.equal(store.state.dshId, "dsh_a");
  assert.ok(!store.state.agentToken);
  client.stop();
  await tick(10);
});

test("requestPairingRefresh sends pairing.refresh only when connected", async () => {
  FakeWs.instances = [];
  const store = new FakeStore({ dshId: "dsh_old", agentToken: "tok_old" });
  const { client } = makeClient({ store });
  assert.equal(client.requestPairingRefresh(), false);
  client.start();
  await waitFor(() => FakeWs.instances.length === 1, "ws created");
  assert.equal(client.requestPairingRefresh(), false); // 尚未 open
  FakeWs.instances[0].open();
  assert.equal(client.requestPairingRefresh(), true);
  const frames = FakeWs.instances[0].frames();
  assert.deepEqual(frames.at(-1), { type: "pairing.refresh" });
  client.stop();
  await tick(10);
});

test("onFrame exceptions do not break the receive loop", async () => {
  FakeWs.instances = [];
  const store = new FakeStore({ dshId: "dsh_old", agentToken: "tok_old" });
  let count = 0;
  const client = new RelayClient({
    relayUrl: "https://relay.example/dsh-relay",
    device: DEVICE,
    store,
    fetchImpl: async () => jsonResponse(500, {}),
    WebSocketImpl: FakeWs,
    backoffStart: 1,
    backoffMax: 2,
    onFrame: () => {
      count += 1;
      throw new Error("boom");
    },
    log: () => {},
  });
  client.start();
  await waitFor(() => FakeWs.instances.length === 1, "ws created");
  const ws = FakeWs.instances[0];
  ws.open();
  ws.message({ type: "agent.clients", clients: [] });
  ws.message({ type: "agent.pairing", code: "X", expiresAt: 1 });
  assert.equal(count, 2);
  client.stop();
  await tick(10);
});

test("stop then start reconnects (restartable)", async () => {
  FakeWs.instances = [];
  const store = new FakeStore({ dshId: "dsh_old", agentToken: "tok_old" });
  const { client } = makeClient({ store });
  client.start();
  await waitFor(() => FakeWs.instances.length === 1, "first ws");
  FakeWs.instances[0].open();
  client.stop();
  await tick(10);
  client.start();
  await waitFor(() => FakeWs.instances.length === 2, "second ws after restart");
  FakeWs.instances[1].open();
  assert.equal(client.connected, true);
  client.stop();
  await tick(10);
});

test("wsUrl maps https to wss and encodes token", () => {
  const store = new FakeStore({ dshId: "d", agentToken: "a+b/c=" });
  const { client } = makeClient({ store });
  client.state.agentToken = "a+b/c=";
  assert.equal(client.wsUrl(), "wss://relay.example/dsh-relay/v1/agent/ws?token=a%2Bb%2Fc%3D");
});