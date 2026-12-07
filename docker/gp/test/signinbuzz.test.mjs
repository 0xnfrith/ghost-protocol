// gp claude signin-buzz (signin.mjs): the owner's Claude sign-in over Buzz. The wait runs on a virtual clock against fakes of the relay's tools and of Claude's sign-in, so that every case is
// a script of what the owner says and when: the link first, a good code, a code of another link, a wrong code, a request for a fresh link, a stranger, and a restart in the middle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-signinbuzz-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { wait, codeIn, asksLogin, stateOfUrl, linkState, stateOfCode, cleanCode, markDelivered, buzzTools, makeLogin, openDm, ownerMessage, signinBuzz, signedInFast, LINK_TRIES, NUDGE_MS, POLL_MS } = await import("../signin.mjs");
const { writeJson, writeFileAtomic } = await import("../files.mjs");
// Where the checkout is is the image's business (paths.mjs: GP_ROOT, /opt/ghost-protocol), and a test run elsewhere sets GP_ROOT.
const { adapter } = await import("../paths.mjs");
const { State, stateFileFor } = await import(adapter("src/state.mjs"));
test.after(() => rmSync(data, { recursive: true, force: true }));

const OWNER = "a1".repeat(32);
const STRANGER = "b2".repeat(32);
const DM = "11111111-1111-4111-8111-111111111111";
const T0 = 1_800_000_000_000;
const goodCode = (n) => `GOODCODE${"0123456789".repeat(2)}#ST${n}`;

/** An event as a relay sends it: the JSON of it, with none of the marks nostr-tools keeps on an event it made (a copy of a signed event would otherwise be taken as checked already). */
const plain = (event) => JSON.parse(JSON.stringify(event));

/** The wait, on a clock of its own. `at(ms, fn)` runs fn when that much time has passed since the start. */
function harness({ store, failSince = 0 } = {}) {
  const h = { t: T0, ticks: 0, posts: [], inbox: [], logins: [], signed: false, plan: [], ids: 0, sinceCalls: [], logs: [], store: store ?? { saved: {}, load() { return this.saved; }, save(v) { this.saved = JSON.parse(JSON.stringify(v)); } } };
  h.say = (content, { from = OWNER, kind = 9 } = {}) => {
    const m = { id: String(++h.ids).padStart(64, "0"), pubkey: from, kind, content, created_at: Math.floor(h.t / 1000) };
    h.inbox.push(m);
    return m;
  };
  h.at = (ms, fn) => h.plan.push({ when: T0 + ms, fn });
  let failures = failSince;
  h.tools = {
    channel: async (who) => (assert.equal(who, OWNER), DM),
    post: async (channel, text) => (assert.equal(channel, DM), h.posts.push(text)),
    since: async (channel, seconds) => {
      assert.equal(channel, DM);
      if (failures-- > 0) throw new Error("the relay did not answer");
      h.sinceCalls.push(seconds);
      return h.inbox.filter((m) => m.created_at >= seconds);
    },
  };
  h.startLogin = () => {
    const rec = { n: h.logins.length + 1, submitted: [], cancelled: false, end: () => {} };
    rec.url = h.makeUrl?.(rec.n) ?? `https://claude.ai/oauth/authorize?code=true&state=ST${rec.n}`;
    let ok;
    let bad;
    const done = new Promise((res, rej) => ((ok = res), (bad = rej)));
    done.catch(() => {});
    rec.end = () => bad(new Error("claude-login-failed"));
    h.logins.push(rec);
    // A sign-in that ends without showing a link, as Claude's does when it cannot start.
    if (h.linkless?.(rec.n)) {
      rec.end();
      return { url: new Promise(() => {}), done, submit: (code) => rec.submitted.push(code), cancel: () => (rec.cancelled = true) };
    }
    return {
      url: Promise.resolve(rec.url),
      done,
      submit: (code) => {
        rec.submitted.push(code);
        if (code === goodCode(rec.n)) {
          h.signed = true;
          ok(0);
        } else bad(new Error("claude-login-failed"));
      },
      cancel: () => (rec.cancelled = true),
    };
  };
  h.sleep = async (ms) => {
    h.t += ms;
    if (++h.ticks > 400) throw new Error("the wait did not end");
    for (const p of h.plan.filter((x) => x.when <= h.t && !x.ran)) {
      p.ran = true;
      p.fn();
    }
  };
  h.run = (extra = {}) =>
    wait({ tools: h.tools, startLogin: h.startLogin, signedIn: () => h.signed, owner: OWNER, store: h.store, now: () => h.t, sleep: h.sleep, log: (l) => h.logs.push(l), onDone: (m) => (h.consumed = m), ...extra });
  return h;
}

