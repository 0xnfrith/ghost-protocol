import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-status-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { CHANNEL_ENDED, channelsEnded, collect, relayFromLog } = await import("../status.mjs");
const { writeJson } = await import("../setup.mjs");
const { main } = await import("../gp.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const FIELDS = ["interface", "version", "state", "agent_pubkey", "key", "relay_url", "relay", "claude", "update", "previous_version", "error"];
const put = (p, s) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, s);
};
const run = (o = {}) => collect({ probe: async () => o.probe ?? "unreachable", claude: () => o.claude ?? true });

test("the channel's log decides the relay, since the last start only", () => {
  const log = [
    "2026-01-01T00:00:01.000Z buzz-channel: connected to wss://r",
    "2026-01-01T00:00:02.000Z buzz-channel: relay accepted AUTH",
    "2026-01-01T00:00:09.000Z buzz-channel: connected to wss://r",
    "2026-01-01T00:00:09.500Z buzz-channel: relay refused AUTH: restricted: not a relay member",
    "2026-01-01T00:00:09.600Z buzz-channel: connection closed (code 1000)",
  ].join("\n");
  assert.equal(relayFromLog(log), "refused-not-member");
  assert.equal(relayFromLog(log, "2026-01-01T00:00:10Z"), null);
  assert.equal(relayFromLog(log.split("\n").slice(0, 2).join("\n"), "2026-01-01T00:00:02Z"), "connected");
  assert.equal(relayFromLog("2026-01-01T00:00:03.000Z buzz-channel: could not open a connection to the relay"), "unreachable");
});

test("a lost connection is unreachable until the channel is in again, and a refusal stays the reason", () => {
  const line = (s, words) => `2026-01-01T00:00:0${s}.000Z buzz-channel: ${words}`;
  const lost = [line(1, "caught up: 0 stored message(s) in the window"), line(2, "connection closed (code 1006)"), line(2, "reconnecting in 1000 ms (attempt 1)")];
  assert.equal(relayFromLog(lost.join("\n")), "unreachable");
  assert.equal(relayFromLog([...lost, line(3, "relay accepted AUTH")].join("\n")), "connected");
  assert.equal(relayFromLog([line(1, "relay refused AUTH: restricted"), line(2, "reconnecting in 1000 ms (attempt 1)")].join("\n")), "refused-not-member");
});

test("the channels have ended when none of those started since the last start is there", () => {
  const proc = join(data, "proc");
  const program = (pid, ...words) => put(join(proc, String(pid), "cmdline"), words.map((w) => `${w}\0`).join(""));
  program(10, "node", "/opt/adapters/buzz/src/channel.mjs");
  program(11, "sleep", "600");
  program(12); // ended and not collected yet
  const since = "2026-01-01T00:00:05Z";
  const started = (s, pid) => `2026-01-01T00:00:${s}.000Z buzz-channel: started (pid ${pid}); watching 1 channel(s)`;
  const ended = (lines, o = {}) => channelsEnded(lines.join("\n"), since, { proc, ...o });
  assert.equal(ended([started("06", 10)]), false, "it is there");
  assert.equal(ended([started("06", 99)]), true, "it is gone");
  assert.equal(ended([started("06", 11)]), true, "another program has its pid now");
  assert.equal(ended([started("06", 12)]), true, "it ended and was not collected yet");
  assert.equal(ended([started("06", 10), started("30", 99)]), false, "a second claude's channel came and went, and the agent's own is there");
  assert.equal(ended([started("06", 98), started("30", 99)]), true, "both are gone");
  assert.equal(ended([started("02", 99)]), false, "a channel from before the last start says nothing");
  assert.equal(ended(["2026-01-01T00:00:06.000Z buzz-channel: relay accepted AUTH"]), false, "a log with no pid says nothing");
  assert.equal(ended([]), false);
  assert.equal(ended([started("30", 99)], { rotated: true }), false, "a rotated log that no longer reaches back to the start may have lost the agent's own channel");
  assert.equal(ended([started("02", 97), started("06", 99)], { rotated: true }), true, "a rotated log that does reach back");
  assert.equal(ended([started("06", 99)], { proc: join(data, "no-proc") }), false, "without /proc nothing is known");
  rmSync(proc, { recursive: true });
});

test("not set up: state error, with every field", async () => {
  const s = await run();
  assert.deepEqual(Object.keys(s), FIELDS);
  assert.equal(s.interface, 1);
  assert.equal(s.state, "error");
  assert.deepEqual(s.error, { code: "not-set-up", message: "the agent is not set up: run init" });
});

