/**
 * 设备状态持久化：~/.dsh/huaji-remote/state.json
 * 只保存中继签发的 dshId / agentToken（不含任何 DSH 凭据）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function defaultStatePath() {
  return path.join(os.homedir(), ".dsh", "huaji-remote", "state.json");
}

/** 读取状态；文件缺失/损坏时返回空对象（重新注册即可）。 */
export function loadState(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return {};
    const out = {};
    if (typeof data.dshId === "string" && data.dshId) out.dshId = data.dshId;
    if (typeof data.agentToken === "string" && data.agentToken) out.agentToken = data.agentToken;
    return out;
  } catch {
    return {};
  }
}

/** 原子写入状态（临时文件 + rename，权限 0600）。 */
export function saveState(file, state) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const clean = {};
  if (state && typeof state.dshId === "string" && state.dshId) clean.dshId = state.dshId;
  if (state && typeof state.agentToken === "string" && state.agentToken) clean.agentToken = state.agentToken;
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}