test("a code of the owner's is read, given to the sign-in that made the link, and the wait ends with the owner told", async () => {
  const h = harness();
  h.at(20_000, () => h.say(goodCode(1)));
  assert.equal(await h.run(), "signed-in");
  assert.equal(h.logins.length, 1);
  assert.deepEqual(h.logins[0].submitted, [goodCode(1)]);
  assert.equal(h.posts.length, 2);
  assert.match(h.posts[0], /^Your agent is ready\. First it needs your own Claude account.*\n\nhttps:\/\/claude\.ai\/oauth\/authorize\?code=true&state=ST1$/s);
  assert.match(h.posts[1], /^You are signed in\./);
  assert.deepEqual(h.consumed.map((m) => m.content), [goodCode(1)], "the code message is the sign-in's, and the channel must not hand it to the agent");
  assert.deepEqual(h.store.saved.handled.length, 1);
});

test("a stranger's code, a code that is not a message, and a code in a message of another kind are nothing", async () => {
  const h = harness();
  const other = `OTHERCODE${"5".repeat(20)}#ST1`;
  h.at(10_000, () => h.say(other, { from: STRANGER }));
  h.at(15_000, () => h.say(other, { kind: 7 }));
  h.at(60_000, () => h.say(goodCode(1)));
  await h.run();
  assert.deepEqual(h.logins[0].submitted, [goodCode(1)], "only the owner's message was given to the sign-in");
  assert.equal(h.posts.length, 2, "no answer to the stranger");
  assert.deepEqual(h.consumed.map((m) => m.content), [goodCode(1)], "and nothing of theirs is marked as the sign-in's"); 
});

test("a code of an older link gets the current link, and is not given to the sign-in", async () => {
  const h = harness();
  h.at(10_000, () => h.say(`${"x".repeat(25)}#ST9`));
  h.at(30_000, () => h.say(goodCode(1)));
  await h.run();
  assert.match(h.posts[1], /^That code is from an older sign-in link\. Use this one, then paste its code here:\n\nhttps:\/\/claude\.ai\/oauth\/authorize\?code=true&state=ST1$/);
  assert.deepEqual(h.logins[0].submitted, [goodCode(1)], "the older link's code never reached the sign-in");
});

test("a wrong code is said not to have worked, and a request for a fresh link makes a new sign-in that a good code then finishes", async () => {
  const h = harness();
  h.at(10_000, () => h.say(`WRONGCODE${"7".repeat(20)}#ST1`));
  h.at(400_000, () => h.say("sign in to Claude"));
  h.at(500_000, () => h.say(goodCode(2)));
  await h.run();
  assert.match(h.posts[1], /^The Claude sign-in did not work: the code may be wrong, incomplete or expired\. Say "sign in to Claude" for a fresh link\.$/);
  assert.match(h.posts[2], /^Here is a fresh sign-in link\..*state=ST2$/s);
  assert.equal(h.logins.length, 2);
  assert.deepEqual(h.logins[0].submitted.length, 1);
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)]);
  assert.equal(h.consumed.length, 3, "the wrong code, the request and the good code are the sign-in's");
});

test("a code that arrives when the link has ended (its sign-in timed out) gets a fresh link", async () => {
  const h = harness();
  // The first sign-in ends by itself with no code, as Claude's does after its time.
  h.at(5_000, () => h.logins[0].end());
  h.at(60_000, () => h.say(goodCode(1)));
  h.at(90_000, () => h.say(goodCode(2)));
  await h.run();
  assert.match(h.posts[1], /^That code is from an older sign-in link\. Use this one, then paste its code here:\n\n.*state=ST2$/s);
  assert.deepEqual(h.logins.map((l) => l.n), [1, 2]);
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)]);
});

