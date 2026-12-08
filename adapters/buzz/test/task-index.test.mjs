// The task index (src/task-index.mjs), one function at a time: every field's
// check, the root's and the first reply's text, the root limit, and the file
// (schema v1, written atomically and owner-only, never written over when it
// cannot be read). The tools that use it, end to end, are in task-open.test.mjs.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  bounded,
  channelSetting,
  checkEntry,
  checkRootSize,
  DEFAULT_LABEL,
  detailField,
  indexFileFor,
  labelSetting,
  MAX_TASKS,
  measureRoot,
  parseOrigin,
  replyText,
  rootText,
  TaskError,
  TaskIndex,
} from "../src/task-index.mjs";
import { tempDir } from "./helpers.mjs";

const CHAT = ["bu", "zz"].join(""); // the chat's own link scheme, kept out of the text on purpose
const WORK = tempDir("task-index");
after(() => rmSync(WORK, { recursive: true, force: true }));

const ROOT = "ab".repeat(32);
const ROOT2 = "cd".repeat(32);
const CH = "c89a3185-29c5-40db-8284-054536d98b09";
const base = (extra = {}) => ({ root: ROOT, channel: CH, reply: null, title: "Fix the login timeout", opened_at: "2026-12-07T10:00:00Z", ...extra });
const refused = (entry, pattern) => assert.throws(() => checkEntry(entry), (err) => err instanceof TaskError && pattern.test(err.message), JSON.stringify(entry));

test("a whole entry passes, and is kept as given", () => {
  const full = base({
    reply: ROOT2,
    ref: "GH-42",
    ref_url: "https://github.com/example/project/issues/42",
    assignee: "Ada",
    reviewer: "Grace",
    runs_on: "build box",
    origin: `${CHAT}://message?channel=${CH}&id=${ROOT2}`,
    updated_at: "2026-12-07T11:00:00Z",
    closed_at: "2026-12-07T12:00:00Z",
  });
  assert.deepEqual(checkEntry(full), full);
  assert.deepEqual(checkEntry(base()), base());
});

test("text that looks like a key, a token or a path is refused in every field of words, and never echoed", () => {
  const key = "nsec1" + "q".repeat(12);
  const hex = "f".repeat(64);
  const token = "ghp_" + "a1".repeat(18);
  for (const field of ["title", "assignee", "reviewer", "runs_on"]) {
    const extra = field === "title" ? {} : { assignee: "Ada" };
    for (const [bad, why] of [[`see ${key}`, /looks like a key/], [hex, /looks like a key/], [`use ${token}`, /looks like a token/], ["src/app.js", /looks like a path/], ["C:\\temp", /looks like a path/]]) {
      assert.throws(
        () => checkEntry(base({ ...extra, [field]: bad })),
        (err) => err instanceof TaskError && why.test(err.message) && err.message.startsWith(`${field} refused`) && !err.message.includes(bad),
        `${field}: ${bad}`,
      );
    }
  }
  refused(base({ ref: token }), /ref refused: it looks like a token/);
  refused(base({ ref_url: `https://example.com/x?token=${token}` }), /ref_url refused: it looks like a token/);
  refused(base({ ref_url: `https://example.com/${hex}` }), /ref_url refused: it looks like a key/);
});

