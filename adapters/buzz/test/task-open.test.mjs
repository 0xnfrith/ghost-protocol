// task_open, task_update, the index-aware task_list and task's closed_at, end
// to end: the real launcher and channel server as a child process, over MCP
// stdio, against the fake relay, with the task index in the channel's state
// folder. The index's own checks, one at a time, are in task-index.test.mjs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { finalizeEvent } from "nostr-tools/pure";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const CHAT = ["bu", "zz"].join(""); // the chat's own link scheme, kept out of the text on purpose
const agent = identity();
const operator = identity();
const builder = identity();
let relay;
before(async () => {
  relay = await startFakeRelay();
});
after(async () => {
  await closeAll();
  await relay.close();
});

async function open(extra = {}, { dir = tempDir("task-open"), chan = randomUUID() } = {}) {
  const log = join(dir, "channel.log");
  const state = join(dir, "state");
  const reqs = relay.stats.reqs.length;
  const ch = await startChannel({
    relayUrl: relay.url,
    key: agent,
    env: { BUZZ_CHANNELS: chan, BUZZ_STATE_DIR: state, BUZZ_LOG_FILE: log, ...extra },
  });
  await waitFor(() => relay.stats.reqs.slice(reqs).some((r) => r.subId.startsWith("buzz-channel-sub-")), { what: "the subscription" });
  const indexFile = () => {
    const f = existsSync(state) ? readdirSync(state).filter((n) => /^tasks-[0-9a-f]{16}\.json$/.test(n)) : [];
    return f.length ? join(state, f[0]) : null;
  };
  const index = () => (indexFile() ? JSON.parse(readFileSync(indexFile(), "utf8")) : null);
  return { ch, chan, dir, state, log: () => readFileSync(log, "utf8"), index, indexFile };
}

const call = (ch, name, args) => ch.client.callTool({ name, arguments: args });
const text = (result) => result.content.map((c) => c.text).join("\n");
const mine = (filter) => relay.stored().filter((e) => e.pubkey === agent.pubkey && filter(e));
const ids = (t) => Object.fromEntries([...t.matchAll(/(channel|root|reply)=([0-9a-z-]+)/g)].map((m) => [m[1], m[2]]));
/** A reaction by the agent's key put on the relay directly, as the one-shot task or another session would. */
const react = (target, channel, content, createdAt) =>
  relay.publish(finalizeEvent({ kind: 7, created_at: createdAt ?? Math.floor(Date.now() / 1000), content, tags: [["h", channel], ["e", target]] }, agent.secret));

test("the four task tools are listed, task_open needs a title and a detail, and the log names the task channel", async () => {
  const chan = randomUUID();
  const { ch, log } = await open({ BUZZ_TASK_CHANNEL: chan });
  const { tools } = await ch.client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["task", "task_list", "task_open", "task_update"]);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(byName.task_open.inputSchema.required, ["title", "detail"]);
  assert.deepEqual(Object.keys(byName.task_open.inputSchema.properties).sort(), ["assignee", "channel", "detail", "mentions", "origin", "ref", "ref_url", "reviewer", "runs_on", "title"]);
  assert.deepEqual(Object.keys(byName.task_list.inputSchema.properties).sort(), ["assignee", "channel", "max", "origin", "ref", "state"]);
  assert.ok(!tools.some((t) => /channel/.test(t.name)), "no tool sets or reads the task channel");
  await waitFor(() => log().includes(`task channel: ${chan}`), { what: "the task channel in the log" });
  await ch.close();
});

