// A file that goes away while the agent is packed does not cost the agent its backup (backup.mjs `onlyGone`). A pack is read while the agent runs, so a build that goes on by itself, or git's own
// clean-up, may delete a file between the list and tar's look at it. GNU tar packs all the others and ends with 2, and the pack is good.
// The whole run is the real one, against a stand-in order service and bucket. A `nice` first on the PATH deletes the file and then starts the real one, so the file goes at the same
// moment each time. Made-up values only; it needs GNU tar, as the image has it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";

const data = mkdtempSync(join(tmpdir(), "gp-vanishing-"));
const bin = mkdtempSync(join(tmpdir(), "gp-vanishing-bin-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { onlyGone, unpack } = await import("../backup.mjs");
const { runBackup } = await import("../backuprun.mjs");
const { newIdentity, recipientOf } = await import("../age.mjs");
const { fakeOrder } = await import("./fake-order.mjs");

const ID = newIdentity();
const PAGE = join(data, "work/repos/shop/build/page-4f1c.tmp");
const objects = new Map(); // the stand-in bucket: what was put, by its path
const bucket = createServer(async (req, res) => {
  const body = await buffer(req);
  if (req.method === "PUT") objects.set(req.url, body);
  res.writeHead(objects.has(req.url) ? 200 : 404).end(req.method === "GET" ? objects.get(req.url) : undefined);
});
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
let order;

test.before(async () => {
  order = await fakeOrder();
  await new Promise((r) => bucket.listen(0, "127.0.0.1", r));
  order.backupKey = {
    key: { accessKeyId: "made-up", secretAccessKey: "made-up", sessionToken: "made-up" }, bucket: "example-agents", endpoint: `http://127.0.0.1:${bucket.address().port}`,
    prefixes: ["daily/0123456789abcdef/", "weekly/0123456789abcdef/"], recipient: recipientOf(ID),
  };
  put(L.key, order.agentSecretKey + "\n");
  put(L.hosted, JSON.stringify({ order_url: order.origin, agent_pubkey: order.agentPubkey }));
  put(L.backup, JSON.stringify({ recipient: recipientOf(ID) }));
  writeFileSync(join(bin, "nice"), `#!/bin/sh\n[ ! -f '${join(bin, "build-goes-on")}' ] || rm '${PAGE}'\nPATH=\${PATH#*:}\nexec nice "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
});
test.after(async () => { await order.close(); await new Promise((r) => bucket.close(r)); for (const d of [data, bin]) rmSync(d, { recursive: true, force: true }); });

/** One day's backup run, after a day's work; `goes`: the build deletes its page once the pack has begun. How it ended, and a file as that day's backup brings it back. */
async function day(date, { goes }) {
  put(join(data, "work/agent/notes/today.md"), `the plan of ${date}\n`);
  put(join(data, "work/repos/shop/src/shop.js"), `// the shop of ${date}\n`);
  put(PAGE, "half a page\n");
  if (goes) writeFileSync(join(bin, "build-goes-on"), "");
  const run = await runBackup({ now: () => new Date(`${date}T18:00:00Z`) }).catch((e) => ({ state: `${e.code}: ${e.message}` }));
  const pack = objects.get(`/example-agents/daily/0123456789abcdef/${date}.age`);
  const into = join(bin, date);
  if (pack) {
    put(`${into}.age`, pack);
    await unpack({ in: `${into}.age`, into, identity: ID });
  }
  return { state: run.state, back: (rel) => readFileSync(join(into, rel), "utf8") };
}

test("control: a day on which no file goes away is backed up", async () => {
  const { state, back } = await day("2026-12-14", { goes: false });
  assert.equal(state, "backed-up");
  assert.equal(back("work/agent/notes/today.md"), "the plan of 2026-12-14\n");
  assert.equal(back("work/repos/shop/build/page-4f1c.tmp"), "half a page\n");
});

test("a day on which a build deletes one temporary file while the agent is packed is backed up all the same, with all the other files", async () => {
  const { state, back } = await day("2026-12-15", { goes: true });
  assert.ok(!existsSync(PAGE), "the file went away during the pack");
  assert.equal(state, "backed-up", "one temporary file went away while the agent was packed, and that run made no backup: with no more work that day there is none, and if the box is lost, the owner loses the day's work");
  assert.equal(back("work/agent/notes/today.md"), "the plan of 2026-12-15\n");
  assert.equal(back("work/repos/shop/src/shop.js"), "// the shop of 2026-12-15\n");
});

test("tar's own words: files that were gone or changed are no failure, and one line of anything else is", () => {
  const last = "tar: Exiting with failure status due to previous errors";
  const gone = "tar: work/a: Cannot stat: No such file or directory";
  for (const ok of [[gone, last], ["tar: work/b: Cannot open: No such file or directory", last], [gone, "tar: work/c: file changed as we read it", "tar: work/d: File removed before we read it", "tar: work/e: File shrank by 12 bytes; padding with zeros", last]]) assert.equal(onlyGone(ok.join("\n") + "\n"), true, ok[0]);
  for (const bad of [[], [last], [gone, "tar: work/f: Cannot open: Permission denied", last], [gone, "tar: work/g: Read error at byte 0, while reading 512 bytes: Input/output error", last], ["tar: -: Cannot write: No space left on device"], [gone, "nice: something else"]]) assert.equal(onlyGone(bad.join("\n") + "\n"), false, bad.join("|"));
});