test("ref_url: an address with a user name or password, or a webhook's secret address, is refused and never echoed", () => {
  const secret = "s3cr3tPart";
  const userinfo = [`https://ada:${secret}@example.com/x`, `https://${secret}@example.com/x`, `https://:${secret}@example.com/x`, `https://${secret}:@example.com/x`];
  for (const bad of userinfo) {
    assert.throws(
      () => checkEntry(base({ ref_url: bad })),
      (err) => err instanceof TaskError && /^ref_url refused: it has a user name or password in it/.test(err.message) && !err.message.includes(secret),
      bad,
    );
  }
  const hooks = [
    `https://hooks.slack.com/services/T0001/B0001/${secret}`,
    `https://HOOKS.Slack.com./services/T0001/B0001/${secret}`,
    // Slack's other secret addresses, and any path at all on that host but the root: the path is the key.
    `https://hooks.slack.com/workflows/T0001/A0001/${secret}`,
    `https://hooks.slack.com/triggers/T0001/${secret}`,
    `https://hooks.slack.com/actions/T0001/${secret}`,
    `https://HOOKS.Slack.com./workflows/T0001/A0001/${secret}`,
    `https://hooks.slack.com/%77orkflows/T0001/A0001/${secret}`,
    `https://hooks.slack.com/${secret}`,
    `https://hooks.slack.com//`,
    `https://hooks.slack.com/services`,
    `https://discord.com/api/webhooks/123/${secret}`,
    `https://discord.com/api/v10/webhooks/123/${secret}`,
    `https://canary.discord.com/api/webhooks/123/${secret}`,
    `https://discordapp.com/api/webhooks/123/${secret}`,
    `https://discord.com/api/x/../webhooks/123/${secret}`,
  ];
  for (const bad of hooks) {
    assert.throws(
      () => checkEntry(base({ ref_url: bad })),
      (err) => err instanceof TaskError && /^ref_url refused: it is a webhook's address/.test(err.message) && !err.message.includes(secret),
      bad,
    );
  }
  // The same hosts' other pages, and an @ after the host, are addresses like any other.
  for (const ok of ["https://hooks.slack.com/", "https://hooks.slack.com", "https://slack.com/services/x", "https://slack.com/workflows/x", "https://hooks.slack.com.example.com/workflows/x", "https://example.com/hooks.slack.com/workflows/x", "https://discord.com/channels/1/2", "https://example.com/api/webhooks/1", "https://example.com/@ada", "https://@example.com/x"]) {
    assert.ok(checkEntry(base({ ref_url: ok })), ok);
  }
});

test("lengths: a title of 120 characters, a name of 64, a ref of 64, an address of 200; one more is refused", () => {
  assert.equal(checkEntry(base({ title: "é".repeat(120) })).title.length, 120);
  refused(base({ title: "é".repeat(121) }), /title is longer than 120 characters/);
  assert.ok(checkEntry(base({ assignee: "字".repeat(64) })));
  refused(base({ assignee: "字".repeat(65) }), /assignee is longer than 64/);
  assert.ok(checkEntry(base({ ref: "A".repeat(10) + "-" + "b".repeat(53) })));
  refused(base({ ref: "A".repeat(65) }), /ref must be 1 to 64/);
  const url = (n) => `https://example.com/${"z".repeat(n - 20)}`;
  assert.ok(checkEntry(base({ ref_url: url(200) })));
  refused(base({ ref_url: url(201) }), /at most 200/);
});

test("one line only: a line break or control character in any field is refused", () => {
  for (const bad of ["two\nlines", "a\rb", "tab\there", "nul\u0000", "sep\u2028x", "para\u2029x", "del\u007f"]) {
    refused(base({ title: bad }), /title must be one line/);
    refused(base({ assignee: "Ada", runs_on: bad }), /runs_on must be one line/);
  }
});

