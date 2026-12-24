// The storage tools (storagetool.mjs) and their skills (storageskills.mjs): each skill agrees with its tool, field for field and action for action; the upload sends what its link signed and says
// done; save never writes over a file and leaves nothing when it fails; the other actions are the service's; and the profile tool's server lists the two tools, their skills and its instructions only
// for an agent whose order service gives it storage. The order service and R2 are one fake fetch; keys are made at run time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-storagetool-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { writeJson, readJson } = await import("../files.mjs");
const st = await import("../storagetool.mjs");
const sk = await import("../storageskills.mjs");
const { handlersFor } = await import("../profiletool.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const secret = generateSecretKey();
const PK = getPublicKey(secret);
const ORDER = "https://content-api.example";
const R2 = "https://acct.r2.cloudflarestorage.com";
const work = join(data, "work");
mkdirSync(join(work, "media"), { recursive: true });
mkdirSync(join(L.key, ".."), { recursive: true });
const ID = "0123456789abcdef0123456789abcdef";

function setUp({ storage = true } = {}) {
  writeFileSync(L.key, Buffer.from(secret).toString("hex") + "\n", { mode: 0o600 });
  writeJson(L.hosted, { order_url: ORDER, agent_pubkey: PK, booted_at: "2027-01-01T00:00:00.000Z", storage });
}

// The order service's storage route and R2, as one fetch: `files` are the service's rows, `objects` R2's bytes; `seen` every request as it came.
function fake({ answer } = {}) {
  const seen = [];
  const objects = new Map();
  const files = new Map();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body;
    seen.push({ url: u.href, method: init.method, headers: init.headers ?? {}, body: typeof body === "string" ? JSON.parse(body) : body });
    if (u.origin === R2) {
      const key = u.pathname.slice(1);
      if (init.method === "PUT") {
        objects.set(key, Buffer.from(body));
        return new Response(null, { status: 200 });
      }
      if (!objects.has(key)) return new Response(null, { status: 404 });
      return new Response(objects.get(key), { status: 200 });
    }
    assert.equal(u.href, `${ORDER}${st.ROUTE}`);
    assert.match(init.headers.authorization, /^Nostr /, "every call is signed by the agent");
    const req = JSON.parse(body);
    if (answer) return answer(req);
    const reply = (status, b) => new Response(JSON.stringify(b), { status });
    const f = files.get(req.id);
    switch (req.op) {
      case "put": {
        const file = { id: ID, name: req.name, size: req.size, contentType: req.contentType, state: "pending", createdAt: 1, shares: [] };
        files.set(ID, file);
        return reply(200, { ok: true, file, link: { method: "PUT", url: `${R2}/${ID}?sig=1`, headers: { "content-length": String(req.size), "content-type": req.contentType }, expiresAt: 2 } });
      }
      case "done":
        if (!objects.has(`${ID}`)) return reply(409, { ok: false, error: "conflict" });
        f.state = "stored";
        return reply(200, { ok: true, file: f });
      case "get":
        return f ? reply(200, { ok: true, file: f, link: { method: "GET", url: `${R2}/${ID}?sig=2`, expiresAt: 3 } }) : reply(404, { ok: false, error: "not_found" });
      case "share":
        return reply(200, { ok: true, file: f, share: { url: `${ORDER}/v1/shared/${"ab".repeat(32)}`, expiresAt: Date.UTC(2027, 0, 8) } });
      case "unshare":
        return reply(200, { ok: true, revoked: 2 });
      case "delete":
        files.delete(req.id);
        return reply(200, { ok: true, deleted: req.id });
      case "list":
        return reply(200, { ok: true, files: [...files.values()], used: { files: files.size, bytes: 3 }, limits: { fileBytes: 10, totalBytes: 20, files: 5, shareDays: { default: 7, max: 30 } } });
    }
    return reply(400, { ok: false, error: "bad_request" });
  };
  return { seen, objects, files, fetchImpl, calls: () => seen.filter((s) => s.url.startsWith(ORDER)).map((s) => s.body) };
}
const fileOpts = { root: work, mounts: new Set() };