test("the states, from the volume", async () => {
  put(L.key, "11".repeat(32) + "\n");
  writeJson(L.config, { name: "A", relay_url: "wss://relay.example.com", owner: "ab".repeat(32) });
  put(L.agentState, "needs-claude 2026-01-01T00:00:00Z\n");
  // Neither the tag nor the sign-in: the tag first.
  let s = await run({ claude: false, probe: "refused-not-member" });
  assert.equal(s.state, "needs-auth-tag");
  assert.equal(s.claude, "not-active");
  assert.match(s.agent_pubkey, /^[0-9a-f]{64}$/);
  assert.equal(s.relay_url, "wss://relay.example.com");
  assert.equal((await run({ claude: false, probe: "unreachable" })).state, "needs-auth-tag");
  // A relay member needs no tag.
  assert.equal((await run({ claude: false, probe: "connected" })).state, "needs-claude");

  put(L.agentState, "running 2026-01-01T00:00:00Z\n");
  s = await run({ probe: "refused-not-member" });
  assert.equal(s.state, "needs-auth-tag");
  assert.equal(s.relay, "refused-not-member");
  put(L.tag, '["auth","x","","y"]\n');
  // The tag, no sign-in: needs-claude.
  assert.equal((await run({ claude: false, probe: "refused-not-member" })).state, "needs-claude");
  s = await run({ probe: "refused-not-member" });
  assert.equal(s.state, "connecting");
  // A refused login does not get in by waiting: the error says so, and says what the relay needs: owner attestations on, and the
  // owner a relay member. It never offers the agent as a relay member, a way that is not supported.
  assert.equal(s.error.code, "relay-refused");
  assert.match(s.error.message, /the relay must have owner attestations on \(BUZZ_ALLOW_NIP_OA_AUTH=true\), and the owner must be a relay member there/);
  assert.doesNotMatch(s.error.message, /\badd\b|this agent .* as a relay member|agent as a (relay )?member/i);
  assert.ok(s.error.message.includes(s.agent_pubkey), "the message names the agent's key");
  assert.equal((await run({ claude: false, probe: "refused-not-member" })).error, null, "needs-claude waits on the user, not the relay");
  s = await run({ probe: "unreachable" });
  assert.equal(s.state, "connecting");
  assert.equal(s.error, null, "an unreachable relay may come back");

  put(L.channelLog, "2026-01-01T00:00:05.000Z buzz-channel: relay accepted AUTH\n");
  s = await run({ probe: "unreachable" });
  assert.equal(s.relay, "connected");
  assert.equal(s.state, "running");
  assert.equal(s.error, null);
  assert.deepEqual(s.update, { available: false, version: null });

  // The channel has ended: the log's last word no longer counts, and the owner is told what to do.
  const proc = join(data, "proc");
  mkdirSync(proc);
  const deaf = () => collect({ probe: async () => "connected", claude: () => true, proc });
  put(L.channelLog, "2026-01-01T00:00:04.000Z buzz-channel: started (pid 99); watching 1 channel(s)\n2026-01-01T00:00:05.000Z buzz-channel: relay accepted AUTH\n");
  s = await deaf();
  assert.deepEqual([s.state, s.relay, s.error], ["connecting", "unreachable", { code: "channel-ended", message: CHANNEL_ENDED }]);
  assert.match(s.error.message, /restart the agent/);
  writeJson(L.updateState, { state: "updating", action: "update", from: "0.0.0", to: "9.9.9", at: new Date().toISOString() });
  s = await deaf();
  assert.deepEqual([s.state, s.error], ["updating", null], "an update stops the old agent on purpose");
  rmSync(L.updateState);
  rmSync(proc, { recursive: true });
  put(L.channelLog, "2026-01-01T00:00:05.000Z buzz-channel: relay accepted AUTH\n");

  writeJson(L.updateAvailable, { version: "9.9.9" });
  put(L.previousVersion, "0.0.1\n");
  s = await run();
  assert.deepEqual(s.update, { available: true, version: "9.9.9", image: null, digest: null }, "a test's offer without a pin");
  const pin = "ghcr.io/0xnfrith/ghost-protocol:9.9.9@sha256:" + "ab".repeat(32);
  writeJson(L.updateAvailable, { version: "9.9.9", image: pin, digest: "sha256:" + "ab".repeat(32) });
  s = await run();
  assert.deepEqual(s.update, { available: true, version: "9.9.9", image: pin, digest: "sha256:" + "ab".repeat(32) }, "pinned by digest");
  writeJson(L.updateAvailable, { version: "9.9.9", image: "ghcr.io/0xnfrith/ghost-protocol:9.9.9", digest: "sha256:" + "ab".repeat(32) });
  assert.deepEqual((await run()).update, { available: true, version: "9.9.9", image: null, digest: null }, "a bare tag is never passed on");
  writeJson(L.updateAvailable, { version: "9.9.9", image: pin.replace("9.9.9@", "9.9.8@"), digest: "sha256:" + "ab".repeat(32) });
  assert.equal((await run()).update.image, null, "an image of another version is not passed on");
  writeJson(L.updateAvailable, { version: "9.9.9", image: pin, digest: "sha256:" + "cd".repeat(32) });
  assert.equal((await run()).update.image, null, "an image whose digest is not the digest field is not passed on");
  writeJson(L.updateAvailable, { version: "9.9.9", image: pin, digest: "sha256:" + "ab".repeat(32) });
  assert.equal(s.previous_version, "0.0.1");
  writeJson(L.updateState, { state: "updating", action: "update", from: "0.0.0", to: "9.9.9", at: new Date().toISOString() });
  assert.equal((await run()).state, "updating");
  rmSync(L.updateState);
  put(L.agentState, "error 2026-01-01T00:00:00Z\n");
  s = await run();
  assert.equal(s.state, "error");
  assert.equal(s.error.code, "agent-failed");
});