test("task_open: the root, its first reply with the mentions, the open state and one index entry, in the task channel", async () => {
  const taskChan = randomUUID();
  const { ch, index, indexFile } = await open({ BUZZ_TASK_CHANNEL: taskChan });
  const origin = `${CHAT}://channel/${taskChan}/${"ee".repeat(32)}`;
  const r = await call(ch, "task_open", {
    title: "Fix the login timeout",
    detail: "Sessions expire after 5 minutes.\nThey should last 30.",
    ref: "GH-42",
    ref_url: "https://github.com/example/project/issues/42",
    assignee: "Ada",
    reviewer: "Grace",
    runs_on: "build box",
    origin,
    mentions: [builder.npub],
  });
  assert.equal(r.isError, undefined, text(r));
  const got = ids(text(r));
  assert.equal(got.channel, taskChan);
  assert.match(text(r), new RegExp(`^${got.root.slice(0, 8)}: none -> open\\nchannel=${taskChan} root=${got.root} reply=${got.reply}\\nlink: ${CHAT}://message\\?channel=${taskChan}&id=${got.root}$`));
  const root = relay.stored().find((e) => e.id === got.root);
  assert.equal(root.kind, 9);
  assert.equal(root.pubkey, agent.pubkey);
  assert.equal(root.content, "Fix the login timeout\nAssignee: Ada (reviewer: Grace), build box");
  assert.deepEqual(root.tags.filter((t) => t[0] !== "ms"), [["h", taskChan]], "the root mentions nobody and is in no thread");
  const reply = relay.stored().find((e) => e.id === got.reply);
  assert.equal(reply.kind, 9);
  assert.equal(
    reply.content,
    `Ref: [GH-42](https://github.com/example/project/issues/42)\nFrom: ${CHAT}://message?channel=${taskChan}&id=${"ee".repeat(32)}\n\nSessions expire after 5 minutes.\nThey should last 30.`,
  );
  assert.deepEqual(reply.tags.filter((t) => t[0] !== "ms"), [["h", taskChan], ["e", got.root, "", "reply"], ["p", builder.pubkey]]);
  const reactions = mine((e) => e.kind === 7 && e.tags.some((t) => t[0] === "e" && t[1] === got.root));
  assert.deepEqual(reactions.map((e) => e.content), ["⭕"]);
  const data = index();
  assert.equal(data.version, 1);
  assert.equal(data.tasks.length, 1);
  const { opened_at: openedAt, ...entry } = data.tasks[0];
  assert.match(openedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.deepEqual(entry, {
    root: got.root,
    channel: taskChan,
    reply: got.reply,
    title: "Fix the login timeout",
    ref: "GH-42",
    ref_url: "https://github.com/example/project/issues/42",
    assignee: "Ada",
    reviewer: "Grace",
    runs_on: "build box",
    origin: `${CHAT}://message?channel=${taskChan}&id=${"ee".repeat(32)}`,
  });
  assert.ok(!readFileSync(indexFile(), "utf8").includes("Sessions expire"), "the detail is posted, never kept");
  assert.equal(statSync(indexFile()).mode & 0o777, 0o600);
  await ch.close();
});

test("task_open: a channel named overrides the task channel; no task channel and none named is refused; the label setting", async () => {
  const other = randomUUID();
  const { ch, index } = await open({ BUZZ_TASK_ASSIGNEE_LABEL: "Owner" });
  let r = await call(ch, "task_open", { title: "Nowhere", detail: "x" });
  assert.equal(r.isError, true);
  assert.match(text(r), /no channel: name one, or set the task channel/);
  assert.equal(index(), null, "nothing recorded");
  r = await call(ch, "task_open", { title: "Elsewhere", detail: "x", channel: other, assignee: "Ada", runs_on: "box" });
  assert.equal(r.isError, undefined, text(r));
  assert.equal(ids(text(r)).channel, other);
  assert.equal(relay.stored().find((e) => e.id === ids(text(r)).root).content, "Elsewhere\nOwner: Ada, box");
  await ch.close();
});

test("task_open: a refused field posts nothing and records nothing, and the refusal never repeats the value", async () => {
  const chan = randomUUID();
  const { ch, index } = await open({ BUZZ_TASK_CHANNEL: chan });
  const before = relay.stored().length;
  const cases = [
    [{ title: "see nsec1qqqqqqqqqqqqqqqq now", detail: "x" }, /title refused: it looks like a key/, "nsec1qqq"],
    [{ title: "Fix it", detail: "x", assignee: "ops/team" }, /assignee refused: it looks like a path/, "ops/team"],
    [{ title: "Fix it", detail: "x", ref: "tok_a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5" }, /ref refused: it looks like a token/, "tok_a1b2"],
    [{ title: "Fix it", detail: "x", reviewer: "Grace" }, /reviewer and runs_on need an assignee/, null],
    [{ title: "Fix it", detail: "x", origin: "https://example.com/x" }, /origin must be a Buzz message link/, null],
    [{ title: "Fix it", detail: "x", ref_url: "http://example.com/1" }, /ref_url must be an https/, null],
    [{ title: "Fix it", detail: "x", mentions: [agent.pubkey] }, /a mention of yourself wakes nothing/, null],
    [{ title: "Fix it", detail: "x", mentions: ["bob"] }, /mentions must be public keys/, null],
    [{ title: "Fix it", detail: "   " }, /detail is required/, null],
    [{ detail: "x" }, /title is required/, null],
    [{ title: "Fix it", detail: "x", channel: "a b" }, /channel must be a channel id/, null],
    [{ title: "two\nlines", detail: "x" }, /title must be one line/, null],
    [{ title: "Fix it", detail: `the key is nsec1${"q".repeat(58)}` }, /detail refused: it holds a secret key/, "nsec1qqq"],
    [{ title: "Fix it", detail: `use ghp_${"a1".repeat(18)} for it` }, /detail refused: it holds a token/, "ghp_a1a1"],
  ];
  for (const [args, why, secret] of cases) {
    const r = await call(ch, "task_open", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(text(r), why);
    if (secret) assert.ok(!text(r).includes(secret), `the refusal repeats ${secret}`);
  }
  assert.equal(relay.stored().length, before, "nothing was posted");
  assert.equal(index(), null, "nothing was recorded");
  await ch.close();
});

test("task_open: detail may name public keys, event ids and paths", async () => {
  const chan = randomUUID();
  const { ch } = await open({ BUZZ_TASK_CHANNEL: chan });
  const r = await call(ch, "task_open", { title: "Review it", detail: `reviewer ${builder.pubkey}, see /data/work/x.md and event ${"ab".repeat(32)}` });
  assert.equal(r.isError, undefined, text(r));
  await ch.close();
});

test("task_open: once the root is posted the answer is no error, even when a later step failed, and says never to open it again", async () => {
  const chan = randomUUID();
  const { ch, index } = await open({ BUZZ_TASK_CHANNEL: chan });
  relay.hooks.refuseEventsIf = (e) => (e.kind === 9 && e.tags.some((t) => t[0] === "e") ? "blocked: replies refused (test)" : undefined);
  let r;
  try {
    r = await call(ch, "task_open", { title: "Half done", detail: "x" });
  } finally {
    relay.hooks.refuseEventsIf = undefined;
  }
  assert.equal(r.isError, undefined, "posted: not an error, or a retry would post it again");
  assert.match(text(r), /^posted, but 1 step\(s\) not done: .*never call task_open again/);
  assert.match(text(r), /not done: the first reply was not posted/);
  const root = ids(text(r)).root;
  assert.ok(relay.stored().some((e) => e.id === root), "the root is on the relay");
  assert.equal(index().tasks.length, 1, "and recorded");
  await ch.close();
});

test("task_open: a root posted but not recorded is no error either, and gives the root", async () => {
  const chan = randomUUID();
  const { ch, state, index } = await open({ BUZZ_TASK_CHANNEL: chan });
  assert.equal((await call(ch, "task_open", { title: "First", detail: "x" })).isError, undefined);
  const count = index().tasks.length;
  chmodSync(state, 0o555); // the index can be read, not written
  let r;
  try {
    r = await call(ch, "task_open", { title: "Second", detail: "x" });
  } finally {
    chmodSync(state, 0o755);
  }
  assert.equal(r.isError, undefined, text(r));
  assert.match(text(r), /^posted, but not recorded: the root [0-9a-f]{64} was posted, but the task index could not be written/);
  assert.match(text(r), /never call task_open again for this task/);
  const root = ids(text(r)).root;
  assert.ok(relay.stored().some((e) => e.id === root && e.content.startsWith("Second")));
  assert.equal(index().tasks.length, count);
  await ch.close();
});

test("task: the id must be a root in that channel; a reply's id, a typo or another channel's message is refused", async () => {
  const chan = randomUUID();
  const { ch } = await open({}, { chan });
  const root = message(operator.secret, { channel: chan, content: "a root" });
  const reply = message(operator.secret, { channel: chan, content: "a reply", tags: [["e", root.id, "", "reply"]] });
  const elsewhere = message(operator.secret, { channel: randomUUID(), content: "another channel's" });
  for (const e of [root, reply, elsewhere]) relay.publish(e);
  const before = mine((e) => e.kind === 7).length;
  let r = await call(ch, "task", { channel: chan, id: reply.id, state: "open" });
  assert.equal(r.isError, true);
  assert.match(text(r), new RegExp(`is a reply in a thread, not a root: set the state on its thread's root, ${root.id}`));
  for (const id of ["cd".repeat(32), elsewhere.id]) {
    r = await call(ch, "task", { channel: chan, id, state: "done" });
    assert.equal(r.isError, true, id);
    assert.match(text(r), /is in channel/);
  }
  assert.equal(mine((e) => e.kind === 7).length, before, "no reaction went out");
  r = await call(ch, "task", { channel: chan, id: root.id, state: "open" });
  assert.equal(text(r), `${root.id.slice(0, 8)}: none -> open`, "someone else's root is a root too");
  await ch.close();
});

test("task_open: a second open root for the same ref is refused and returns the first; once it is done, a new one opens", async () => {
  const chan = randomUUID();
  const { ch, index } = await open({ BUZZ_TASK_CHANNEL: chan });
  const first = await call(ch, "task_open", { title: "Ship the fix", detail: "x", ref: "GH-7" });
  const root = ids(text(first)).root;
  const before = relay.stored().length;
  let r = await call(ch, "task_open", { title: "Ship the fix again", detail: "y", ref: "gh-7" });
  assert.equal(r.isError, true);
  assert.equal(text(r), `refused: ref GH-7 already has an open root (open), so nothing was posted. Work in it:\nchannel=${chan} root=${root}\nlink: ${CHAT}://message?channel=${chan}&id=${root}`);
  assert.equal(relay.stored().length, before, "nothing was posted");
  // Emergency is open too.
  await call(ch, "task", { channel: chan, id: root, state: "emergency" });
  r = await call(ch, "task_open", { title: "Ship the fix again", detail: "y", ref: "GH-7" });
  assert.match(text(r), /already has an open root \(emergency\)/);
  // Done: the ref is free.
  await call(ch, "task", { channel: chan, id: root, state: "done" });
  r = await call(ch, "task_open", { title: "Ship the follow-up", detail: "y", ref: "GH-7" });
  assert.equal(r.isError, undefined, text(r));
  assert.equal(index().tasks.length, 2);
  // Two at once: the second waits for the first, then is refused.
  const [a, b] = await Promise.all([
    call(ch, "task_open", { title: "Race one", detail: "x", ref: "GH-8" }),
    call(ch, "task_open", { title: "Race two", detail: "x", ref: "GH-8" }),
  ]);
  assert.deepEqual([a.isError, b.isError].sort(), [true, undefined].sort());
  assert.equal(index().tasks.filter((t) => t.ref === "GH-8").length, 1);
  await ch.close();
});

test("task_open: a root the index has closed but the relay has open again still holds its ref", async () => {
  const chan = randomUUID();
  const { ch, index } = await open({ BUZZ_TASK_CHANNEL: chan });
  const root = ids(text(await call(ch, "task_open", { title: "Closed, then reopened", detail: "x", ref: "GH-9" }))).root;
  await call(ch, "task", { channel: chan, id: root, state: "done" });
  assert.match(index().tasks[0].closed_at, /Z$/);
  // Reopened on the relay without the index, as a raw reaction or the one-shot task would.
  react(root, chan, "⭕", Math.floor(Date.now() / 1000) + 5);
  const before = relay.stored().length;
  const r = await call(ch, "task_open", { title: "A second root", detail: "y", ref: "GH-9" });
  assert.equal(r.isError, true, text(r));
  assert.equal(text(r), `refused: ref GH-9 already has an open root (open), so nothing was posted. Work in it:\nchannel=${chan} root=${root}\nlink: ${CHAT}://message?channel=${chan}&id=${root}`);
  assert.equal(relay.stored().length, before, "nothing was posted");
  assert.equal(index().tasks.length, 1);
  await ch.close();
});

test("task with done writes closed_at into the index; a reopen takes it away; a root the index does not hold is left alone", async () => {
  const chan = randomUUID();
  const { ch, index } = await open({ BUZZ_TASK_CHANNEL: chan });
  const root = ids(text(await call(ch, "task_open", { title: "Close me", detail: "x" }))).root;
  let r = await call(ch, "task", { channel: chan, id: root, state: "done" });
  assert.equal(text(r), `${root.slice(0, 8)}: open -> done`, "the success line is bare");
  const closed = index().tasks[0].closed_at;
  assert.match(closed, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  r = await call(ch, "task", { channel: chan, id: root, state: "open", reopen: true });
  assert.equal(r.isError, true, "a reopen needs the agent's word in the thread first");
  assert.match(text(r), /only after you say so in its thread/);
  relay.publish(message(agent.secret, { channel: chan, content: "not done: one more step", createdAt: Math.floor(Date.now() / 1000) + 5, tags: [["e", root, "", "reply"]] }));
  r = await call(ch, "task", { channel: chan, id: root, state: "open", reopen: true });
  assert.equal(r.isError, undefined, text(r));
  assert.equal(index().tasks[0].closed_at, undefined);
  const other = message(operator.secret, { channel: chan, content: "not indexed" });
  relay.publish(other);
  await call(ch, "task", { channel: chan, id: other.id, state: "done" });
  assert.equal(index().tasks.length, 1);
  await ch.close();
});

test("task_update: edits the root and the index entry; clears staffing; refuses roots it did not open and bad words", async () => {
  const chan = randomUUID();
  const { ch, index } = await open({ BUZZ_TASK_CHANNEL: chan });
  const got = ids(text(await call(ch, "task_open", { title: "Fix the login timeout", detail: "x", ref: "GH-9", assignee: "Ada" })));
  let r = await call(ch, "task_update", { id: got.root, reviewer: "Grace", runs_on: "build box" });
  assert.equal(r.isError, undefined, text(r));
  assert.equal(text(r), `${got.root.slice(0, 8)}: root edited, task index updated\nchannel=${chan} root=${got.root}`);
  let edits = mine((e) => e.kind === 40003);
  const edit = edits.find((e) => e.tags.some((t) => t[0] === "e" && t[1] === got.root));
  assert.equal(edit.content, "Fix the login timeout\nAssignee: Ada (reviewer: Grace), build box");
  assert.deepEqual(edit.tags, [["h", chan], ["e", got.root]]);
  const root = relay.stored().find((e) => e.id === got.root);
  assert.ok(edit.created_at > root.created_at, "the edit is newer than the root");
  let entry = index().tasks[0];
  assert.equal(entry.reviewer, "Grace");
  assert.equal(entry.runs_on, "build box");
  assert.match(entry.updated_at, /Z$/);
  // By ref, a new title: the next edit is newer than the last.
  r = await call(ch, "task_update", { ref: "GH-9", title: "Fix the session timeout" });
  assert.equal(r.isError, undefined, text(r));
  edits = mine((e) => e.kind === 40003 && e.tags.some((t) => t[1] === got.root)).sort((x, y) => x.created_at - y.created_at);
  assert.equal(edits.length, 2);
  assert.ok(edits[1].created_at > edits[0].created_at);
  assert.equal(edits[1].content, "Fix the session timeout\nAssignee: Ada (reviewer: Grace), build box");
  // Clearing the assignee needs the reviewer and runs_on cleared too.
  r = await call(ch, "task_update", { id: got.root, assignee: "" });
  assert.equal(r.isError, true);
  assert.match(text(r), /reviewer and runs_on need an assignee/);
  r = await call(ch, "task_update", { id: got.root, assignee: "", reviewer: "", runs_on: "" });
  assert.equal(r.isError, undefined, text(r));
  entry = index().tasks[0];
  assert.equal(entry.assignee, undefined);
  assert.equal(mine((e) => e.kind === 40003 && e.tags.some((t) => t[1] === got.root)).sort((x, y) => y.created_at - x.created_at)[0].content, "Fix the session timeout");
  // The same text again: the index changes, the root does not.
  const count = mine((e) => e.kind === 40003).length;
  r = await call(ch, "task_update", { id: got.root, title: "Fix the session timeout" });
  assert.match(text(r), /root text unchanged, task index updated/);
  assert.equal(mine((e) => e.kind === 40003).length, count);
  for (const [args, why] of [
    [{ id: "11".repeat(32), title: "x" }, /no such root in the task index/],
    [{ id: got.root }, /nothing to change/],
    [{ title: "x" }, /name the root: id \(its event id\) or ref/],
    [{ id: got.root, title: "" }, /title cannot be cleared/],
    [{ id: got.root, assignee: "a\\b" }, /assignee refused: it looks like a path/],
    [{ id: "nope", title: "x" }, /id must be a message's event id/],
  ]) {
    r = await call(ch, "task_update", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(text(r), why);
  }
  assert.equal(mine((e) => e.kind === 40003).length, count, "no refused update edited anything");
  await ch.close();
});

test("task_list: the index's roots with their facts, the filters, and an old open root past the newest 500 reactions", async () => {
  const chan = randomUUID();
  const { ch } = await open({ BUZZ_TASK_CHANNEL: chan });
  const origin = `${CHAT}://message?channel=${chan}&id=${"ee".repeat(32)}`;
  const a = ids(text(await call(ch, "task_open", { title: "Old task", detail: "x", ref: "GH-1", assignee: "Ada", origin }))).root;
  const b = ids(text(await call(ch, "task_open", { title: "Second task", detail: "x", ref: "GH-2", assignee: "Grace" }))).root;
  const c = ids(text(await call(ch, "task_open", { title: "Third task", detail: "x" }))).root;
  await call(ch, "task", { channel: chan, id: c, state: "done" });
  // The default: open ones (newest first; these two may share a second), each with its facts.
  let r = await call(ch, "task_list", {});
  assert.equal(r.isError, undefined, text(r));
  assert.deepEqual(text(r).split("\n").sort(), [
    `- ⭕ open channel=${chan} id=${b}: Second task [ref=GH-2 assignee=Grace]`,
    `- ⭕ open channel=${chan} id=${a}: Old task [ref=GH-1 assignee=Ada origin=${origin}]`,
  ].sort());
  r = await call(ch, "task_list", { ref: "gh-1" });
  assert.deepEqual(text(r).split("\n").map((l) => l.split(" id=")[1]?.slice(0, 64)), [a]);
  r = await call(ch, "task_list", { assignee: "grace" });
  assert.deepEqual(text(r).split("\n").map((l) => l.split(" id=")[1]?.slice(0, 64)), [b]);
  r = await call(ch, "task_list", { origin: `${CHAT}://channel/${chan}/${"ee".repeat(32)}` });
  assert.deepEqual(text(r).split("\n").map((l) => l.split(" id=")[1]?.slice(0, 64)), [a]);
  r = await call(ch, "task_list", { state: "done" });
  assert.match(text(r), new RegExp(`^- ✅ done channel=${chan} id=${c}: Third task \\[closed_at=`));
  r = await call(ch, "task_list", { state: "all" });
  assert.equal(text(r).split("\n").length, 3);
  r = await call(ch, "task_list", { ref: "GH-404" });
  assert.equal(text(r), "none open");
  r = await call(ch, "task_list", { state: "closed" });
  assert.equal(r.isError, true);
  assert.match(text(r), /state must be one of open, emergency, done, none, all/);
  r = await call(ch, "task_list", { assignee: "a/b" });
  assert.equal(r.isError, true);
  // 520 newer reactions of the agent's in the same channel push the old roots' out of the window.
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 520; i += 1) {
    const m = message(operator.secret, { channel: chan, content: `noise ${i}` });
    relay.publish(m);
    react(m.id, chan, "👍", now + 10 + i);
  }
  r = await call(ch, "task_list", {});
  const lines = text(r).split("\n");
  assert.ok(lines.some((l) => l.includes(`id=${a}: Old task`)), text(r));
  assert.ok(lines.some((l) => l.includes(`id=${b}: Second task`)), text(r));
  assert.ok(lines.includes("(read the agent's newest 500 reactions and the task index; older roots not in the index may be open too)"), text(r));
  await ch.close();
});

test("task_list flags drift between the index and the relay, and the relay's reaction is the state", async () => {
  const chan = randomUUID();
  const { ch, index, indexFile } = await open({ BUZZ_TASK_CHANNEL: chan });
  const done = ids(text(await call(ch, "task_open", { title: "Closed elsewhere", detail: "x", ref: "GH-21" }))).root;
  const reopened = ids(text(await call(ch, "task_open", { title: "Reopened elsewhere", detail: "x" }))).root;
  const bare = ids(text(await call(ch, "task_open", { title: "State removed", detail: "x" }))).root;
  await call(ch, "task", { channel: chan, id: reopened, state: "done" });
  // Another session, or the one-shot task, moves the states without the index.
  react(done, chan, "✅", Math.floor(Date.now() / 1000) + 5);
  react(reopened, chan, "⭕", Math.floor(Date.now() / 1000) + 5);
  await call(ch, "task", { channel: chan, id: bare, state: "none" });
  let r = await call(ch, "task_list", {});
  const lines = text(r).split("\n");
  assert.ok(lines.some((l) => l.startsWith(`- ⭕ open channel=${chan} id=${reopened}: Reopened elsewhere [closed_at=`) && l.endsWith("(drift: the index has it closed, the relay open)")), text(r));
  assert.ok(!lines.some((l) => l.includes(done) || l.includes(bare)), "the relay's state decides what is open");
  assert.equal(lines.at(-1), "(3 root(s) where the task index and the relay disagree: the relay's reaction is the state; state=all lists them all)");
  r = await call(ch, "task_list", { state: "all" });
  assert.ok(text(r).includes(`- ✅ done channel=${chan} id=${done}: Closed elsewhere [ref=GH-21] (drift: the relay has it done, the index has no closed_at)`), text(r));
  assert.ok(text(r).includes(`- · none channel=${chan} id=${bare}: State removed (drift: no state reaction on the relay)`), text(r));
  // A ref whose open root the relay has done is free again.
  r = await call(ch, "task_open", { title: "Again", detail: "x", ref: "GH-21" });
  assert.equal(r.isError, undefined, text(r));
  // An index that is not JSON: task_list reads the relay alone and says so; task_open refuses and leaves the file.
  writeFileSync(indexFile(), "{broken");
  r = await call(ch, "task_list", {});
  assert.equal(r.isError, undefined, text(r));
  assert.match(text(r), /\(the task index is not JSON; it was left as it is \(move it aside to start a new one\): listed from the relay alone\)$/);
  r = await call(ch, "task_open", { title: "Not now", detail: "x" });
  assert.equal(r.isError, true);
  assert.match(text(r), /the task index is not JSON/);
  assert.equal(readFileSync(indexFile(), "utf8"), "{broken");
  assert.equal(index === undefined, false);
  await ch.close();
});

test("a bad task channel or label never stops the channel: task_open and task_update say why, task and task_list still work", async () => {
  const { ch, chan, log } = await open({ BUZZ_TASK_CHANNEL: "not a channel" });
  let r = await call(ch, "task_open", { title: "x", detail: "y", channel: chan });
  assert.equal(r.isError, true);
  assert.equal(text(r), "task_open is off: BUZZ_TASK_CHANNEL must be a channel id");
  r = await call(ch, "task_update", { id: "11".repeat(32), title: "x" });
  assert.equal(text(r), "task_update is off: BUZZ_TASK_CHANNEL must be a channel id");
  r = await call(ch, "task_list", {});
  assert.equal(text(r), "none open");
  assert.match(log(), /task_open and task_update are off: BUZZ_TASK_CHANNEL must be a channel id/);
  await ch.close();
  const bad = await open({ BUZZ_TASK_ASSIGNEE_LABEL: "Owner/Lead" });
  r = await call(bad.ch, "task_open", { title: "x", detail: "y", channel: bad.chan });
  assert.match(text(r), /task_open is off: BUZZ_TASK_ASSIGNEE_LABEL must be/);
  await bad.ch.close();
});

test("every tool the channel can list is on the hosted guard's list of the channel's tools", async () => {
  const { CHANNEL_SAFE, classify } = await import("../src/owner-guard.mjs");
  const dir = tempDir("task-open-guard");
  // Every tool on: the status tools, and `senders`, which a hosted agent with an allowlist file has.
  const { ch } = await open(
    { BUZZ_STATUS: "on", BUZZ_STATUS_AGENTS: builder.pubkey, GP_INSTANCE_NAME: "guard-check", XDG_STATE_HOME: join(dir, "xdg"), BUZZ_PRESENCE: "off", BUZZ_ACTIVITY: "off", GP_GUARD_OWNER: builder.pubkey, BUZZ_ALLOWLIST_FILE: join(dir, "allowlist.json") },
    { dir },
  );
  const names = (await ch.client.listTools()).tools.map((t) => t.name);
  assert.deepEqual([...names].sort(), [...CHANNEL_SAFE].sort(), "a new channel tool must be classified in src/owner-guard.mjs");
  for (const n of names) assert.equal(classify(n, true), "safe", n);
  await ch.close();
});

test("the plugin asks for the two settings, empty by default, and hands them to the channel", () => {
  const repo = join(import.meta.dirname, "..", "..", "..");
  const plugin = JSON.parse(readFileSync(join(repo, ".claude-plugin", "plugin.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8"));
  for (const [option, variable] of [["task_channel", "BUZZ_TASK_CHANNEL"], ["task_assignee_label", "BUZZ_TASK_ASSIGNEE_LABEL"]]) {
    const decl = plugin.userConfig[option];
    assert.ok(decl, option);
    assert.equal(decl.type, "string");
    assert.equal(decl.default, "");
    assert.equal(mcp.mcpServers["buzz-channel"].env[variable], `\${user_config.${option}}`);
    assert.equal(mcp.mcpServers.buzz.env[variable], undefined, "buzz-mcp has no use for it");
  }
  assert.match(plugin.userConfig.task_assignee_label.description, /Empty \(the default\): Assignee/);
});

test("hooks.json puts task_open through the guards send goes through: the root limit, the reply guard's record and the hosted guard", () => {
  const repo = join(import.meta.dirname, "..", "..", "..");
  const hooks = JSON.parse(readFileSync(join(repo, "hooks", "hooks.json"), "utf8")).hooks;
  const wired = (event, script) => {
    const entry = hooks[event].find((e) => e.hooks.some((h) => h.command.includes(`/adapters/buzz/hooks/${script}"`)));
    assert.ok(entry, `${script} is wired at ${event}`);
    return new RegExp(entry.matcher);
  };
  const names = (tool) => [`mcp__plugin_ghost-protocol_buzz-channel__${tool}`, `mcp__buzz-channel__${tool}`];
  const rootLimit = wired("PreToolUse", "root-limit");
  const hosted = wired("PreToolUse", "hosted-guard");
  const record = wired("PostToolUse", "reply-guard");
  for (const name of names("task_open")) {
    for (const [what, re] of [["root limit", rootLimit], ["hosted guard", hosted], ["reply guard record", record]]) assert.ok(re.test(name), `${what}: ${name}`);
  }
  for (const name of names("task_update")) {
    assert.ok(hosted.test(name), `hosted guard: ${name}`);
    assert.ok(!rootLimit.test(name), "task_update posts no root");
  }
  for (const name of [...names("task_list"), ...names("task_open2"), "mcp__plugin_ghost-protocol_buzz-channel__task_opener"]) assert.ok(!rootLimit.test(name) && !record.test(name), name);
  // The send tools keep their wiring.
  for (const t of ["send", "reply_in_subthread"]) assert.ok(rootLimit.test(`mcp__plugin_ghost-protocol_buzz__${t}`) && record.test(`mcp__plugin_ghost-protocol_buzz__${t}`), t);
  assert.ok(record.test("mcp__plugin_ghost-protocol_buzz-channel__task"));
});
