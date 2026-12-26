// A person the owner has just added on a hosted agent, and what they write in the minutes before the new list reaches the agent: the container's
// own pull (docker/gp/hosted.mjs, `gp hosted heartbeat`) against the fake order service, and the channel with the settings the container gives it
// (docker/gp/setup.mjs, .mcp.json) against the fake relay.
//
// What the customer sees when this is wrong: the owner adds a colleague in the Buzz app, the app says it is saved, and the colleague writes to the
// agent at once. They never get an answer to that message, also not once the agent knows them. A second message, minutes later, is answered.
//
// The promise: "A change reaches the machine within a few minutes" (buzz-plugins/plugins/ghost-protocol/src/content/senders.ts:69), beside "The machine
// does work for you, and for the keys you add here": a wait of minutes, and nothing about messages that are lost in it.
//
// The sequence: the agent asks for the list every 300 seconds (docker/entrypoint.sh:293). A message before that is judged by the old list and its id is
// kept as refused (src/relay.mjs:1296-1300), and every later catch-up passes over it for good (src/relay.mjs:1275-1277). README.md, "A dropped message
// stays dropped", means what was written before its author was let in, and stays true here: the last test holds it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const WAIT = { timeout: 60_000 };
const dir = tempDir("newly-added");
const data = join(dir, "data"); // the agent's volume
process.env.GP_DATA = data;
process.env.GP_ROOT = REPO;
// The container's own code beside the adapter's dependencies, and its command `gp`, as the image has them (docker/Dockerfile).
const gp = join(dir, "gp");
cpSync(join(REPO, "docker", "gp"), gp, { recursive: true });
symlinkSync(join(ADAPTER, "node_modules"), join(gp, "node_modules"));
const bin = join(dir, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "gp"), `#!/bin/sh\nexec "${process.execPath}" "${join(gp, "gp.mjs")}" "$@"\n`);
chmodSync(join(bin, "gp"), 0o755);
const { L } = await import(join(gp, "layout.mjs"));
const { pluginOptions } = await import(join(gp, "setup.mjs"));
const { hosted } = await import(join(gp, "hosted.mjs"));
const { fakeOrder } = await import(join(gp, "test", "fake-order.mjs"));

const quiet = { log() {}, kv() {}, header() {} };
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
function channelEnv() {
  const cfg = JSON.parse(readFileSync(L.config, "utf8"));
  const options = pluginOptions({ ...cfg, relay_url: relay.url }); // the config's own relay is a public address: a hosted agent takes no other
  const { env } = JSON.parse(readFileSync(join(REPO, ".mcp.json"), "utf8")).mcpServers["buzz-channel"];
  const filled = Object.entries(env).map(([k, v]) => [k, v.replace(/\$\{user_config\.(\w+)\}/, (_, name) => options[name] ?? "")]);
  return { ...Object.fromEntries(filled), BUZZ_STATE_DIR: L.buzz, GP_GUARD_FILE: L.guard, GP_GUARD_OWNER: cfg.owner, GP_DATA: data, GP_ROOT: REPO, PATH: `${bin}:/usr/bin:/bin` };
}

/** A hosted agent that runs, in one room with its owner and a colleague who is on no list yet. */
async function runningAgent() {
  rmSync(data, { recursive: true, force: true });
  const order = await fakeOrder();
  await hosted(["start"], quiet, { env: { GP_BOOT_TOKEN: order.token, GP_ORDER_URL: order.origin } });
  const agent = { hex: order.agentSecretKey, pubkey: order.agentPubkey };
  const colleague = identity();
  const room = randomUUID();
  relay.metadata(room);
  relay.roster(room, [order.agentPubkey, order.ownerPubkey, colleague.pubkey]);
  const received = [];
  const start = async () => {
    const subs = relay.stats.reqs.length;
    const ch = await startChannel({ relayUrl: relay.url, key: agent, env: channelEnv() });
    await waitFor(() => relay.stats.reqs.slice(subs).some((r) => r.subId.startsWith("buzz-channel-sub-")), { ...WAIT, what: "the channel to listen" });
    return ch;
  };
  let ch = await start();
  const say = (secret, content) => {
    const e = message(secret, { channel: room, mention: agent.pubkey, content });
    relay.publish(e);
    return e;
  };
  const got = () => [...received, ...ch.received].map((m) => m.meta.event_id);
  return {
    owner: { say: (content) => say(order.ownerSecret, content) },
    colleague: { say: (content) => say(colleague.secret, content) },
    ownerAddsColleague: () => (order.senders = [order.ownerPubkey, colleague.pubkey]), // what the app's Add leaves at the order service
    fiveMinutesPass: () => hosted(["heartbeat"], quiet), // the entrypoint's next pull
    got,
    reaches: (e, what) => waitFor(() => got().includes(e.id), { ...WAIT, what }),
    /** The agent starts again, as after a sleep, and catches up. */
    async restart() {
      received.push(...ch.received);
      await ch.close();
      ch = await start();
    },
    async end() {
      await ch.close();
      await order.close();
    },
  };
}

/** What the agent was given of `first`, after the owner's and the colleague's next messages reached it and it started again. */
async function given(a, first) {
  const next = a.colleague.say("Hello again, are you there?");
  await a.reaches(next, "the message the colleague wrote once the agent had the new list");
  await a.restart();
  const last = a.owner.say("How is it going?");
  await a.reaches(last, "the owner's message after the restart");
  const times = a.got().filter((id) => id === first.id).length;
  await a.end();
  return times;
}

test("the colleague writes once the new list has reached the agent: the message is given to the agent, once", async () => {
  const a = await runningAgent();
  a.ownerAddsColleague();
  await a.fiveMinutesPass();
  const first = a.colleague.say("Can you draft the invitation?");
  assert.equal(await given(a, first), 1);
});

test("the colleague writes right after they were added: the message is given to the agent too, once", async () => {
  const a = await runningAgent();
  a.ownerAddsColleague();
  const first = a.colleague.say("Can you draft the invitation?");
  await a.reaches(a.owner.say("I have just added my colleague."), "the owner's message after it"); // so the first one has been judged
  await a.fiveMinutesPass();
  assert.equal(await given(a, first), 1, "the owner added a colleague, the colleague wrote at once, and the agent never got that message, also not after the new list had reached it");
});

test("what a person wrote before they were added stays dropped", async () => {
  const a = await runningAgent();
  const first = a.colleague.say("Do something for me.");
  await a.reaches(a.owner.say("Who was that?"), "the owner's message after it");
  a.ownerAddsColleague();
  await a.fiveMinutesPass();
  assert.equal(await given(a, first), 0);
});
