const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { AcpClient, resolveHermesExecutable } = require("../dist/electron/acp.js");

function makeFakeAcpServerScript() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-acp-test-"));
  const script = path.join(dir, "fake-acp.cjs");
  fs.writeFileSync(
    script,
    `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let permReplied = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "hermes-agent", version: "0.21.7" } }
    }));
    return;
  }
  if (msg.method === "session/new") {
    if (!Array.isArray(msg.params.mcpServers)) throw new Error("expected mcpServers array");
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "acp-s1",
        models: { currentModelId: "gpt-5", availableModels: [{ modelId: "gpt-5", name: "GPT-5" }] },
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "accept_edits", name: "Accept Edits" }] }
      }
    }));
    return;
  }
  if (msg.method === "session/prompt") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking project" } } }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "project_brief", kind: "read", status: "in_progress" } }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: "srv-perm-1",
      method: "session/request_permission",
      params: {
        sessionId: msg.params.sessionId,
        toolCall: { toolCallId: "perm-1", title: "Run cargo test", kind: "execute", status: "pending", rawInput: { command: "cargo test" } },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "allow_session", kind: "allow_always", name: "Allow for session" },
          { optionId: "deny", kind: "reject_once", name: "Deny" }
        ]
      }
    }));
    permReplied = msg.id;
    return;
  }
  if (msg.id === "srv-perm-1" && msg.result) {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-s1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" } }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-s1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Permission was " + msg.result.outcome.optionId }
        }
      }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: permReplied,
      result: { stopReason: "end_turn" }
    }));
    return;
  }
  if (msg.method === "session/set_model" || msg.method === "session/set_mode") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    return;
  }
  if (msg.method === "session/list") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessions: [{ sessionId: "acp-s1", cwd: "/tmp/demo", title: "Demo chat" }] }
    }));
    return;
  }
});
`,
  );
  return { dir, script };
}

test("resolveHermesExecutable checks ~/.hermes venv when PATH lacks hermes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-hermes-resolve-"));
  const bin = path.join(dir, ".hermes", "hermes-agent", "venv", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const hermes = path.join(bin, "hermes");
  fs.writeFileSync(hermes, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  try {
    const resolved = resolveHermesExecutable({ PATH: "/usr/bin" }, "darwin", dir);
    assert.equal(resolved, hermes);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AcpClient reports unavailable when hermes is missing", async () => {
  const client = new AcpClient({ findHermes: () => undefined });
  const st = await client.ensureStarted();
  assert.equal(st.state, "unavailable");
  assert.equal(st.available, false);
});

test("AcpClient handles initialize, newSession, streaming updates, permissions, and stop", async () => {
  const { dir, script } = makeFakeAcpServerScript();
  const updates = [];
  const perms = [];
  const donePerms = [];

  const client = new AcpClient({
    findHermes: () => "/fake/hermes",
    spawnProcess: (_cmd, args) => {
      assert.deepEqual(args, ["-p", "sunday", "acp"]);
      return spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
    },
  });
  client.on("update", (u) => updates.push(u));
  client.on("permission", (p) => {
    perms.push(p);
    assert.equal(client.answerPermission(p.requestId, "allow_session"), true);
  });
  client.on("permission-done", (id) => donePerms.push(id));

  try {
    const st = await client.ensureStarted();
    assert.equal(st.state, "ready");
    assert.equal(st.agentInfo?.version, "0.21.7");

    const session = await client.newSession(dir);
    assert.equal(session.sessionId, "acp-s1");
    assert.equal(session.models?.currentModelId, "gpt-5");

    const res = await client.prompt("acp-s1", [{ type: "text", text: "Run tests" }]);
    assert.equal(res.stopReason, "end_turn");
    assert.equal(perms.length, 1);
    assert.equal(donePerms.length, 1);
    assert.equal(updates.length, 4);
    assert.equal(
      updates.find((u) => u.update.sessionUpdate === "agent_message_chunk").update.content.text,
      "Permission was allow_session",
    );

    const listed = await client.listSessions();
    assert.equal(listed.sessions[0].sessionId, "acp-s1");
    await client.setMode("acp-s1", "accept_edits");
  } finally {
    client.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
