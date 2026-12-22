// restore.mjs: a hosted agent brought back on a new box. The run and its nonce from the boot answer; a one-time identity whose recipient is sent once; the pack, which the
// restore workflow re-encrypted to it, downloaded, opened, unpacked and moved into the data folder; done; and the identity and the run gone. Made-up values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";

const data = mkdtempSync(join(tmpdir(), "gp-restore-"));
const out = mkdtempSync(join(tmpdir(), "gp-restore-out-"));
process.env.GP_DATA = data;
const { L, GPDIR } = await import("../layout.mjs");
const { pack } = await import("../backup.mjs");
const { decryptStream, encryptStream, newIdentity, recipientOf } = await import("../age.mjs");
const { runRestore, restoreOf } = await import("../restore.mjs");
const { fakeOrder } = await import("./fake-order.mjs");
test.after(() => { rmSync(data, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); });
const put = (rel, text) => { mkdirSync(dirname(join(data, rel)), { recursive: true }); writeFileSync(join(data, rel), text); };

const OPERATOR = newIdentity();
const RUN = "ab".repeat(16);
const NONCE = "cd".repeat(32);

test("the boot answer's restore is taken only in its shape", () => {
  assert.deepEqual(restoreOf({ run: RUN, nonce: NONCE }), { run: RUN, nonce: NONCE });
  for (const bad of [null, {}, { run: RUN }, { run: "x", nonce: NONCE }, { run: RUN, nonce: "x" }]) assert.equal(restoreOf(bad), null);
});

test("a restore: the recipient sent once with the nonce, the pack opened and moved in, done, and nothing of the run left", async () => {
  // The old box's state, packed as a backup is: encrypted to the operator's backup key.
  put("work/agent/notes/restore-marker.md", "the marker note\n");
  put(".claude/projects/-data-work-agent/memory/MEMORY.md", "- remembered\n");
  mkdirSync(GPDIR, { recursive: true });
  writeFileSync(L.backup, JSON.stringify({ recipient: recipientOf(OPERATOR) }));
  const backup = join(out, "kept.age");
  await pack({ out: backup });
  // The new box: the agent's key and hosted state, the new box's own empty home, and the run from its boot answer.
  rmSync(join(data, "work"), { recursive: true, force: true });
  rmSync(join(data, ".claude"), { recursive: true, force: true });
  put("work/agent/CLAUDE.md", "# Core Memory\n");
  const order = await fakeOrder();
  order.restore = { run: RUN, nonce: NONCE };
  writeFileSync(L.key, order.agentSecretKey + "\n", { mode: 0o600 });
  writeFileSync(L.hosted, JSON.stringify({ order_url: order.origin, agent_pubkey: order.agentPubkey }));
  writeFileSync(L.restoreRun, JSON.stringify({ run: RUN, nonce: NONCE }));
  // The workflow's part: once the box sent its recipient, the backup is opened with the operator's key and re-encrypted to it, and served.
  let served = null;
  const file = createServer((req, res) => { res.writeHead(served ? 200 : 404); res.end(served ?? ""); });
  await new Promise((r) => file.listen(0, "127.0.0.1", r));
  const sleep = async () => {
    if (order.restoreRecipient && !served) {
      served = await buffer(Readable.from([readFileSync(backup)]).pipe(decryptStream(OPERATOR)).pipe(encryptStream(order.restoreRecipient)));
      order.restoreUrl = `http://127.0.0.1:${file.address().port}/pack`;
    }
  };
  try {
    const r = await runRestore({ sleep });
    assert.equal(r.state, "done");
  } finally { await new Promise((r) => file.close(r)); await order.close(); }
  assert.equal(readFileSync(join(data, "work/agent/notes/restore-marker.md"), "utf8"), "the marker note\n", "the marker is back");
  assert.equal(order.restoreMarker, createHash("sha256").update("the marker note\n").digest("hex"), "and its hash is what done says");
  assert.equal(readFileSync(join(data, ".claude/projects/-data-work-agent/memory/MEMORY.md"), "utf8"), "- remembered\n");
  assert.equal(order.restoreDone, true);
  assert.ok(order.restoreRecipient.startsWith("age1"));
  for (const gone of [L.restoreRun, L.restoreIdentity, join(GPDIR, "restore-in")]) assert.ok(!existsSync(gone), `${gone} is left`);
  assert.ok(!served.includes(Buffer.from("the marker note")), "the pack was encrypted on the way");
});

test("no run is no restore", async () => {
  rmSync(L.restoreRun, { force: true });
  assert.deepEqual(await runRestore(), { state: "none" });
});