test("other words of the owner's are kept for the agent, and answered with the link at most every five minutes", async () => {
  const h = harness();
  h.at(60_000, () => h.say("are you there?"));
  h.at(120_000, () => h.say("hello?"));
  h.at(NUDGE_MS + 60_000, () => h.say("anyone?"));
  h.at(NUDGE_MS + 120_000, () => h.say(goodCode(1)));
  await h.run();
  const nudges = h.posts.filter((p) => /^I am waiting for your Claude sign-in/.test(p));
  assert.equal(nudges.length, 1, "one nudge in the first five minutes' time, none for the messages inside it");
  assert.match(nudges[0], /state=ST1$/);
  assert.deepEqual(h.consumed.map((m) => m.content), [goodCode(1)], "the owner's other words are not the sign-in's: the agent reads them when it starts");
});

test("a sign-in that comes another way ends the wait", async () => {
  const h = harness();
  h.at(30_000, () => (h.signed = true));
  assert.equal(await h.run(), "signed-in");
  assert.deepEqual(h.logins[0].submitted, []);
  assert.equal(h.posts.length, 2);
});

test("a relay that does not answer is tried again, and what was said meanwhile is read", async () => {
  const h = harness({ failSince: 3 });
  h.at(1_000, () => h.say(goodCode(1)));
  await h.run();
  assert.equal(h.logs.filter((l) => l === "the relay did not answer").length, 1, "a relay that is down is said once, not at every round");
  assert.deepEqual(h.logins[0].submitted, [goodCode(1)]);
});

test("a restart in the middle answers nothing twice and reads from where the wait began", async () => {
  const h = harness();
  const first = h.say(`WRONGCODE${"7".repeat(20)}#ST1`);
  const stop = new Error("the helper was stopped");
  let sleeps = 0;
  await assert.rejects(h.run({ sleep: async (ms) => { h.t += ms; if (++sleeps >= 2) throw stop; } }), stop);
  assert.equal(h.store.saved.since, Math.floor(T0 / 1000));
  assert.deepEqual(h.store.saved.handled, [first.id], "the first round handled the code and kept it");
  assert.equal(h.logins[0].submitted.length, 1);
  assert.match(h.posts.at(-1), /did not work/);
  const before = h.posts.length;
  h.at(40_000, () => h.say(goodCode(2)));
  await h.run();
  assert.equal(h.logins[0].submitted.length, 1, "the code that was handled is not given to a sign-in again");
  assert.ok(h.sinceCalls.every((s) => s === Math.floor(T0 / 1000)), "it reads from where the first wait began, not from its own restart");
  assert.equal(h.posts.slice(before).filter((p) => /did not work/.test(p)).length, 0);
});

test("the words of a code and of a request are the ones that count", () => {
  assert.equal(codeIn("here: abcdefghij0123456789xyz#STATE9 thanks"), "abcdefghij0123456789xyz#STATE9");
  assert.equal(codeIn("short#abc"), null);
  assert.equal(codeIn("a sentence of plain words and one https://claude.ai/oauth/authorize?code=true link"), null);
  assert.equal(codeIn("aaaaaaaaaaaaaaaaaaaa11 and bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2"), "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2");
  for (const yes of ["sign in to Claude", "Please log in to claude", "/login", "signin to claude now"]) assert.equal(asksLogin(yes), true, yes);
  for (const no of ["hello", "I signed my claude paper", "log in", "x".repeat(300) + " sign in to claude"]) assert.equal(asksLogin(no), false, no);
  assert.equal(stateOfUrl("https://claude.ai/oauth/authorize?code=true&state=abc_-9"), "abc_-9");
  assert.equal(stateOfUrl("not a url"), "");
});

test("the code messages are marked as delivered in the channel's own state, and the cursor stays where the wait began", () => {
  const file = join(data, "buzz-state", "cursor-test.json");
  const t = 1_800_000_000;
  const start = new State(file, { slack: 120, now: () => t }).load();
  assert.deepEqual(start.cursor, { id: null, created_at: t });
  markDelivered(file, [{ id: "c".repeat(64), created_at: t + 30 }], { State, now: () => t + 60 });
  const after = new State(file, { slack: 120, now: () => t + 3600 }).load();
  assert.equal(after.has("c".repeat(64)), true);
  assert.deepEqual(after.cursor, { id: null, created_at: t }, "what was said before the code is still to be read");
  assert.equal(after.since(24 * 3600), t, "the first catch-up goes back to where the wait began");
});

