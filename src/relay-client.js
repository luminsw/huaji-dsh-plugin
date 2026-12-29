/**
 * RelayClient：向花阁中继注册本机 DSH 设备，并维持出站 WebSocket。
 *
 * - 注册：POST {relayUrl}/v1/agent/enroll → {dshId, agentToken}，持久化到 state store；
 * - 连接：GET {relayUrl}/v1/agent/ws?token=<agentToken>（WebSocket）；
 * - 断开后 1s → 2s → … → 30s 指数退避重连；重连成功后清零；
 * - 连接建立后立刻发 agent.hello（设备名/平台/版本）；收到 ping 回 pong；
 * - 若连接尚未打开就失败（如中继数据被清空导致 401），下一次重试前强制重新注册。
 *
 * 不依赖任何第三方包：Node 22+ 自带全局 fetch / WebSocket；
 * 测试时可注入 fetchImpl / WebSocketImpl / 定时器。
 */

export const BACKOFF_START_MS = 1000;
export const BACKOFF_MAX_MS = 30_000;
export const HELLO_TIMEOUT_MS = 15_000;

export function normalizeRelayUrl(url) {
  return String(url ?? "").trim().replace(/\/+$/, "");
}

export class RelayClient {
  /**
   * @param {object} options
   * @param {string} options.relayUrl
   * @param {string} [options.enrollKey]
   * @param {{name:string, platform:string, arch:string, hostname:string, pluginVersion:string}} options.device
   * @param {{load:()=>Record<string,string>, save:(s:Record<string,string>)=>void}} options.store
   * @param {(frame: any) => void} [options.onFrame]
   * @param {(status: {connected: boolean}) => void} [options.onStatus]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {any} [options.WebSocketImpl]
   * @param {number} [options.backoffStart]
   * @param {number} [options.backoffMax]
   * @param {(msg: string) => void} [options.log]
   */
  constructor(options) {
    this.relayUrl = normalizeRelayUrl(options.relayUrl);
    this.enrollKey = options.enrollKey ?? "";
    this.device = { ...options.device };
    this.store = options.store;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.onFrame = options.onFrame ?? (() => {});
    this.onStatus = options.onStatus ?? (() => {});
    this.backoffStart = options.backoffStart ?? BACKOFF_START_MS;
    this.backoffMax = options.backoffMax ?? BACKOFF_MAX_MS;
    this.log = options.log ?? (() => {});

    this.state = { ...(this.store.load() || {}) };
    this.ws = null;
    this.connected = false;
    this.lastError = "";
    this.attempt = 0;
    this._started = false;
    this._stopped = false;
    this._gen = 0;
    this._reconnectTimer = null;
    this._sleepResolve = null;
    this._forceReenroll = false;
  }

  get dshId() {
    return this.state.dshId ?? "";
  }

  /** 启动连接循环（运行中幂等；停止后可再次启动）。 */
  start() {
    if (this._started && !this._stopped) return;
    this._started = true;
    this._stopped = false;
    const gen = ++this._gen;
    this._loop(gen).catch((err) => {
      this.lastError = messageOf(err);
      this.log(`relay loop crashed: ${this.lastError}`);
    });
  }

