// What a hosted agent's owner wrote while the agent waited for its Claude sign-in, when the wait took more than a day:
// the container's own sign-in on Buzz (docker/gp/signin.mjs), then the channel with the settings the container gives it
// (docker/gp/setup.mjs, .mcp.json), against the fake relay.
//
// What the owner sees when this is wrong: they buy an agent, write their first task in its direct message, and sign in to
// Claude two days later. The agent says "Anything you wrote while you waited is next in line for me" and never does it.
//
// The promise: those words (docker/gp/signin.mjs:154, WELCOME), and docs/hosted.md:127, "What the owner wrote while the agent
// waited stays on the relay, and the agent reads it when it starts".
//
// The sequence: the wait makes the channel's cursor from before the box booted (signin.mjs:425-426), so that the first
// catch-up goes back to there. The channel asks the relay for the later of that and now less its maximum age (src/state.mjs, since),
// which on a hosted agent is 14 days (src/config.mjs, BUZZ_CATCHUP_MAX_AGE): with one day, the next delivery would move the cursor past
// the first task. Any other agent keeps one day, so that after a long absence it does not act on hundreds of old messages at once.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";
import { keySigner } from "../src/signer.mjs";
import { State, stateFileFor } from "../src/state.mjs";

const REPO = join(ADAPTER, "..", "..");
const HOUR = 3600;
const WAIT = { timeout: 60_000 };
const dir = tempDir("waited-days");
const data = join(dir, "data"); // the agent's volume
process.env.GP_DATA = data;
process.env.GP_ROOT = REPO;
// The container's own code beside the adapter's dependencies, as the image has it (docker/Dockerfile).
const gp = join(dir, "gp");
cpSync(join(REPO, "docker", "gp"), gp, { recursive: true, filter: (from) => !from.endsWith("node_modules") });
symlinkSync(join(ADAPTER, "node_modules"), join(gp, "node_modules"));
const { L } = await import(join(gp, "layout.mjs"));
const { pluginOptions } = await import(join(gp, "setup.mjs"));
const { buzzTools, signinBuzz, WELCOME } = await import(join(gp, "signin.mjs"));
const { RelayClient } = await import("../src/client.mjs");