test("the tools send a kind 9 message to the DM, mentioning the owner, and read the owner's messages of the DM", async () => {
  const seen = { opened: [], published: [], queried: [], closed: 0 };
  class Fake {
    constructor(o) {
      seen.opened.push({ url: o.url, tag: o.authTag, secretLength: o.secret.length });
    }
    async open() {
      return this;
    }
    close() {
      seen.closed++;
    }
    async publish(t) {
      seen.published.push(t);
      return t;
    }
    async query(f) {
      seen.queried.push(f);
      return [signed];
    }
  }
  const tag = ["auth", OWNER, "created_at<1900000000", "ff".repeat(64)];
  const ownerKey = generateSecretKey();
  const owner = getPublicKey(ownerKey);
  const signed = plain(finalizeEvent({ kind: 9, created_at: 1_800_000_100, content: "a message", tags: [["h", DM]] }, ownerKey));
  const tools = buzzTools({ url: "wss://relay.test", secret: new Uint8Array(32).fill(3), authTag: tag, owner, dm: async (who) => (assert.equal(who, owner), DM), Client: Fake });
  assert.equal(await tools.channel(owner), DM);
  await tools.post(DM, "the link");
  assert.deepEqual(await tools.since(DM, 1_800_000_000), [signed]);
  const p = seen.published[0];
  assert.deepEqual([p.kind, p.content, p.tags.slice(0, 2)], [9, "the link", [["h", DM], ["p", owner]]]);
  assert.match(p.tags[2][1], /^\d{1,3}$/);
  assert.deepEqual(seen.queried, [[{ kinds: [9], "#h": [DM], authors: [owner], since: 1_800_000_000, limit: 100 }]]);
  assert.deepEqual([seen.opened[0].url, seen.opened[0].tag], ["wss://relay.test", tag]);
  assert.equal(seen.closed, 2, "each use of the relay closes its connection");
});

test("only a message that is signed by the owner, of kind 9, in the DM is the owner's: a relay's answer is checked, and a tampered event, a stranger's, another kind or another room is refused", async () => {
  const ownerKey = generateSecretKey();
  const owner = getPublicKey(ownerKey);
  const strangerKey = generateSecretKey();
  const sign = (key, over = {}) => plain(finalizeEvent({ kind: 9, created_at: 1_800_000_100, content: "the code", tags: [["h", DM]], ...over }, key));
  const good = sign(ownerKey);
  const elsewhere = "33333333-3333-4333-8333-333333333333";
  const refused = {
    "the owner's key and a signature that is not": { ...good, sig: "0".repeat(128) },
    "a signature of another message": { ...good, sig: sign(ownerKey, { content: "another" }).sig },
    "words changed after they were signed": { ...good, content: "other words" },
    "a stranger's signature under the owner's key": { ...sign(strangerKey), pubkey: owner },
    "a message signed by a stranger": sign(strangerKey),
    "the owner's, of another kind": sign(ownerKey, { kind: 7 }),
    "the owner's, in another room": sign(ownerKey, { tags: [["h", elsewhere]] }),
    "the owner's, with no room": sign(ownerKey, { tags: [] }),
    "the owner's, with tags that are not tags": { ...good, tags: "h" },
    "the owner's, with no words": { ...good, content: undefined },
    "the owner's, with a time that is not a number (the check cannot be made, which is a refusal and not an error)": { ...good, created_at: "1800000100" },
    "nothing": null,
    "text": "x",
    "a number": 7,
    "an empty object": {},
  };
  // the way of the client: `query` answers what the relay sent, whatever it is
  const ask = async (events) => {
    class Fake {
      async open() {
        return this;
      }
      close() {}
      async query() {
        return events;
      }
    }
    return buzzTools({ url: "wss://relay.test", secret: new Uint8Array(32).fill(3), authTag: null, owner, dm: async () => DM, Client: Fake }).since(DM, 1);
  };
  assert.deepEqual(await ask([good]), [good], "a good signed event of the owner's, in the DM, passes");
  for (const [what, event] of Object.entries(refused)) assert.deepEqual(await ask([event]), [], what);
  assert.deepEqual(await ask([...Object.values(refused), good]), [good], "a good one among the refused ones is the only one that is kept");
  assert.equal(ownerMessage(good, { owner, channel: DM }), true);
  assert.equal(ownerMessage(good, { owner: getPublicKey(strangerKey), channel: DM }), false, "the owner is the one asked for");
  assert.equal(ownerMessage(good, { owner, channel: elsewhere }), false, "so is the room");
  // and what the wait is told is only what passed: a tampered code is never given to the sign-in
  const h = harness();
  h.tools.channel = async () => DM;
  h.tools.since = async () => ask([plain({ ...good, content: goodCode(1), sig: "0".repeat(128) })]);
  h.at(30_000, () => (h.signed = true));
  await h.run({ owner });
  assert.deepEqual(h.logins[0].submitted, [], "a code in a message that is not signed is not given to the sign-in");
});

