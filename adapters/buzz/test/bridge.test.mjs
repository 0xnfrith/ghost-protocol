// The Desktop bridge's hub (src/bridge.mjs) and its channel (src/bridge-channel.mjs), with a fake plugin on the
// hub's stdio and real local clients on its socket. Keys are made at run time; no event here is a real one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import { mkdtempSync, readdirSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { BridgeClient, DESKTOP_GONE, MAX_LINE, line, readLines, startHub } from "../src/bridge.mjs";
import { notificationFor } from "../src/bridge-channel.mjs";

const dir = mkdtempSync(join(tmpdir(), "gp-bridge-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

/** A hub with a fake plugin: `toHub(obj|string)` writes a line to its stdin, `fromHub` collects its stdout lines. */
async function hub(opts = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const fromHub = [];
  let buf = "";
  output.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      fromHub.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const logs = [];
  const socketPath = join(dir, `s${++n}`, "hub.sock");
  const h = await startHub({ input, output, socketPath, log: (m) => logs.push(m), ...opts });
  const toHub = (x) => input.write(typeof x === "string" ? x : line(x));
  return { ...h, input, output, fromHub, toHub, logs, socketPath };
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 2000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out");
    await tick(5);
  }
};
const client = (socketPath) => new BridgeClient({ socketPath }).open();
const agentSk = generateSecretKey();
const agent = getPublicKey(agentSk);
const hello = { t: "hello", v: 1, agent, relay: "wss://relay.test" };

test("a tool request goes to Desktop under the hub's own id, and its answer comes back to the one client that asked, with its own JSON-RPC id", async () => {
  const h = await hub();
  h.toHub(hello);
  assert.deepEqual(h.fromHub[0], { t: "hello", v: 1 });
  const a = await client(h.socketPath);
  const b = await client(h.socketPath);
  const pa = a.request({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "send" } });
  const pb = b.request({ jsonrpc: "2.0", id: 7, method: "tools/list" });
  await until(() => h.fromHub.length === 3);
  const [ra, rb] = h.fromHub.slice(1);
  assert.equal(ra.t, "mcp");
  assert.notEqual(ra.id, rb.id, "two clients' requests never share an id on Desktop's side");
  // Desktop answers out of order, and with JSON-RPC ids of its own.
  h.toHub({ t: "mcp-reply", id: rb.id, message: { jsonrpc: "2.0", id: 99, result: { tools: [] } } });
  h.toHub({ t: "mcp-reply", id: ra.id, message: { jsonrpc: "2.0", id: 98, result: { content: [] } } });
  assert.deepEqual(await pa, { jsonrpc: "2.0", id: 7, result: { content: [] } });
  assert.deepEqual(await pb, { jsonrpc: "2.0", id: 7, result: { tools: [] } });
  assert.deepEqual(await a.state(), { t: "state", attached: true, agent, relay: "wss://relay.test" });
  a.close();
  b.close();
  h.input.end();
  await h.done;
});

