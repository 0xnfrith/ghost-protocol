// An agent whose key Buzz Desktop holds, started before Buzz is open: its session must still get its Buzz tools once Buzz
// is there.
//
// What the owner sees when this is wrong: after a restart of the computer the agent takes their messages and never answers
// one, until its container is started again while Buzz is open.
//
// The promise: "the agent works only while Buzz is open on this computer, and it answers only mentions and direct messages"
// (the agent's tab: buzz-plugins, plugins/ghost-protocol/src/words.ts, BRIDGE_WORDS), so with Buzz open it answers. Its Buzz
// tools are how it answers (README.md, "Desktop bridge", "Its Buzz tools").
//
// The sequence: Docker starts the container with the computer (`--restart unless-stopped`) and the entrypoint starts Claude
// Code at once; there is no hub yet, so the tools' server answers Claude Code's `initialize` with an error
// (src/bridge-mcp.mjs, `ask`), and a session asks a stdio server that only once (docker/gp/chrome.mjs, `mcp`, says so of
// Claude Code). Buzz opens, and its plugin leaves a container that runs as it is. The channel waits for the hub and tries
// again (src/bridge-channel.mjs, `attach`), so messages do arrive. The session here is the MCP SDK's own client.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { finalizeEvent } from "nostr-tools/pure";
import { line, readLines, startHub } from "../src/bridge.mjs";
import { closeAll, identity, LAUNCH, startChannel, tempDir, waitFor } from "./helpers.mjs";

const dir = tempDir("bridge-before-buzz");
const agent = identity();
const owner = identity();
const RELAY = "wss://relay.test";
const WAIT = { timeout: 60_000 };
const sessions = [];
after(async () => {
  await closeAll();
  for (const s of sessions) await s.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Buzz opens: the hub `gp bridge` runs, and on its other end a plugin that answers as Desktop's Buzz tools do. */
async function openBuzz(socketPath) {
  const input = new PassThrough();
  const output = new PassThrough();
  const answers = {
    initialize: (m) => ({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "buzz", version: "1" } }),
    "tools/list": () => ({ tools: ["read", "send"].map((name) => ({ name, inputSchema: { type: "object" } })) }),
    "tools/call": (m) => ({ content: [{ type: "text", text: `Desktop did: ${m.params.name}` }] }),
  };
  readLines(output, {
    onLine: (text) => {
      const { t, id, message } = JSON.parse(text);
      if (t === "mcp" && message.id !== undefined) input.write(line({ t: "mcp-reply", id, message: { jsonrpc: "2.0", id: message.id, result: answers[message.method](message) } }));
    },
  });
  const { done } = await startHub({ input, output, socketPath });
  input.write(line({ t: "hello", v: 1, agent: agent.pubkey, relay: RELAY }));
  return { input, close: () => (input.end(), done) };
}

/** Claude Code's side of the Buzz tools: the server started as .mcp.json starts it, and asked for its handshake once. */
async function startSession(socketPath) {
  const client = new Client({ name: "test-session", version: "0.0.0" });
  const s = { client, refused: undefined, changed: 0, close: () => client.close() };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => void s.changed++);
  sessions.push(s);
  const transport = new StdioClientTransport({ command: process.execPath, args: [LAUNCH, "buzz-mcp"], env: { GP_BRIDGE_SOCKET: socketPath, BUZZ_RELAY_URL: RELAY }, stderr: "ignore" });
  await client.connect(transport).catch((err) => (s.refused = err.message));
  return s;
}
const toolsOf = async (s) => (await s.client.listTools()).tools.map((t) => t.name);

test("control: a session started while Buzz is open has its Buzz tools", async () => {
  const socketPath = join(dir, "open", "hub.sock");
  const buzz = await openBuzz(socketPath);
  const s = await startSession(socketPath);
  assert.equal(s.refused, undefined);
  assert.deepEqual(await toolsOf(s), ["read", "send"]);
  await s.close();
  await buzz.close();
});

test("a session started before Buzz is open has its Buzz tools once Buzz opens, as it has its messages", async (t) => {
  const socketPath = join(dir, "later", "hub.sock");
  const ch = await startChannel({
    relayUrl: RELAY,
    key: agent,
    env: { BUZZ_KEY_COMMAND: "", GP_BRIDGE_SOCKET: socketPath, BUZZ_WATCH_PUBKEY: agent.pubkey, BUZZ_CHANNELS: "*", BUZZ_ALLOWED_PUBKEYS: owner.pubkey, BUZZ_STATE_DIR: join(dir, "state") },
  });
  const s = await startSession(socketPath);
  const buzz = await openBuzz(socketPath);

  await t.test("control: the owner's message arrives, though the session started before Buzz", async () => {
    const event = finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), tags: [["h", "c".repeat(64)], ["p", agent.pubkey]], content: "are you there?" }, owner.secret);
    buzz.input.write(line({ t: "delivery", id: event.id, event }));
    await waitFor(() => ch.received.length === 1, { ...WAIT, what: "the owner's message" });
  });
  await t.test("and the agent has the tool to answer it", async () => {
    assert.equal(s.refused, undefined, `the agent got the owner's message and has no tool to answer it: its Buzz tools refused the session's one handshake ("${s.refused}")`);
    await waitFor(() => s.changed > 0, { ...WAIT, what: "the word that the tools are there now" });
    assert.deepEqual(await toolsOf(s), ["read", "send"]);
    assert.equal((await s.client.callTool({ name: "send", arguments: {} })).content[0].text, "Desktop did: send");
  });

  await ch.close();
  await buzz.close();
});