  /** 停止连接并关闭 WebSocket。 */
  stop() {
    this._stopped = true;
    this._gen += 1;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._sleepResolve) {
      const r = this._sleepResolve;
      this._sleepResolve = null;
      r();
    }
    const ws = this.ws;
    this.ws = null;
    this._setConnected(false);
    if (ws) {
      try {
        ws.close();
      } catch {
        /* noop */
      }
    }
  }

  /** 更新设备展示信息（下次 agent.hello 生效）。 */
  updateDevice(patch) {
    if (patch && typeof patch === "object") Object.assign(this.device, patch);
  }

  /** 注册（或重注册）设备。force=false 且本地已有 token 时直接复用。 */
  async ensureEnrolled(force = false) {
    if (!force && this.state.agentToken && this.state.dshId) return this.state;
    const body = {
      enrollKey: this.enrollKey,
      name: this.device.name,
      platform: this.device.platform,
      arch: this.device.arch,
      hostname: this.device.hostname,
      pluginVersion: this.device.pluginVersion,
    };
    if (this.state.dshId) body.dshId = this.state.dshId;
    let res;
    try {
      res = await this.fetchImpl(`${this.relayUrl}/v1/agent/enroll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      const e = new Error(`enroll network error: ${messageOf(err)}`);
      e.network = true;
      throw e;
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.dshId || !data.agentToken) {
      const err = new Error(`enroll failed: ${data?.error ?? `HTTP ${res.status}`}`);
      err.status = res.status;
      err.code = data?.error;
      throw err;
    }
    this.state = { dshId: data.dshId, agentToken: data.agentToken };
    this.store.save(this.state);
    return this.state;
  }

  /** 发给中继一帧 JSON；未连接时返回 false。 */
  send(obj) {
    const ws = this.ws;
    if (!ws || !this.connected) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      this.lastError = messageOf(err);
      return false;
    }
  }

  /** 请求中继换一个新配对码（中继回 agent.pairing）。 */
  requestPairingRefresh() {
    return this.send({ type: "pairing.refresh" });
  }

  wsUrl() {
    const base = this.relayUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    return `${base}/v1/agent/ws?token=${encodeURIComponent(this.state.agentToken ?? "")}`;
  }

  async _loop(gen) {
    const alive = () => !this._stopped && gen === this._gen;
    while (alive()) {
      try {
        await this.ensureEnrolled(this._forceReenroll);
        if (!alive()) break;
        this._forceReenroll = false;
        await this._openOnce();
      } catch (err) {
        this.lastError = messageOf(err);
        this.log(`relay connect error: ${this.lastError}`);
        if (err && (err.status === 401 || err.status === 403)) {
          // token 失效：清掉本地 token，下一轮让中继重新签发
          this.state.agentToken = "";
          this.store.save(this.state);
        }
      }
      if (!alive()) break;
      const delay = Math.min(this.backoffMax, this.backoffStart * 2 ** Math.min(this.attempt, 10));
      this.attempt += 1;
      await this._sleep(delay);
    }
  }

  /** 打开一次 WebSocket，直到它关闭才 resolve。 */
  _openOnce() {
    return new Promise((resolve) => {
      let settled = false;
      let opened = false;
      let ws;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (this.ws === ws) this.ws = null;
        this._setConnected(false);
        if (!opened) this._forceReenroll = true;
        resolve();
      };
      try {
        ws = new this.WebSocketImpl(this.wsUrl());
      } catch (err) {
        this.lastError = messageOf(err);
        finish();
        return;
      }
      this.ws = ws;
      const onOpen = () => {
        if (this._stopped || this.ws !== ws) {
          try {
            ws.close();
          } catch {
            /* noop */
          }
          return;
        }
        opened = true;
        this.attempt = 0;
        this.lastError = "";
        this._setConnected(true);
        this.send({ type: "agent.hello", ...this.device });
      };
      const onMessage = (event) => {
        let frame;
        try {
          const raw = typeof event?.data === "string" ? event.data : String(event?.data ?? "");
          frame = JSON.parse(raw);
        } catch {
          return;
        }
        if (!frame || typeof frame !== "object") return;
        if (frame.type === "ping") {
          this.send({ type: "pong" });
          return;
        }
        try {
          this.onFrame(frame);
        } catch (err) {
          this.log(`onFrame error: ${messageOf(err)}`);
        }
      };
      const onError = (event) => {
        const msg = event?.message || event?.error?.message || "";
        if (msg) this.lastError = String(msg);
      };
      const onClose = () => {
        finish();
      };
      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", onOpen);
        ws.addEventListener("message", onMessage);
        ws.addEventListener("error", onError);
        ws.addEventListener("close", onClose);
      } else if (typeof ws.on === "function") {
        ws.on("open", onOpen);
        ws.on("message", (data) => onMessage({ data: typeof data === "string" ? data : data?.toString?.("utf8") ?? "" }));
        ws.on("error", onError);
        ws.on("close", onClose);
      }
    });
  }

  _setConnected(value) {
    if (this.connected === value) return;
    this.connected = value;
    try {
      this.onStatus({ connected: value });
    } catch {
      /* noop */
    }
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      if (this._stopped) {
        resolve();
        return;
      }
      this._sleepResolve = resolve;
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        this._sleepResolve = null;
        resolve();
      }, ms);
      if (typeof this._reconnectTimer?.unref === "function") this._reconnectTimer.unref();
    });
  }
}

function messageOf(err) {
  return err instanceof Error ? err.message : String(err);
}