test("a line from Desktop over the size cap is dropped whole, and the next one is taken; a line that is not a known shape is dropped by its type only", async () => {
  const h = await hub();
  const c = await client(h.socketPath);
  const got = [];
  c.subscribe((d) => got.push(d.id));
  await tick();
  h.toHub(`{"t":"delivery","id":"big","event":{"content":"${"x".repeat(MAX_LINE)}"}}\n`);
  h.toHub("not json at all, with a secret-looking word in it\n");
  h.toHub({ t: "launch-missiles", id: "x" });
  h.toHub({ t: "delivery", id: "no event" });
  h.toHub({ t: "delivery", id: "ok-1", event: { id: "e" } });
  await until(() => got.length === 1);
  assert.deepEqual(got, ["ok-1"]);
  const text = h.logs.join("\n");
  assert.match(text, /dropped a line from Desktop \(oversize/);
  assert.match(text, /dropped a line from Desktop \(not a JSON object/);
  assert.match(text, /dropped a line from Desktop \(unknown type/);
  assert.match(text, /dropped a line from Desktop \(delivery: no id/);
  assert.doesNotMatch(text, /secret-looking|missiles/, "a dropped line's text is never logged");
  c.close();
  h.input.end();
  await h.done;
});

test("a local client's request that is not JSON-RPC never reaches Desktop", async () => {
  const h = await hub();
  const c = await client(h.socketPath);
  c.send({ t: "mcp", id: "c1", message: { method: "tools/call" } });
  c.send({ t: "mcp", id: "c2", message: { jsonrpc: "2.0" } });
  c.send({ t: "delivery", id: "c3", event: {} });
  c.sock.write("[1,2,3]\n");
  await tick(50);
  assert.deepEqual(h.fromHub.map((m) => m.t), ["hello"], "only the hub's own hello went to Desktop");
  c.close();
  h.input.end();
  await h.done;
});

test("a local client that skips the tools' MCP server gets no more through the hub: a method outside MCP_METHODS and a tool outside GP_TOOLS are refused there and never reach Desktop", async () => {
  const h = await hub();
  h.toHub(hello);
  const c = await client(h.socketPath);
  const method = await c.request({ jsonrpc: "2.0", id: 1, method: "resources/list" });
  assert.equal(method.error.code, -32601);
  assert.match(method.error.message, /the method resources\/list is not carried to Buzz Desktop/);
  const tool = await c.request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "plugin_install", arguments: {} } });
  assert.equal(tool.error.code, -32601);
  assert.match(tool.error.message, /no Buzz tool named plugin_install here/);
  const nameless = await c.request({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { arguments: {} } });
  assert.equal(nameless.error.code, -32601);
  // A refused notification is answered with the empty message, never an error: a notification has no id to answer. BridgeClient drops that reply, so the raw lines of the socket are read.
  const raw = connect(h.socketPath);
  const got = [];
  let buf = "";
  raw.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      got.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  await new Promise((resolve) => raw.once("connect", resolve));
  raw.write(line({ t: "mcp", id: "n1", message: { jsonrpc: "2.0", method: "sampling/createMessage" } }));
  await until(() => got.length === 1);
  assert.deepEqual(got[0], { t: "mcp-reply", id: "n1", message: {} }, "the notification's answer is the empty message");
  raw.destroy();
  await tick(50);
  assert.deepEqual(h.fromHub.map((m) => m.t), ["hello"], "only the hub's own hello went to Desktop");
  // Four requests were refused. The log says so once for the kind, whatever the number of the line, and never what they asked for.
  const said = h.logs.filter((l) => /dropped a line from a local client \(an mcp request outside the allowlist; \d+ so far\)/.test(l));
  assert.equal(said.length, 1, h.logs.join("\n"));
  assert.match(said[0], /; 1 so far\)/);
  for (const l of h.logs) assert.doesNotMatch(l, /resources|plugin_install|sampling/, l);
  // What the lists carry still goes, under the hub's own ids.
  const pa = c.request({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "send", arguments: {} } });
  const pb = c.request({ jsonrpc: "2.0", id: 5, method: "tools/list" });
  await until(() => h.fromHub.length === 3);
  assert.deepEqual(h.fromHub.slice(1).map((m) => m.message.method), ["tools/call", "tools/list"]);
  h.toHub({ t: "mcp-reply", id: h.fromHub[1].id, message: { jsonrpc: "2.0", id: 4, result: { content: [] } } });
  h.toHub({ t: "mcp-reply", id: h.fromHub[2].id, message: { jsonrpc: "2.0", id: 5, result: { tools: [] } } });
  assert.deepEqual(await pa, { jsonrpc: "2.0", id: 4, result: { content: [] } });
  assert.deepEqual(await pb, { jsonrpc: "2.0", id: 5, result: { tools: [] } });
  c.close();
  h.input.end();
  await h.done;
});

