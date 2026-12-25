// What the owner writes right after /stop: they stop a hosted agent and at once say what it should do instead. The real channel and the real
// `gp stop watch` (docker/gp/stop.mjs) work against the fake relay, and this test stands for Claude Code: it gets the channel's messages, and an
// Escape ends its turn.
//
// What the owner sees when this is wrong: a stop sign on their /stop, and nothing at all on the order they wrote after it. They have to write it again.
//
// The promise: "After a stop, the next message starts the agent again" (docs/hosted.md:154).
//
// The sequence: 1. The agent works. 2. The owner writes /stop and, seconds later, the new order. The channel hands both to Claude Code at once, as
// delivered (src/relay.mjs:1330-1337). While a tool runs, Claude Code takes what comes into the turn under way, within some two seconds (seen with
// 2.1.354, the version of install/pins.env, against a stand-in for its service, with typed text; what still waits at the Escape it does afterwards).
// hooks/reply-guard.py:20-23 says the same of a channel's message ("absorbed mid-turn"). 3. The watch looks
// every 4 seconds (docker/gp/stop.mjs:29), finds the /stop and types its Escape without a look at what came after it (:145-160, 84-89). That ends the
// turn which had the new order, and nothing hands it in again.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const WAIT = { timeout: 60_000 };
const root = tempDir("order-after-stop");
// The container's own code beside the adapter's dependencies, as the image has it (docker/Dockerfile).
const gp = join(root, "gp");
cpSync(join(REPO, "docker", "gp"), gp, { recursive: true });
rmSync(join(gp, "node_modules"), { recursive: true, force: true });
symlinkSync(join(ADAPTER, "node_modules"), join(gp, "node_modules"));

const relays = [];
const watches = [];
after(async () => {
  for (const w of watches) w.kill("SIGKILL");
  await closeAll();
  for (const r of relays) await r.close();
  rmSync(root, { recursive: true, force: true });
});

/** A hosted agent at work on its owner's first order, with the stop watch beside it. */
async function atWork(label) {
  const data = join(root, label);
  const kept = join(data, ".gp");
  const state = join(data, ".local", "state", "ghost-protocol", "agent");
  const typed = join(data, "typed");
  for (const dir of [join(kept, "buzz"), state, join(data, "bin")]) mkdirSync(dir, { recursive: true });
  const relay = await startFakeRelay();
  relays.push(relay);
  const agent = identity();
  const owner = identity();
  const dm = randomUUID();
  relay.metadata(dm, { type: "dm", members: [agent.pubkey, owner.pubkey] });
  relay.roster(dm, [agent.pubkey, owner.pubkey]);
  writeFileSync(join(kept, "agent.key"), `${agent.hex}\n`);
  writeFileSync(join(kept, "config.json"), JSON.stringify({ name: "Maple", relay_url: relay.url, owner: owner.pubkey }));
  writeFileSync(join(state, "pane-id"), "%1\n");
  writeFileSync(join(data, "bin", "tmux"), `#!/bin/sh\necho "$@" >>"${typed}"\n`, { mode: 0o755 }); // the agent's terminal
  const env = { PATH: `${join(data, "bin")}:${process.env.PATH}`, HOME: data, GP_DATA: data, GP_ROOT: REPO };

  const ch = await startChannel({ relayUrl: relay.url, key: agent, env: { BUZZ_CHANNELS: "*", BUZZ_DM_MESSAGES: "all", BUZZ_TRUSTED_PUBKEYS: owner.pubkey, BUZZ_STATE_DIR: join(kept, "buzz") } });
  await waitFor(() => relay.latestSubscription()?.direct.includes(dm), { ...WAIT, what: "the direct message" });
  watches.push(spawn(process.execPath, [join(gp, "gp.mjs"), "stop", "watch"], { env, stdio: "ignore" }));
  const looks = () => relay.stats.reqs.filter((r) => r.filters.some((f) => f.limit === 50 && f.authors?.includes(owner.pubkey))).length;
  const nextLook = async () => {
    const n = looks();
    await waitFor(() => looks() > n, { ...WAIT, what: "the watch's next look" });
  };
  await nextLook();

  const got = (id) => ch.received.filter((r) => r.meta.event_id === id).length;
  const say = async (content) => {
    const m = message(owner.secret, { channel: dm, content });
    relay.publish(m);
    await waitFor(() => got(m.id) > 0, { ...WAIT, what: `the agent to get "${content}"` });
    return m.id;
  };
  const terminal = () => (existsSync(typed) ? readFileSync(typed, "utf8") : "");
  await say("Please sort the photos of 2024.");
  writeFileSync(join(state, "turn"), `busy ${randomUUID()}\n`); // as hooks/turn-state writes it
  return {
    say,
    nextLook,
    terminal,
    stopped: () => waitFor(() => terminal().includes("Escape") && relay.stats.events.some((e) => e.kind === 7 && e.content === "\u{1F6D1}"), { ...WAIT, what: "the stop and its stop sign" }),
    /** How often the agent was told of a message so far: handed in by the channel, named in what was typed to it, or in a note that is due. */
    async heard(id) {
      const { stdout } = await promisify(execFile)(process.execPath, [join(gp, "gp.mjs"), "notes", "take"], { env });
      return got(id) + terminal().split(id).length - 1 + stdout.split(id).length - 1;
    },
  };
}

test("an order written after the stop was made reaches the agent", async () => {
  const a = await atWork("later");
  await a.say("/stop");
  await a.stopped();
  const order = await a.say("Sort the photos of 2025 instead.");
  assert.equal(await a.heard(order), 1);
});

test("an order written right after /stop, before the stop is made, is given to the agent again once its turn was ended", async () => {
  const a = await atWork("at-once");
  await a.nextLook(); // so that both messages are there before the watch looks again
  await a.say("/stop");
  const order = await a.say("Sort the photos of 2025 instead.");
  const before = await a.heard(order);
  assert.equal(a.terminal(), "", "the turn under way has the new order, and is not stopped yet");
  await a.stopped();
  await a.nextLook();
  await a.nextLook();
  assert.ok(
    (await a.heard(order)) > before,
    "the stop ended the turn that had already taken the owner's new order, and the agent is not told of that order again: the owner sees the stop sign and gets no answer",
  );
});
