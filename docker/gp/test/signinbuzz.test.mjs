// gp claude signin-buzz (signin.mjs): the owner's Claude sign-in over Buzz. The wait runs on a virtual clock against fakes of the relay's tools and of Claude's sign-in, so that every case is
// a script of what the owner says and when: the link first, a good code, a code of another link, a wrong code, a request for a fresh link, a stranger, and a restart in the middle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-signinbuzz-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { login } = await import("../claude.mjs");
const { wait, SAID_KEPT, SAID_LENGTH, REASON_LENGTH, codeIn, triedCode, QUIET_LINKS, asksLogin, stateOfUrl, linkState, stateOfCode, cleanCode, markDelivered, buzzTools, makeLogin, openDm, ownerMessage, signinBuzz, LINK_TRIES, LINK_LIFE_MS, WOKEN_HOLD_MS, SLEPT_MS, wakeWatch, LOOK_BACK_S, NUDGE_MS, POLL_MS, waitFrom, BEFORE_BOOT_S, WELCOME, wayAsked, LOGOUT_WORDS, CHANGE_WORDS, CHANGED } = await import("../signin.mjs");
const { signedInFast } = await import("../signedin.mjs");
const { writeJson, writeFileAtomic } = await import("../files.mjs");
// Where the checkout is is the image's business (paths.mjs: GP_ROOT, /opt/ghost-protocol), and a test run elsewhere sets GP_ROOT.
const { adapter } = await import("../paths.mjs");
const { State, stateFileFor } = await import(adapter("src/state.mjs"));
const SIGNER = { pubkey: "ab".repeat(32) }; // these tests sign nothing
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
  assert.equal(h.posts[1], WELCOME);
  assert.deepEqual(h.consumed.map((m) => m.content), [goodCode(1)], "the code message is the sign-in's, and the channel must not hand it to the agent");
  assert.deepEqual(h.store.saved.handled.length, 1);
});

// The owner's wish from the first hosted run: the moment the code is accepted, the agent answers in that same DM: the sign-in worked, it is online, hello, and what would they like to start with.
test("an accepted code is followed by exactly one welcome, in the same DM, as the last message: the sign-in worked, the agent is online, hello, and what to start with", async () => {
  assert.match(WELCOME, /^Signed in, and I'm online\. Hello! What would you like to start with\?/);
  const h = harness();
  h.at(20_000, () => h.say(goodCode(1)));
  assert.equal(await h.run(), "signed-in");
  assert.equal(h.posts.filter((p) => p === WELCOME).length, 1);
  assert.equal(h.posts.at(-1), WELCOME);
  // and in the one DM: the harness's post refuses any other channel
});

test("a refused code gets its own words and no welcome: an older link's code, a wrong code, a code of a link that expired", async () => {
  const until = (h, n) => h.run({ sleep: async (ms) => { h.t += ms; for (const p of h.plan.filter((x) => x.when <= h.t && !x.ran)) { p.ran = true; p.fn(); } if (++h.ticks >= n) throw Object.assign(new Error("end"), { end: true }); } }).catch((e) => { if (!e.end) throw e; });
  const older = harness();
  older.at(10_000, () => older.say(`${"x".repeat(25)}#ST9`));
  await until(older, 40);
  assert.ok(older.posts.some((p) => /^That code is from an older sign-in link\./.test(p)));
  const wrong = harness();
  wrong.at(10_000, () => wrong.say(`WRONGCODE${"7".repeat(20)}#ST1`));
  await until(wrong, 40);
  assert.ok(wrong.posts.some((p) => /^The Claude sign-in did not work/.test(p)));
  const expired = harness();
  expired.at(5_000, () => expired.logins[0].end());
  await until(expired, 40);
  assert.ok(expired.posts.some((p) => /^That link expired after 15 minutes\./.test(p)));
  for (const h of [older, wrong, expired]) assert.ok(!h.posts.includes(WELCOME), "no welcome without an accepted code");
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

test("a link whose sign-in ends by itself is replaced at once, in words that say it expired, and the new link's code finishes; a code of the dead link is answered with the new one", async () => {
  const h = harness();
  // The first sign-in ends by itself with no code, as one does at its time limit or when it crashes.
  h.at(5_000, () => h.logins[0].end());
  h.at(60_000, () => h.say(goodCode(1)));
  h.at(90_000, () => h.say(goodCode(2)));
  await h.run();
  assert.match(h.posts[1], /^That link expired after 15 minutes\. Here is a fresh one; paste its code within 15 minutes:\n\nhttps:\/\/claude\.ai\/oauth\/authorize\?code=true&state=ST2$/);
  assert.match(h.posts[2], /^That code is from an older sign-in link\. Use this one, then paste its code here:\n\n.*state=ST2$/s, "the dead link's code gets the new link");
  assert.deepEqual(h.logins.map((l) => l.n), [1, 2]);
  assert.deepEqual(h.logins[0].submitted, []);
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)]);
});

test("the new link goes out before the owner says anything: a link that died is never left for a code to find", async () => {
  const h = harness();
  h.at(5_000, () => h.logins[0].end());
  h.at(600_000, () => h.say(goodCode(2)));
  await h.run();
  assert.equal(h.logins.length, 2);
  assert.match(h.posts[1], /^That link expired after 15 minutes\..*state=ST2$/s);
  assert.equal(h.posts.length, 3, "the expired word and the signed-in word, nothing else");
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)]);
});

test("a code of the current, live link is taken by that link's sign-in, late in its window, with no new link and no refusal", async () => {
  const h = harness();
  h.at(14 * 60_000, () => h.say(goodCode(1)));
  assert.equal(await h.run(), "signed-in");
  assert.equal(h.logins.length, 1, "one sign-in for the whole wait");
  assert.deepEqual(h.logins[0].submitted, [goodCode(1)]);
  assert.equal(h.posts.length, 2);
  assert.ok(!h.posts.some((p) => /older sign-in link|expired/.test(p)));
});