test("deliveries wait for a channel to listen, the oldest dropped past the cap", async () => {
  const h = await hub({ queueMax: 2 });
  for (const id of ["d1", "d2", "d3"]) h.toHub({ t: "delivery", id, event: { id } });
  await tick();
  const c = await client(h.socketPath);
  const got = [];
  c.subscribe((d) => got.push(d.id));
  await until(() => got.length === 2);
  assert.deepEqual(got, ["d2", "d3"]);
  c.close();
  h.input.end();
  await h.done;
});

test("too many requests at once: the next is refused at once, never queued", async () => {
  const h = await hub({ inFlightMax: 2 });
  const c = await client(h.socketPath);
  c.request({ jsonrpc: "2.0", id: 1, method: "ping" });
  c.request({ jsonrpc: "2.0", id: 2, method: "ping" });
  // "At once": the answer comes before Desktop answers anything, or the third was queued.
  const third = await Promise.race([
    c.request({ jsonrpc: "2.0", id: 3, method: "ping" }),
    new Promise((resolve) => setTimeout(() => resolve({ id: 3, error: { message: "queued: no answer in 2 s" } }), 2000)),
  ]);
  assert.equal(third.id, 3);
  assert.match(third.error.message, /too many Buzz requests at once/);
  assert.equal(h.fromHub.filter((m) => m.t === "mcp").length, 2);
  c.close();
  h.input.end();
  await h.done;
});

test("when Desktop's side closes, every waiting request is answered that Desktop is gone, the clients are told, and the socket is taken away", async () => {
  const h = await hub();
  const c = await client(h.socketPath);
  let gone = false;
  c.onGone = () => (gone = true);
  const waiting = c.request({ jsonrpc: "2.0", id: "w", method: "tools/call", params: { name: "send" } });
  await until(() => h.fromHub.length === 2);
  h.input.end();
  await h.done;
  assert.deepEqual(await waiting, { jsonrpc: "2.0", id: "w", error: { code: -32000, message: DESKTOP_GONE } });
  await until(() => gone);
  assert.equal(existsSync(h.socketPath), false);
  const after = await c.request({ jsonrpc: "2.0", id: "x", method: "ping" });
  assert.equal(after.error.message, DESKTOP_GONE);
});

test("the socket is its user's alone: the folder 0700, the socket 0600", async () => {
  const h = await hub();
  assert.equal(statSync(h.socketPath).mode & 0o777, 0o600);
  assert.equal(statSync(join(h.socketPath, "..")).mode & 0o777, 0o700);
  h.input.end();
  await h.done;
});

test("two hubs overlap: the later one's socket takes the place of the first's, and stays when the first ends; the last to end leaves nothing", async () => {
  const first = await hub();
  const run = (socketPath) => {
    const input = new PassThrough();
    return startHub({ input, output: new PassThrough().resume(), socketPath }).then((h) => ({ ...h, input }));
  };
  const second = await run(first.socketPath);
  assert.deepEqual(readdirSync(dirname(first.socketPath)), ["hub.sock"], "no name of a hub's own is left");
  first.input.end();
  await first.done;
  await tick();
  const c = await client(first.socketPath);
  assert.equal((await c.state()).attached, true);
  c.close();
  second.input.end();
  await second.done;
  await tick();
  assert.deepEqual(readdirSync(dirname(first.socketPath)), []);
});

test("the direct-message mark reaches the channel only when it is true, whatever else the line says", async () => {
  const h = await hub();
  const c = await client(h.socketPath);
  const got = [];
  c.subscribe((d) => got.push(d));
  await tick();
  for (const [id, dm] of [["d1", true], ["d2", "true"], ["d3", false], ["d4", undefined]]) h.toHub({ t: "delivery", id, event: { id }, dm });
  await until(() => got.length === 4);
  assert.deepEqual(got.map((d) => d.dm), [true, undefined, undefined, undefined]);
  c.close();
  h.input.end();
  await h.done;
});

// --- the bridge channel: each delivery is judged as if it came from the relay ---

