/**
 * huaji-dsh-plugin 客户端模块（DSH Web UI 侧）。
 *
 * 由 DSH 客户端模块系统按 lazy-CJS factory 加载（window.__ModuleLoader__.load），
 * 与 baihua-dsh-plugin / dsh-wechat 同款手写格式。
 *
 * 作用：在 DSH 设置 → 插件页注册一张「花记远程」卡片：
 *  - 中继连接状态、设备名、dshId；
 *  - 当前配对码 + 剩余有效期（每 3s 轮询 /huaji-remote/status）；
 *  - 「换一个新配对码」按钮（POST /huaji-remote/pairing/refresh）；
 *  - 已配对的花记客户端列表；
 *  - 最近错误（如有）。
 */
window.__ModuleLoader__.load({
  id: "huaji-dsh-plugin",
  factory(require) {
    const React = require("react");
    const { useState, useEffect, useCallback } = React;
    const h = React.createElement;

    const STATUS_URL = "/huaji-remote/status";
    const REFRESH_URL = "/huaji-remote/pairing/refresh";

    const fmtRemain = (expiresAt) => {
      if (!expiresAt) return "";
      const ms = expiresAt - Date.now();
      if (ms <= 0) return "已过期，点「换一个新配对码」";
      const s = Math.floor(ms / 1000);
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${m}:${r < 10 ? "0" : ""}${r}`;
    };

    const fmtTime = (ms) => {
      if (!ms) return "—";
      try {
        return new Date(ms).toLocaleString();
      } catch {
        return String(ms);
      }
    };

    function HuajiRemoteCard() {
      const [status, setStatus] = useState(null);
      const [error, setError] = useState("");
      const [msg, setMsg] = useState("");
      const [busy, setBusy] = useState(false);
      const [now, setNow] = useState(Date.now());

      const load = useCallback(async () => {
        try {
          const res = await fetch(STATUS_URL, { cache: "no-store" });
          const j = await res.json().catch(() => null);
          if (!j || !j.ok) throw new Error((j && j.error) || "HTTP " + res.status);
          setStatus(j);
          setError("");
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }, []);

      useEffect(() => {
        void load();
        const t = setInterval(() => {
          setNow(Date.now());
          void load();
        }, 3000);
        return () => clearInterval(t);
      }, [load]);

      const refreshCode = async () => {
        setBusy(true);
        setMsg("");
        try {
          const res = await fetch(REFRESH_URL, { method: "POST", cache: "no-store" });
          const j = await res.json().catch(() => null);
          if (!j || !j.ok) throw new Error((j && j.error) || "HTTP " + res.status);
          setMsg("已请求新配对码");
          setTimeout(() => void load(), 400);
        } catch (e) {
          setMsg("刷新失败：" + (e instanceof Error ? e.message : String(e)));
        } finally {
          setBusy(false);
        }
      };

      if (!status) {
        return h(
          "div",
          { style: { padding: 12, fontSize: 13 } },
          error ? "读取花记远程状态失败：" + error : "正在读取花记远程状态…",
        );
      }

      const pairing = status.pairing;
      const clients = Array.isArray(status.clients) ? status.clients : [];
      const online = !!status.connected;

      return h(
        "div",
        { style: { padding: 12, fontSize: 13, lineHeight: 1.8 } },
        h(
          "div",
          { style: { fontWeight: 600, fontSize: 14, marginBottom: 4 } },
          "花记远程",
        ),
        h(
          "div",
          null,
          "中继：" + (status.relayUrl || "—"),
        ),
        h(
          "div",
          { style: { color: online ? "#2e7d32" : "#c0392b" } },
          online ? "● 已连接" : "○ 未连接" + (status.lastError || error ? "（" + (status.lastError || error) + "）" : ""),
        ),
        h("div", null, "设备：" + (status.name || "—") + (status.dshId ? " · " + status.dshId : "")),
        !status.enabled
          ? h("div", { style: { color: "#b7791f" } }, "插件已禁用（enabled=false）或未配置 relayUrl")
          : null,
        online
          ? h(
              "div",
              { style: { marginTop: 10, borderTop: "1px solid var(--dsw-alias-border-l2, #e5e5e5)", paddingTop: 8 } },
              h("div", { style: { fontWeight: 600 } }, "配对码（在花记 App 里输入）"),
              !pairing
                ? h("div", { style: { color: "#888" } }, "暂无配对码")
                : h(
                    "div",
                    null,
                    h(
                      "span",
                      {
                        style: {
                          fontSize: 22,
                          fontWeight: 700,
                          letterSpacing: 2,
                          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                        },
                      },
                      String(pairing.code || "").replace(/(.{4})(?=.)/, "$1-"),
                    ),
                    h(
                      "span",
                      { style: { marginLeft: 10, color: "#888" } },
                      "剩余 " + fmtRemain(pairing.expiresAt || 0),
                    ),
                  ),
              h(
                "button",
                { style: { marginTop: 6 }, disabled: busy, onClick: refreshCode },
                busy ? "刷新中…" : "换一个新配对码",
              ),
              msg ? h("div", { style: { marginTop: 4, color: "#888" } }, msg) : null,
            )
          : null,
        h(
          "div",
          { style: { marginTop: 10, borderTop: "1px solid var(--dsw-alias-border-l2, #e5e5e5)", paddingTop: 8 } },
          h("div", { style: { fontWeight: 600 } }, "已配对的花记客户端（" + clients.length + "）"),
          clients.length === 0
            ? h("div", { style: { color: "#888" } }, "还没有。在花记 App 里输入上面的配对码即可。")
            : clients.map((c) =>
                h(
                  "div",
                  { key: c.clientId || c.clientName },
                  "· " + (c.clientName || c.clientId || "花记") + (c.platform ? "（" + c.platform + "）" : "") + " · 配对于 " + fmtTime(c.pairedAt),
                ),
              ),
        ),
      );
    }

    return {
      name: "dsh-huaji-remote-client",
      inject: ["slots"],
      apply(ctx) {
        // DSH 0.2.x/0.3：卡片挂在「插件」页里本 bundle 自己的页面上（key = 包名）。
        ctx.slots.inject("plugins.bundle.config", function* () {
          yield ctx.slots.register(
            { name: "plugins.bundle.config", key: "huaji-dsh-plugin" },
            HuajiRemoteCard,
          );
        });
        // 本行的「配置」页（key = 包名#条目 id）。
        ctx.slots.inject("plugins.row.config", function* () {
          yield ctx.slots.register(
            { name: "plugins.row.config", key: "huaji-dsh-plugin#dsh-huaji-remote" },
            HuajiRemoteCard,
          );
        });
      },
    };
  },
});