test("the first link's words state the window up front, and the window is the link's life: the sign-in program is ended after LINK_LIFE_MS, 15 minutes", async () => {
  const h = harness();
  h.at(10_000, () => h.say(goodCode(1)));
  await h.run();
  assert.match(h.posts[0], /^Your agent is ready\. First it needs your own Claude account, because it runs on your plan\. If you would rather pay by use, [^\n]* For your plan, open this link, sign in with your Claude account, then paste the code it shows you as a reply here, within 15 minutes:\n\nhttps:/);
  assert.equal(LINK_LIFE_MS, 15 * 60 * 1000);
  const asked = [];
  const login = (_out, opts) => (asked.push(opts.timeoutMs), new Promise(() => {}));
  makeLogin({ login })();
  assert.deepEqual(asked, [LINK_LIFE_MS], "the program is told the same limit the owner is told");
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

test("the address of the code page, or a code that is not whole, is answered at once with the same link, and that link's code finishes", async () => {
  const h = harness();
  const page = "https://platform.claude.com/oauth/code/callback?code=abc&state=ST1";
  h.at(10_000, () => h.say(page));
  h.at(20_000, () => h.say(`Code: NOHASH${"0123456789".repeat(2)}`));
  h.at(30_000, () => h.say(`${page} is this right?`));
  h.at(40_000, () => h.say(goodCode(1)));
  await h.run();
  assert.equal(h.posts.length, 5);
  for (const p of h.posts.slice(1, 4)) assert.match(p, /^I could not find the whole code in that\..*state=ST1$/s);
  assert.deepEqual(h.logins.map((l) => l.submitted), [[goodCode(1)]]);
  assert.deepEqual(h.consumed.map((m) => m.content).filter((c) => /right/.test(c)), [], "words beside the address are the agent's to read");
  assert.equal(h.consumed.length, 3);
});

test("words written after a refused code get a new link at once", async () => {
  const h = harness();
  h.at(10_000, () => h.say(`WRONGCODE${"7".repeat(20)}#ST1`));
  h.at(20_000, () => h.say("what do I do now?"));
  h.at(30_000, () => h.say(goodCode(2)));
  await h.run();
  assert.match(h.posts[2], /^I am waiting for your Claude sign-in.*state=ST2$/s);
});

/** Ends the program of the newest link, as its time limit does, every `ms` until `n` have ended. */
const expire = (h, n, ms = 10_000) => Array.from({ length: n }, (_, i) => h.at((i + 1) * ms, () => h.logins.at(-1).end()));

test("after QUIET_LINKS links that expired with no word, the owner is told once that the agent waits, and any word of theirs brings the next link", async () => {
  for (const [words, reply] of [["good morning", /^I am waiting/], ["sign in to Claude", /^Here is a fresh/], [goodCode(3), /^That code is from an older/]]) {
    const h = harness();
    expire(h, QUIET_LINKS);
    h.at(600_000, () => h.say(words));
    h.at(620_000, () => h.say(goodCode(QUIET_LINKS + 1)));
    await h.run();
    assert.equal(h.posts.length, QUIET_LINKS + 3, words);
    assert.match(h.posts[QUIET_LINKS], /^That link expired too, so I will send no more until I hear from you\./);
    assert.match(h.posts[QUIET_LINKS + 1], reply);
    assert.match(h.posts[QUIET_LINKS + 1], new RegExp(`state=ST${QUIET_LINKS + 1}$`));
  }
});

test("a word of the owner's starts the count of quiet links again, and a restart does not", async () => {
  const h = harness();
  expire(h, 4);
  h.at(25_000, () => h.say("one moment"));
  h.at(100_000, () => h.say(goodCode(5)));
  await h.run();
  assert.ok(!h.posts.some((p) => /send no more/.test(p)), "two, a word, and two more");

  const g = harness();
  g.store.saved = { since: Math.floor(T0 / 1000) - 60, handled: [], linked: true, quiet: QUIET_LINKS };
  g.at(300_000, () => g.say("hello"));
  g.at(320_000, () => g.say(goodCode(1)));
  await g.run();
  assert.equal(g.posts.length, 2, "nothing is sent at the restart");
  assert.match(g.posts[0], /^I am waiting for your Claude sign-in.*state=ST1$/s);
});

test("a wait after a sign-in that ended says so, and says the restart's words when it is restarted", async () => {
  const h = harness();
  h.at(10_000, () => h.say(goodCode(1)));
  await h.run({ again: true });
  assert.match(h.posts[0], /^Your agent's Claude sign-in has ended, so I can't answer until you sign in again\..*state=ST1$/s);
  const g = harness();
  g.store.saved = { since: Math.floor(T0 / 1000), handled: [], linked: true };
  g.at(10_000, () => g.say(goodCode(1)));
  await g.run({ again: true });
  assert.match(g.posts[0], /^I restarted/);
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
  assert.equal(codeIn("aaaaaaaaaaaaaaaaaaaa11 and bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2"), null, "with no # a run is a code only when it is the whole message");
  for (const alone of ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2", " `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2`\n"]) assert.equal(codeIn(alone), "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2");
  for (const words of ["see docs.example.com/setup-of-the-calendar#connect-your-calendar", "mail a.very.long.first.name.and.last.name@example.com please", "ask in #marketing-and-communications", "#marketing-and-communications", "www.example.com/a-long-page-name-here-too#part-two"]) {
    assert.equal(codeIn(words), null, words);
    assert.equal(triedCode(words, "ST1"), null, words);
  }
  const bare = `NOHASH${"0123456789".repeat(2)}`;
  for (const said of [`Code: ${bare}`, `Here is the code: ${bare}.`, `my code is ${bare}`, "7890#ST1"]) assert.deepEqual([codeIn(said), triedCode(said, "ST1")], [null, "code"], said);
  const began = Date.now();
  for (const long of [`code${"-".repeat(1990)}`, `code ${"a.".repeat(990)}`, " ".repeat(1990) + "x", `code${"-".repeat(60_000)}`, "a".repeat(60_000)]) codeIn(long), triedCode(long, "ST1");
  assert.equal(codeIn(`${"words ".repeat(1000)}${goodCode(1)}`), null, "a very long message is words");
  assert.ok(Date.now() - began < 2000, "no message takes long to read");
  assert.equal(triedCode("https://platform.claude.com/oauth/code/callback?code=abc&state=ST1"), "address");
  assert.equal(triedCode("https://claude.ai.example.com/oauth/code/callback?code=abc"), null, "another host's page");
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
      seen.opened.push({ url: o.url, tag: o.authTag, signer: o.signer });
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
  const tools = buzzTools({ url: "wss://relay.test", signer: SIGNER, authTag: tag, owner, dm: async (who) => (assert.equal(who, owner), DM), Client: Fake });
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
    return buzzTools({ url: "wss://relay.test", signer: SIGNER, authTag: null, owner, dm: async () => DM, Client: Fake }).since(DM, 1);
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
  const settings = async () => ({ owner: OWNER, relay: "wss://relay.test", signer: SIGNER, agent: "ab".repeat(32), authTag: null });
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

test("the wait and the channel's cursor start an hour before the box booted, so what the owner wrote before the sign-in reaches the agent", async () => {
  const now = Date.parse("2026-12-09T18:40:00Z");
  assert.equal(waitFrom("2026-12-09T18:19:00.000Z", now), Math.floor(Date.parse("2026-12-09T18:19:00Z") / 1000) - BEFORE_BOOT_S);
  assert.equal(waitFrom(undefined, now), now / 1000, "no boot time: now, as before");
  assert.equal(waitFrom("not a time", now), now / 1000);
  assert.equal(waitFrom("2027-01-01T00:00:00Z", now), now / 1000, "never later than now");

  // A volume an order service booted: the owner's "yo", written while the box was being made, is in the cursor's reach and the wait's.
  const agentKey = "07".repeat(32);
  const agent = "cd".repeat(32);
  writeFileAtomic(L.key, `${agentKey}\n`);
  const booted = Date.now() - 10 * 60_000;
  writeJson(L.hosted, { order_url: "https://orders.example.com", agent_pubkey: agent, booted_at: new Date(booted).toISOString() });
  const file = stateFileFor(L.buzz, "wss://relay.test", agent);
  rmSync(file, { force: true });
  const h = harness();
  h.at(10_000, () => h.say(goodCode(1)));
  const asked = [];
  const tools = { ...h.tools, since: async (channel, seconds) => (asked.push(seconds), h.tools.since(channel, seconds)) };
  const out = { header() {}, kv() {}, log() {} };
  const settings = async () => ({ owner: OWNER, relay: "wss://relay.test", signer: SIGNER, agent, authTag: null });
  rmSync(L.signin, { force: true });
  try {
    await signinBuzz(out, { settings, tools, startLogin: h.startLogin, signedIn: () => h.signed, timing: { now: () => h.t, sleep: h.sleep } });
    const from = Math.floor(booted / 1000) - BEFORE_BOOT_S;
    const state = new State(file, { slack: 120, now: () => Math.floor(Date.now() / 1000) }).load();
    assert.equal(state.cursor.created_at, from, "the channel replays from before the boot");
    assert.ok(asked.length > 0 && asked.every((s) => s === from), "the wait reads the owner's words from the same time");
  } finally {
    rmSync(L.hosted, { force: true });
  }
});

test("on a box that has been signed in before, the wait takes nothing the owner said before it, and looks back only as far as a slow clock needs", async () => {
  rmSync(L.signin, { force: true });
  writeFileAtomic(L.signedIn, "");
  writeJson(L.hosted, { booted_at: new Date(Date.now() - 86_400_000).toISOString() });
  const began = Math.floor(Date.now() / 1000);
  const asked = [];
  const posts = [];
  const submitted = [];
  const old = { id: "c".repeat(64), pubkey: OWNER, kind: 9, content: goodCode(1), created_at: began - 180 };
  await signinBuzz(
    { header() {}, kv() {}, log() {} },
    {
      settings: async () => ({ owner: OWNER, relay: "wss://relay.example.com", signer: SIGNER, agent: SIGNER.pubkey, authTag: null }),
      tools: { channel: async () => DM, post: async (_c, text) => posts.push(text), since: async (_c, from) => (asked.push(from), [old]) },
      startLogin: () => ({ url: Promise.resolve("https://claude.ai/oauth/authorize?code=true&state=ST1"), done: new Promise(() => {}), submit: (code) => submitted.push(code), cancel() {} }),
      signedIn: () => asked.length >= 3 || submitted.length > 0,
      timing: { sleep: async () => {} },
    },
  );
  rmSync(L.signedIn);
  rmSync(L.signin, { force: true });
  assert.deepEqual(submitted, [], "nothing from before the wait can be taken for a code");
  assert.ok(asked.every((t) => t >= began - LOOK_BACK_S), "and it looks no further back than that");
  assert.match(posts[0], /^Your agent's Claude sign-in has ended/);
});

test("a sign-in is seen by the setup token, Claude Code's own credentials or a Console account's, and by nothing else", () => {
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
  // A Console sign-in empties the plan's credentials, and is a key in Claude Code's own file.
  writeFileSync(L.claudeCredentials, "{}");
  writeJson(L.claudeJson, { hasCompletedOnboarding: true, primaryApiKey: "" });
  assert.equal(signedInFast(), false, "an empty key is none");
  writeJson(L.claudeJson, { hasCompletedOnboarding: true, primaryApiKey: "a-made-up-key" });
  assert.equal(signedInFast(), true, "the key claude auth login --console made");
  writeJson(L.claudeJson, { hasCompletedOnboarding: true });
  // With no key: a profile, only with a stored credential.
  const profile = (name, type, credentials) => {
    writeJson(join(L.anthropicConfig, "configs", `${name}.json`), { authentication: { type } });
    if (credentials) writeJson(join(L.anthropicConfig, "credentials", `${name}.json`), credentials);
  };
  profile("default", "user_oauth");
  assert.equal(signedInFast(), false, "a profile with no credential is none");
  profile("default", "user_oauth", { access_token: "a-made-up-token" });
  assert.equal(signedInFast(), true);
  writeFileAtomic(join(L.anthropicConfig, "active_config"), "other\n");
  assert.equal(signedInFast(), false, "the active profile is the one that counts");
  profile("other", "user_oauth", { access_token: "a-made-up-token" });
  assert.equal(signedInFast(), true);
  writeFileAtomic(join(L.anthropicConfig, "active_config"), "../other\n");
  assert.equal(signedInFast(), false, "a name that is a path is none");
  rmSync(L.anthropicConfig, { recursive: true, force: true });
  assert.equal(POLL_MS, 5000);
});

// The link the way Claude Code prints it when its terminal can show links, read as it was written: the address, a BEL, the address again, the closing escape. (Made-up values.)
const LINK = (state) => `https://claude.com/cai/oauth/authorize?code=true&client_id=00000000-0000-4000-8000-000000000000&response_type=code&redirect_uri=https%3A%2F%2Fplatform.example%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile&code_challenge=CHALLENGE0&code_challenge_method=S256&state=${state}`;
const GARBLED = (state) => `${LINK(state)}\u0007${LINK(state)}\u001b]8;;\u0007`;
/** Everything the new tests wrote that a code could be in: the logs, the posts and the kept state. */
const leaked = (h) => [...h.logs, ...h.posts, JSON.stringify(h.store.saved)].filter((t) => /GOODCODE|WRONGCODE|OTHERCODE/.test(t));

test("a link with a terminal escape in it is not a link, and neither is a state with a character that a state cannot have", () => {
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
    "an empty state": good.replace(/state=.*$/, "state="),
    "two states": `${good}&state=OTHER`,
    "a state with a full stop": LINK("STATE.1"),
    "a state that is too long": LINK("a".repeat(129)),
    "an address longer than any link": `${good}&x=${"a".repeat(5000)}`,
    "http": good.replace("https:", "http:"),
    "another path": good.replace("/oauth/authorize", "/oauth/token"),
    "a fragment": `${good}#x`,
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

// What Claude Code 2.1.337 prints: the compact address (its own `Pkt`): the origin, /oauth/authorize, and a query of one word of 44 or 45 characters of base64url (one or two that say which client and scopes, then the
// 43 characters of the PKCE challenge), with no `state` and no `=`; 79 characters on claude.ai. (Made-up values.)
const CHALLENGE = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ".slice(0, 43);
const SHORT = (host = "claude.ai", word = `Ab${CHALLENGE}`) => `https://${host}/oauth/authorize?${word}`;

test("the compact address of 2.1.337 is a link, with the state \"\", on each host of Claude's, and it is 79 characters on claude.ai", () => {
  assert.equal(SHORT().length, 79, "the length that was read on the box");
  for (const host of ["claude.ai", "claude.com", "platform.claude.com", "console.anthropic.com"]) {
    assert.equal(linkState(SHORT(host)), "", host);
    assert.equal(linkState(SHORT(host).replace("/oauth/", "/cai/oauth/")), "", `${host}, on the path of a Claude account`);
  }
  assert.equal(linkState(SHORT("claude.ai", `A${CHALLENGE}`)), "", "one character that names the client and scopes");
  assert.equal(linkState(`${SHORT()}&login_hint=a%40b.example`), "", "with what else the address had after an &");
  assert.equal(linkState(`${SHORT()}&state=STATE-ok_123`), "STATE-ok_123", "with one plain state it is that state");
});

test("an address with no state that is not the compact one is not a link: a long address cut where its state would be, a compact one cut short or too long, and no query at all", () => {
  const long = LINK("STATE-ok_123");
  const noState = long.replace(/&state=.*$/, "");
  assert.equal(linkState(noState), null, "a full long address with its state taken off");
  for (const n of [40, 60, 79, 80, 100, 130, 200]) assert.equal(linkState(long.slice(0, n)), null, `the first ${n} characters of a long address`);
  assert.equal(linkState(long.slice(0, long.indexOf("&state="))), null, "a long address cut at its state");
  assert.equal(linkState(long.slice(0, long.indexOf("&state=") + 7)), null, "a long address cut after `state=`");
  for (const word of ["", "Ab", `Ab${CHALLENGE}`.slice(0, 43), `Ab${CHALLENGE}`.slice(0, 20), `Ab${CHALLENGE}x`.padEnd(46, "x"), `Ab${CHALLENGE}`.replace("a", "+"), `Ab${CHALLENGE}`.replace("a", "="), `Ab${CHALLENGE}`.replace("a", ".")]) {
    assert.equal(linkState(SHORT("claude.ai", word)), null, `a compact address with the word ${JSON.stringify(word)}`);
  }
  assert.equal(linkState("https://claude.ai/oauth/authorize"), null, "no query");
  assert.equal(linkState("https://claude.ai/oauth/authorize?code=true"), null, "a query that is not the compact word");
  assert.equal(linkState(`${SHORT()}x&a=b`), null, "a compact word that runs on into a 46th character");
  assert.equal(linkState(`https://claude.ai/oauth/authorize?code=true&${CHALLENGE}Ab`), null, "the word is the first thing of the query, and nothing else is a compact address");
});

// The "at" of user information, written as an escape so that no line of this file reads as a mail address.
const AT = "\u0040";

test("an address on another host is no link, however much of Claude's name it has: no look-alike, no port, no user information, no backslash, no fragment, with a state and in the compact form", () => {
  // The same table over the address with a state and the compact address, which are the two shapes of a link.
  for (const [shape, path] of [["a state", "/oauth/authorize?code=true&state=ST1"], ["the compact form", `/oauth/authorize?Ab${CHALLENGE}`]]) {
    const good = `https://claude.ai${path}`;
    assert.notEqual(linkState(good), null, `${shape}: the table's own address is a link on a good host`);
    const bad = {
      "a host that ends with a name of Claude's": `https://evilclaude.ai${path}`,
      "a name of Claude's with another after it": `https://claude.ai.evil.example${path}`,
      "a subdomain of one": `https://login.claude.ai${path}`,
      "a name of Claude's as a subdomain of another": `https://claude.com.evil.example${path}`,
      "a trailing dot": `https://claude.ai.${path}`,
      "capitals": `https://CLAUDE.AI${path}`,
      "another host, with the name in the path": `https://evil.example/claude.ai${path}`,
      "another host, with the name in the query": `https://evil.example/oauth/authorize?next=https://claude.ai&state=ST1`,
      "user information that makes the name look like the host": `https://claude.ai${AT}evil.example${path}`,
      "user information on a host of Claude's": `https://evil.example${AT}claude.ai${path}`,
      "a user and a password": `https://a:b${AT}claude.ai${path}`,
      "a password and no user": `https://:b${AT}claude.ai${path}`,
      "a backslash that a browser reads as the end of the host, after the name of one of Claude's": `https://claude.ai\\${AT}evil.example${path}`,
      "the same on claude.com": `https://claude.com\\${AT}evil.example${path}`,
      "the same on the platform's": `https://platform.claude.com\\${AT}evil.example${path}`,
      "a backslash that a browser reads as the end of the host, before it": `https://evil.example\\${AT}claude.ai${path}`,
      "a backslash for the slash after the host": `https://claude.ai\\oauth/authorize${path.slice(path.indexOf("?"))}`,
      "a backslash in the path": `https://claude.ai/oauth\\authorize${path.slice(path.indexOf("?"))}`,
      "a backslash in the query": `${good}\\&x=1`,
      "a port": `https://claude.ai:8443${path}`,
      "the port of https written out": `https://claude.ai:443${path}`,
      "a percent-encoded dot": `https://claude.ai%2eevil.example${path}`,
      "a percent-encoded letter": `https://cla%75de.ai${path}`,
      "a name that has a letter of another alphabet (punycode)": `https://xn--claud-8cd.ai${path}`,
      "an address of numbers": `https://160.79.104.10${path}`,
      "an address of numbers in brackets": `https://[::1]${path}`,
      "a host with no name": `https:///${path.slice(1)}`,
      "http": `http://claude.ai${path}`,
      "a scheme that is not a web's": `wss://claude.ai${path}`,
      "no scheme": `claude.ai${path}`,
      "a fragment on a good address": `${good}#state=ST1`,
      "something after the authorize path": `https://claude.ai/oauth/authorize/extra${path.slice(path.indexOf("?"))}`,
      "something before it that is not a path of Claude's": `https://claude.ai/oauth/authorizeX${path.slice(path.indexOf("?"))}`,
    };
    for (const [what, url] of Object.entries(bad)) {
      assert.equal(linkState(url), null, `${shape}: ${what}`);
    }
    // A name of another alphabet that is written as itself is not ASCII, and is refused by the first check.
    assert.equal(linkState(`https://claude.aiе${path}`), null, `${shape}: a letter of another alphabet`);
    assert.equal(linkState(`${good}&state=ST2&state=ST3`), null, `${shape}: two states, on a host that is allowed`);
  }
});

test("the path of a link ends with the authorize path and nothing else may follow it", () => {
  for (const ok of ["/oauth/authorize", "/cai/oauth/authorize"]) assert.notEqual(linkState(`https://claude.ai${ok}?state=ST1`), null, ok);
  for (const bad of ["/oauth/authorize/extra", "/oauth/authorize/", "/oauth/authorized", "/oauth/authorizeX", "/oauth/token", "/oauth", "/authorize", "/"]) {
    assert.equal(linkState(`https://claude.ai${bad}?state=ST1`), null, bad);
    assert.equal(linkState(`https://claude.ai${bad}?Ab${CHALLENGE}`), null, `${bad}, compact`);
  }
});

test("a link with no state is posted to the owner, and a code goes to its sign-in whatever it ends with: the sign-in refuses a code that is not its own, and the owner is told only that a code did not work", async () => {
  const h = harness();
  h.makeUrl = (n) => `${SHORT("claude.com")}&n=${n}`;
  const other = goodCode(7); // the code of some other sign-in, as it was pasted
  h.at(10_000, () => h.say(other));
  h.at(30_000, () => h.say("sign in to Claude"));
  h.at(60_000, () => h.say(goodCode(2)));
  assert.equal(await h.run(), "signed-in");
  assert.match(h.posts[0], /^Your agent is ready\..*\n\nhttps:\/\/claude\.com\/oauth\/authorize\?Ab[A-Za-z0-9_-]{43}&n=1$/s, "the link with no state is posted");
  assert.deepEqual(h.logins[0].submitted, [other], "a code that ends with another state is given to the current sign-in, which is the only thing that can say it is not its own");
  assert.match(h.posts[1], /^The Claude sign-in did not work: the code may be wrong, incomplete or expired\./);
  assert.equal(h.posts.filter((p) => /older sign-in link/.test(p)).length, 0, "with no state there is no word for an older link: only that a code did not work");
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)], "the fresh link's own code finishes");
  assert.equal(h.logins.length, 2);
  assert.equal(h.signed, true);
  assert.deepEqual(leaked(h), [], "no code in a log, a post or the kept state");
});

test("a link with no state: a code of the first link, pasted when the second is the current one, is refused by the second's sign-in and never ends the wait", async () => {
  const h = harness();
  h.makeUrl = (n) => SHORT() + `&n=${n}`;
  h.at(10_000, () => h.say("sign in to Claude"));
  h.at(20_000, () => h.say(goodCode(1))); // the code of the first link, to the second sign-in
  h.at(400_000, () => h.say("sign in to Claude"));
  h.at(410_000, () => h.say(goodCode(3)));
  assert.equal(await h.run(), "signed-in");
  assert.deepEqual(h.logins.map((l) => l.submitted), [[], [goodCode(1)], [goodCode(3)]]);
  assert.equal(h.posts.filter((p) => /^The Claude sign-in did not work/.test(p)).length, 1, "the one answer to the code of the other sign-in");
  assert.deepEqual(leaked(h), []);
});

test("a link with no state and a restart between the link and the code: the new link is another sign-in's, and the code of the old one is refused by it", async () => {
  const h = harness();
  h.makeUrl = (n) => SHORT() + `&n=${n}`;
  const stop = new Error("the helper was stopped");
  let sleeps = 0;
  await assert.rejects(h.run({ sleep: async (ms) => { h.t += ms; if (++sleeps >= 2) throw stop; } }), stop);
  h.say(goodCode(1)); // the owner pastes the code of the link they were given before the restart
  h.at(200_000, () => h.say("sign in to Claude"));
  h.at(260_000, () => h.say(goodCode(3)));
  await h.run();
  assert.deepEqual(h.logins[0].submitted, [], "the old sign-in is gone, and was given nothing");
  assert.deepEqual(h.logins[1].submitted, [goodCode(1)], "the old code goes to the new sign-in, which is not its own and refuses it");
  assert.equal(h.signed, true);
  assert.deepEqual(h.logins.at(-1).submitted, [goodCode(3)]);
  assert.deepEqual(leaked(h), []);
});

test("only the owner's code counts on a link with no state too: a stranger's is nothing, and is never given to the sign-in", async () => {
  const h = harness();
  h.makeUrl = (n) => SHORT() + `&n=${n}`;
  const other = `OTHERCODE${"5".repeat(20)}`;
  h.at(10_000, () => h.say(other, { from: STRANGER }));
  h.at(20_000, () => h.say(other, { kind: 7 }));
  h.at(60_000, () => h.say(goodCode(1)));
  await h.run();
  assert.deepEqual(h.logins[0].submitted, [goodCode(1)], "only the owner's message of the DM was given to the sign-in");
  assert.equal(h.posts.length, 2, "no answer to the stranger");
});

test("an address that is not usable says in the log whether its host is Claude's, whether its path is the authorize path, how many states it has and whether it is the compact form, and never the address", async () => {
  const h = harness();
  const bads = [`https://claude.ai.evil.example/oauth/authorize?code=true&client_id=SECRETISH1&state=ST1`, `https://claude.ai.evil.example/oauth/authorize?Ab${CHALLENGE}&SECRETISH=2`, `https://claude.ai/oauth/authorize?Ab${CHALLENGE.slice(0, 20)}`];
  h.makeUrl = (n) => (n <= LINK_TRIES ? bads[n - 1] : undefined);
  h.at(60_000, () => h.say(goodCode(LINK_TRIES + 1)));
  await h.run();
  const said = h.logs.filter((l) => /an address that is not usable/.test(l));
  assert.equal(said.length, LINK_TRIES);
  assert.match(said[0], /host not allowed, authorize path yes, 1 state parameters, compact form no\)$/);
  assert.match(said[1], /host not allowed, authorize path yes, 0 state parameters, compact form yes\)$/);
  assert.match(said[2], /host allowed, authorize path yes, 0 state parameters, compact form no\)$/, "a compact address cut short is said not to be the compact form");
  assert.ok(!h.logs.join("\n").match(/evil\.example|SECRETISH|abcdefghij/), "no name and no value of the address in the log");
  assert.ok(!h.posts.join("\n").match(/evil\.example|SECRETISH|abcdefghij/), "and none in a word to the owner");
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

test("a restart between the link and the code sends a new link at once, in words that say the agent restarted: the code of the old link is refused, and the new link's code finishes", async () => {
  const h = harness();
  const stop = new Error("the helper was stopped");
  let sleeps = 0;
  await assert.rejects(h.run({ sleep: async (ms) => { h.t += ms; if (++sleeps >= 2) throw stop; } }), stop);
  assert.match(h.posts[0], /^Your agent is ready\..*state=ST1$/s);
  h.say(goodCode(1)); // the owner pastes the code of the link they were given before the restart
  h.at(60_000, () => h.say(goodCode(2)));
  await h.run();
  assert.equal(h.logins.length, 2);
  const after = h.posts.slice(1);
  assert.match(after[0], /^I restarted, so the sign-in link I sent before no longer works\. Here is a fresh one; paste its code within 15 minutes:\n\n.*state=ST2$/s, "the restart sends a new link, and says why");
  assert.match(after[1], /^That code is from an older sign-in link\..*state=ST2$/s);
  assert.ok(!after.some((p) => p.includes("state=ST1")), "the old link is never sent again, under a new sign-in or any other");
  assert.deepEqual(h.logins[0].submitted, [], "the old code is given to no sign-in");
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)]);
  assert.deepEqual(leaked(h), []);
});

test("a restart between the link and the code, then the code of the link sent after the restart, the last one sent: it is taken, with no refusal", async () => {
  const h = harness();
  const stop = new Error("the helper was stopped");
  let sleeps = 0;
  await assert.rejects(h.run({ sleep: async (ms) => { h.t += ms; if (++sleeps >= 2) throw stop; } }), stop);
  h.at(5 * 60_000, () => h.say(goodCode(2)));
  assert.equal(await h.run(), "signed-in");
  assert.match(h.posts[1], /^I restarted, so the sign-in link I sent before no longer works\..*state=ST2$/s);
  assert.deepEqual(h.logins[1].submitted, [goodCode(2)]);
  assert.ok(!h.posts.some((p) => /older sign-in link/.test(p)), "no refusal");
  assert.equal(h.posts.at(-1), WELCOME);
});

// An agent waits for its sign-in for an hour, so its links have expired and it said so. Then its machine sleeps, and the owner's message wakes it with its memory: the program from before the sleep runs on, and after
// `restartAfter` the agent is started anew (null: it is not). `lost`: the new start finds the disk as it was before the wake. Returns what the agent sent from the wake on, each with its time after it.
async function wokenByAMessage({ restartAfter, lost = false }) {
  const HOUR = 60 * 60_000;
  const NEW_START = new Error("the agent is started anew");
  const h = harness();
  const sent = [];
  let wokeAt = null;
  let disk = null;
  let endsAt = Infinity;
  const { sleep, startLogin } = h;
  const post = h.tools.post;
  h.tools.post = async (channel, text) => {
    if (wokeAt !== null) sent.push({ after: h.t - wokeAt, text });
    return post(channel, text);
  };
  h.startLogin = (way) => {
    const made = startLogin(way);
    h.logins.at(-1).until = h.t + LINK_LIFE_MS;
    return made;
  };
  h.sleep = async (ms) => {
    h.ticks = 0;
    if (wokeAt === null && h.t - T0 >= HOUR) {
      disk = structuredClone(h.store.saved);
      h.t += 8 * 60_000;
      wokeAt = h.t;
      if (restartAfter !== null) endsAt = h.t + restartAfter;
      h.say("Good morning, are you there?");
    } else await sleep(ms);
    for (const l of h.logins) if (h.t >= l.until) l.end();
    if (h.t >= endsAt) {
      endsAt = Infinity;
      throw NEW_START;
    }
    if (wokeAt !== null && h.t - wokeAt > 10 * 60_000) h.signed = true;
  };
  await h.run({ wokeAt: () => wokeAt }).catch((err) => {
    assert.equal(err, NEW_START);
    if (lost) h.store.saved = disk;
    return h.run(); // a program that has seen no sleep
  });
  return sent.filter((p) => p.text !== WELCOME);
}

for (const lost of [false, true]) {
  test(`a message that wakes the machine brings one link, though the program from before the sleep runs on for 45 seconds before the agent is started anew${lost ? ", on a disk from before the wake" : ""}, and its words say that the one before no longer works`, async () => {
    const sent = await wokenByAMessage({ restartAfter: 45_000, lost });
    assert.equal(sent.length, 1, `the owner wrote once, and got: ${sent.map((p) => `${p.after / 1000} s: ${p.text.slice(0, 60)}`).join(" | ")}`);
    assert.match(sent[0].text, /the sign-in link I sent before no longer works.*https:/is);
  });
}

test("a machine that woke and whose agent is not started anew sends its one link when the hold is over", async () => {
  const sent = await wokenByAMessage({ restartAfter: null });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /^I am waiting for your Claude sign-in before I can answer\. The sign-in link I sent before no longer works\..*https:/s);
  assert.ok(sent[0].after >= WOKEN_HOLD_MS && sent[0].after <= WOKEN_HOLD_MS + 3 * POLL_MS, `${sent[0].after} ms`);
});