test("each skill agrees with its tool: its tool, its fields and its actions, in its frontmatter and in its first step's words", () => {
  const all = sk.skills();
  assert.deepEqual(all.map((s) => s.name), ["uploadStorage", "downloadStorage"]);
  for (const s of all) {
    const tool = st.TOOLS.find((t) => t.name === s.tool);
    assert.ok(tool, `${s.name} names a tool there is`);
    assert.equal(s.name, tool.name);
    assert.deepEqual(s.fields, Object.keys(tool.inputSchema.properties), `${s.name}: the fields`);
    const first = s.text.slice(s.text.indexOf("## 1."), s.text.indexOf("## 2."));
    assert.match(first, /check that this skill and the tool agree/, "the first step is the check");
    assert.ok(first.includes(`exactly these fields: ${s.fields.map((f) => `\`${f}\``).join(", ")}`), `${s.name}'s first step names the fields`);
    for (const f of s.fields) assert.ok(s.text.slice(s.text.indexOf("## 2.")).includes(`\`${f}\``), `${s.name} says what ${f} does`);
    assert.ok(tool.description.includes(sk.uriOf(tool.name)), "the tool's description sends the agent to its skill");
  }
  const down = all[1];
  assert.deepEqual(down.actions, st.DOWNLOAD.inputSchema.properties.action.enum, "the actions");
  assert.ok(down.text.includes(`exactly one of ${down.actions.map((a) => `\`${a}\``).join(", ")}`), "the first step names the actions");
  for (const a of down.actions) assert.match(down.text, new RegExp(`^- \`${a}\``, "m"), `the skill says what ${a} does`);
  assert.match(down.description, /list|share|delete/, "and its description says it is not only a download");
  assert.match(down.text, /not only a download: it also lists, shares, turns share links off, and deletes/);
  for (const s of all) assert.doesNotMatch(s.text, /\b(7|30) days\b/, "the limits are the service's data, and the skill sends the agent to list for them");
});

test("the upload sends the file with the type its link signed, says done, and shares when asked; nothing goes out for a file it may not read", async () => {
  setUp();
  const f = fake();
  const path = join(work, "media", "Report Q1.pdf");
  writeFileSync(path, "pdf!");
  const out = await st.upload({ path, share: true, shareDays: 3 }, { fetchImpl: f.fetchImpl, fileOpts });
  assert.deepEqual(f.calls(), [{ op: "put", name: "Report Q1.pdf", size: 4, contentType: "application/pdf" }, { op: "done", id: ID }, { op: "share", id: ID, days: 3 }]);
  const put = f.seen.find((s) => s.method === "PUT");
  assert.deepEqual([put.headers, Buffer.from(put.body).toString()], [{ "content-type": "application/pdf" }, "pdf!"], "the signed type, and the bytes (fetch sends their length)");
  assert.deepEqual(out, { file: { id: ID, name: "Report Q1.pdf", size: 4, contentType: "application/pdf", state: "stored", openShareLinks: [] }, share: { url: `${ORDER}/v1/shared/${"ab".repeat(32)}`, endsAt: "2027-01-08T00:00:00.000Z" } });
  // Refused before any call.
  const g = fake();
  const outside = join(data, "elsewhere.txt");
  writeFileSync(outside, "x");
  const linked = join(work, "media", "linked.txt");
  linkSync(path, linked);
  for (const [input, words] of [[{ path: outside }, /outside the folders/], [{ path: linked }, /hard link/], [{ path: "relative.txt" }, /full path/], [{ path: join(work, "media") }, /not a file/], [{ path, shareDays: 2 }, /shareDays is for share: true/], [{ path, share: "yes" }, /true or false/], [{ path, extra: 1 }, /path, share and shareDays only/]]) {
    await assert.rejects(st.upload(input, { fetchImpl: g.fetchImpl, fileOpts }), words, JSON.stringify(input));
  }
  assert.equal(g.seen.length, 0, "nothing was sent for any of them");
});

