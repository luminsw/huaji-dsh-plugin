import test from "node:test";
import assert from "node:assert/strict";
import { mapSessionEvent, mapStreamFrame, sessionIdOf, textOfBlocks } from "../src/events.js";

test("maps turn lifecycle events", () => {
  assert.deepEqual(mapSessionEvent({ type: "turn/start", data: { turn: 1 } }), { type: "turn.start", data: {} });
  assert.deepEqual(mapSessionEvent({ type: "turn/end", data: { reason: { kind: "blocked" } } }), {
    type: "turn.end",
    data: { reason: { kind: "blocked" } },
  });
  assert.deepEqual(mapSessionEvent({ type: "turn/end", data: {} }), { type: "turn.end", data: {} });
});

test("maps assistant/chunk keeping chunkType and text", () => {
  assert.deepEqual(
    mapSessionEvent({ type: "assistant/chunk", data: { chunk: { type: "text", text: "你好" } } }),
    { type: "assistant.chunk", data: { chunkType: "text", text: "你好" } },
  );
  assert.deepEqual(
    mapSessionEvent({ type: "assistant/chunk", data: { chunk: { type: "reasoning-delta", text: "想" } } }),
    { type: "assistant.chunk", data: { chunkType: "reasoning-delta", text: "想" } },
  );
  // 无 text 字段的 chunk（如工具调用参数增量）只保留类型
  assert.deepEqual(
    mapSessionEvent({ type: "assistant/chunk", data: { chunk: { type: "tool-call-delta" } } }),
    { type: "assistant.chunk", data: { chunkType: "tool-call-delta" } },
  );
});

test("maps assistant/message with text and toolCalls", () => {
  const mapped = mapSessionEvent({
    type: "assistant/message",
    data: {
      message: {
        content: [
          { type: "reasoning", text: "ignored" },
          { type: "text", text: "先看 " },
          { type: "text", text: "编译" },
          { type: "tool-call", id: 7, name: "bash", arguments: { cmd: "ls" } },
        ],
      },
    },
  });
  assert.deepEqual(mapped, {
    type: "assistant.message",
    data: { text: "先看 编译", toolCalls: [{ id: "7", name: "bash", arguments: { cmd: "ls" } }] },
  });
  const noTools = mapSessionEvent({ type: "assistant/message", data: { message: { content: [{ type: "text", text: "ok" }] } } });
  assert.deepEqual(noTools, { type: "assistant.message", data: { text: "ok" } });
});

test("maps tool/call and tool/result", () => {
  assert.deepEqual(
    mapSessionEvent({ type: "tool/call", data: { callId: 12, name: "read_file", arguments: { path: "a" } } }),
    { type: "tool.call", data: { callId: "12", name: "read_file", arguments: { path: "a" } } },
  );
  assert.deepEqual(
    mapSessionEvent({
      type: "tool/result",
      data: { message: { source: { callId: 12 }, content: [{ type: "text", text: "done" }] } },
    }),
    { type: "tool.result", data: { callId: "12", text: "done", isError: false } },
  );
  assert.deepEqual(
    mapSessionEvent({
      type: "tool/result",
      data: { message: { source: { callId: "c9" }, content: [{ type: "text", text: "boom" }] }, error: "failed" },
    }),
    { type: "tool.result", data: { callId: "c9", text: "boom", isError: true } },
  );
});

test("ignores noise events and malformed input", () => {
  assert.equal(mapSessionEvent({ type: "user/message", data: {} }), null);
  assert.equal(mapSessionEvent({ type: "step/start", data: {} }), null);
  assert.equal(mapSessionEvent({ type: "request/header", data: {} }), null);
  assert.equal(mapSessionEvent(null), null);
  assert.equal(mapSessionEvent({}), null);
});

test("sessionIdOf reads id from multiple session shapes", () => {
  assert.equal(sessionIdOf({ id: "s1" }), "s1");
  assert.equal(sessionIdOf({ header: { id: "s2" } }), "s2");
  assert.equal(sessionIdOf({ session: { header: { id: "s3" } } }), "s3");
  assert.equal(sessionIdOf({}), "");
  assert.equal(sessionIdOf(null), "");
});

test("textOfBlocks joins only text blocks", () => {
  assert.equal(textOfBlocks([{ type: "text", text: "a" }, { type: "reasoning", text: "b" }, { type: "text", text: "c" }]), "ac");
  assert.equal(textOfBlocks(undefined), "");
});
test("mapStreamFrame maps text/reasoning deltas and ignores other frames", () => {
  assert.deepEqual(mapStreamFrame({ type: "chunk", chunk: { type: "text-delta", text: "你" } }), {
    type: "assistant.chunk",
    data: { chunkType: "text", text: "你" },
  });
  assert.deepEqual(mapStreamFrame({ type: "chunk", chunk: { type: "reasoning-delta", text: "想" } }), {
    type: "assistant.chunk",
    data: { chunkType: "reasoning", text: "想" },
  });
  assert.equal(mapStreamFrame({ type: "chunk", chunk: { type: "block-end", block: { type: "text", text: "x" } } }), null);
  assert.equal(mapStreamFrame({ type: "chunk", chunk: { type: "text-delta", text: "" } }), null);
  assert.equal(mapStreamFrame({ type: "start" }), null);
  assert.equal(mapStreamFrame({ type: "end" }), null);
  assert.equal(mapStreamFrame(null), null);
});
