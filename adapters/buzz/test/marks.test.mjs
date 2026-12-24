// Which message is the answer, and that a mark is posted once and never lost (src/marks.mjs), with a stand-in relay.
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { answerTo, AnswerMarks, markTemplate } from "../src/marks.mjs";
import { finalizeEvent, verifyEvent } from "nostr-tools/pure";
import { ADAPTER, fakeClock, identity, tempDir } from "./helpers.mjs";

const id = (c) => c.repeat(64);
const AGENT = id("1");
const ASKER = id("2");
const OTHER = id("3");
const Q = id("a");
const ROOT = id("b");
const CH = "room-1";
const T = 1_800_000_000;
let n = 0;
const post = ({ root, at = T + 1, tags = [], channel = CH, kind = 9, pubkey = AGENT } = {}) => ({
  id: (++n).toString(16).padStart(64, "0"), kind, pubkey, created_at: at, content: "made-up words",
  tags: [["h", channel], ...(root ? [["e", root, "", "root"], ["e", root, "", "reply"]] : []), ...tags],
});
const asked = (over = {}) => ({ id: Q, channel: CH, root: null, author: ASKER, chat: false, at: T * 1000, ...over });

test("the answer: the last message in the asker's thread, whatever the agent said of it", () => {
  const first = post({ root: Q });
  const last = post({ root: Q, at: T + 5 });
  assert.equal(answerTo(asked(), [last, first]), last);
  assert.equal(answerTo(asked(), []), null);
  assert.equal(answerTo(asked(), [post({ root: OTHER, tags: [["buzz:request", Q]] })]), null, "the agent's own tag alone makes no answer");
  assert.equal(answerTo(asked(), [post()]), null, "outside the thread");
  assert.equal(answerTo(asked({ root: ROOT }), [first, post({ root: ROOT })])?.tags[1][1], ROOT);
  assert.equal(answerTo(asked(), [post({ root: Q, channel: "room-2" }), post({ root: Q, kind: 7 }), post({ root: Q, kind: 40003 })]), null, "another room, a reaction, an edit");
});

test("the answer in a direct message or a Solo chat may stand in the conversation itself, when the message did", () => {
  const top = post();
  assert.equal(answerTo(asked({ chat: true }), [top]), top);
  assert.equal(answerTo(asked({ chat: true, root: ROOT }), [top]), null);
});

test("not the answer: words to somebody else, and progress for other agents, unless they name the asker", () => {
  const answer = post({ root: Q });
  const toOther = post({ root: Q, at: T + 9, tags: [["p", OTHER]] });
  const progress = post({ root: Q, at: T + 9, tags: [["audience", "agents"], ["buzz:request", Q]] });
  assert.equal(answerTo(asked(), [answer, toOther, progress]), answer);
  for (const tags of [[["p", OTHER], ["p", ASKER]], [["p", OTHER], ["buzz:request", Q]], [["audience", "agents"], ["p", ASKER]], [["audience", "details"]]]) {
    const e = post({ root: Q, at: T + 9, tags });
    assert.equal(answerTo(asked(), [answer, e]), e, JSON.stringify(tags));
  }
});

test("the mark: both messages with what they are, the outcome, and nobody named", () => {
  const m = markTemplate({ d: "d-1", channel: CH, id: Q, outcome: "answered", answer: ROOT }, T);
  assert.deepEqual(m, {
    kind: 45010, created_at: T, content: "",
    tags: [["ar", "1"], ["d", "d-1"], ["h", CH], ["type", "ghost-protocol.answer"], ["title", "Answer"], ["op", "create"], ["e", Q, "", "request"], ["e", ROOT, "", "answer"], ["outcome", "answered"]],
  });
  assert.deepEqual(markTemplate({ d: "d-1", channel: CH, id: Q, outcome: "none" }, T).tags.slice(6), [["e", Q, "", "request"], ["outcome", "none"]]);
});

function marks({ dir = tempDir("marks"), own = true, events = [], answer = { ok: true, answered: true, reason: "" }, complete = true } = {}) {
  const clock = fakeClock(T * 1000);
  const h = { dir, file: join(dir, "marks.json"), clock, own, events, answer, complete, sent: [], asked: [], logs: [] };
  h.make = () =>
    new AnswerMarks({
      file: h.file, agent: AGENT, own: () => h.own, clock, log: (l) => h.logs.push(l),
      query: async (filters) => (h.asked.push(filters), { events: h.events, complete: h.complete }),
      publish: async (template) => (h.sent.push(template), h.answer),
    });
  h.m = h.make();
  h.ask = (over = {}) => h.m.delivered({ id: Q, channel: CH, author: ASKER, ...over });
  h.end = (outcome = "finished", messages = [Q]) => h.m.report({ outcome, at: clock.now() + 5000, messages });
  h.outcomes = () => h.sent.map((e) => e.tags.find((x) => x[0] === "outcome")[1]);
  h.saved = () => JSON.parse(readFileSync(h.file, "utf8"));
  return h;
}
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await null;
};

test("answered, none and failed; only what was written between the delivery and the turn's end is looked at", async () => {
  const h = marks({ events: [post({ root: Q }), post({ root: Q, at: T + 2, pubkey: OTHER })] });
  h.ask();
  h.end();
  await settle();
  assert.deepEqual(h.outcomes(), ["answered"]);
  assert.equal(h.sent[0].tags.find((x) => x[3] === "answer")[1], h.events[0].id, "never another key's message");
  assert.deepEqual(h.asked, [[{ kinds: [9], authors: [AGENT], "#h": [CH], since: T, until: T + 5, limit: 500 }]]);
  h.events = [];
  h.ask();
  h.end();
  await settle();
  h.ask();
  h.events = [post({ root: Q })];
  h.end("failed");
  await settle();
  assert.deepEqual(h.outcomes(), ["answered", "none", "failed"], "a turn that failed is failed, whatever it had written");
  assert.deepEqual(h.saved(), { version: 1, open: [], pending: [] });
});

