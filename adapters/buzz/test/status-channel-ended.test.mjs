// What `gp status` (docker/gp/status.mjs) says once the agent's Buzz channel has ended while its Claude lives on: the real channel writes
// its log against the fake relay, and the real command reads it, as the plugin's status screen does.
//
// What the owner sees when this is wrong: the agent answers nothing until somebody restarts it, and the one screen that should say why
// says "Running" and "Connected".
//
// The promise: `running` means that "Nothing" is to be done, "Then mention the agent in a channel on your relay. It answers in the thread"
// (docs/quick-start.md:88 and :95), and the relay result is the channel's own word (docker/gp/status.mjs:25).
//
// The sequence: the agent is on its relay, and its log says "caught up". The channel's process ends: the memory ran out and the kernel
// killed it, which leaves no line, or it was told to stop, which leaves "stopped (pid ...)" (src/channel.mjs:681). Nobody starts it again:
// the service watches only Claude's own window (install/service/start, the loop after `launch server`), and Claude Code wants a `/mcp` by
// hand (README.md, "Live check", step 4). `gp status` knows no line for a channel that stopped and never looks whether the one that said
// "caught up" is still there (docker/gp/status.mjs:88-90 and :207), so that stays the last word.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const WAIT = { timeout: 60_000 };
const root = tempDir("status-channel-ended");
// The container's own code beside the adapter's dependencies, as the image has it (docker/Dockerfile).
const gp = join(root, "gp");
cpSync(join(REPO, "docker", "gp"), gp, { recursive: true });
rmSync(join(gp, "node_modules"), { recursive: true, force: true });
symlinkSync(join(ADAPTER, "node_modules"), join(gp, "node_modules"));

const relay = await startFakeRelay();
after(async () => {
  await closeAll();
  await relay.close();
  rmSync(root, { recursive: true, force: true });
});

const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** An agent that is set up and signed in: `startClaude()` starts its channel as Claude Code does, `status()` is the state and the relay in `gp status --json`. */
function newAgent(label) {
  const agent = identity();
  const owner = identity();
  const room = randomUUID();
  const data = join(root, label);
  const kept = join(data, ".gp");
  mkdirSync(join(kept, "buzz"), { recursive: true });
  const put = (name, text) => writeFileSync(join(kept, name), text);
  put("agent.key", `${agent.hex}\n`);
  put("config.json", JSON.stringify({ name: "Maple", relay_url: relay.url, owner: owner.pubkey }));
  put("auth-tag", '["auth","made-up","","made-up"]\n');
  put("claude-token", "made-up\n");
  put("agent-state", `running ${new Date().toISOString().slice(0, 19)}Z\n`);
  const file = join(kept, "buzz", "channel.log");
  let starts = 0;
  return {
    startClaude: async () => {
      starts++;
      const ch = await startChannel({ relayUrl: relay.url, key: agent, env: { BUZZ_CHANNELS: room, BUZZ_STATE_DIR: join(kept, "buzz"), BUZZ_LOG_FILE: file } });
      await waitFor(() => readFileSync(file, "utf8").split("caught up:").length - 1 === starts, { ...WAIT, what: "the channel to catch up" });
      relay.publish(message(owner.secret, { channel: room, mention: agent.pubkey, content: `are you there? ${starts}` }));
      await waitFor(() => ch.received.some((m) => m.content === `are you there? ${starts}`), { ...WAIT, what: "the owner's message" });
      // The channel's own process: the one Claude Code started is its launcher (src/launch.mjs).
      const pid = Number([...readFileSync(file, "utf8").matchAll(/ started \(pid (\d+)\)/g)].at(-1)[1]);
      return { ...ch, pid };
    },
    status: async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [join(gp, "gp.mjs"), "status", "--json"], { env: { PATH: process.env.PATH, HOME: data, GP_DATA: data, GP_ROOT: REPO } });
      const s = JSON.parse(stdout);
      return { state: s.state, relay: s.relay };
    },
  };
}

const GOOD = { state: "running", relay: "connected" };

test("control: the channel is there, and there again after Claude was started again: running and connected", async () => {
  const a = newAgent("restarted");
  const first = await a.startClaude();
  assert.deepEqual(await a.status(), GOOD);
  await first.close();
  await waitFor(() => !alive(first.pid), { ...WAIT, what: "the first channel to end" });
  await a.startClaude();
  assert.deepEqual(await a.status(), GOOD);
});

for (const [how, signal] of [
  ["killed, as when the memory runs out", "SIGKILL"],
  ["told to stop", "SIGTERM"],
]) {
  test(`the channel's process is gone (${how}) while Claude lives: the status is not "running"`, async () => {
    const a = newAgent(signal);
    const ch = await a.startClaude();
    assert.deepEqual(await a.status(), GOOD, "before that, all is well");
    process.kill(ch.pid, signal);
    await waitFor(() => !alive(ch.pid), { ...WAIT, what: "the channel to end" });
    const now = await a.status();
    assert.notEqual(now.state, "running", `the agent's Buzz channel is gone and no message reaches it any more, and the status still says "${now.state}" and "${now.relay}"`);
  });
}