const owner = generateSecretKey();
const ownerPk = getPublicKey(owner);
const stranger = generateSecretKey();
const CH = "c".repeat(64);
const config = { watchPubkey: agent, allRooms: true, channels: [], dmAll: false, trusted: [ownerPk] };
const msg = (sk, { tags = [], content = "hi", at = Math.floor(Date.now() / 1000) } = {}) =>
  finalizeEvent({ kind: 9, created_at: at, tags: [["h", CH], ...tags], content }, sk);
const judge = (delivery, o = {}) => notificationFor(delivery, { config, allows: () => true, seen: new Set(), ...o });

test("a signed mention from the owner reaches the session as the channel's usual tag", () => {
  const e = msg(owner, { tags: [["p", agent]] });
  const out = judge({ id: "d", event: e });
  assert.equal(out.reason, undefined);
  assert.equal(out.notification.method, "notifications/claude/channel");
  assert.deepEqual(out.notification.params.meta, { channel_id: CH, event_id: e.id, author: ownerPk, sent_at: new Date(e.created_at * 1000).toISOString() });
  assert.equal(out.notification.params.content, "hi");
});

test("the bridge channel refuses what the relay-side channel would: no mention, the agent's own, a bad signature, an unlisted channel, a sender off the allowlist, one already delivered", () => {
  assert.equal(judge({ id: "d", event: msg(owner) }).reason, "no mention");
  assert.equal(judge({ id: "d", event: msg(agentSk, { tags: [["p", agent]] }) }).reason, "own message");
  // Through JSON, as every event reaches the bridge: nostr-tools' "already verified" mark does not survive it.
  const forged = { ...JSON.parse(JSON.stringify(msg(stranger, { tags: [["p", agent]] }))), content: "changed after signing" };
  assert.equal(judge({ id: "d", event: forged }).reason, "bad signature");
  assert.equal(judge({ id: "d", event: msg(owner, { tags: [["p", agent]] }) }, { config: { ...config, allRooms: false, channels: ["d".repeat(64)] } }).reason, "channel not allowlisted");
  assert.match(judge({ id: "d", event: msg(stranger, { tags: [["p", agent]] }) }, { allows: (k) => k === ownerPk }).reason, /^not on the sender allowlist/);
  const e = msg(owner, { tags: [["p", agent]] });
  assert.equal(judge({ id: "d", event: e }, { seen: new Set([e.id]) }).reason, "already delivered");
  assert.equal(judge({ id: "d", event: "x" }).reason, "malformed");
  assert.equal(judge({ id: "d", event: { ...msg(owner, { tags: [["p", agent]] }), kind: 1 } }).reason, "kind");
});

test("a DM from a trusted person needs no mention when BUZZ_DM_MESSAGES=all; from anyone else it still does", () => {
  const dmAll = { ...config, dmAll: true };
  const out = judge({ id: "d", event: msg(owner), dm: true }, { config: dmAll });
  assert.equal(out.notification.params.meta.dm, "true");
  assert.equal(judge({ id: "d", event: msg(stranger), dm: true }, { config: dmAll }).reason, "no mention");
  assert.equal(judge({ id: "d", event: msg(owner), dm: true }).reason, "no mention", "only with BUZZ_DM_MESSAGES=all");
});