test("makeLogin gives the link when the sign-in prints it and the code to the sign-in's own stdin", async () => {
  let given;
  const login = (out, { stdin }) =>
    new Promise((resolve, reject) => {
      out.kv("CLAUDE_LOGIN_URL", "https://claude.ai/oauth/authorize?state=zz");
      let text = "";
      stdin.on("data", (d) => {
        text += d;
        if (text.includes("\n")) (given = text.trim()), resolve(0);
      });
      stdin.on("end", () => reject(new Error("no code")));
    });
  const a = makeLogin({ login })();
  assert.equal(await a.url, "https://claude.ai/oauth/authorize?state=zz");
  a.submit("the-code#zz");
  await a.done;
  assert.equal(given, "the-code#zz");
  const b = makeLogin({ login })();
  await b.url;
  b.cancel();
  await assert.rejects(b.done, /no code/);
});

test("the DM is opened by buzz-mcp's own tool, run as the agent, and only the channel it names is taken", async () => {
  const fake = fileURLToPath(new URL("./fake-buzz-mcp.mjs", import.meta.url));
  const secret = new Uint8Array(32).fill(7);
  const channel = await openDm({ owner: OWNER, secret, relay: "wss://relay.test", authTag: ["auth", OWNER, "c", "s"], mcp: [process.execPath, fake], env: { PATH: process.env.PATH, HOME: data } });
  assert.equal(channel, "22222222-2222-4222-8222-222222222222");
  const report = JSON.parse(readFileSync(join(data, "fake-mcp-saw.json"), "utf8"));
  assert.deepEqual(report, { to: [OWNER], relay: "wss://relay.test", key: "set", tag: true });
  await assert.rejects(openDm({ owner: "no-dm", secret, relay: "wss://relay.test", mcp: [process.execPath, fake], env: { PATH: process.env.PATH, HOME: data } }), /did not open the DM/);
});

test("signinBuzz makes the channel's cursor, waits, marks the code messages and says it is signed in", async () => {
  mkdirSync(join(data, ".gp"), { recursive: true });
  const agentKey = "07".repeat(32);
  writeFileAtomic(L.key, `${agentKey}\n`);
  writeJson(L.config, { name: "A", relay_url: "wss://relay.test", owner: OWNER });
  const h = harness();
  h.at(10_000, () => h.say(goodCode(1)));
  const so = [];
  const out = { header: () => so.push("GP_INTERFACE=1"), kv: (k, v) => so.push(`GP_${k}=${v}`), log() {} };
  const settings = async () => ({ owner: OWNER, relay: "wss://relay.test", secret: Buffer.from(agentKey, "hex"), agent: "ab".repeat(32), authTag: null });
  const file = stateFileFor(L.buzz, "wss://relay.test", "ab".repeat(32));
  const before = existsSync(file);
  const tools = { ...h.tools, channel: async (who) => (assert.equal(existsSync(file), true, "the channel's cursor is made before the first post"), h.tools.channel(who)) };
  const rc = await signinBuzz(out, { settings, tools, startLogin: h.startLogin, signedIn: () => h.signed, timing: { now: () => h.t, sleep: h.sleep } });
  assert.equal(before, false);
  assert.deepEqual([rc, so], [0, ["GP_INTERFACE=1", "GP_SIGNIN=signed-in"]]);
  const state = new State(file, { slack: 120, now: () => Math.floor(Date.now() / 1000) }).load();
  assert.deepEqual([...state.seen.keys()], ["1".padStart(64, "0")], "the code message is marked as delivered, and no other");
  assert.ok(existsSync(L.signin), "what was handled is kept in the volume");
});

