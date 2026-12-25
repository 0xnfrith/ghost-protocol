// An agent whose key Buzz Desktop holds, with a second `gp bridge` started in its container before the first has ended.
//
// What the owner sees when this is wrong: the agent hears nothing and has no Buzz tools, while Buzz is open and runs it. Its
// tab says "Buzz is not running this agent now". It stays so until Buzz is closed and opened again, or the agent is stopped
// and started there.
//
// The promise: "the agent works only while Buzz is open on this computer, and it answers only mentions and direct messages"
// (the agent's tab: buzz-plugins, plugins/ghost-protocol/src/words.ts:106). So while Buzz is open and runs it, it answers.
//
// The sequence: Buzz loads its plugin again. The old one tells its bridges to stop and does not wait for them (buzz-plugins,
// plugins/ghost-protocol/src/bridge/keeper.ts:191), and the new one starts its own. Normally the old bridge is gone first.
// When it is late, the new one has put its socket where the old one's was (src/bridge.mjs:156), and the old one, as it ends,
// deletes whatever is at that path (:261, and Node's own server.close(), :259). The new bridge runs on with no socket, so
// nobody starts it again, and the channel looks for one without end (src/bridge-channel.mjs, `attach`).
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { line, readLines } from "../src/bridge.mjs";
import { ADAPTER, closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";
import { message } from "./fake-relay.mjs";

const REPO = join(ADAPTER, "..", "..");
const RELAY = "wss://relay.test";
const WAIT = { timeout: 60_000 };
const root = tempDir("twice");
// The container's own code beside the adapter's dependencies, as the image has it (docker/Dockerfile).
const gp = join(root, "gp");
cpSync(join(REPO, "docker", "gp"), gp, { recursive: true });
rmSync(join(gp, "node_modules"), { recursive: true, force: true });
symlinkSync(join(ADAPTER, "node_modules"), join(gp, "node_modules"));

const bridges = [];
after(async () => {
  await closeAll();
  for (const b of bridges) await b.end();
  rmSync(root, { recursive: true, force: true });
});

/** A running agent whose key Buzz holds, with its channel started as Claude Code starts it. */
async function runningAgent(label) {
  const agent = identity();
  const owner = identity();
  const data = join(root, label);
  const kept = join(data, ".gp");
  mkdirSync(kept, { recursive: true });
  const put = (name, text) => writeFileSync(join(kept, name), text);
  put("config.json", JSON.stringify({ name: "Maple", slug: "maple", relay_url: RELAY, owner: owner.pubkey, bridge: true, agent: agent.pubkey }));
  put("claude-token", "made-up\n");
  put("agent-state", `running ${new Date().toISOString().slice(0, 19)}Z\n`);
  const socketPath = join(data, "run", "hub.sock");
  const env = { PATH: process.env.PATH, HOME: data, GP_DATA: data, GP_ROOT: REPO, GP_BRIDGE_SOCKET: socketPath };
  const ch = await startChannel({
    relayUrl: RELAY,
    key: agent,
    env: { BUZZ_KEY_COMMAND: "", GP_BRIDGE_SOCKET: socketPath, BUZZ_WATCH_PUBKEY: agent.pubkey, BUZZ_CHANNELS: "*", BUZZ_ALLOWED_PUBKEYS: owner.pubkey, BUZZ_STATE_DIR: join(kept, "buzz") },
  });

  /** What the plugin does to run the agent: `gp bridge` in its container, and a hello each way. */
  const startBridge = async () => {
    const child = spawn(process.execPath, [join(gp, "gp.mjs"), "bridge"], { env, stdio: ["pipe", "pipe", "inherit"] });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    let up = false;
    readLines(child.stdout, { onLine: (text) => (up ||= JSON.parse(text).t === "hello") });
    const b = {
      running: () => child.exitCode === null,
      write: (content) => {
        const event = message(owner.secret, { channel: "c".repeat(64), mention: agent.pubkey, content });
        child.stdin.write(line({ t: "delivery", id: event.id, event }));
      },
      // The plugin's stop: the bridge's stdin closes.
      end: () => (child.stdin.end(), exited),
    };
    bridges.push(b);
    await waitFor(() => up, { ...WAIT, what: "the bridge's hello" });
    child.stdin.write(line({ t: "hello", v: 1, agent: agent.pubkey, relay: RELAY }));
    return b;
  };
  /** Whether the agent's session gets the message: a working channel is back at a bridge within half a second. */
  const hears = (content, timeout = WAIT.timeout) => waitFor(() => ch.received.some((m) => m.content === content), { timeout }).catch(() => false);
  /** What the agent's tab asks: `gp status --json`. */
  const status = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [join(gp, "gp.mjs"), "status", "--json"], { env });
    const { state, relay, error } = JSON.parse(stdout);
    return { state, relay, error };
  };
  return { startBridge, hears, status };
}

const GOOD = { state: "running", relay: "connected", error: null };

test("control: the first bridge has ended when the second starts, and the agent hears its owner through it", async () => {
  const a = await runningAgent("in-turn");
  const first = await a.startBridge();
  first.write("one");
  assert.ok(await a.hears("one"));
  await first.end();
  const second = await a.startBridge();
  second.write("two");
  assert.ok(await a.hears("two"));
  assert.deepEqual(await a.status(), GOOD);
});

test("the first bridge ends after the second has started: the agent still hears its owner", async () => {
  const a = await runningAgent("late");
  const first = await a.startBridge();
  first.write("one");
  assert.ok(await a.hears("one"), "before that, all is well");
  const second = await a.startBridge();
  assert.deepEqual(await a.status(), GOOD, "with both there, all is well");

  assert.equal(await first.end(), 0);
  second.write("two");
  const heard = await a.hears("two", 20_000);
  assert.ok(second.running(), "Buzz still runs the agent");
  assert.ok(heard, `Buzz is open and runs the agent, and the agent no longer hears its owner: the bridge that ended took the other one's socket with it (gp status: ${JSON.stringify(await a.status())})`);
  assert.deepEqual(await a.status(), GOOD);
});