test("forms: ref, ref_url, origin, ids, channel, times, and no unknown field", () => {
  for (const ok of ["#42", "GH-42", "proj:12", "v1.2_3"]) assert.equal(checkEntry(base({ ref: ok })).ref, ok);
  for (const bad of ["a b", "-x", "x/y", "[x]", "x(1)"]) refused(base({ ref: bad }), /ref must be/);
  for (const bad of ["http://example.com/x", "https://", "ftp://example.com", "https://exa mple.com", "https://example.com/(x)", "https://example.com/[x]", "javascript:alert(1)"]) {
    refused(base({ ref_url: bad }), /ref_url must be an https/);
  }
  for (const bad of ["https://x", `${CHAT}://message?channel=${CH}&id=${"g".repeat(64)}`, `${CHAT}://message?channel=${CH}`, `${CHAT}://message?id=${ROOT}&channel=${CH}`, `${CHAT}://message?channel=${CH}&id=${ROOT}&x=1`]) {
    refused(base({ origin: bad }), /origin must be a Buzz message link/);
  }
  refused(base({ root: "AB".repeat(32) }), /root must be an event id/);
  refused(base({ reply: "x" }), /reply must be an event id/);
  refused(base({ channel: "a/b" }), /channel must be a channel id/);
  refused(base({ opened_at: "2026-12-07 10:00:00" }), /opened_at must be a UTC time/);
  refused(base({ closed_at: "2026-13-45T99:00:00Z" }), /closed_at must be a UTC time/);
  refused(base({ opened_at: undefined }), /opened_at is required/);
  refused(base({ title: "   " }), /title is required/);
  refused(base({ title: 7 }), /title must be text/);
  refused(base({ secret: "x" }), /a field the index does not know/);
  refused(base({ reviewer: "Grace" }), /reviewer and runs_on need an assignee/);
  refused(base({ runs_on: "box" }), /reviewer and runs_on need an assignee/);
  refused(null, /an entry must be an object/);
  refused([], /an entry must be an object/);
});

test("an origin is kept in its one normal form, from either link", () => {
  const want = `${CHAT}://message?channel=${CH}&id=${ROOT}`;
  assert.equal(parseOrigin(`${CHAT}://channel/${CH}/${ROOT.toUpperCase()}`).link, want);
  assert.equal(parseOrigin(` ${want} `).link, want);
  const threaded = parseOrigin(`${CHAT}://message?channel=${CH}&id=${ROOT}&thread=${ROOT2}`);
  assert.deepEqual(threaded, { link: `${want}&thread=${ROOT2}`, channel: CH, id: ROOT, thread: ROOT2 });
  assert.equal(checkEntry(base({ origin: `${CHAT}://channel/${CH}/${ROOT}` })).origin, want);
});

test("the root: the title, then the staffing line with an assignee; within the root limit, always", () => {
  assert.equal(rootText(base()), "Fix the login timeout");
  assert.equal(rootText(base({ assignee: "Ada" })), "Fix the login timeout\nAssignee: Ada");
  assert.equal(rootText(base({ assignee: "Ada", reviewer: "Grace" })), "Fix the login timeout\nAssignee: Ada (reviewer: Grace)");
  assert.equal(rootText(base({ assignee: "Ada", runs_on: "build box" })), "Fix the login timeout\nAssignee: Ada, build box");
  assert.equal(rootText(base({ assignee: "Ada", reviewer: "Grace", runs_on: "build box" }), "Owner"), "Fix the login timeout\nOwner: Ada (reviewer: Grace), build box");
  assert.equal(rootText(base({ reviewer: "Grace" })), "Fix the login timeout", "no staffing line without an assignee");
  // The longest root the fields allow is within 5 lines and 400 characters.
  const longest = rootText(checkEntry(base({ title: "t".repeat(120), assignee: "z".repeat(64), reviewer: "r".repeat(64), runs_on: "o".repeat(64) })), "L".repeat(32));
  assert.deepEqual(measureRoot(longest), { lines: 2, chars: 362 });
  checkRootSize(longest);
});

test("the root limit, measured as the hook measures it: 5 non-empty lines and 400 code points", () => {
  checkRootSize("a\n\n b\nc\n  \nd\ne");
  assert.throws(() => checkRootSize("a\nb\nc\nd\ne\nf"), /6 lines and 11 characters, over the root limit \(5 lines, 400 characters\)/);
  checkRootSize("🙂".repeat(400));
  assert.throws(() => checkRootSize("🙂".repeat(401)), /401 characters/);
  // Every line break Python's splitlines knows splits a line here too.
  assert.equal(measureRoot("a\u2028b\u2029c\u0085d\u000be\u000cf\u001cg").lines, 7);
  assert.equal(measureRoot("a\r\nb").lines, 2);
});

