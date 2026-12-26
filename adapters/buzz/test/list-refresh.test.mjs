// The fresh word on whom a hosted agent hears (src/list-refresh.mjs), and what the delivery gate does with it (src/relay.mjs): with a clock of its own and no process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { ListRefresh, NEW_MS, STILL_MS } from "../src/list-refresh.mjs";
import { RelayListener } from "../src/relay.mjs";

const OK = { code: 0, out: "GP_OTHERS=ok\n" };
function refresher(answers) {
  const t = { now: 1_000_000, runs: 0 };
  const r = new ListRefresh({ run: async () => (t.runs++, typeof answers === "function" ? answers(t) : answers), log: () => {}, nowMs: () => t.now, capMs: 30 });
  return { t, r };
}

test("one pull for as long as the list may be old, and then the next", async () => {
  const { t, r } = refresher(OK);
  assert.deepEqual(await r.ask(NEW_MS), { fresh: true, againMs: 0 });
  t.now += 20_000;
  assert.deepEqual([await r.ask(NEW_MS), t.runs], [{ fresh: false, againMs: 40_000 }, 1]);
  assert.deepEqual([(await r.ask(STILL_MS)).fresh, t.runs], [true, 2], "a message of somebody on the list asks for a younger one");
});

test("a service that is down is asked once a minute, whoever writes, and holds nobody", async () => {
  const { t, r } = refresher({ code: 1, out: "GP_ERROR=order-unreachable\n" });
  assert.deepEqual(await r.ask(STILL_MS), { fresh: false, againMs: NEW_MS });
  t.now += 30_000;
  assert.deepEqual([await r.ask(STILL_MS), t.runs], [{ fresh: false, againMs: 30_000 }, 1]);
});

test("a pull that takes long is waited for a moment only, and the minute counts from its end", async () => {
  let end;
  const { t, r } = refresher(() => new Promise((done) => (end = done)));
  const began = Date.now();
  assert.equal((await r.ask(NEW_MS)).fresh, false);
  assert.ok(Date.now() - began < 2000);
  assert.equal((await r.ask(NEW_MS)).fresh, false, "the one that runs is not started twice");
  assert.equal(t.runs, 1);
  t.now += 50_000;
  end(OK);
  await new Promise((done) => setTimeout(done, 5));
  t.now += 20_000;
  assert.deepEqual([(await r.ask(NEW_MS)).againMs, t.runs], [40_000, 1]);
});

test("with no such command, or no order service behind the agent, the file is the last word", async () => {
  for (const answer of [{ code: null, out: "" }, { code: 1, out: "GP_ERROR=not-booted\n" }]) {
    const { t, r } = refresher(answer);
    assert.deepEqual([await r.ask(NEW_MS), await r.ask(NEW_MS), t.runs], [{ fresh: true, againMs: 0 }, { fresh: true, againMs: 0 }, 1]);
  }
});

const person = () => {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
};
/** A listener with no connection: what it delivers, what it keeps as refused, and a list that `refreshList` changes. */
function gate(refreshList, { admit } = {}) {
  const [agent, owner] = [person(), person()];
  const list = new Set([owner.pubkey]);
  const [delivered, refused] = [[], new Set()];
  const seen = new Set();
  const listener = new RelayListener({
    relayUrl: "ws://127.0.0.1:1", channels: ["room"], watchPubkey: agent.pubkey, ownPubkey: agent.pubkey, hostedOwner: owner.pubkey, log: () => {}, backoffMs: 1, backoffMaxMs: 1, heartbeatMs: 1000,
    allows: (k) => list.has(k), refreshList: (ms) => refreshList(list, ms), admit,
    state: { has: (id) => seen.has(id), hasRefused: (id) => refused.has(id), refuse: (e) => refused.add(e.id), record: (e) => seen.add(e.id), fromOwnerAgents: () => 0, ownerWrote() {}, tookFromOwnerAgent() {} },
    format: (event) => ({ params: { meta: { event_id: event.id } } }), deliver: async (n) => void delivered.push(n.params.meta.event_id), onDeliveryError: () => {},
  });
  listener.stopped = false;
  listener.relayKey = "f".repeat(64);
  listener.ownerAgents = { ask: async () => "no", known: () => "no", learn: async () => {}, shared: () => false };
  listener.readDetails = async () => ({});
  const write = (who) => {
    const e = finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), content: "hi", tags: [["h", "room"], ["p", agent.pubkey]] }, who.secret);
    listener.enqueue([e], false);
    return e.id;
  };
  return { listener, list, delivered, refused, write, owner, settled: () => listener.queue };
}
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

test("a message that comes less than a minute after a pull is held, not refused for good, and given once the next pull knows its sender", async () => {
  const alice = person();
  let asked = 0;
  const g = gate(async (list) => {
    asked += 1;
    if (asked < 2) return { fresh: false, againMs: 30 };
    list.add(alice.pubkey);
    return { fresh: true, againMs: 0 };
  });
  const id = g.write(alice);
  const next = g.write(g.owner);
  await g.settled();
  assert.deepEqual([g.delivered, [...g.refused]], [[next], []], "the owner's message is not held up");
  await pause(80);
  await g.settled();
  assert.deepEqual([g.delivered, g.listener.waiting.size], [[next, id], 0]);
  g.listener.stop();
});

test("somebody the next pull does not know either is refused for good; with no pull at all nothing is, after five tries", async () => {
  let asked = 0;
  const known = gate(async () => (++asked < 2 ? { fresh: false, againMs: 10 } : { fresh: true, againMs: 0 }));
  const id = known.write(person());
  await pause(60);
  assert.deepEqual([...known.refused], [id]);
  known.listener.stop();
  let down = 0;
  const g = gate(async () => (down++, { fresh: false, againMs: 5 }));
  g.write(person());
  await pause(150);
  assert.deepEqual([down, [...g.refused], g.listener.waiting.size, g.delivered], [6, [], 0, []]);
  g.listener.stop();
});

test("somebody on the list is asked about again before each message, and one who was shut out a moment ago is not heard", async () => {
  const alice = person();
  const g = gate(async (list, ms) => (ms === STILL_MS && list.delete(alice.pubkey), { fresh: true, againMs: 0 }));
  g.list.add(alice.pubkey);
  g.write(alice);
  await g.settled();
  assert.deepEqual(g.delivered, []);
});

test("a message whose sender can't be noted is not given to the agent, and is not refused for good", async () => {
  const g = gate(async () => ({ fresh: true, againMs: 0 }), { admit: () => false });
  g.write(g.owner);
  await g.settled();
  assert.deepEqual([g.delivered, [...g.refused]], [[], []]);
});