test("gp status --json prints the object alone; gp status prints GP_ lines", async () => {
  let out = "";
  const o = { header: () => (out += "GP_INTERFACE=1\n"), kv: (k, v) => (out += `GP_${k}=${v}\n`), raw: (x) => (out += x), log: () => {}, error: (c, m) => (out += `GP_ERROR=${c}\nGP_ERROR_MESSAGE=${m}\n`) };
  assert.equal(await main(["status", "--json"], o), 0);
  const lines = out.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(lines[0])), FIELDS);
  out = "";
  assert.equal(await main(["status"], o), 0);
  assert.match(out, /^GP_INTERFACE=1\nGP_VERSION=.*\nGP_STATE=/);
  out = "";
  assert.equal(await main(["status", "--bad"], o), 2);
  assert.match(out, /GP_ERROR=usage/);
});

test("a hosted agent with backups on says how they stand: the last good one, a restore that holds them, and failed runs in a row; any other agent has no such field", async () => {
  const lines = async () => {
    const so = [];
    const { makeOut } = await import("../out.mjs");
    assert.equal(await main(["status"], makeOut({ write: (t) => so.push(t) }, { write() {} })), 0);
    return so.join("").split("\n").filter((l) => l.startsWith("GP_BACKUP"));
  };
  assert.deepEqual([Object.keys(await run()), await lines()], [FIELDS, []]);
  writeJson(L.backup, { recipient: "age1made-up" });
  let s = await run();
  assert.deepEqual(Object.keys(s), [...FIELDS, "backup"], "one field more, last");
  assert.deepEqual(s.backup, { state: "on", last: null });
  writeJson(L.backupState, { date: "2027-06-01", reported: true, left_out: { count: 3, items: [], more: 0, caches: 0, links: 0 } });
  writeJson(L.backupFailed, { step: "backup-upload", count: 2, since: Date.parse("2027-06-02T06:00:00Z"), at: Date.parse("2027-06-02T07:00:00Z") });
  assert.deepEqual((await run()).backup, { state: "on", last: "2027-06-01", failing: { step: "upload", count: 2, since: "2027-06-02T06:00:00.000Z" }, left_out: 3 });
  assert.deepEqual(await lines(), ["GP_BACKUP=on", "GP_BACKUP_LAST=2027-06-01", "GP_BACKUP_FAILING=upload", "GP_BACKUP_FAILING_SINCE=2027-06-02T06:00:00.000Z", "GP_BACKUP_FAILING_COUNT=2", "GP_BACKUP_LEFT_OUT=3"]);
  rmSync(L.backupFailed);
  writeJson(L.restoreRun, { run: "ab".repeat(16), nonce: "cd".repeat(32) });
  assert.deepEqual((await run()).backup.held, { why: "restore-open" });
  assert.ok(!JSON.stringify(await run()).includes("cdcd"), "never the run's nonce");
  writeJson(L.restoreFailed, { run: "ab".repeat(16), step: "write", path: "work/x", at: "2027-06-03T06:00:00.000Z" });
  s = await run();
  assert.deepEqual([s.backup.state, s.backup.held], ["held", { why: "restore-failed", step: "write", path: "work/x", at: "2027-06-03T06:00:00.000Z", over: false }]);
  assert.deepEqual(await lines(), ["GP_BACKUP=held", "GP_BACKUP_HELD=restore-failed", "GP_BACKUP_HELD_STEP=write", "GP_BACKUP_HELD_PATH=work/x", "GP_BACKUP_HELD_SINCE=2027-06-03T06:00:00.000Z", "GP_BACKUP_LAST=2027-06-01", "GP_BACKUP_LEFT_OUT=3"]);
  for (const f of [L.backup, L.backupState, L.restoreRun, L.restoreFailed]) rmSync(f);
});