test("a reply carries its thread's context, checked like the relay's; with no context handed over it says the thread was unavailable", () => {
  const t0 = Math.floor(Date.now() / 1000) - 100;
  const root = msg(owner, { content: "the root", at: t0 });
  const between = msg(stranger, { content: "a <b> in between", at: t0 + 10, tags: [["e", root.id, "", "reply"]] });
  const foreign = finalizeEvent({ kind: 9, created_at: t0 + 11, tags: [["h", "d".repeat(64)], ["e", root.id, "", "reply"]], content: "another channel" }, stranger);
  const reply = msg(owner, { content: "the mention", at: t0 + 20, tags: [["e", root.id, "", "root"], ["e", root.id, "", "reply"], ["p", agent]] });
  const out = judge({ id: "d", event: reply, context: [root, between, foreign, "junk"] }, { allows: (k) => k === ownerPk });
  const text = out.notification.params.content;
  assert.equal(out.notification.params.meta.thread_id, root.id);
  // The bridge keeps no state: what is unseen counts from the agent's own last post, here the whole thread.
  assert.match(text, /<thread_context thread_id="[0-9a-f]{64}" since="thread_root" omitted="0" unseen="2">/);
  assert.match(text, /the root/);
  assert.match(text, /a &lt;b&gt; in between/);
  assert.match(text, /allowlisted="false"/);
  assert.doesNotMatch(text, /another channel/);
  const none = judge({ id: "d", event: reply });
  assert.match(none.notification.params.content, /unavailable="true"/);
  // Both markers naming the root: a reply to the root, not under another message.
  assert.equal(out.notification.params.meta.parent_id, undefined);
});

test("a reply in a subthread names the message it sits under, as the relay-side channel does, with or without its context", () => {
  const t0 = Math.floor(Date.now() / 1000) - 100;
  const root = msg(owner, { content: "the root", at: t0 });
  const parent = msg(stranger, { content: "an <answer>", at: t0 + 10, tags: [["e", root.id, "", "reply"]] });
  const reply = msg(owner, { content: "about that", at: t0 + 20, tags: [["e", root.id, "", "root"], ["e", parent.id, "", "reply"], ["p", agent]] });
  const out = judge({ id: "d", event: reply, context: [root, parent] }, { allows: (k) => k === ownerPk });
  assert.equal(out.notification.params.meta.thread_id, root.id);
  assert.equal(out.notification.params.meta.parent_id, parent.id);
  assert.match(
    out.notification.params.content,
    new RegExp(`<thread_parent event_id="${parent.id}" author="${getPublicKey(stranger)}" sent_at="[^"]+" reply_to="${root.id}" depth="1" allowlisted="false">\nan &lt;answer&gt;\n</thread_parent>`),
  );
  const none = judge({ id: "d", event: reply });
  assert.equal(none.notification.params.meta.parent_id, parent.id);
  assert.doesNotMatch(none.notification.params.content, /<thread_parent/);
});

// --- the Buzz tools' bridge form: only GHOST Protocol's own Buzz tools reach Desktop ---

import { spawn } from "node:child_process";
import { answer, refusal, filterToolList } from "../src/bridge-mcp.mjs";
import { BRIDGE_EXCLUDED, GP_TOOLS } from "../src/bridge-tools.mjs";

const call = (name, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });

test("a call of a Desktop tool GHOST Protocol does not offer never leaves the container: plugin_*, apps_*, github_*, decisions_ask and the rest", async () => {
  let asked = 0;
  const ask = async (m) => (asked++, { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "done" }] } });
  for (const name of [...BRIDGE_EXCLUDED, "plugin_install", "plugin_list", "apps_open", "github_review", "github_issue_create", "decisions_ask", "attention_sources", "watch_add", "interest_set", "bestie_set", "", undefined, 7, "send ", "SEND", "__proto__", "constructor"]) {
    const out = await answer(call(name), ask);
    assert.equal(out.result.isError, true, String(name));
    assert.match(out.result.content[0].text, /no Buzz tool named/);
  }
  assert.equal(asked, 0, "Desktop was never asked");
  for (const method of ["resources/list", "prompts/get", "sampling/createMessage", "tools/call/x"]) {
    const out = await answer({ jsonrpc: "2.0", id: 2, method }, ask);
    assert.equal(out.error.code, -32601, method);
  }
  assert.equal(asked, 0);
  assert.equal((await answer(call("send"), ask)).result.content[0].text, "done");
  assert.equal(asked, 1);
});

