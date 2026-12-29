/**
 * 把 DSH 的 session/event 事件映射成花记中继协议（v1）的 conv.event 事件。
 *
 * DSH 原始事件类型（斜杠）        → 协议类型（点）
 *   turn/start                     → turn.start
 *   turn/end                       → turn.end
 *   assistant/chunk                → assistant.chunk
 *   assistant/message              → assistant.message
 *   tool/call                      → tool.call
 *   tool/result                    → tool.result
 * 其他事件（user/message、step/*、request/* 等）返回 null，不转发：
 *   - 用户消息由中继在 POST /messages 时落库；
 *   - 其余为界面内部噪声。
 *
 * 纯函数、无任何依赖，node --test 可直接覆盖。
 */

/** 拉平文本块。 */
export function textOfBlocks(blocks) {
  return (blocks || [])
    .filter((b) => b && b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
}

/** 从 DSH Session 形状里取会话 id（与宿主版本无关的结构化取法）。 */
export function sessionIdOf(session) {
  if (!session || typeof session !== "object") return "";
  const candidates = [session.id, session.header?.id, session.session?.header?.id, session.session?.id];
  for (const c of candidates) {
    if (typeof c === "string" && c) return c;
  }
  return "";
}

/**
 * @param {any} event DSH session/event 事件
 * @returns {{type: string, data: Record<string, any>} | null}
 */
export function mapSessionEvent(event) {
  if (!event || typeof event.type !== "string") return null;
  const data = event.data ?? {};
  switch (event.type) {
    case "turn/start":
      return { type: "turn.start", data: {} };
    case "turn/end": {
      const out = {};
      if (data.reason !== undefined) out.reason = data.reason;
      return { type: "turn.end", data: out };
    }
    case "assistant/chunk": {
      const c = data.chunk ?? {};
      const out = { chunkType: typeof c.type === "string" ? c.type : "text" };
      if (typeof c.text === "string") out.text = c.text;
      return { type: "assistant.chunk", data: out };
    }
    case "assistant/message": {
      const blocks = data.message?.content ?? [];
      const toolCalls = blocks
        .filter((b) => b && b.type === "tool-call")
        .map((b) => ({ id: String(b.id ?? ""), name: b.name ?? "", arguments: b.arguments }));
      const out = { text: textOfBlocks(blocks) };
      if (toolCalls.length > 0) out.toolCalls = toolCalls;
      return { type: "assistant.message", data: out };
    }
    case "tool/call":
      return {
        type: "tool.call",
        data: {
          callId: String(data.callId ?? ""),
          name: data.name ?? "",
          arguments: data.arguments,
        },
      };
    case "tool/result": {
      const blocks = (data.message?.content ?? []).filter(
        (b) => b && (b.type === "text" || b.type === "reasoning"),
      );
      const text = blocks.map((b) => b.text ?? "").join("");
      const callId = String(data.callId ?? data.message?.source?.callId ?? "");
      return { type: "tool.result", data: { callId, text, isError: data.error != null } };
    }
    default:
      return null;
  }
}

/**
 * 映射 DSH 0.3 的 `agent/assistant-stream` 实时帧（只处理 type === "chunk"）。
 * 帧形状：{ type: "start"|"chunk"|"end", attemptId, revision, index, chunk }
 * chunk.type: "text-delta" | "reasoning-delta" | "block-end" | ...
 * 只把文本/推理增量转成 assistant.chunk；其余（block-end 等）返回 null，
 * 完整一步由随后到来的 assistant/message（session/event）承载。
 */
export function mapStreamFrame(frame) {
  if (!frame || typeof frame !== "object" || frame.type !== "chunk") return null;
  const chunk = frame.chunk;
  if (!chunk || typeof chunk !== "object") return null;
  let chunkType = "";
  if (chunk.type === "text-delta") chunkType = "text";
  else if (chunk.type === "reasoning-delta") chunkType = "reasoning";
  if (!chunkType || typeof chunk.text !== "string" || !chunk.text) return null;
  return { type: "assistant.chunk", data: { chunkType, text: chunk.text } };
}