test("a sign-in is seen by the setup token or by Claude Code's own credentials, and by nothing else", () => {
  rmSync(L.token, { force: true });
  rmSync(L.claudeCredentials, { force: true });
  assert.equal(signedInFast(), false);
  writeFileAtomic(L.token, "\n");
  assert.equal(signedInFast(), false, "an empty token file is none");
  writeFileAtomic(L.token, "a-setup-token-of-the-test\n");
  assert.equal(signedInFast(), true);
  rmSync(L.token, { force: true });
  mkdirSync(join(data, ".claude"), { recursive: true });
  writeFileSync(L.claudeCredentials, JSON.stringify({ claudeAiOauth: { accessToken: "" } }));
  assert.equal(signedInFast(), false);
  writeFileSync(L.claudeCredentials, JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }));
  assert.equal(signedInFast(), true);
  assert.equal(POLL_MS, 5000);
});

// The link the way Claude Code prints it when its terminal can show links, read as it was written: the address, a BEL, the address again, the closing escape. (Made-up values.)
const LINK = (state) => `https://claude.example/cai/oauth/authorize?code=true&client_id=00000000-0000-4000-8000-000000000000&response_type=code&redirect_uri=https%3A%2F%2Fplatform.example%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile&code_challenge=CHALLENGE0&code_challenge_method=S256&state=${state}`;
const GARBLED = (state) => `${LINK(state)}\u0007${LINK(state)}\u001b]8;;\u0007`;
/** Everything the new tests wrote that a code could be in: the logs, the posts and the kept state. */
const leaked = (h) => [...h.logs, ...h.posts, JSON.stringify(h.store.saved)].filter((t) => /GOODCODE|WRONGCODE|OTHERCODE/.test(t));

test("a link with a terminal escape in it is not a link: it has no state, and a state with a character that a state cannot have is none", () => {
  const good = LINK("STATE-ok_123");
  assert.equal(linkState(good), "STATE-ok_123");
  assert.equal(stateOfUrl(good), "STATE-ok_123");
  const bad = {
    "the address twice with a BEL between, as a terminal hyperlink reads when it is taken as it was written": GARBLED("STATE-ok_123"),
    "a closing escape on the end": `${good}\u001b]8;;\u0007`,
    "a BEL in another parameter": good.replace("code=true", "code=tr\u0007ue"),
    "an escape in another parameter": good.replace("response_type=code", "response_type=co\u001bde"),
    "a DEL in another parameter": good.replace("S256", "S2\u007f56"),
    "a space on the end": `${good} `,
    "a line end on the end": `${good}\n`,
    "a character that is not ASCII": `${good}é`,
    "no state": good.replace(/&state=.*$/, ""),
    "an empty state": good.replace(/state=.*$/, "state="),
    "two states": `${good}&state=OTHER`,
    "a state with a full stop": LINK("STATE.1"),
    "a state that is too long": LINK("a".repeat(129)),
    "an address longer than any link": `${good}&x=${"a".repeat(5000)}`,
    "http": good.replace("https:", "http:"),
    "another path": good.replace("/oauth/authorize", "/oauth/token"),
    "not a string": null,
    "nothing": "",
  };
  for (const [what, url] of Object.entries(bad)) {
    assert.equal(linkState(url), null, what);
    assert.equal(stateOfUrl(url), "", what);
  }
});

test("the state of a pasted code is what follows its last #, up to a character that a state cannot have, and the sign-in is given the code up to there", () => {
  assert.equal(stateOfCode("abc#STATE_1-x"), "STATE_1-x");
  assert.equal(stateOfCode("abc#STATE_1-x."), "STATE_1-x", "the full stop that ends the owner's sentence is not part of it");
  assert.equal(stateOfCode("abc#STATE_1-x~"), "STATE_1-x");
  assert.equal(stateOfCode("a#b#S1"), "S1");
  assert.equal(stateOfCode("abc#"), "");
  assert.equal(stateOfCode("nohash"), "");
  assert.equal(cleanCode("abc#STATE_1-x."), "abc#STATE_1-x");
  assert.equal(cleanCode("abc.def~"), "abc.def~", "a code with no state is given as it is");
});