let relay;
before(async () => {
  relay = await startFakeRelay();
});
after(async () => {
  await closeAll();
  await relay.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The channel's settings as the container gives them: the options its setup writes, put into the plugin's own server entry. */
function channelEnv(cfg) {
  const options = pluginOptions(cfg);
  const { env } = JSON.parse(readFileSync(join(REPO, ".mcp.json"), "utf8")).mcpServers["buzz-channel"];
  const filled = Object.entries(env).map(([k, v]) => [k, v.replace(/\$\{user_config\.(\w+)\}/, (_, name) => options[name] ?? "")]);
  return { ...Object.fromEntries(filled), BUZZ_STATE_DIR: L.buzz, GP_GUARD_FILE: L.guard, GP_GUARD_OWNER: cfg.owner };
}

/**
 * An agent whose box booted `hours` ago and whose owner wrote a first task an hour later, and one more message half an hour ago. Then they
 * sign in to Claude, and the agent starts. Returns what the agent was given, once it has the newer of the two.
 */
async function signInAfter(hours) {
  const agent = identity();
  const owner = identity();
  const dm = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  relay.metadata(dm, { type: "dm", members: [agent.pubkey, owner.pubkey] });
  relay.roster(dm, [agent.pubkey, owner.pubkey]);
  const say = (content, createdAt) => {
    const e = message(owner.secret, { channel: dm, content, createdAt });
    relay.publish(e);
    return e;
  };

  // The volume as the box's boot leaves it.
  const cfg = { name: "Agent", relay_url: relay.url, owner: owner.pubkey };
  rmSync(data, { recursive: true, force: true });
  mkdirSync(dirname(L.key), { recursive: true });
  writeFileSync(L.key, `${agent.hex}\n`, { mode: 0o600 });
  writeFileSync(L.allowlist, JSON.stringify({ entries: [] }));
  writeFileSync(L.config, JSON.stringify(cfg));
  writeFileSync(L.hosted, JSON.stringify({ order_url: "https://orders.example.com", agent_pubkey: agent.pubkey, booted_at: new Date((now - hours * HOUR) * 1000).toISOString() }));

  const task = say("Please plan our launch week.", now - (hours - 1) * HOUR);
  const later = say("I will sign in now.", now - HOUR / 2);

  // The owner signs in: Claude's own sign-in is the fake here, and the DM is known without buzz-mcp.
  let signed = false;
  const startLogin = () => ({ url: Promise.resolve("https://claude.ai/oauth/authorize?code=true&state=ST1"), done: new Promise(() => {}), submit: () => (signed = true), cancel() {} });
  const code = say(`GOODCODE${"0123456789".repeat(2)}#ST1`, now);
  const tools = buzzTools({ url: relay.url, signer: await keySigner(agent.secret), authTag: null, owner: owner.pubkey, dm: async () => dm, Client: RelayClient });
  await signinBuzz({ header() {}, kv() {}, log() {} }, { tools, startLogin, signedIn: () => signed, timing: { pollMs: 20 } });
  const told = relay.stats.events.filter((e) => e.pubkey === agent.pubkey && e.kind === 9);
  assert.equal(told.at(-1)?.content, WELCOME, "the agent welcomes its owner");

  const ch = await startChannel({ relayUrl: relay.url, key: agent, env: channelEnv(cfg) });
  await waitFor(() => ch.received.some((m) => m.meta.event_id === later.id), { ...WAIT, what: "the owner's newer message" });
  const got = ch.received.map((m) => m.meta.event_id);
  await ch.close();
  assert.ok(!got.includes(code.id), "the sign-in's code is not given to the agent");
  return { got, task, later };
}

test("signed in the same day: what the owner wrote while they waited is given to the agent, oldest first", async () => {
  const { got, task, later } = await signInAfter(5);
  assert.deepEqual(got, [task.id, later.id]);
});

test("signed in two days later: the first task, which the welcome says is next in line, is given to the agent too", async () => {
  const { got, task, later } = await signInAfter(48);
  assert.ok(got.includes(task.id), `the agent told its owner "Anything you wrote while you waited is next in line for me" and never got the first task they wrote`);
  assert.deepEqual(got, [task.id, later.id], "the oldest first");
});

/** What an agent that last ran three days ago is given of a message two days old and one half an hour old; `env` is its own settings. */
async function backAfterDays(env) {
  const agent = identity();
  const owner = identity();
  const room = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const [old, late] = [48, 0.5].map((hours) => message(owner.secret, { channel: room, mention: agent.pubkey, content: `${hours} hours old`, createdAt: now - hours * HOUR }));
  relay.publish(old);
  relay.publish(late);
  const stateDir = tempDir("waited-days-state");
  new State(stateFileFor(stateDir, relay.url, agent.pubkey), { slack: 900, now: () => now - 72 * HOUR }).load();
  const ch = await startChannel({ relayUrl: relay.url, key: agent, env: { BUZZ_CHANNELS: room, BUZZ_STATE_DIR: stateDir, ...env(owner) } });
  await waitFor(() => ch.received.some((m) => m.meta.event_id === late.id), { ...WAIT, what: "the newer message" });
  const got = ch.received.map((m) => m.meta.event_id);
  await ch.close();
  return { old: got.includes(old.id), late: got.includes(late.id) };
}

test("an agent that is not hosted keeps one day: what is older is not given to it after a long absence", async () => {
  assert.deepEqual(await backAfterDays(() => ({})), { old: false, late: true });
});

test("a hosted agent gets it, unless its own BUZZ_CATCHUP_MAX_AGE says less", async () => {
  const hosted = (owner) => ({ GP_GUARD_OWNER: owner.pubkey });
  assert.deepEqual(await backAfterDays(hosted), { old: true, late: true });
  assert.deepEqual(await backAfterDays((owner) => ({ ...hosted(owner), BUZZ_CATCHUP_MAX_AGE: String(24 * HOUR) })), { old: false, late: true });
});