test("a link that was being made when the machine slept is not sent at the wake, and one goes out after the hold", async () => {
  const h = harness();
  let wokeAt = null;
  const startLogin = h.startLogin;
  h.startLogin = (way) => {
    const made = startLogin(way);
    if (h.logins.length > 1) return made;
    return { ...made, url: made.url.then((url) => ((h.t += 8 * 60_000), (wokeAt = h.t), url)) }; // asleep between the question and the answer
  };
  const sentAt = [];
  const post = h.tools.post;
  h.tools.post = async (channel, text) => (sentAt.push(h.t), post(channel, text));
  h.at(8 * 60_000 + 3 * 60_000, () => h.say(goodCode(2)));
  await h.run({ wokeAt: () => wokeAt });
  assert.ok(h.logins[0].cancelled);
  assert.deepEqual(h.posts.map((p) => /state=(ST\d+)$/.exec(p)?.[1] ?? p), ["ST2", WELCOME]);
  assert.ok(sentAt[0] - wokeAt >= WOKEN_HOLD_MS);
});

test("a sleep of the machine is seen as a clock that jumped, and a slow look at it is not", () => {
  let t = T0;
  const watch = wakeWatch({ now: () => t });
  t += SLEPT_MS - 1;
  assert.equal(watch.wokeAt(), null);
  t += 8 * 60_000;
  assert.equal(watch.wokeAt(), t);
  t += 1000;
  assert.equal(watch.wokeAt(), t - 1000, "the time of the wake, not of the look");
  watch.stop();
});

