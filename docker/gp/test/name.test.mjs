// gp name (name.mjs) against a fake order service (fake-order.mjs) and a fake relay client: the name an order service gave is the agent's, and it changes only on a message of the owner's that the
// command reads from the relay and checks itself. A volume is made new for each test. Every key here is made at run time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { fakeOrder } from "./fake-order.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-name-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { hosted } = await import("../hosted.mjs");
const { main } = await import("../gp.mjs");
const { name, nameOf } = await import("../name.mjs");
const { GpError, makeOut } = await import("../out.mjs");
const { readJson, writeJson } = await import("../files.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const reset = () => readdirSync(data).forEach((f) => rmSync(join(data, f), { recursive: true, force: true }));
const publicHost = async () => [{ address: "93.184.216.34" }];
const quiet = makeOut({ write() {} }, { write() {} });
const CHANNEL = "c".repeat(64);
const NOW = Date.now();
const secs = (ms) => Math.floor(ms / 1000);

// A started agent of an order service, named as the service says (`given`), with a relay whose messages the test chooses.
async function booted(given = "my-agent") {
  reset();
  const s = await fakeOrder();
  s.name = given;
  const code = await hosted(["start"], quiet, { env: { GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin }, lookup: publicHost });
  assert.equal(code, 0);
  const relay = { events: new Map(), queries: [], opened: 0, closed: 0, fail: false, answer: null, options: [], dms: 0, dmFails: false };
  class Client {
    constructor(options) {
      relay.options.push(options);
    }
    async open() {
      if (relay.fail) throw new Error("the relay did not answer");
      relay.opened++;
      return this;
    }
    async query(filters) {
      relay.queries.push(filters);
      if (relay.answer) return relay.answer(filters);
      return filters[0].ids.flatMap((id) => (relay.events.has(id) ? [relay.events.get(id)] : []));
    }
    close() {
      relay.closed++;
    }
  }
  const published = [];
  const deps = {
    settings: async () => ({ owner: s.ownerPubkey, relay: "wss://relay.test", secret: Buffer.from(s.agentSecretKey, "hex"), agent: s.agentPubkey, authTag: s.attestation }),
    Client,
    now: () => NOW,
    publish: async (o) => (published.push(o), "published"),
    // buzz-mcp's own `dm` tool: the channel of the owner's direct message with the agent.
    openDm: async () => {
      if (relay.dmFails) throw new Error("buzz-mcp did not open the DM");
      relay.dms++;
      return CHANNEL;
    },
  };
  // A message as the relay holds it: signed by `sk` (the owner's by default).
  const said = (content, { sk = s.ownerSecret, kind = 9, age = 60, tags = [["h", CHANNEL]] } = {}) => {
    const ev = finalizeEvent({ kind, created_at: secs(NOW) - age, tags, content }, sk);
    relay.events.set(ev.id, ev);
    return ev;
  };
  return { s, relay, deps, published, said };
}

async function gp(argv, deps) {
  const [so, se] = [[], []];
  const out = makeOut({ write: (t) => so.push(t) }, { write: (t) => se.push(t) });
  let code = 0;
  try {
    code = await name(argv, out, deps);
  } catch (err) {
    if (!(err instanceof GpError)) throw err;
    out.error(err.code, err.message);
    code = err.exitCode;
  }
  const [stdout, stderr] = [so.join(""), se.join("")];
  const kv = (k) => new RegExp(`^GP_${k}=(.*)$`, "m").exec(stdout)?.[1];
  return { code, stdout, stderr, all: stdout + stderr, error: kv("ERROR"), refused: kv("NAME_REFUSED"), name: kv("NAME"), state: kv("NAME_STATE") };
}
const cfg = () => readJson(L.config);
const usedIds = () => readJson(L.nameSaid, { ids: [] }).ids;

test("a name is a string of 1 to 64 characters, trimmed, on one line: the rule the order service holds too", () => {
  for (const [value, want] of [["my-agent", "my-agent"], ["  Sam's agent  ", "Sam's agent"], ["x".repeat(64), "x".repeat(64)], ["🎬".repeat(64), "🎬".repeat(64)], [" Ripper ", "Ripper"]]) {
    assert.equal(nameOf(value), want, JSON.stringify(value));
  }
  const separators = String.fromCharCode(0x2028, 0x2029);
  for (const value of ["", "   ", "x".repeat(65), "🎬".repeat(65), "a\nb", "a\rb", "a\tb", "a\u0000b", "a\u007fb", "a\u0085b", `a${separators[0]}b`, `a${separators[1]}b`, "\ud800", "a\udc00b", undefined, null, 7, {}, ["Ripper"]]) {
    assert.equal(nameOf(value), null, JSON.stringify(value));
  }
});

test("a start whose config carries the name keeps it, and a config with none leaves the volume's name", async () => {
  const { s } = await booted("my-agent");
  assert.deepEqual([cfg().name, cfg().slug], ["my-agent", "my-agent"]);
  assert.deepEqual((await gp(["show"])).stdout, "GP_INTERFACE=1\nGP_NAME=my-agent\nGP_SLUG=my-agent\n");
  // A machine made with no name: the boot's answer has none, and GHOST Protocol starts as it always did.
  reset();
  const bare = await fakeOrder();
  await hosted(["start"], quiet, { env: { GP_BOOT_TOKEN: bare.token, GP_ORDER_URL: bare.origin }, lookup: publicHost });
  assert.equal(cfg().name, "GHOST");
  await s.close();
  await bare.close();
});

test("the owner's message with the name changes it: the order service keeps it, the config and the profile follow, and the message is used up", async () => {
  const t = await booted();
  const m = t.said("call yourself Nova from now on");
  const r = await gp(["set", "Nova", "--said", m.id], t.deps);
  assert.deepEqual([r.code, r.stdout], [0, "GP_INTERFACE=1\nGP_NAME=Nova\nGP_NAME_STATE=published\n"], r.all);
  assert.deepEqual(t.s.names, ["Nova"], "the order service was asked once, with the name");
  assert.deepEqual([cfg().name, cfg().slug, t.s.name], ["Nova", "nova", "Nova"]);
  assert.deepEqual(usedIds(), [m.id]);
  assert.equal(t.published.length, 1, "the profile was published");
  // The relay was asked for that one message, as the agent, and the connection was closed.
  assert.deepEqual(t.relay.queries, [[{ ids: [m.id], limit: 1 }]]);
  assert.deepEqual([t.relay.opened, t.relay.closed], [1, 1]);
  assert.equal(t.relay.options[0].url, "wss://relay.test");
  // A restart under the order service starts under the new name, and the old one does not come back.
  assert.equal(await hosted(["sync"], quiet, { env: { GP_ORDER_URL: t.s.origin }, lookup: publicHost }), 0);
  assert.equal(cfg().name, "Nova");
  await t.s.close();
});

test("the name is trimmed, and the same message does not change it twice", async () => {
  const t = await booted();
  const m = t.said("Nova");
  assert.equal((await gp(["set", "  Nova ", "--said", m.id], t.deps)).name, "Nova");
  const again = await gp(["set", "Nova", "--said", m.id], t.deps);
  assert.deepEqual([again.code, again.refused, again.error], [1, "used", "name-refused"]);
  assert.deepEqual(t.s.names, ["Nova"], "the second call asked nothing");
  // Another message with another name is another change, and the ids kept are the last 200.
  const m2 = t.said("and now Orion");
  assert.deepEqual((await gp(["set", "Orion", "--said", m2.id], t.deps)).state, "published");
  assert.deepEqual(usedIds(), [m.id, m2.id]);
  writeJson(L.nameSaid, { ids: Array.from({ length: 200 }, (_, i) => String(i).padStart(64, "0")) });
  const m3 = t.said("Vega");
  await gp(["set", "Vega", "--said", m3.id], t.deps);
  assert.deepEqual([usedIds().length, usedIds().at(-1), usedIds()[0]], [200, m3.id, String(1).padStart(64, "0")]);
  await t.s.close();
});

test("a profile that cannot be published now leaves the name kept and says saved", async () => {
  const t = await booted();
  const m = t.said("Nova");
  t.deps.publish = async () => {
    throw new GpError("profile-failed", "the relay did not take the login: unreachable");
  };
  const r = await gp(["set", "Nova", "--said", m.id], t.deps);
  assert.deepEqual([r.code, r.state, cfg().name, t.s.name], [0, "saved", "Nova", "Nova"], r.all);
  assert.match(r.stderr, /the profile was not published now/);
  await t.s.close();
});

test("a name that is not of the rule is refused before the relay is asked", async () => {
  const t = await booted();
  const m = t.said("Nova");
  for (const bad of ["", "   ", "x".repeat(65), "a\nb"]) {
    const r = await gp(["set", bad, "--said", m.id], t.deps);
    assert.deepEqual([r.code, r.refused, r.error], [1, "bad-name", "name-refused"], JSON.stringify(bad));
  }
  assert.deepEqual([t.relay.opened, t.s.names, cfg().name, usedIds()], [0, [], "my-agent", []]);
  await t.s.close();
});

test("a message that is not the owner's word on the name changes nothing: not there, not signed, not the owner's, not a chat message, without the name, or dated ahead", async () => {
  const t = await booted();
  const stranger = generateSecretKey();
  const cases = {
    "a message the relay does not have": "d".repeat(64),
    "a message of the agent's own": t.said("Nova", { sk: Uint8Array.from(Buffer.from(t.s.agentSecretKey, "hex")) }).id,
    "a message of a stranger's": t.said("Nova", { sk: stranger }).id,
    "a note, not a chat message": t.said("Nova", { kind: 1 }).id,
    "a message with no channel": t.said("Nova", { tags: [] }).id,
    "a mention of the agent that is in no channel": t.said("Nova", { tags: [["p", t.s.agentPubkey]] }).id,
    "a message that does not hold the name": t.said("call yourself Nov").id,
    "a message that holds it in another case": t.said("call yourself nova").id,
    "a message dated ahead of the clock": t.said("Nova", { age: -360 }).id,
  };
  // A message whose text was changed after it was signed (a relay that puts words under the owner's key): its id is no longer the hash of what it says.
  const forged = JSON.parse(JSON.stringify(t.said("Sam said something else")));
  forged.content = "Nova";
  t.relay.events.set(forged.id, forged);
  cases["a message whose text was changed"] = forged.id;
  // A relay that answers with another message than the one asked for.
  const other = t.said("Nova");
  const asked = "e".repeat(64);
  t.relay.answer = (f) => (f[0].ids[0] === asked ? [other] : f[0].ids.flatMap((id) => (t.relay.events.has(id) ? [t.relay.events.get(id)] : [])));
  cases["an answer that is another message"] = asked;
  for (const [what, id] of Object.entries(cases)) {
    const r = await gp(["set", "Nova", "--said", id], t.deps);
    assert.deepEqual([r.code, r.refused, r.error], [1, "not-said", "name-refused"], what);
  }
  assert.deepEqual([t.s.names, cfg().name, usedIds(), t.published], [[], "my-agent", [], []]);
  // A message that is a day old is the last that counts, one second more is too old, and a name of a message dated a little ahead of the clock is taken.
  const edge = t.said("Nova", { age: 86400 });
  const old = t.said("Nova", { age: 86401 });
  const slightly = t.said("Orion", { age: -290 });
  const justAhead = t.said("Orion", { age: -301 });
  const tooOld = await gp(["set", "Nova", "--said", old.id], t.deps);
  assert.deepEqual([tooOld.code, tooOld.refused], [1, "too-old"]);
  assert.deepEqual(t.s.names, [], "a message that is too old asked nothing");
  assert.equal((await gp(["set", "Nova", "--said", edge.id], t.deps)).state, "published");
  assert.equal((await gp(["set", "Orion", "--said", slightly.id], t.deps)).state, "published", "a message dated a little ahead of the clock is taken");
  assert.equal((await gp(["set", "Vega", "--said", edge.id], t.deps)).refused, "used");
  assert.equal((await gp(["set", "Orion", "--said", justAhead.id], t.deps)).refused, "not-said", "a message dated 301 seconds ahead of the clock is not taken");
  await t.s.close();
});

test("the owner's message has to be to this agent: in their direct message with it, or mentioning it; the owner's words in a room about something else are not a request to rename", async () => {
  const t = await booted();
  const ROOM = "f".repeat(64);
  const other = getPublicKey(generateSecretKey());
  // In a room, with no word to this agent, or to another agent: nothing changes.
  const aside = t.said("let's call the third one Nova", { tags: [["h", ROOM]] });
  const toOther = t.said("call yourself Nova", { tags: [["h", ROOM], ["p", other]] });
  for (const m of [aside, toOther]) {
    const r = await gp(["set", "Nova", "--said", m.id], t.deps);
    assert.deepEqual([r.code, r.refused, r.error], [1, "not-said", "name-refused"], m.content);
  }
  assert.deepEqual([t.s.names, cfg().name, usedIds()], [[], "my-agent", []]);
  // In a room that mentions the agent: taken, and the direct message is not looked for.
  const dms = t.relay.dms;
  const mention = t.said("call yourself Nova", { tags: [["h", ROOM], ["p", t.s.agentPubkey]] });
  assert.equal((await gp(["set", "Nova", "--said", mention.id], t.deps)).state, "published");
  assert.equal(t.relay.dms, dms, "a message that mentions the agent needs no look at the direct message");
  // In the direct message (the channel buzz-mcp names), with no mention: taken.
  const dm = t.said("call yourself Orion");
  assert.equal((await gp(["set", "Orion", "--said", dm.id], t.deps)).state, "published");
  assert.equal(t.relay.dms, dms + 1);
  // Buzz that does not open the direct message: a message that is not a mention is not looked at further, and says so.
  t.relay.dmFails = true;
  const later = t.said("call yourself Vega");
  const r = await gp(["set", "Vega", "--said", later.id], t.deps);
  assert.deepEqual([r.code, r.refused], [1, "unavailable"]);
  assert.equal(cfg().name, "Orion");
  await t.s.close();
});

test("the order service's refusals change nothing: ten a day is `limit`, a name it does not take is `bad-name`, and anything else is `unavailable`, with the message still to be used", async () => {
  const t = await booted();
  const m = t.said("Nova");
  for (const [status, reason] of [[429, "limit"], [400, "bad-name"], [401, "unavailable"], [409, "unavailable"], [503, "unavailable"], [500, "unavailable"]]) {
    t.s.nameStatus = status;
    const r = await gp(["set", "Nova", "--said", m.id], t.deps);
    assert.deepEqual([r.code, r.refused, r.error], [1, reason, "name-refused"], String(status));
    assert.deepEqual([cfg().name, usedIds(), t.published.length], ["my-agent", [], 0], `${status} changed something`);
  }
  // An answer that says ok and another name is not the name kept.
  t.s.nameStatus = 200;
  t.s.nameAnswer = { ok: true, name: "Somebody" };
  assert.equal((await gp(["set", "Nova", "--said", m.id], t.deps)).refused, "unavailable");
  assert.equal(cfg().name, "my-agent");
  // A relay that does not answer, and an order service that is gone.
  t.s.nameAnswer = undefined;
  t.relay.fail = true;
  assert.equal((await gp(["set", "Nova", "--said", m.id], t.deps)).refused, "unavailable");
  t.relay.fail = false;
  await t.s.close();
  assert.equal((await gp(["set", "Nova", "--said", m.id], t.deps)).refused, "unavailable");
  assert.deepEqual([cfg().name, usedIds()], ["my-agent", []]);
  // And once the service answers, the same message does it.
  const t2 = await booted();
  const m2 = t2.said("Nova");
  assert.equal((await gp(["set", "Nova", "--said", m2.id], t2.deps)).state, "published");
  await t2.s.close();
});

test("the name it already has asks the order service nothing, and an agent that no order service started changes its volume's config alone", async () => {
  const t = await booted();
  const m = t.said("my-agent");
  const r = await gp(["set", "my-agent", "--said", m.id], t.deps);
  assert.deepEqual([r.code, r.name, r.state, t.s.names, t.published.length], [0, "my-agent", "published", [], 1]);
  await t.s.close();
  // Nothing booted: no order service is called, whatever is up.
  const own = await booted();
  rmSync(L.hosted, { force: true });
  const m2 = own.said("Nova");
  const r2 = await gp(["set", "Nova", "--said", m2.id], own.deps);
  assert.deepEqual([r2.code, r2.state, cfg().name, own.s.names], [0, "published", "Nova", []], r2.all);
  await own.s.close();
});

test("the command's own forms: show, and set with a name and --said and a message id of 64 hex characters, in either order", async () => {
  const t = await booted();
  const m = t.said("Nova");
  for (const argv of [[], ["rename"], ["show", "x"], ["set"], ["set", "Nova"], ["set", "--said", m.id], ["set", "Nova", "--said"], ["set", "Nova", "--said", "xyz"], ["set", "Nova", "Orion", "--said", m.id], ["set", "Nova", "--said", m.id.toUpperCase()], ["set", "Nova", "--said", m.id, "extra"]]) {
    const r = await gp(argv, t.deps);
    assert.deepEqual([r.code, r.error], [2, "usage"], JSON.stringify(argv));
  }
  assert.deepEqual([t.relay.opened, t.s.names], [0, []]);
  assert.equal((await gp(["set", "--said", m.id, "Nova"], t.deps)).state, "published");
  await t.s.close();
});

test("gp name is a command of gp, its key is never printed, and an agent that is not set up says so", async () => {
  const t = await booted();
  const [so, se] = [[], []];
  const code = await main(["name", "show"], makeOut({ write: (x) => so.push(x) }, { write: (x) => se.push(x) }));
  assert.deepEqual([code, so.join("")], [0, "GP_INTERFACE=1\nGP_NAME=my-agent\nGP_SLUG=my-agent\n"]);
  const m = t.said("Nova");
  const r = await gp(["set", "Nova", "--said", m.id], t.deps);
  assert.ok(!r.all.includes(t.s.agentSecretKey) && !r.all.includes(t.s.token));
  await t.s.close();
  reset();
  const none = await gp(["set", "Nova", "--said", "a".repeat(64)], { Client: class {}, now: () => NOW });
  assert.equal(none.code, 1);
  assert.equal(none.error, "signin-failed");
  assert.ok(!existsSync(L.nameSaid));
});