test("the bridge's tools are the pinned buzz-mcp's (buzz-mcp.tools) less BRIDGE_EXCLUDED, no more and no fewer", async () => {
  const { readFileSync } = await import("node:fs");
  const pinned = readFileSync(new URL("../buzz-mcp.tools", import.meta.url), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("commit="));
  // Off for a bridged agent: under these names Desktop drafts the owner's agents and teams, runs the owner's Solo workers
  // and queues work elsewhere, and an agent that answers mentions and direct messages needs none of them.
  assert.deepEqual([...BRIDGE_EXCLUDED].sort(), ["agent_create", "agent_update", "self_handoff", "solo_worker_archive", "solo_worker_connections", "solo_worker_create", "solo_worker_list", "solo_worker_read", "solo_worker_readiness", "solo_worker_send", "solo_worker_stop", "team_update"]);
  assert.deepEqual([...GP_TOOLS].sort(), pinned.filter((name) => !BRIDGE_EXCLUDED.includes(name)).sort());
  assert.equal(GP_TOOLS.length, 41);
  for (const name of ["agent_read", "agent_types", "team_read"]) assert.ok(GP_TOOLS.includes(name), name);
});

test("tools/list is cut down to GHOST Protocol's own Buzz tools, whatever Desktop offers", async () => {
  const offered = [...GP_TOOLS, ...BRIDGE_EXCLUDED, "plugin_install", "apps_open", "github_review", "decisions_ask"].map((name) => ({ name, inputSchema: { type: "object" } }));
  const out = await answer({ jsonrpc: "2.0", id: 3, method: "tools/list" }, async (m) => ({ jsonrpc: "2.0", id: m.id, result: { tools: offered } }));
  assert.deepEqual(out.result.tools.map((t) => t.name), [...GP_TOOLS]);
  assert.deepEqual(filterToolList({ error: { code: 1 } }), { error: { code: 1 } });
  assert.equal(refusal({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
});

test("the tools' bridge form end to end: claude's stdio, the hub, Desktop's answer; a refused call never reaches Desktop", async () => {
  const h = await hub();
  const child = spawn(process.execPath, [new URL("../src/bridge-mcp.mjs", import.meta.url).pathname], {
    env: { ...process.env, GP_BRIDGE_SOCKET: h.socketPath },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const replies = [];
  let buf = "";
  child.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      replies.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  // The fake plugin answers every request it gets with Desktop's word.
  h.output.on("data", () => {
    for (const m of h.fromHub.splice(0)) if (m.t === "mcp" && m.message.id !== undefined) h.toHub({ t: "mcp-reply", id: m.id, message: { jsonrpc: "2.0", id: 0, result: { content: [{ type: "text", text: `Desktop: ${m.message.params?.name}` }] } } });
  });
  child.stdin.write(`${JSON.stringify(call("plugin_install", 1))}\n`);
  child.stdin.write(`${JSON.stringify(call("send", 2))}\n`);
  await until(() => replies.length === 2);
  const byId = Object.fromEntries(replies.map((r) => [r.id, r]));
  assert.equal(byId[1].result.isError, true);
  assert.equal(byId[2].result.content[0].text, "Desktop: send");
  child.stdin.end();
  await new Promise((r) => child.on("exit", r));
  h.input.end();
  await h.done;
});

test("a session with no hub there: the tools' server answers alone, then Desktop gets the kept handshake in its order and the session no second answer", async () => {
  const socketPath = join(dir, "later", "hub.sock");
  const child = spawn(process.execPath, [new URL("../src/bridge-mcp.mjs", import.meta.url).pathname], { env: { ...process.env, GP_BRIDGE_SOCKET: socketPath }, stdio: ["pipe", "pipe", "inherit"] });
  const said = [];
  readLines(child.stdout, { onLine: (text) => said.push(JSON.parse(text)) });
  const say = (m) => child.stdin.write(line({ jsonrpc: "2.0", ...m }));
  const reply = async (id) => {
    await until(() => said.some((m) => m.id === id), 20_000);
    return said.find((m) => m.id === id);
  };
  say({ id: 0, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const own = (await reply(0)).result;
  assert.equal(own.protocolVersion, "2025-03-26");
  assert.equal(own.capabilities.tools.listChanged, true);
  say({ method: "notifications/initialized" });
  say({ id: 1, method: "tools/list" });
  assert.deepEqual((await reply(1)).result, { tools: [] });
  say({ id: 2, method: "ping" });
  assert.deepEqual((await reply(2)).result, {});
  say(call("send", 3));
  const refused = (await reply(3)).result;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Buzz Desktop is not connected/);

  // Buzz opens and goes away before it has answered the handshake; then it opens again.
  const open = async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const got = [];
    readLines(output, { onLine: (text) => ((m) => m.t === "mcp" && got.push(m))(JSON.parse(text)) });
    return { ...(await startHub({ input, output, socketPath })), input, got };
  };
  const brief = await open();
  await until(() => brief.got.length === 1, 20_000);
  brief.input.end();
  await brief.done;
  const h = await open();
  await until(() => h.got.length === 1, 20_000);
  assert.equal(h.got[0].message.method, "initialize");
  assert.equal(said.some((m) => m.method), false, "the session is told nothing before Desktop answered");
  h.input.write(line({ t: "mcp-reply", id: h.got[0].id, message: { jsonrpc: "2.0", id: 0, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "d", version: "1" } } } }));
  await until(() => said.some((m) => m.method === "notifications/tools/list_changed"), 20_000);
  say(call("send", 4));
  await until(() => h.got.length === 3);
  assert.deepEqual(h.got.map((m) => m.message.method), ["initialize", "notifications/initialized", "tools/call"]);
  assert.equal(said.filter((m) => m.id === 0).length, 1);
  child.kill();
  h.input.end();
  await h.done;
});

test("a session that ends while its tools' server still looks for the hub leaves no process behind", async () => {
  const child = spawn(process.execPath, [new URL("../src/bridge-mcp.mjs", import.meta.url).pathname], { env: { ...process.env, GP_BRIDGE_SOCKET: join(dir, "never", "hub.sock") }, stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise((r) => child.on("exit", r));
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stdin.write(line({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }));
  await until(() => out.includes("\n"), 20_000);
  child.stdin.end(line({ jsonrpc: "2.0", method: "notifications/initialized" }));
  assert.equal(await Promise.race([exited, tick(20_000).then(() => (child.kill(), "still running"))]), 0);
});

test("the launcher in the Desktop bridge: it reads no key, runs no key command, starts the tools' bridge form, and refuses every target that needs a key", async () => {
  const marker = join(dir, "key-command-ran");
  const env = { ...process.env, GP_BRIDGE_SOCKET: join(dir, "nobody", "hub.sock"), BUZZ_KEY_COMMAND: `touch ${marker}`, BUZZ_RELAY_URL: "wss://relay.test" };
  delete env.BUZZ_PRIVATE_KEY;
  const launcher = new URL("../src/launch.mjs", import.meta.url).pathname;
  const run = (args, input) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [launcher, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (err += c));
      child.on("exit", (code) => resolve({ code, out, err }));
      if (input) child.stdin.end(input);
      else child.stdin.end();
    });
  for (const target of ["send", "thread", "status", "git"]) {
    const r = await run([target]);
    assert.equal(r.code, 2, target);
    assert.match(r.err, /only channel and buzz-mcp run here/, target);
  }
  // The tools' bridge form answers on stdout; with no hub, Desktop is not connected, and a tool off the list is refused.
  const r = await run(["buzz-mcp"], `${JSON.stringify(call("plugin_install", 1))}\n${JSON.stringify(call("send", 2))}\n`);
  const replies = r.out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(replies.find((x) => x.id === 1).result.isError, true);
  assert.match(replies.find((x) => x.id === 2).error.message, /Buzz Desktop is not connected/);
  assert.equal(existsSync(marker), false, "the key command never ran");
});