test("a code the owner wrote in a sentence is given to the sign-in as the code alone, and one of an older link in a sentence is still refused", async () => {
  const h = harness();
  h.at(10_000, () => h.say(`It says ${"x".repeat(25)}#ST9.`));
  h.at(30_000, () => h.say(`Here it is: ${goodCode(1)}.`));
  await h.run();
  assert.match(h.posts[1], /^That code is from an older sign-in link\./);
  assert.deepEqual(h.logins[0].submitted, [goodCode(1)], "the full stop is not sent, and the older link's code never was");
});

test("a fresh link replaces the one before it: a code of the first is answered with the second and never given to a sign-in, and a code of the second finishes", async () => {
  const h = harness();
  h.at(10_000, () => h.say("sign in to Claude"));
  h.at(20_000, () => h.say(goodCode(1)));
  h.at(40_000, () => h.say(goodCode(2)));
  await h.run();
  assert.equal(h.logins.length, 2);
  assert.equal(h.logins[0].cancelled, true, "the first link's sign-in is ended when it is replaced");
  assert.match(h.posts[1], /^Here is a fresh sign-in link\..*state=ST2$/s);
  assert.match(h.posts[2], /^That code is from an older sign-in link\. Use this one, then paste its code here:\n\n.*state=ST2$/s);
  assert.deepEqual(h.logins[0].submitted, []);
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)]);
  assert.ok(h.logs.includes("a code of another link: its state is 3 characters, the link's is 3"), "a mismatch says the two lengths");
  assert.deepEqual(leaked(h), [], "no code, and no state, in a log, a post or the kept state");
});

test("the sign-in of a link that was replaced ends late, and does not end the link that replaced it", async () => {
  const h = harness();
  h.at(10_000, () => h.say("sign in to Claude"));
  h.at(30_000, () => h.logins[0].end()); // the first sign-in's process is gone only now
  h.at(40_000, () => h.say(goodCode(2)));
  await h.run();
  assert.equal(h.logins.length, 2, "no third sign-in was made");
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)], "the second link took its code");
  assert.equal(h.posts.filter((p) => /older sign-in link/.test(p)).length, 0);
});

test("a restart between the link and the code makes a new link with a new sign-in: the code of the old link is refused, and the new link's code finishes", async () => {
  const h = harness();
  const stop = new Error("the helper was stopped");
  let sleeps = 0;
  await assert.rejects(h.run({ sleep: async (ms) => { h.t += ms; if (++sleeps >= 2) throw stop; } }), stop);
  assert.match(h.posts[0], /state=ST1$/);
  h.say(goodCode(1)); // the owner pastes the code of the link they were given before the restart
  h.at(60_000, () => h.say(goodCode(2)));
  await h.run();
  assert.equal(h.logins.length, 2);
  const after = h.posts.slice(1);
  assert.match(after[0], /^Your agent is ready\..*state=ST2$/s, "the restart sends a new link");
  assert.match(after[1], /^That code is from an older sign-in link\..*state=ST2$/s);
  assert.ok(!after.some((p) => p.includes("state=ST1")), "the old link is never sent again, under a new sign-in or any other");
  assert.deepEqual(h.logins[0].submitted, [], "the old code is given to no sign-in");
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)]);
  assert.deepEqual(leaked(h), []);
});