test("a share that fails after the upload keeps the file's id: no error, the file and shareError", async () => {
  setUp();
  let shares = 0;
  const base = fake();
  const f = fake({
    answer: (req) => {
      if (req.op === "share") {
        shares++;
        return new Response(JSON.stringify({ ok: false, error: "unavailable" }), { status: 503 });
      }
      return base.fetchImpl(`${ORDER}${st.ROUTE}`, { method: "POST", headers: { authorization: "Nostr x" }, body: JSON.stringify(req) });
    },
  });
  // The fake's R2 side is its own: the upload's bytes go to base's store, where its done looks.
  const fetchImpl = (url, init) => (new URL(url).origin === R2 ? base.fetchImpl(url, init) : f.fetchImpl(url, init));
  writeFileSync(join(work, "media", "s.txt"), "s");
  const out = await st.upload({ path: join(work, "media", "s.txt"), share: true }, { fetchImpl, fileOpts });
  assert.equal(shares, 1);
  assert.deepEqual([out.file.id, out.file.state, out.share], [ID, "stored", undefined]);
  assert.match(out.shareError, new RegExp(`^the file is stored, but its share link was not made \\(.*\\): make it with downloadStorage, action share, id ${ID}$`));
  const r = await st.runTool("uploadStorage", { path: join(work, "media", "s.txt"), share: true }, { fetchImpl, fileOpts });
  assert.equal(r.isError, undefined, "the tool's answer is no error: it carries the id");
  assert.match(r.content[0].text, new RegExp(`"id": "${ID}"`));
});

