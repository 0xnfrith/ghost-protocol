// The backup that an agent makes when its work ends is not cut off by the stop of its box. The pulse says `idle` and then starts the run, and its next look is seconds away; an order service that stops a box whose last
// word is not `busy`, and whose owner wrote long ago, could stop it in between. So the run says `busy` itself as it begins to work (backuprun.mjs), and the pulse says `idle` again after it.
// The real `gp backup run` runs here, as its own process. Made-up values only; it needs GNU tar, as the image has it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

const data = mkdtempSync(join(tmpdir(), "gp-backup-cut-off-"));
process.env.GP_DATA = data;
const { GPDIR, L } = await import("../layout.mjs");
const { pulse, reportStatus, setStartBackup, startBackup } = await import("../hosted.mjs");
const { newIdentity, recipientOf } = await import("../age.mjs");
const { fakeOrder } = await import("./fake-order.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const QUIET_MS = 10 * 60_000;
const env = {};

// An agent that worked on its owner's message for `minutes`, and is done: its box says so, and backs up. The order service's look, which comes once a minute, comes while the pack goes up.
async function jobOf(minutes) {
  for (const f of readdirSync(data)) rmSync(join(data, f), { recursive: true, force: true });
  const order = await fakeOrder();
  const lastMessage = Date.now() - minutes * 60_000;
  const objects = new Map();
  let stopped = false;
  // The order service's look by its quiet rule. A box that is stopped has no process left, the backup's included.
  const look = () => {
    if (order.statuses.at(-1) === "busy" || Date.now() - lastMessage < QUIET_MS) return;
    process.kill(JSON.parse(readFileSync(L.backupLock, "utf8")).pid, "SIGKILL");
    stopped = true;
  };
  const bucket = createServer(async (req, res) => {
    const body = await buffer(req);
    if (req.method === "PUT") {
      look();
      if (stopped) return req.socket.destroy();
      objects.set(req.url, body);
    }
    res.writeHead(objects.has(req.url) ? 200 : 404).end(req.method === "GET" ? objects.get(req.url) : undefined);
  });
  await new Promise((r) => bucket.listen(0, "127.0.0.1", r));
  const recipient = recipientOf(newIdentity());
  order.backupKey = {
    key: { accessKeyId: "made-up", secretAccessKey: "made-up", sessionToken: "made-up" }, bucket: "example-agents", endpoint: `http://127.0.0.1:${bucket.address().port}`,
    prefixes: ["daily/0123456789abcdef/", "weekly/0123456789abcdef/"], recipient,
  };
  mkdirSync(join(data, "work/agent/notes"), { recursive: true });
  mkdirSync(GPDIR, { recursive: true });
  writeFileSync(join(data, "work/agent/notes/job.md"), "what the job made\n");
  writeFileSync(L.key, order.agentSecretKey + "\n", { mode: 0o600 });
  writeFileSync(L.hosted, JSON.stringify({ order_url: order.origin, agent_pubkey: order.agentPubkey }));
  writeFileSync(L.backup, JSON.stringify({ recipient }));
  try {
    setStartBackup(startBackup); // the real one: `gp backup run`, a process of its own
    await reportStatus("busy", { env });
    assert.equal((await pulse({ env })).backup, "started", "an agent whose work ended starts a backup run");
    for (let i = 0; i < 1200 && !stopped && !order.backupsDone; i++) await new Promise((r) => setTimeout(r, 50));
    for (let i = 0; i < 200 && existsSync(L.backupLock) && !stopped; i++) await new Promise((r) => setTimeout(r, 50));
    const backups = order.backupsDone?.length ?? 0;
    // The next look of the pulse, with the run over: the agent is idle, and its box may sleep. No second run is made here, so that none is left when the next case begins.
    setStartBackup(() => "started");
    if (!stopped) await pulse({ env });
    return { stopped, backups, last: order.statuses.at(-1) };
  } finally {
    await order.close();
    await new Promise((r) => (bucket.close(r), bucket.closeAllConnections()));
  }
}

test("after a job of three minutes the agent's backup is made, and then its box may sleep", async () => {
  assert.deepEqual(await jobOf(3), { stopped: false, backups: 1, last: "idle" });
});

test("after a job of forty minutes too", async () => {
  const r = await jobOf(40);
  assert.equal(r.stopped, false, "the box was put to sleep in the middle of the backup it had just started, because it had said `idle` and nothing else: the forty minutes of work are in no backup");
  assert.deepEqual(r, { stopped: false, backups: 1, last: "idle" });
});