test("a wait that starts before any link was sent says the first words, not the restart's", async () => {
  const h = harness();
  h.store.saved = { since: Math.floor(T0 / 1000) - 10, handled: [] };
  h.at(10_000, () => h.say(goodCode(1)));
  await h.run();
  assert.match(h.posts[0], /^Your agent is ready\./);
  assert.equal(h.store.saved.linked, true, "and it is kept that a link went out");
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

// The stand-in for Claude Code of signin.test, copied where it can be run.
const linkFake = join(data, "fake-claude-link");
writeFileSync(linkFake, readFileSync(new URL("./fake-claude-link.mjs", import.meta.url)));
chmodSync(linkFake, 0o755);
const withFake = (env, fn) => {
  const keys = Object.keys(env);
  Object.assign(process.env, env);
  return fn().finally(() => keys.forEach((k) => delete process.env[k]));
};

test("when the real sign-in program ends without a link, the log says what it said and how it ended, once, and the owner is told", async () => {
  const h = harness();
  const startLogin = makeLogin({ login: (out, o) => login(out, { ...o, claude: linkFake, active: () => true }) });
  const addr = "https://claude.com/cai/oauth/authorize?code=true&state=ST1";
  const stop = new Error("the test has seen what it needs");
  let rounds = 0;
  const sleep = async (ms) => {
    h.t += ms;
    // the first two rounds fail; from the third, the program is well and gives a link, and the test ends when it is posted
    if (++rounds === 2) delete process.env.FAKE_EXIT;
    if (h.posts.some((p) => /^Your agent is ready/.test(p))) throw stop;
    if (rounds > 6) throw new Error("no link came");
  };
  await withFake({ FAKE_EXIT: "3", FAKE_SAY: "error: cannot write /data/.claude.json (see https://docs.example/help)", FAKE_ADDRESS: addr, FAKE_STYLE: "plain", FAKE_LIFE_MS: "3000" }, () => assert.rejects(h.run({ startLogin, sleep }), stop));
  assert.match(h.posts[0], /^I could not make a Claude sign-in link/);
  assert.match(h.posts[0], /\n\nFor whoever helps: .*the sign-in program said: error: cannot write \/data\/\.claude\.json \(see <address>; the sign-in program said: claude ended with code 3$/s, "the owner is given the reason, with no address in it");
  assert.ok(!/https?:\/\//.test(h.posts[0]));
  assert.ok(h.logs.includes("the sign-in program said: error: cannot write /data/.claude.json (see <address>"), "what it said, with the address taken out (and what follows it on the line, as an address runs to the next space)");
  assert.ok(h.logs.includes("the sign-in program said: claude ended with code 3"), "and how it ended");
  assert.equal(h.logs.filter((l) => /cannot write/.test(l)).length, LINK_TRIES, "one line for each try of the first round, and none for the later rounds");
  assert.equal(h.posts.filter((p) => /could not make a Claude sign-in link/.test(p)).length, 1);
  assert.match(h.posts[1], /^Your agent is ready\..*state=ST1$/s, "the next round, with the program well, sends the link");
  assert.deepEqual(leaked(h), []);
});

/** The wait, over the real sign-in code and the stand-in for Claude Code of fake-claude-link.mjs, whose sign-ins each accept their own code only. A sleep takes a little real time, so that a process answers within a wait. */
function realHarness() {
  const h = harness();
  const startLogin = makeLogin({ login: (out, o) => login(out, { ...o, claude: linkFake, active: () => true }) });
  const sleep = async (ms) => {
    await new Promise((r) => setTimeout(r, 40));
    return h.sleep(ms);
  };
  h.runReal = () => h.run({ startLogin, sleep });
  /** The code of the sign-in whose link was posted `n`th (0 is the first): it ends with that sign-in's process id, which the link carries. */
  h.codeOf = (n, tail = "") => {
    const links = h.posts.filter((p) => /https:\/\//.test(p));
    return `GOODCODE${"0123456789".repeat(2)}-${/nonce=(\d+)/.exec(links[n])[1]}${tail}`;
  };
  return h;
}

test("Claude Code 2.1.337's layout, the compact address with no state, in every wrapping and size of piece: the link is posted, and the owner's code for it, with no # or with one, finishes the sign-in", async () => {
  for (const style of ["plain", "bel", "st", "colour"]) {
    for (const piece of ["0", "1", "5"]) {
      for (const [what, tail] of [["no #", ""], ["a # the page adds", "#SOMETHING_1-x"]]) {
        const h = realHarness();
        h.at(10_000, () => h.say(h.codeOf(0, tail)));
        // A version that has no switch for the full address (or ignores it) prints the compact one.
        const env = { FAKE_COMPACT: "ignores", FAKE_COMPACT_ADDRESS: SHORT(), FAKE_ADDRESS: LINK("STATE-ok_123"), FAKE_NONCE: "1", FAKE_LAYOUT: "nextline", FAKE_STYLE: style, FAKE_PIECE: piece, FAKE_LIFE_MS: "20000" };
        assert.equal(await withFake(env, () => h.runReal()), "signed-in", `${style}, pieces of ${piece}, ${what}`);
        assert.match(h.posts[0], /^Your agent is ready\..*\n\nhttps:\/\/claude\.ai\/oauth\/authorize\?Ab[A-Za-z0-9_-]{43}&nonce=\d+$/s, `${style}, pieces of ${piece}, ${what}: the compact address alone is posted`);
        assert.ok(!/[\u0000-\u0008\u000b-\u001f]/.test(h.posts[0]), "no escape in the post");
        assert.deepEqual(leaked(h), [], `${style}, ${piece}, ${what}`);
      }
    }
  }
});

test("Claude Code 2.1.337 asked for the full address (it honors CLAUDE_CODE_FULL_SIGN_IN_LINK): the link posted is the full one with its state, a code of the link finishes the sign-in, and a code of another link is still refused without being given on", async () => {
  const h = realHarness();
  h.at(10_000, () => h.say(`${"x".repeat(25)}#STATE-of-another-link`));
  h.at(30_000, () => h.say(h.codeOf(0, "#STATE-ok_123")));
  const env = { FAKE_COMPACT: "honors", FAKE_COMPACT_ADDRESS: SHORT(), FAKE_ADDRESS: LINK("STATE-ok_123"), FAKE_NONCE: "1", FAKE_LAYOUT: "nextline", FAKE_STYLE: "bel", FAKE_LIFE_MS: "20000" };
  assert.equal(await withFake(env, () => h.runReal()), "signed-in");
  assert.match(h.posts[0], /state=STATE-ok_123&nonce=\d+$/, "the full address, with its state, is what was posted");
  assert.match(h.posts[1], /^That code is from an older sign-in link\./, "with a state, the old word still holds");
  assert.equal(h.posts.filter((p) => /did not work/.test(p)).length, 0, "and the code of the other link never reached the sign-in");
  assert.deepEqual(leaked(h), []);
});

test("a link with no state, over the real sign-in code: a code of another sign-in is refused by Claude's own check and answered with the one word for a code that did not work, and the owner's own code then finishes", async () => {
  const h = realHarness();
  // The first link is replaced by the owner's asking for another, and its code is pasted when the second is the current one; then the owner asks again and pastes the code of the third.
  h.at(10_000, () => h.say("sign in to Claude"));
  h.at(60_000, () => h.say(h.codeOf(0)));
  h.at(200_000, () => h.say("sign in to Claude"));
  h.at(260_000, () => h.say(h.codeOf(2)));
  const env = { FAKE_COMPACT: "ignores", FAKE_COMPACT_ADDRESS: SHORT(), FAKE_NONCE: "1", FAKE_LAYOUT: "nextline", FAKE_STYLE: "bel", FAKE_LIFE_MS: "20000" };
  assert.equal(await withFake(env, () => h.runReal()), "signed-in");
  assert.equal(h.posts.filter((p) => /^The Claude sign-in did not work/.test(p)).length, 1, "the one answer to the code of the first sign-in, which the second refused");
  assert.equal(h.posts.filter((p) => /older sign-in link/.test(p)).length, 0, "no state, so no word about an older link");
  assert.equal(h.posts.filter((p) => /^(Your agent is ready|Here is a fresh sign-in link)/.test(p)).length, 3, "three links, each of its own sign-in");
  assert.deepEqual(leaked(h), [], "no code in a log, a post or the kept state");
  assert.ok(!h.logs.some((l) => /nonce=|GOODCODE/.test(l)), "and no address or code in the log");
});

test("an address that is not usable is logged as a shape, with no value of it", async () => {
  const h = harness();
  h.makeUrl = (n) => (n <= LINK_TRIES ? GARBLED(`SECRETSTATE${n}`) : undefined);
  h.at(30_000, () => h.say(goodCode(LINK_TRIES + 1)));
  await h.run();
  const shape = h.logs.filter((l) => /an address that is not usable/.test(l));
  assert.equal(shape.length, LINK_TRIES);
  assert.match(shape[0], /^an address that is not usable \(\d+ characters, 2 addresses, control bytes yes, characters that are not ASCII no, host allowed, authorize path yes, 2 state parameters, compact form no\)$/);
  assert.ok(h.logs.every((l) => !/SECRETSTATE|CHALLENGE0|client_id/.test(l)), "no value of the address is in the log");
});

test("the program's own lines are kept to the last few, cut short, with addresses out, and none that comes after a code went in", () => {
  let lines;
  const started = makeLogin({
    login: (out, { stdin }) =>
      new Promise(() => {
        lines = (...l) => l.forEach((x) => out.log(x));
        stdin.on("data", () => {});
      }),
  })();
  lines(...Array.from({ length: SAID_KEPT + 8 }, (_, i) => `claude: line ${i}`), `claude: failed to reach https://example.test/path?token=abc and gave up ${"x".repeat(400)}`);
  const said = started.said();
  assert.equal(said.length, SAID_KEPT);
  assert.equal(said.at(-1).startsWith("failed to reach <address> and gave up"), true);
  assert.ok(said.every((l) => l.length <= SAID_LENGTH && !l.startsWith("claude: ")));
  assert.equal(said[0], `line ${8 + 1}`, "the oldest lines are the ones that go");
  started.submit("A-CODE-THE-OWNER-PASTED#STATE");
  lines("claude: the code A-CODE-THE-OWNER-PASTED#STATE was refused");
  assert.ok(started.said().every((l) => !/PASTED/.test(l)), "a line written after the code went in is not kept");
  started.cancel();
});

test("the reason in the word to the owner is cut to REASON_LENGTH, and what is long is the program's own lines", async () => {
  const h = harness();
  const long = Array.from({ length: 12 }, (_, i) => `line ${i} ${"y".repeat(150)}`);
  const normal = h.startLogin;
  h.startLogin = () => ({ ...normal(), said: () => long });
  h.makeUrl = (n) => (n <= LINK_TRIES ? "not an address" : undefined);
  h.at(30_000, () => h.say(goodCode(LINK_TRIES + 1)));
  await h.run();
  const reason = h.posts[0].split("\n\nFor whoever helps: ")[1];
  assert.ok(reason.length > 300 && reason.length <= REASON_LENGTH, `the reason is ${reason.length} characters`);
  assert.ok(reason.startsWith("an address that is not usable"), "it starts with the shape of what was given");
});

test("the limits are the numbers the change names: 12 lines of the program kept, 200 characters of a line, 400 characters of a reason", async () => {
  assert.deepEqual([SAID_KEPT, SAID_LENGTH, REASON_LENGTH], [12, 200, 400]);
  let write;
  const started = makeLogin({
    login: (out, { stdin }) =>
      new Promise(() => {
        write = (x) => out.log(x);
        stdin.on("data", () => {});
      }),
  })();
  for (let i = 1; i <= 13; i++) write(`claude: l${i}`);
  assert.deepEqual(started.said(), Array.from({ length: 12 }, (_, i) => `l${i + 2}`), "a thirteenth line pushes the first out, and no more");
  write(`claude: ${"z".repeat(201)}`);
  assert.equal(started.said().at(-1).length, 200, "a line of 201 characters is cut to 200");
  write(`claude: ${"w".repeat(200)}`);
  assert.equal(started.said().at(-1).length, 200, "and one of 200 is whole");
  started.cancel();
  // A reason of more than 400 characters is cut to 400 in the word to the owner, and one of 400 is not cut.
  const h = harness();
  const normal = h.startLogin;
  h.startLogin = () => ({ ...normal(), said: () => Array.from({ length: 12 }, (_, i) => `line ${i} ${"y".repeat(150)}`) });
  h.makeUrl = (n) => (n <= LINK_TRIES ? "not an address" : undefined);
  h.at(30_000, () => h.say(goodCode(LINK_TRIES + 1)));
  await h.run();
  assert.equal(h.posts[0].split("\n\nFor whoever helps: ")[1].length, 400, "a reason of more than 400 characters is cut to 400");
});

// --- a wait after a sign-in that ended, and an owner whose clock is behind ---
const MIN = 60_000;
/** The owner says it now, from a computer whose clock is `behind` ms behind. */
const sayBehind = (h, content, behind) => {
  const m = h.say(content);
  m.created_at -= behind / 1000;
  return m;
};

test("a sign-in that ended: an owner whose clock is five minutes behind asks for a link and pastes its code, and both are taken", async () => {
  const h = harness();
  h.at(20_000, () => sayBehind(h, "sign in to Claude", 5 * MIN));
  h.at(60_000, () => sayBehind(h, goodCode(2), 5 * MIN));
  assert.equal(await h.run({ again: true }), "signed-in");
  assert.match(h.posts[0], /sign-in has ended/);
  assert.match(h.posts[1], /^Here is a fresh sign-in link/);
  assert.deepEqual(h.logins.map((l) => l.submitted), [[], [goodCode(2)]]);
  assert.equal(h.posts.at(-1), WELCOME);
  assert.equal(h.consumed.length, 2, "both are the sign-in's, and not given to the agent");
});

test("a sign-in that ended: what the owner said in the minutes before is not taken again, an old code and an old request included, nor after a restart of the wait", async () => {
  const h = harness();
  for (const text of [goodCode(1), "sign in to Claude", "and what about the report?"]) sayBehind(h, text, 3 * MIN);
  const sent = (n) => assert.equal(h.posts.length, n, h.posts.join("\n--\n"));
  h.at(60_000, () => {
    sent(1);
    assert.deepEqual(h.logins[0].submitted, []);
    throw new Error("killed");
  });
  await assert.rejects(h.run({ again: true }), /killed/);
  // It starts again, with what it kept: the same messages are on the relay still, and one that came meanwhile, dated behind, is new.
  h.plan.length = 0;
  sayBehind(h, "sign in to Claude", 5 * MIN);
  h.at(120_000, () => {
    sent(3);
    assert.match(h.posts[1], /^I restarted/);
    assert.match(h.posts[2], /^Here is a fresh sign-in link/);
    h.signed = true;
  });
  assert.equal(await h.run({ again: true }), "signed-in");
  assert.deepEqual(h.logins.flatMap((l) => l.submitted), []);
  assert.equal(h.consumed.length, 1);
});

test("a sign-in that ended: a relay that is silent at the first look does not make old words new", async () => {
  const h = harness({ failSince: 2 });
  sayBehind(h, goodCode(1), 3 * MIN);
  h.at(60_000, () => (h.signed = true));
  assert.equal(await h.run({ again: true }), "signed-in");
  assert.deepEqual(h.logins.map((l) => l.submitted), [[]]);
  assert.match(h.posts[0], /sign-in has ended/);
  assert.equal(h.posts.length, 2);
});

test("a first wait looks no further back than it is told to", async () => {
  const from = T0 / 1000 - 60;
  for (const [again, since] of [[false, from], [true, from - LOOK_BACK_S]]) {
    const h = harness();
    h.at(10_000, () => (h.signed = true));
    await h.run({ from, again });
    assert.deepEqual([...new Set(h.sinceCalls)], [since]);
  }
});

test("the account a message asks for: only that word, or a request to sign in that names it", () => {
  for (const t of ["console", "Console.", "use my Claude Console account", "my own console account", "/login console", "sign in to Claude with my Console account"]) assert.equal(wayAsked(t), "console", t);
  for (const t of ["plan", "use my plan", "my Claude plan!", "sign in to Claude with my plan"]) assert.equal(wayAsked(t), "plan", t);
  for (const t of ["", "/login", "sign in to Claude", "what is the plan for today?", "open the browser console and look", "sign in to Claude: console or plan?", `console ${"x ".repeat(120)}`]) assert.equal(wayAsked(t), null, t);
});

test("the owner is told what a Console account means before they choose it, chooses it with a word, and gets that account's link, whose words say it again", async () => {
  const h = harness();
  const ways = [];
  const { startLogin } = h;
  h.at(10_000, () => h.say("console"));
  h.at(20_000, () => h.say("/login"));
  h.at(30_000, () => h.say("plan"));
  h.at(40_000, () => h.say("Console"));
  h.at(50_000, () => h.say(goodCode(5)));
  assert.equal(await h.run({ startLogin: (way) => (ways.push(way), startLogin()) }), "signed-in");
  assert.deepEqual(ways, ["plan", "console", "console", "plan", "console"], "the plan first; a fresh link is for the account chosen last");
  for (const i of [0, 1, 2, 4]) assert.match(h.posts[i], /it costs by use, billed to you by Claude, and Claude's own connectors \(mail, calendar, files\) don't load with it/, `link ${i + 1}`);
  assert.match(h.posts[0], /say "console"/);
  assert.match(h.posts[1], /^Here is a fresh sign-in link\. This is the link for your own Claude Console account: .* For your Claude plan, say "plan"\. .*sign in with your own Claude Console account.*state=ST2$/s);
  assert.ok(!/Console/.test(h.posts[3]), "a fresh link for the plan is as before");
  assert.deepEqual(h.consumed.map((m) => m.content), ["console", "/login", "plan", "Console", goodCode(5)], "none of it is the agent's to answer");
});

test("the account chosen holds over a restart, and a code that did not work says what else a Console account may lack", async () => {
  const h = harness();
  h.store.saved = { since: T0 / 1000, handled: [], linked: true, way: "console" };
  const ways = [];
  const { startLogin } = h;
  h.at(10_000, () => h.say(`WRONGCODE${"7".repeat(20)}#ST1`));
  h.at(200_000, () => (h.signed = true));
  await h.run({ startLogin: (way) => (ways.push(way), startLogin()) });
  assert.deepEqual(ways, ["console"]);
  assert.match(h.posts[0], /^I restarted, .*it costs by use/s);
  assert.match(h.posts[1], /^The Claude sign-in did not work: .*or "plan" to use your Claude plan/s);
});

test("a wait after a sign-out offers both accounts again, and the sign-out itself is not given to the agent", async () => {
  const h = harness();
  h.say("a word from before");
  h.say("/logout");
  h.at(10_000, () => h.say(goodCode(1)));
  assert.equal(await h.run({ again: true }), "signed-in");
  assert.match(h.posts[0], /^Your agent's Claude sign-in has ended, .*say "console".*state=ST1$/s);
  assert.deepEqual(h.posts.slice(1), [WELCOME]);
  assert.deepEqual(h.consumed.map((m) => m.content), ["/logout", goodCode(1)]);
  for (const t of ["/logout", " !LOGOUT\n"]) assert.ok(LOGOUT_WORDS.test(t), t);
  for (const t of ["logout", "please /logout", "/logout now"]) assert.ok(!LOGOUT_WORDS.test(t), t);
  for (const t of ["/login console", "!login plan", " /LOGIN Console \n"]) assert.ok(CHANGE_WORDS.test(t), t);
  for (const t of ["/login", "/login both", "please /login console", "login console"]) assert.ok(!CHANGE_WORDS.test(t), t);
});

test("a sign-in that Claude let in and then did not answer says why, in words the owner can act on", async () => {
  for (const [code, says] of [["claude-key-refused", /your role in that Console account may not make an API key.*Ask an admin/], ["claude-no-credit", /no credit/], ["claude-login-unchecked", /could not reach Claude/], ["claude-login-refused", /did not answer with that account/]]) {
    const h = harness();
    const { startLogin } = h;
    h.at(5_000, () => h.say("console"));
    h.at(15_000, () => h.say(goodCode(2)));
    h.at(60_000, () => (h.signed = true));
    await h.run({ startLogin: () => { const a = startLogin(); let no; return { ...a, done: new Promise((_, r) => (no = r)), submit: () => no(Object.assign(new Error("no"), { code })) }; } });
    assert.match(h.posts[2], says, code);
    assert.match(h.posts[2], /"sign in to Claude" for a fresh link, or "plan" to use your Claude plan\.$/, code);
  }
});

// --- a change of the account of an agent that is signed in ---
const KEPT = /I keep the Claude sign-in I had, and I am back at work with it\./;
const changing = (h, way = "console", extra = {}) => h.run({ again: true, signedIn: () => false, change: { way, until: T0 + LINK_LIFE_MS }, ...extra });

test("a change: the link for the account asked for, at once, with what it means and that the old sign-in stays; a good code ends it", async () => {
  const h = harness();
  const ways = [];
  const { startLogin } = h;
  h.say("/login console");
  h.at(10_000, () => h.say("and the report?"));
  h.at(20_000, () => h.say(goodCode(1)));
  assert.equal(await changing(h, "console", { startLogin: (way) => (ways.push(way), startLogin()) }), "signed-in");
  assert.deepEqual(ways, ["console"]);
  assert.match(h.posts[0], /^You asked to change.*it costs by use.*connectors.*I keep the sign-in I have until the new one works.*"cancel".*state=ST1$/s);
  assert.deepEqual(h.posts.slice(1), [CHANGED("console")]);
  assert.deepEqual(h.consumed.map((m) => m.content), ["/login console", goodCode(1)], "what else the owner wrote is the agent's to read");
});

test("a change whose owner may make no API key: told so in plain words, once, and the agent goes back to work with the sign-in it had", async () => {
  const h = harness();
  const { startLogin } = h;
  h.at(20_000, () => h.say(goodCode(1)));
  const end = await changing(h, "console", { startLogin: () => { const a = startLogin(); let no; return { ...a, done: new Promise((_, r) => (no = r)), submit: () => no(Object.assign(new Error("no"), { code: "claude-key-refused" })) }; } });
  assert.equal(end, "kept");
  assert.equal(h.posts.length, 2);
  assert.match(h.posts[1], /your role in that Console account may not make an API key/);
  assert.match(h.posts[1], KEPT);
  assert.match(h.posts[1], /write \/login console here/);
});

test("a change that comes to nothing never holds the agent: a wrong code, no code in time, a cancel, a relay that is down", async () => {
  const wrong = harness();
  wrong.at(10_000, () => wrong.say(`WRONGCODE${"7".repeat(20)}#ST1`));
  assert.equal(await changing(wrong, "plan"), "kept");
  assert.match(wrong.posts.at(-1), /^The new Claude sign-in did not work: the code may be wrong/);
  const late = harness();
  assert.equal(await changing(late), "kept");
  assert.match(late.posts.at(-1), /^No code came/);
  assert.ok(late.t - T0 <= LINK_LIFE_MS + POLL_MS);
  const dead = harness();
  dead.at(30_000, () => dead.logins[0].end());
  assert.equal(await changing(dead), "kept");
  assert.equal(dead.logins.length, 1, "one link, and no other after it");
  const cancel = harness();
  cancel.at(10_000, () => cancel.say("Cancel."));
  assert.equal(await changing(cancel), "kept");
  assert.match(cancel.posts.at(-1), /^All right, nothing is changed/);
  for (const h of [wrong, late, dead, cancel]) {
    assert.match(h.posts.at(-1), KEPT);
    assert.ok(h.logins[0].cancelled, "its sign-in program is given up");
  }
  const down = harness();
  down.tools.channel = async () => { throw new Error("the relay did not answer"); };
  assert.equal(await changing(down), "kept");
  assert.ok(down.t - T0 <= LINK_LIFE_MS + POLL_MS);
});

test("the last word of a change is sent again when the relay does not take it", async () => {
  const h = harness();
  const { post } = h.tools;
  let lost = 2;
  h.tools.post = async (c, text) => { if (KEPT.test(text) && lost-- > 0) throw new Error("the relay did not answer"); return post(c, text); };
  h.at(10_000, () => h.say("cancel"));
  await changing(h);
  assert.equal(h.posts.filter((p) => KEPT.test(p)).length, 1);
});

test("gp claude signin-buzz takes the owner's change from its note, does not end because there is a sign-in, and takes the note away", async () => {
  writeFileAtomic(L.token, "a-token");
  writeJson(L.signinChange, { way: "console", at: new Date().toISOString() });
  const ways = [];
  const kv = {};
  const said = [];
  await signinBuzz(
    { header() {}, kv: (k, v) => (kv[k] = v), log() {} },
    {
      settings: async () => ({ owner: OWNER, relay: "wss://relay.example.com", signer: SIGNER, agent: SIGNER.pubkey, authTag: null }),
      tools: { channel: async () => DM, post: async (_c, text) => said.push(text), since: async () => (said.length ? [{ id: "d".repeat(64), pubkey: OWNER, kind: 9, content: "cancel", created_at: Math.floor(Date.now() / 1000) }] : []) },
      startLogin: (way) => (ways.push(way), { url: Promise.resolve("https://claude.ai/oauth/authorize?code=true&state=ST1"), done: new Promise(() => {}), submit() {}, cancel() {} }),
      timing: { sleep: async () => {} },
    },
  );
  assert.deepEqual(ways, ["console"]);
  assert.equal(kv.SIGNIN, "kept");
  assert.equal(existsSync(L.signinChange), false);
  rmSync(L.token);
  rmSync(L.signin, { force: true });
});

test("a link that was given up says so to its sign-in, which then puts nothing in place", () => {
  let wanted;
  const a = makeLogin({ login: async (_sink, o) => (wanted = o.wanted) })("console");
  assert.equal(wanted(), true);
  a.cancel();
  assert.equal(wanted(), false);
});

test("the sign-in asked for with a Console account runs Claude Code's sign-in for one", async () => {
  const seen = [];
  const start = makeLogin({ login: async (_sink, o) => seen.push(o.byUse) });
  start("plan");
  start("console");
  assert.deepEqual(seen, [false, true]);
});
