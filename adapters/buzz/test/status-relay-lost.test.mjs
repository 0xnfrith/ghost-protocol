// What `gp status` (docker/gp/status.mjs) says of the relay after the agent has lost it: the real channel writes its log against the fake
// relay, and the real command reads it, as the plugin's status screen does every ten seconds.
//
// What the owner sees when this is wrong: the agent answers nothing, because its relay is away. The screen that should say why says
// "Running" and "Connected", so they look for the fault elsewhere.
//
// The promise: the guide sends the owner to this answer when the agent is silent: "If it is `unreachable`, check the relay address and that this
// computer can reach it" (docs/quick-start.md:94), and `running` means "Nothing" is to be done (:95).
//
// The sequence: the agent logs in, and its log says "caught up". The relay goes away: the log says "connection closed (code 1006)", and at each
// new try "could not connect to the relay (HTTP 503)" or "connection error" (src/relay.mjs:706-712). relayLogResult knows none of these lines
// (docker/gp/status.mjs:88-90), so the old "caught up" stays its last word; and as there is a word, the relay is not asked either (:210).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const WAIT = { timeout: 60_000 };
const root = tempDir("status-relay-lost");
// The container's own code beside the adapter's dependencies, as the image has it (docker/Dockerfile).
const gp = join(root, "gp");
cpSync(join(REPO, "docker", "gp"), gp, { recursive: true });
rmSync(join(gp, "node_modules"), { recursive: true, force: true });
symlinkSync(join(ADAPTER, "node_modules"), join(gp, "node_modules"));

const relays = [];
after(async () => {
  await closeAll();
  for (const r of relays) await r.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

/** An agent that is set up, signed in and running, with its channel on the relay: `log()` its channel's log, `status()` what `gp status --json` prints. */
async function runningAgent(label) {
  const relay = await startFakeRelay();
  relays.push(relay);
  const agent = identity();
  const data = join(root, label);
  const kept = join(data, ".gp");
  mkdirSync(join(kept, "buzz"), { recursive: true });
  const put = (name, text) => writeFileSync(join(kept, name), text);
  put("agent.key", `${agent.hex}\n`);
  put("config.json", JSON.stringify({ name: "Maple", relay_url: relay.url, owner: identity().pubkey }));
  put("auth-tag", '["auth","made-up","","made-up"]\n');
  put("claude-token", "made-up\n");
  put("agent-state", `running ${new Date().toISOString().slice(0, 19)}Z\n`);
  const file = join(kept, "buzz", "channel.log");
  await startChannel({ relayUrl: relay.url, key: agent, env: { BUZZ_CHANNELS: randomUUID(), BUZZ_STATE_DIR: join(kept, "buzz"), BUZZ_LOG_FILE: file } });
  const log = () => readFileSync(file, "utf8");
  const times = (words) => log().split(words).length - 1;
  await waitFor(() => times("caught up:") === 1, { ...WAIT, what: "the first catch-up" });
  const status = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [join(gp, "gp.mjs"), "status", "--json"], { env: { PATH: process.env.PATH, HOME: data, GP_DATA: data, GP_ROOT: REPO } });
    const { state, relay: link, claude } = JSON.parse(stdout);
    return { state, relay: link, claude };
  };
  return { relay, log, times, status };
}

const GOOD = { state: "running", relay: "connected", claude: "active" };

test("on the relay, and on it again after a lost connection: running and connected", async () => {
  const a = await runningAgent("back");
  assert.deepEqual(await a.status(), GOOD);
  a.relay.dropAll();
  await waitFor(() => a.times("caught up:") === 2, { ...WAIT, what: "the second catch-up" });
  assert.match(a.log(), /connection closed \(code \d+\)/, "the connection was lost in between");
  assert.deepEqual(await a.status(), GOOD);
});

for (const [how, goAway] of [
  ["its proxy answers 503", (relay) => (relay.setHandshake("reject"), relay.dropAll())],
  ["nothing listens there", (relay) => relay.close()],
]) {
  test(`the relay is away (${how}): the status says so`, async () => {
    const a = await runningAgent(how.replaceAll(" ", "-"));
    assert.deepEqual(await a.status(), GOOD, "before that, all is well");
    await goAway(a.relay);
    await waitFor(() => a.times("reconnecting in ") >= 4, { ...WAIT, what: "three failed tries" });
    assert.deepEqual(
      await a.status(),
      { ...GOOD, state: "connecting", relay: "unreachable" },
      "the agent has lost its relay, tried three times to get back and hears nothing its owner writes, and the status still says it is running and connected",
    );
  });
}