test("a message this channel did not deliver, or that is done with, gets no mark", async () => {
  const h = marks();
  h.end("failed", [OTHER]);
  h.ask();
  h.end("failed", [Q, Q]);
  h.end("failed");
  await settle();
  assert.equal(h.sent.length, 1);
});

test("a read that did not finish never says none: it is read again", async () => {
  const h = marks({ complete: false });
  h.ask();
  h.end();
  await settle();
  assert.equal(h.sent.length, 0);
  h.complete = true;
  await h.clock.advance(5000);
  await settle();
  assert.deepEqual(h.outcomes(), ["none"]);
});

test("no answer from the relay: sent again with the same d, a new time, and the outcome as it was; a d that is taken did arrive", async () => {
  const h = marks({ answer: { ok: false, answered: false, reason: "no answer in time" } });
  h.ask();
  h.end();
  await settle();
  h.events = [post({ root: Q })];
  await h.clock.advance(1_000_000);
  await settle();
  assert.ok(h.sent.length > 1);
  h.answer = { ok: false, answered: true, reason: "conflict: artifact identity is taken" };
  h.m.connected();
  await settle();
  const tries = h.sent.length;
  assert.equal(new Set(h.sent.map((e) => e.tags[1][1])).size, 1);
  assert.deepEqual([...new Set(h.outcomes())], ["none"]);
  assert.ok(h.sent.at(-1).created_at >= T + 1000);
  await h.clock.advance(10_000_000);
  await settle();
  assert.equal(h.sent.length, tries);
  assert.ok(!h.logs.some((l) => l.includes("refuses")));
});

test("a relay that refuses it for good is not asked again, and the log says so; an error or a rate limit is", async () => {
  const h = marks({ answer: { ok: false, answered: true, reason: "restricted: unknown event kind" } });
  h.ask();
  h.end();
  await settle();
  h.m.connected();
  await settle();
  assert.equal(h.sent.length, 1);
  assert.match(h.logs.join("\n"), /refuses it/);
  h.answer = { ok: false, answered: true, reason: "rate-limited: slow down" };
  h.ask();
  h.end();
  await settle();
  h.answer = { ok: true, answered: true, reason: "" };
  await h.clock.advance(5000);
  await settle();
  assert.equal(h.sent.length, 3);
});

test("a mark that cannot be signed never holds up the next one", async () => {
  const h = marks();
  const publish = h.m.publish;
  h.m.publish = async (template) => {
    if (template.tags.some((x) => x[1] === OTHER)) throw new Error("not signed");
    return publish(template);
  };
  h.ask({ id: OTHER });
  h.ask();
  h.end("failed", [OTHER, Q]);
  await settle();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.saved().pending.map((x) => x.id), [OTHER]);
});

test("after a stop: what was not over is failed, what was not posted is posted, and a restart of the channel alone ends nothing", async () => {
  const h = marks({ answer: { ok: false, answered: false, reason: "not connected" } });
  h.ask({ id: OTHER });
  h.end("finished", [OTHER]);
  await settle();
  h.ask();
  h.m.stop();
  assert.equal(statSync(h.file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(h.file, "utf8").includes("made-up"));
  h.answer = { ok: true, answered: true, reason: "" };
  h.sent = [];
  h.m = h.make();
  h.m.report({ since: T * 1000 - 60_000 }); // the same claude
  await settle();
  assert.deepEqual(h.outcomes(), ["none"], "the one that waited");
  h.m.stop();
  h.m = h.make();
  h.m.report({ since: h.clock.now() + 60_000 }); // a new claude
  await settle();
  assert.deepEqual(h.outcomes(), ["none", "failed"]);
});

test("a session that is not the instance's own reads, writes and posts nothing", async () => {
  const h = marks({ own: false });
  h.ask();
  h.end();
  await settle();
  assert.equal(h.sent.length, 0);
  assert.throws(() => statSync(h.file));
  h.own = true; // known only a little later: what was delivered meanwhile counts
  h.end();
  await settle();
  assert.deepEqual(h.outcomes(), ["none"]);
});

test("the page for an app's developer: its code reads the mark, and refuses another key's, another message's and a changed one", async () => {
  const page = readFileSync(join(ADAPTER, "..", "..", "docs", "answer-mark.md"), "utf8");
  const code = /```js\n([\s\S]*?)```/.exec(page)[1].replace(/^import .*\n/m, "").replace("export function", "return function");
  assert.equal(code.split("return function").length, 2);
  const readMark = new Function("verifyEvent", code)(verifyEvent);
  const me = identity();
  const sign = (over) => finalizeEvent(markTemplate({ d: "d-1", channel: CH, id: Q, outcome: "answered", answer: ROOT, ...over }, T), me.secret);
  const mark = JSON.parse(JSON.stringify(sign()));
  assert.deepEqual(readMark(mark, { agent: me.pubkey, request: Q }), { outcome: "answered", answer: ROOT });
  assert.deepEqual(readMark(JSON.parse(JSON.stringify(sign({ outcome: "failed" }))), { agent: me.pubkey, request: Q }), { outcome: "failed", answer: null });
  assert.equal(readMark(mark, { agent: AGENT, request: Q }), null);
  assert.equal(readMark(mark, { agent: me.pubkey, request: ROOT }), null, "the answer's id is not the request's");
  assert.equal(readMark(JSON.parse(JSON.stringify({ ...mark, content: "x" })), { agent: me.pubkey, request: Q }), null);
});
