// The Desktop bridge in the image: `gp init --agent` makes a volume with no key, setup runs the plugin with no key
// command, `gp status` says connected only while Desktop's side of `gp bridge` is attached, and `gp bridge` refuses an
// agent whose key is in its own volume. Keys are made at run time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-bridge-"));
process.env.GP_DATA = data;
process.env.GP_BRIDGE_SOCKET = join(data, "run", "hub.sock");
const { L } = await import("../layout.mjs");
const { main } = await import("../gp.mjs");
const { readJson, writeJson, pluginOptions } = await import("../setup.mjs");
const { collect, DESKTOP_NOT_CONNECTED } = await import("../status.mjs");
const { bridge } = await import("../bridge.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const OWNER = getPublicKey(generateSecretKey());
const AGENT = getPublicKey(generateSecretKey());

async function gp(argv) {
  let out = "";
  const o = { header: () => { if (!out) out = "GP_INTERFACE=1\n"; }, kv: (k, v) => (out += `GP_${k}=${v}\n`), raw: (x) => (out += x), log: () => {}, error: (c, m) => { if (!out) out = "GP_INTERFACE=1\n"; out += `GP_ERROR=${c}\nGP_ERROR_MESSAGE=${m}\n`; } };
  const rc = await main(argv, o);
  return { rc, out, kv: (k) => out.match(new RegExp(`^GP_${k}=(.*)$`, "m"))?.[1] };
}
const put = (p, s) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, s);
};

test("init --agent: no key is made or kept, the config says the key is Desktop's, and the agent's key is the one printed", async () => {
  const r = await gp(["init", "--name", "Ada", "--relay", "wss://relay.example.com", "--owner", OWNER, "--agent", AGENT]);
  assert.equal(r.rc, 0, r.out);
  assert.equal(r.kv("AGENT_PUBKEY"), AGENT);
  assert.equal(existsSync(L.key), false);
  assert.deepEqual(readJson(L.config), { name: "Ada", slug: "ada", relay_url: "wss://relay.example.com", owner: OWNER, bridge: true, agent: AGENT });
  // Run again without --agent, it would make a key the agent never uses: refused.
  const again = await gp(["init", "--name", "Ada", "--relay", "wss://relay.example.com", "--owner", OWNER]);
  assert.equal(again.kv("ERROR"), "init-failed");
  assert.match(again.kv("ERROR_MESSAGE"), /Desktop bridge agent's/);
  assert.equal(existsSync(L.key), false);
});

test("the plugin's options for a bridged agent: no key command, and the channel watches the agent's key", () => {
  const cfg = readJson(L.config);
  const o = pluginOptions(cfg);
  assert.equal(o.buzz_key_command, "");
  assert.equal(o.buzz_watch_pubkey, AGENT);
  const keyed = pluginOptions({ ...cfg, bridge: false });
  assert.match(keyed.buzz_key_command, /^cat /);
  assert.equal(keyed.buzz_watch_pubkey, undefined);
});

test("gp status: a bridged agent is connected while Desktop runs it, and otherwise says Desktop is not open; it never asks for an auth tag", async () => {
  put(L.agentState, "running 2026-01-01T00:00:00Z\n");
  let s = await collect({ bridge: async () => "connected", claude: () => true, probe: async () => assert.fail("a bridged agent never probes the relay") });
  assert.equal(s.agent_pubkey, AGENT);
  assert.equal(s.relay, "connected");
  assert.equal(s.state, "running");
  assert.equal(s.error, null);
  s = await collect({ bridge: async () => "unreachable", claude: () => true });
  assert.equal(s.state, "connecting");
  assert.deepEqual(s.error, { code: "desktop-not-connected", message: DESKTOP_NOT_CONNECTED });
  s = await collect({ bridge: async () => "unreachable", claude: () => false });
  assert.equal(s.state, "needs-claude", "no auth tag is asked for: Desktop attaches the owner's attestation");
});

test("gp status reads the real hub: unreachable with no bridge, connected once Desktop's side said hello, unreachable again once it closed", async () => {
  put(L.agentState, "running 2026-01-01T00:00:00Z\n");
  assert.equal((await collect({ claude: () => true })).relay, "unreachable");
  const input = new PassThrough();
  const output = new PassThrough();
  const running = bridge([], null, { input, output });
  await new Promise((r) => setTimeout(r, 100));
  input.write(`${JSON.stringify({ t: "hello", v: 1, agent: AGENT, relay: "wss://relay.example.com" })}\n`);
  const s = await collect({ claude: () => true });
  assert.equal(s.relay, "connected");
  assert.equal(s.state, "running");
  input.end();
  assert.equal(await running, 0);
  assert.equal((await collect({ claude: () => true })).relay, "unreachable");
  assert.equal(existsSync(process.env.GP_BRIDGE_SOCKET), false, "the socket goes with the bridge");
});

test("gp bridge refuses an agent whose key is in its own volume, before it writes a line on stdout", async () => {
  const cfg = readJson(L.config);
  writeJson(L.config, { ...cfg, bridge: false });
  const output = new PassThrough();
  let written = "";
  output.on("data", (c) => (written += c));
  const input = new PassThrough();
  const ran = bridge([], null, { input, output });
  // A bridge that started instead would run until its input ends: end it after 2 s, so the test fails rather than hangs.
  const cut = setTimeout(() => input.end(), 2000);
  await assert.rejects(ran, (e) => e.code === "not-bridged");
  clearTimeout(cut);
  assert.equal(written, "");
  writeJson(L.config, cfg);
});