test("when the sign-in gives no usable link the owner is told once and plainly, a link with an escape in it is never posted, and the wait goes on and sends the first good one", async () => {
  const h = harness();
  h.makeUrl = (n) => (n <= 2 * LINK_TRIES ? GARBLED(`S${n}`) : undefined);
  h.at(60_000, () => h.say(goodCode(2 * LINK_TRIES + 1)));
  await h.run();
  assert.equal(h.logins.length, 2 * LINK_TRIES + 1, "each round asks LINK_TRIES times");
  assert.match(h.posts[0], /^I could not make a Claude sign-in link, so I cannot sign in yet\. Please ask whoever set this agent up for help/);
  assert.equal(h.posts.filter((p) => /could not make a Claude sign-in link/.test(p)).length, 1, "once, not at every round");
  assert.match(h.posts[1], /^Your agent is ready\..*state=ST7$/s);
  assert.ok(h.posts.every((p) => !/[\u0000-\u0008\u000b-\u001f]/.test(p)), "no escape or control byte reaches the owner");
  assert.ok(h.logins.slice(0, 2 * LINK_TRIES).every((l) => l.cancelled), "each sign-in that gave no usable link is ended");
  assert.deepEqual(h.logins.at(-1).submitted, [goodCode(2 * LINK_TRIES + 1)]);
});

test("a sign-in program that ends without a link is asked again at once, and the owner is told when none comes", async () => {
  const h = harness();
  h.linkless = (n) => n <= LINK_TRIES;
  h.at(30_000, () => h.say(goodCode(LINK_TRIES + 1)));
  const began = Date.now();
  await h.run();
  assert.ok(Date.now() - began < 5000, "a sign-in that has ended is not waited for until the time for its link is up");
  assert.match(h.posts[0], /could not make a Claude sign-in link/);
  assert.match(h.posts[1], new RegExp(`state=ST${LINK_TRIES + 1}$`));
  assert.deepEqual(h.logins[LINK_TRIES].submitted, [goodCode(LINK_TRIES + 1)]);
});

test("a link the owner asked for that could not be made is made at the next round, and the owner is told meanwhile", async () => {
  const h = harness();
  h.linkless = (n) => n >= 2 && n <= 1 + LINK_TRIES;
  h.at(10_000, () => h.say("sign in to Claude"));
  h.at(60_000, () => h.say(goodCode(LINK_TRIES + 2)));
  await h.run();
  assert.match(h.posts[1], /could not make a Claude sign-in link/);
  assert.match(h.posts[2], new RegExp(`^Here is a fresh sign-in link\\..*state=ST${LINK_TRIES + 2}$`, "s"));
  assert.deepEqual(h.logins.at(-1).submitted, [goodCode(LINK_TRIES + 2)]);
});

test("a sign-in that gives a link with an escape in it twice and a good one the third time needs no word to the owner", async () => {
  const h = harness();
  h.makeUrl = (n) => (n < LINK_TRIES ? GARBLED(`S${n}`) : undefined);
  h.at(30_000, () => h.say(goodCode(LINK_TRIES)));
  await h.run();
  assert.equal(h.logins.length, LINK_TRIES, "the third try is made in the same round");
  assert.match(h.posts[0], new RegExp(`^Your agent is ready\\..*state=ST${LINK_TRIES}$`, "s"), "the first thing the owner is sent is the link");
  assert.equal(h.posts.filter((p) => /could not make a Claude sign-in link/.test(p)).length, 0);
  assert.deepEqual(h.logins.at(-1).submitted, [goodCode(LINK_TRIES)]);
});

test("the owner is told again when a link cannot be made after a link was made", async () => {
  const h = harness();
  h.linkless = (n) => n <= LINK_TRIES || (n >= LINK_TRIES + 2 && n <= 2 * LINK_TRIES + 1);
  h.at(30_000, () => h.say("sign in to Claude"));
  h.at(90_000, () => h.say(goodCode(2 * LINK_TRIES + 2)));
  await h.run();
  assert.equal(h.posts.filter((p) => /could not make a Claude sign-in link/.test(p)).length, 2, "one word for each time none could be made");
  assert.deepEqual(h.logins.at(-1).submitted, [goodCode(2 * LINK_TRIES + 2)]);
});

test("a code with no # is given to the sign-in of the current link, which says whether it takes it", async () => {
  const h = harness();
  const bare = `NOHASHCODE${"0123456789".repeat(2)}`;
  h.at(10_000, () => h.say(bare));
  h.at(30_000, () => h.say("sign in to Claude"));
  h.at(50_000, () => h.say(goodCode(2)));
  await h.run();
  assert.deepEqual(h.logins[0].submitted, [bare], "the current link's sign-in is given it, as Claude Code's own prompt takes a code that has no state");
  assert.match(h.posts[1], /^The Claude sign-in did not work/);
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)]);
});