test("the first reply: the ref and the origin on lines of their own, then the detail", () => {
  const url = "https://example.com/issues/42";
  const origin = `${CHAT}://message?channel=${CH}&id=${ROOT}`;
  assert.equal(replyText(base(), "Do it."), "Do it.");
  assert.equal(replyText(base({ ref: "GH-42", ref_url: url, origin }), "Do it."), `Ref: [GH-42](${url})\nFrom: ${origin}\n\nDo it.`);
  assert.equal(replyText(base({ ref: "GH-42" }), "Do it."), "Ref: GH-42\n\nDo it.");
  assert.equal(replyText(base({ ref_url: url }), "Do it."), `Ref: ${url}\n\nDo it.`);
  assert.throws(() => detailField("  "), /detail is required/);
  assert.throws(() => detailField(undefined), /detail is required/);
  assert.throws(() => detailField("x".repeat(32 * 1024 + 1)), /longer than 32768 bytes/);
  assert.equal(detailField(" text \n"), "text");
});

test("the settings: the label (default Assignee) and the task channel", () => {
  assert.equal(labelSetting(undefined), DEFAULT_LABEL);
  assert.equal(labelSetting(" Owner "), "Owner");
  assert.equal(labelSetting("Zuständig"), "Zuständig");
  for (const bad of ["", "a/b", "x".repeat(33), "-x", "Owner:", "nsec1" + "q".repeat(58)]) assert.throws(() => labelSetting(bad), /BUZZ_TASK_ASSIGNEE_LABEL must be/, bad);
  assert.equal(channelSetting(undefined), undefined);
  assert.equal(channelSetting(CH), CH);
  for (const bad of ["a b", "x/y", "x".repeat(65)]) assert.throws(() => channelSetting(bad), /BUZZ_TASK_CHANNEL must be a channel id/);
});

test("the file: one per relay and key, schema v1, owner-only, written by a rename, nothing left behind", async () => {
  const dir = join(WORK, "state");
  const a = indexFileFor(dir, "wss://relay.example", "11".repeat(32));
  assert.notEqual(a, indexFileFor(dir, "wss://relay.example", "22".repeat(32)));
  assert.notEqual(a, indexFileFor(dir, "wss://other.example", "11".repeat(32)));
  assert.match(a, /\/tasks-[0-9a-f]{16}\.json$/);
  const index = new TaskIndex(a);
  assert.deepEqual(index.read(), { tasks: [], dropped: 0 });
  await index.change((tasks) => ({ tasks: [...tasks, base({ assignee: "Ada" })] }));
  const data = JSON.parse(readFileSync(a, "utf8"));
  assert.deepEqual(data, { version: 1, tasks: [base({ assignee: "Ada" })] });
  assert.equal(statSync(a).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dir), [a.split("/").pop()], "no temp file left");
});

test("a bad entry is never written: the write is refused and the file stays as it was", async () => {
  const file = join(WORK, "refuse", "tasks.json");
  const index = new TaskIndex(file);
  await index.change(() => ({ tasks: [base()] }));
  const before = readFileSync(file, "utf8");
  for (const bad of [base({ root: ROOT2, title: "src/app.js" }), base({ root: ROOT2, assignee: "x\ny" }), { ...base({ root: ROOT2 }), extra: 1 }, base()]) {
    await assert.rejects(index.change((tasks) => ({ tasks: [...tasks, bad] })), TaskError);
    assert.equal(readFileSync(file, "utf8"), before);
  }
  assert.throws(() => index.write([base(), base()]), /a root twice/);
});