test("the service's refusals are plain words, never its own; a link of another size or kind is not used", async () => {
  setUp();
  const path = join(work, "media", "a.txt");
  writeFileSync(path, "abc");
  for (const [status, error, words] of [[409, "over_limit", /over your storage's limits/], [403, "forbidden", /has no storage/], [401, "unauthorized", /did not recognise this agent/], [503, "unavailable", /could not do it now \(it answered 503\)/]]) {
    const f = fake({ answer: () => new Response(JSON.stringify({ ok: false, error, detail: "SECRET words of the service" }), { status }) });
    await assert.rejects(st.upload({ path }, { fetchImpl: f.fetchImpl, fileOpts }), (err) => words.test(err.message) && !err.message.includes("SECRET"));
  }
  const otherSize = fake({ answer: (req) => new Response(JSON.stringify({ ok: true, file: { id: ID }, link: { method: "PUT", url: `${R2}/x`, headers: { "content-length": "999", "content-type": "text/plain" } } }), { status: 200 }) });
  await assert.rejects(st.upload({ path }, { fetchImpl: otherSize.fetchImpl, fileOpts }), /another size/);
  const plain = fake({ answer: () => new Response(JSON.stringify({ ok: true, file: { id: ID }, link: { method: "PUT", url: "http://acct.example/x", headers: { "content-length": "3" } } }), { status: 200 }) });
  await assert.rejects(st.upload({ path }, { fetchImpl: plain.fetchImpl, fileOpts }), /another kind/);
  assert.equal(plain.seen.filter((s) => s.method === "PUT").length, 0, "an http link is never sent the bytes");
});

test("save puts the file in the workspace under its name, never over a file that is there, and leaves nothing when the bytes are short", async () => {
  setUp();
  const f = fake();
  writeFileSync(join(work, "media", "song.mp3"), "la");
  await st.upload({ path: join(work, "media", "song.mp3") }, { fetchImpl: f.fetchImpl, fileOpts });
  const first = await st.download({ action: "save", id: ID }, { fetchImpl: f.fetchImpl, root: work });
  assert.equal(first.savedTo, join(work, "media", "storage", "song.mp3"));
  assert.equal(readFileSync(first.savedTo, "utf8"), "la");
  const second = await st.download({ action: "save", id: ID }, { fetchImpl: f.fetchImpl, root: work });
  assert.equal(second.savedTo, join(work, "media", "storage", "song (1).mp3"), "a taken name is never written over");
  const into = await st.download({ action: "save", id: ID, to: `${join(work, "desk")}/` }, { fetchImpl: f.fetchImpl, root: work });
  assert.equal(into.savedTo, join(work, "desk", "song.mp3"));
  const named = await st.download({ action: "save", id: ID, to: join(work, "desk", "renamed.mp3") }, { fetchImpl: f.fetchImpl, root: work });
  assert.equal(named.savedTo, join(work, "desk", "renamed.mp3"));
  await assert.rejects(st.download({ action: "save", id: ID, to: join(data, "out") }, { fetchImpl: f.fetchImpl, root: work }), /is saved in .* only/);
  // A folder outside the work folder is refused before any folder is made, through a link too.
  const outside = join(data, "elsewhere", "deep");
  await assert.rejects(st.download({ action: "save", id: ID, to: `${outside}/` }, { fetchImpl: f.fetchImpl, root: work }), /is saved in .* only/);
  assert.equal(existsSync(join(data, "elsewhere")), false, "no folder was made outside the work folder");
  symlinkSync(data, join(work, "out-link"));
  await assert.rejects(st.download({ action: "save", id: ID, to: join(work, "out-link", "made", "x.mp3") }, { fetchImpl: f.fetchImpl, root: work }), /is saved in .* only/);
  assert.equal(existsSync(join(data, "made")), false, "nor through a link that leads out");
  rmSync(join(work, "out-link"));
  const fresh = await st.download({ action: "save", id: ID, to: `${join(work, "desk", "new", "deeper")}/` }, { fetchImpl: f.fetchImpl, root: work });
  assert.equal(fresh.savedTo, join(work, "desk", "new", "deeper", "song.mp3"), "a new folder inside it is made");
  rmSync(join(work, "desk", "new"), { recursive: true });
  f.objects.set(ID, Buffer.from("l"));
  await assert.rejects(st.download({ action: "save", id: ID, to: join(work, "desk", "short.mp3") }, { fetchImpl: f.fetchImpl, root: work }), /came back short/);
  assert.deepEqual(readdirSync(join(work, "desk")).sort(), ["renamed.mp3", "song.mp3"], "a short file leaves nothing, not even its part");
});

test("list, share, unshare and delete are the service's, and each action takes its own fields alone", async () => {
  setUp();
  const f = fake();
  writeFileSync(join(work, "media", "b.txt"), "b");
  await st.upload({ path: join(work, "media", "b.txt") }, { fetchImpl: f.fetchImpl, fileOpts });
  const list = await st.download({ action: "list" }, { fetchImpl: f.fetchImpl });
  assert.deepEqual([list.files.map((x) => x.id), list.limits.shareDays], [[ID], { default: 7, max: 30 }]);
  assert.equal((await st.download({ action: "share", id: ID, days: 2 }, { fetchImpl: f.fetchImpl })).share.url, `${ORDER}/v1/shared/${"ab".repeat(32)}`);
  assert.deepEqual(await st.download({ action: "unshare", id: ID }, { fetchImpl: f.fetchImpl }), { id: ID, linksTurnedOff: 2 });
  await assert.rejects(st.download({ action: "delete", id: ID }, { fetchImpl: f.fetchImpl }), /ask your owner first, then call it again with confirm: true/, "no delete without confirm");
  await assert.rejects(st.download({ action: "delete", id: ID, confirm: "yes" }, { fetchImpl: f.fetchImpl }), /confirm: true/, "confirm is true, nothing else");
  assert.deepEqual(await st.download({ action: "delete", id: ID, confirm: true }, { fetchImpl: f.fetchImpl }), { deleted: ID });
  assert.deepEqual(f.calls().slice(-4), [{ op: "list" }, { op: "share", id: ID, days: 2 }, { op: "unshare", id: ID }, { op: "delete", id: ID }]);
  const n = f.seen.length;
  for (const [input, words] of [[{ action: "move", id: ID }, /action is one of/], [{ action: "save" }, /id is a file's id/], [{ action: "get", id: "x" }, /action is one of/], [{ action: "list", id: ID }, /no other field/], [{ action: "share", id: ID, to: "/x" }, /to is for save only/], [{ action: "save", id: ID, days: 1 }, /days is for share only/], [{ action: "share", id: ID, days: 0 }, /days is a whole number/], [{ action: "delete", id: ID, force: true }, /action, id, to, days and confirm only/], [{ action: "share", id: ID, confirm: true }, /confirm is for delete only/], [{ action: "list", confirm: true }, /no other field/]]) {
    await assert.rejects(st.download(input, { fetchImpl: f.fetchImpl }), words, JSON.stringify(input));
  }
  assert.equal(f.seen.length, n, "a refused input sends nothing");
});

test("the server lists the storage tools, their skills and its instructions only where the agent has storage; profile_update's skill always", async () => {
  setUp({ storage: false });
  const off = await handlersFor({ free: false });
  assert.deepEqual([(await off.handlers["tools/list"]()).tools.map((t) => t.name), off.instructions, Object.keys(off.capabilities).sort()], [["profile_update"], sk.PROFILE_INSTRUCTIONS, ["extensions", "prompts", "resources", "tools"]]);
  assert.deepEqual((await off.handlers["resources/list"]()).resources.map((r) => r.uri), [sk.PROFILE_URI], "profile_update's skill alone");
  assert.deepEqual((await off.handlers["prompts/list"]()).prompts.map((p) => p.name), ["profile_update"]);
  await assert.rejects(off.handlers["resources/read"]({ uri: "skill://storage/uploadStorage" }), "no storage skill without storage");
  assert.deepEqual((await off.handlers["tools/call"]({ name: "uploadStorage", arguments: {} })).isError, true, "and does not run them");
  setUp({ storage: true });
  const on = await handlersFor({ runStorage: async (name, args) => ({ content: [{ type: "text", text: `ran ${name} ${JSON.stringify(args)}` }] }) });
  assert.deepEqual((await on.handlers["tools/list"]()).tools.map((t) => t.name), ["profile_update", "uploadStorage", "downloadStorage"]);
  assert.deepEqual(Object.keys(on.capabilities).sort(), ["extensions", "prompts", "resources", "tools"]);
  assert.match(on.instructions, /read skill:\/\/storage\/uploadStorage before you call uploadStorage/);
  assert.deepEqual((await on.handlers["resources/list"]()).resources.map((r) => [r.uri, r.mimeType]), [[sk.PROFILE_URI, "text/markdown"], ["skill://storage/uploadStorage", "text/markdown"], ["skill://storage/downloadStorage", "text/markdown"]]);
  const read = await on.handlers["resources/read"]({ uri: "skill://storage/downloadStorage" });
  assert.equal(read.contents[0].text, readFileSync(fileURLToPath(new URL("../skills/downloadStorage.md", import.meta.url)), "utf8"), "the resource is the skill file");
  assert.deepEqual((await on.handlers["prompts/list"]()).prompts.map((p) => p.name), ["profile_update", "uploadStorage", "downloadStorage"]);
  assert.equal((await on.handlers["prompts/get"]({ name: "uploadStorage" })).messages[0].content.text, sk.skills()[0].text, "the prompt is the same text");
  await assert.rejects(on.handlers["resources/read"]({ uri: "skill://storage/other" }));
  assert.equal((await on.handlers["tools/call"]({ name: "downloadStorage", arguments: { action: "list" } })).content[0].text, 'ran downloadStorage {"action":"list"}');
});

test("over stdio, as Claude Code starts it: gp profile mcp answers initialize with the instructions, and lists the tools, resources and prompts", async () => {
  setUp({ storage: true });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const gp = fileURLToPath(new URL("../gp.mjs", import.meta.url));
  const transport = new StdioClientTransport({ command: process.execPath, args: [gp, "profile", "mcp"], env: { ...process.env, GP_DATA: data }, stderr: "pipe" });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  try {
    assert.match(client.getInstructions() ?? "", /skill:\/\/storage\/downloadStorage/);
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["profile_update", "uploadStorage", "downloadStorage"]);
    assert.match(client.getInstructions() ?? "", /skill:\/\/buzz-megatech\/profile_update/);
    assert.deepEqual((await client.listResources()).resources.map((r) => r.uri), ["skill://buzz-megatech/profile_update", "skill://storage/uploadStorage", "skill://storage/downloadStorage"]);
    assert.match((await client.readResource({ uri: "skill://storage/uploadStorage" })).contents[0].text, /^---\nname: uploadStorage/);
    assert.deepEqual((await client.listPrompts()).prompts.map((p) => p.name), ["profile_update", "uploadStorage", "downloadStorage"]);
    const refused = await client.callTool({ name: "downloadStorage", arguments: { action: "nope" } });
    assert.deepEqual([refused.isError, refused.content[0].text], [true, "action is one of save, list, share, unshare, delete"]);
  } finally {
    await client.close();
  }
});
