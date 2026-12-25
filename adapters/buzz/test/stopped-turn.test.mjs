// The working dots after a stop: the owner presses Buzz's Stop button, or writes /stop, while the agent works on their message. The real channel
// sends the dots and the turn's frames to the fake relay, and the real `gp stop now` makes the stop ("the same stop", docs/hosted.md:150).
//
// What the owner sees when this is wrong: they stop the agent, and Buzz goes on showing that it types and works, for up to six hours. They press
// Stop again, and nothing changes. Only the end of a later turn puts it right.
//
// The promise: "There is no reaction to put on a message here, and the button needs none: Buzz watches the agent's typing end" (docs/hosted.md:150).
//
// The sequence: hooks/turn-state writes `busy <prompt id>` when a turn begins, and `idle` at Claude Code's Stop or StopFailure. The stop types one
// Escape into Claude Code and leaves the marker as it is (docker/gp/stop.mjs:84-89). Claude Code runs neither of the two hooks for a turn that was
// interrupted (seen with 2.1.354, the version of install/pins.env, against a stand-in for its service). So the marker says busy until a later turn
// ends: the channel sends dots for six hours (src/activity.mjs:36), and the box reports the turn for eight (docker/gp/pulse.mjs:11, 30-38).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { decrypt, getConversationKey } from "nostr-tools/nip44";
import { bytesToHex } from "nostr-tools/utils";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const WAIT = { timeout: 60_000 };
const HOURS = 3600_000;
const BEAT_MS = 100;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const root = tempDir("stopped-turn");
const data = join(root, "data"); // the agent's volume
process.env.GP_DATA = data;
// The container's own code beside the adapter's dependencies, as the image has it (docker/Dockerfile), and a stand-in for the agent's tmux.
const gp = join(root, "gp");
cpSync(join(REPO, "docker", "gp"), gp, { recursive: true });
rmSync(join(gp, "node_modules"), { recursive: true, force: true });
symlinkSync(join(ADAPTER, "node_modules"), join(gp, "node_modules"));
const typed = join(root, "typed");
mkdirSync(join(root, "bin"));
writeFileSync(join(root, "bin", "tmux"), `#!/bin/sh\necho "$@" >>"${typed}"\n`, { mode: 0o755 });
const { L } = await import(join(gp, "layout.mjs"));
const { busyReasons } = await import(join(gp, "pulse.mjs"));

const relays = [];
after(async () => {
  await closeAll();
  for (const r of relays) await r.close();
  rmSync(root, { recursive: true, force: true });
});

/** The agent at work on a message of its owner's: the dots go, and the turn is told to the owner. */
async function atWork() {
  await closeAll();
  rmSync(data, { recursive: true, force: true });
  mkdirSync(L.startState, { recursive: true });
  const relay = await startFakeRelay();
  relays.push(relay);
  const agent = identity();
  const owner = identity();
  const dm = randomUUID();
  relay.metadata(dm, { type: "dm", members: [agent.pubkey, owner.pubkey] });
  relay.roster(dm, [agent.pubkey, owner.pubkey]);
  const ch = await startChannel({
    relayUrl: relay.url,
    key: agent,
    env: {
      BUZZ_CHANNELS: "*",
      BUZZ_DM_MESSAGES: "all",
      BUZZ_TRUSTED_PUBKEYS: owner.pubkey,
      BUZZ_STATE_DIR: L.buzz,
      BUZZ_LOG_FILE: L.channelLog,
      BUZZ_AUTH_TAG: JSON.stringify(["auth", owner.pubkey, "created_at<4294967295", bytesToHex(randomBytes(64))]),
      XDG_STATE_HOME: join(data, ".local", "state"),
      GP_INSTANCE_NAME: "agent",
      BUZZ_STATUS_POLL_MS: "50",
      BUZZ_ACTIVITY_TYPING_MS: String(BEAT_MS),
    },
  });
  writeFileSync(join(L.startState, "pane-pid"), `${ch.pid}\n`);
  writeFileSync(join(L.startState, "pane-id"), "%1\n");
  const prompt = randomUUID();
  /** The marker, as hooks/turn-state writes it. */
  const marker = (word) => writeFileSync(join(L.startState, "turn"), `${word} ${prompt}\n`);
  const sent = (kind) => relay.stats.events.filter((e) => e.pubkey === agent.pubkey && e.kind === kind);
  const dots = () => sent(20002).length;
  const told = () => sent(24200).map((e) => JSON.parse(decrypt(e.content, getConversationKey(owner.secret, agent.pubkey))).kind);

  await waitFor(() => relay.latestSubscription()?.direct.includes(dm), { ...WAIT, what: "the direct message" });
  relay.publish(message(owner.secret, { channel: dm, content: "Please rename all the photos." }));
  await waitFor(() => ch.received.length === 1, { ...WAIT, what: "the owner's message" });
  marker("busy");
  await waitFor(() => told().includes("turn_started") && dots() > 5, { ...WAIT, what: "the dots" });
  return {
    marker,
    /** What the owner sees a while later: whether the dots still go (some in each of three looks, ten beats apart) and whether the turn was told as over; and whether the box would still report a turn in five hours. */
    async later() {
      await pause(10 * BEAT_MS);
      let typing = true;
      for (let look = 0; look < 3 && typing; look++) {
        const before = dots();
        await pause(10 * BEAT_MS);
        typing = dots() > before;
      }
      return { typing, over: told().includes("turn_completed"), turnInFiveHours: busyReasons({ env: {}, proc: join(root, "none"), now: Date.now() + 5 * HOURS }).includes("turn") };
    },
  };
}

const ENDED = { typing: false, over: true, turnInFiveHours: false };

test("a turn that ends by itself: the dots end", async () => {
  const a = await atWork();
  assert.deepEqual(await a.later(), { typing: true, over: false, turnInFiveHours: true }, "at work, the dots go on");
  a.marker("idle"); // Claude Code's Stop
  assert.deepEqual(await a.later(), ENDED);
});

test("a turn the owner stops: the dots end", async () => {
  const a = await atWork();
  const { stdout } = await promisify(execFile)(process.execPath, [join(gp, "gp.mjs"), "stop", "now"], { env: { PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: data, GP_DATA: data, GP_ROOT: REPO } });
  assert.match(stdout, /^GP_STOP=stopped\nGP_STOP_TURN=interrupted$/m, "the stop says that it ended the turn");
  assert.equal(readFileSync(typed, "utf8"), "-L agent send-keys -t %1 Escape\n", "and it was typed into Claude Code");
  assert.deepEqual(await a.later(), ENDED, "the owner stopped the agent, and Buzz goes on showing that it types and works on their message, for hours");
});