test("reading: a bad entry is left out, counted and not written back; a file that is not JSON or of another version is refused and never written over", async () => {
  const dir = join(WORK, "read");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "tasks.json");
  writeFileSync(file, JSON.stringify({ version: 1, tasks: [base(), base({ root: ROOT2, title: "a/b" }), base(), "x"] }));
  assert.deepEqual(new TaskIndex(file).read(), { tasks: [base()], dropped: 3 });
  // Not written back: the next change writes the file without them.
  await new TaskIndex(file).change((tasks) => ({ tasks }));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).tasks, [base()]);
  assert.deepEqual(new TaskIndex(file).read(), { tasks: [base()], dropped: 0 });
  for (const body of ["{not json", JSON.stringify({ version: 2, tasks: [] }), JSON.stringify({ version: 1 }), "null"]) {
    writeFileSync(file, body);
    const index = new TaskIndex(file);
    assert.throws(() => index.read(), (err) => err instanceof TaskError && /left as it is/.test(err.message));
    await assert.rejects(index.change((tasks) => ({ tasks: [...tasks, base()] })), /left as it is/);
    assert.equal(readFileSync(file, "utf8"), body, "never written over");
  }
});

test("changes run one at a time, each on the file as the last one left it", async () => {
  const index = new TaskIndex(join(WORK, "queue", "tasks.json"));
  const ids = Array.from({ length: 12 }, (_, i) => i.toString(16).padStart(2, "0").repeat(32));
  await Promise.all(
    ids.map((root) =>
      index.change(async (tasks) => {
        await new Promise((r) => setTimeout(r, Math.random() * 5));
        return { tasks: [...tasks, base({ root })] };
      }),
    ),
  );
  assert.deepEqual(index.read().tasks.map((t) => t.root).sort(), [...ids].sort());
  // A change that fails leaves the queue running.
  await assert.rejects(index.change(() => { throw new TaskError("no"); }), /no/);
  await index.change((tasks) => ({ tasks: tasks.slice(1) }));
  assert.equal(index.read().tasks.length, ids.length - 1);
  assert.equal(existsSync(join(WORK, "queue")), true);
});

test("bounded: past the most entries the oldest closed go first; with none closed it refuses", () => {
  const id = (i) => i.toString(16).padStart(64, "0");
  const open = Array.from({ length: MAX_TASKS }, (_, i) => base({ root: id(i) }));
  assert.throws(() => bounded([...open, base({ root: id(MAX_TASKS) })]), /holds 1000 open tasks/);
  const some = open.map((t, i) => (i < 3 ? { ...t, closed_at: `2026-12-0${3 - i}T00:00:00Z` } : t));
  const kept = bounded([...some, base({ root: id(MAX_TASKS) })]);
  assert.equal(kept.length, MAX_TASKS);
  assert.ok(!kept.some((t) => t.root === id(2)), "the oldest closed went first");
  assert.ok(kept.some((t) => t.root === id(0)) && kept.some((t) => t.root === id(1)));
});

test("openTask with a stand-in relay: the root limit is held in code, before anything is posted", async () => {
  const { openTask } = await import("../src/task.mjs");
  const published = [];
  const client = {
    query: async () => [],
    publish: async (t) => {
      published.push(t);
      return { ...t, id: (published.length).toString(16).padStart(64, "0") };
    },
  };
  const forms = { open: { content: "⭕" }, done: { content: "✅" }, emergency: { content: "🚨" } };
  const index = new TaskIndex(join(WORK, "stand-in", "tasks.json"));
  const self = "99".repeat(32);
  // A label no setting would give, so that the root passes 400 characters.
  await assert.rejects(
    openTask(client, { index, self, forms, label: "L".repeat(300), defaultChannel: CH, args: { title: "t".repeat(100), detail: "d", assignee: "Ada" } }),
    /over the root limit \(5 lines, 400 characters\)/,
  );
  assert.deepEqual(published, [], "nothing was posted");
  assert.equal(existsSync(join(WORK, "stand-in")), false, "nothing was recorded");
  const r = await openTask(client, { index, self, forms, label: "Assignee", defaultChannel: CH, args: { title: "Fix it", detail: "d", assignee: "Ada" } });
  assert.equal(published[0].content, "Fix it\nAssignee: Ada");
  assert.deepEqual(r.problems, []);
  assert.equal(index.read().tasks.length, 1);
});
