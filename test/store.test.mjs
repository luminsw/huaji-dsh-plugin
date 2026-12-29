import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadState, saveState } from "../src/store.js";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "huaji-store-"));
}

test("saveState / loadState roundtrip", () => {
  const dir = tmpDir();
  const file = path.join(dir, "nested", "state.json");
  saveState(file, { dshId: "dsh_abc", agentToken: "tok_123" });
  assert.deepEqual(loadState(file), { dshId: "dsh_abc", agentToken: "tok_123" });
  // 不残留临时文件
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["state.json"]);
});

test("saveState drops unknown fields and empties", () => {
  const dir = tmpDir();
  const file = path.join(dir, "state.json");
  saveState(file, { dshId: "dsh_1", agentToken: "", other: "x" });
  assert.deepEqual(loadState(file), { dshId: "dsh_1" });
});

test("loadState tolerates missing or corrupt file", () => {
  const dir = tmpDir();
  assert.deepEqual(loadState(path.join(dir, "missing.json")), {});
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{not json");
  assert.deepEqual(loadState(bad), {});
  fs.writeFileSync(bad, "null");
  assert.deepEqual(loadState(bad), {});
});