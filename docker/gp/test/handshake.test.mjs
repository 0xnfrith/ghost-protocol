// A relay that gates the WebSocket upgrade: the relay check gets in with the
// agent's Nostr HTTP auth (NIP-98 on the upgrade) when the relay asks for it,
// and otherwise names the refusal (refused-at-handshake, with the HTTP status
// and www-authenticate), never "unreachable". gp status reads the same from
// the channel's log, and its error says what the panel shows: "The relay
// refused the connection (401, needs Nostr HTTP auth)".
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { startFakeRelay } from "./fake-relay.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-handshake-"));
process.env.GP_DATA = data;
const { relayCheck } = await import("../relaycheck.mjs");
const { L } = await import("../layout.mjs");
const { keySigner } = await import("../signer.mjs");
const { collect, relayFromLog, relayLogResult, handshakeRefusedMessage } = await import("../status.mjs");
const { writeJson } = await import("../setup.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const PANEL = "The relay refused the connection (401, needs Nostr HTTP auth)";
const agentSk = generateSecretKey();
const agentPk = getPublicKey(agentSk);
const quick = (o) => relayCheck({ ...o, timeoutMs: 2000, quietMs: 300 });

test("the relay check gets in past a gated upgrade with the agent's NIP-98, then logs in with NIP-42 as before", async () => {
  const r = await startFakeRelay("accept", { gate: "nostr" });
  const res = await quick({ url: r.url, signer: await keySigner(agentSk) });
  await r.close();
  assert.equal(res.relay, "connected");
  assert.equal(res.status, undefined, "a relay that let it in carries no refusal");
  assert.deepEqual(r.upgrades, [
    { authorization: false, signer: null },
    { authorization: true, signer: agentPk },
  ]);
  assert.ok(r.seen.some((m) => m[0] === "AUTH" && m[1].kind === 22242 && m[1].pubkey === agentPk), "NIP-42 stays");
});

test("a relay that refuses the agent's NIP-98 too is refused-at-handshake, with the status and www-authenticate", async () => {
  const r = await startFakeRelay("accept", { gate: "nostr", admits: [getPublicKey(generateSecretKey())] });
  const res = await quick({ url: r.url, signer: await keySigner(agentSk) });
  await r.close();
  assert.equal(res.relay, "refused-at-handshake");
  assert.equal(res.status, 401);
  assert.equal(res.wwwAuthenticate, "Nostr");
  assert.match(res.detail, /^the relay refused the connection \(HTTP 401, www-authenticate: Nostr\) with the agent's Nostr HTTP auth$/);
  assert.equal(r.upgrades.length, 2, "once without, once with the header, then it stops");
  assert.deepEqual(r.seen, [], "nothing is sent past a refused upgrade");
});

test("any 4xx in place of the upgrade is a refusal; a 5xx is a relay that is not there now", async () => {
  for (const [gate, relay, wwwAuthenticate] of [
    [403, "refused-at-handshake", ""],
    [401, "refused-at-handshake", ""],
    [503, "unreachable", undefined],
    [502, "unreachable", undefined],
  ]) {
    const r = await startFakeRelay("accept", { gate });
    const res = await quick({ url: r.url, signer: await keySigner(agentSk) });
    await r.close();
    assert.equal(res.relay, relay, String(gate));
    assert.equal(res.wwwAuthenticate, wwwAuthenticate, String(gate));
    assert.equal(r.upgrades.length, 1, `${gate}: no header is sent to a relay that did not ask for Nostr`);
  }
});

test("the channel's log line for a refused upgrade is refused-at-handshake, with the status and the challenge; a later catch-up is connected", () => {
  const refused = "2026-01-01T00:00:04.000Z buzz-channel: the relay refused the connection at the handshake (HTTP 401, www-authenticate: Nostr); it refused the agent's Nostr HTTP auth";
  assert.equal(relayFromLog(refused), "refused-at-handshake");
  assert.deepEqual(relayLogResult(refused), { relay: "refused-at-handshake", refusal: { status: 401, wwwAuthenticate: "Nostr" } });
  assert.deepEqual(relayLogResult("2026-01-01T00:00:04.000Z buzz-channel: the relay refused the connection at the handshake (HTTP 403)").refusal, { status: 403, wwwAuthenticate: "" });
  const joined = [refused, "2026-01-01T00:00:40.000Z buzz-channel: connected to wss://r", "2026-01-01T00:00:41.000Z buzz-channel: caught up: 0 stored message(s) in the window"].join("\n");
  assert.deepEqual(relayLogResult(joined), { relay: "connected", refusal: null }, "a relay that admits the agent later, with no NIP-42, is connected once caught up");
  assert.equal(relayFromLog("2026-01-01T00:00:04.000Z buzz-channel: could not connect to the relay (HTTP 503)"), null, "a 503 is not a refusal");

  assert.equal(handshakeRefusedMessage({ status: 401, wwwAuthenticate: "Nostr" }), PANEL);
  assert.equal(handshakeRefusedMessage({ status: 401, wwwAuthenticate: "nostr realm=\"x\"" }), PANEL);
  assert.equal(handshakeRefusedMessage({ status: 401, wwwAuthenticate: "Basic" }), "The relay refused the connection (401)");
  assert.equal(handshakeRefusedMessage({ status: 403, wwwAuthenticate: "" }), "The relay refused the connection (403)");
});

const put = (p, s) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, s);
};

test("gp status: a refused upgrade is relay refused-at-handshake, and its error is the panel's words, never 'Cannot be reached'", async () => {
  put(L.key, Buffer.from(agentSk).toString("hex") + "\n");
  writeJson(L.config, { name: "A", relay_url: "wss://relay.example.com", owner: "ab".repeat(32) });
  put(L.tag, '["auth","x","","y"]\n');
  put(L.agentState, "running 2026-01-01T00:00:00Z\n");
  put(L.channelLog, "2026-01-01T00:00:04.000Z buzz-channel: the relay refused the connection at the handshake (HTTP 401, www-authenticate: Nostr); it needs Nostr HTTP auth\n");
  let s = await collect({ probe: async () => "unreachable", claude: () => true });
  assert.equal(s.relay, "refused-at-handshake");
  assert.equal(s.state, "connecting");
  assert.deepEqual(s.error, { code: "relay-refused-at-handshake", message: PANEL });
  assert.doesNotMatch(JSON.stringify(s), /cannot be reached/i);

  // Before the channel says anything, the relay check's own answer (a probe's {relay, refusal}) says the same.
  rmSync(L.channelLog);
  s = await collect({ probe: async () => ({ relay: "refused-at-handshake", refusal: { status: 401, wwwAuthenticate: "Nostr" } }), claude: () => true });
  assert.equal(s.relay, "refused-at-handshake");
  assert.deepEqual(s.error, { code: "relay-refused-at-handshake", message: PANEL });

  // It is said whatever else the agent still needs: a sign-in does not get past it.
  s = await collect({ probe: async () => ({ relay: "refused-at-handshake", refusal: { status: 403, wwwAuthenticate: "" } }), claude: () => false });
  assert.equal(s.state, "needs-claude");
  assert.deepEqual(s.error, { code: "relay-refused-at-handshake", message: "The relay refused the connection (403)" });

  // The rotated log is older than the live one: the live log's last word wins. (The live log first let a refusal in the rotated
  // one outlive a later catch-up.)
  put(L.channelLog + ".1", "2026-01-01T00:00:04.000Z buzz-channel: the relay refused the connection at the handshake (HTTP 401, www-authenticate: Nostr); it needs Nostr HTTP auth\n");
  put(L.channelLog, "2026-01-01T00:01:05.000Z buzz-channel: caught up: 0 stored message(s) in the window\n");
  s = await collect({ probe: async () => "unreachable", claude: () => true });
  assert.equal(s.relay, "connected", "a catch-up in the live log after a refusal in the rotated one");
  assert.equal(s.error, null);
  put(L.channelLog + ".1", "2026-01-01T00:00:04.000Z buzz-channel: caught up: 0 stored message(s) in the window\n");
  put(L.channelLog, "2026-01-01T00:01:05.000Z buzz-channel: the relay refused the connection at the handshake (HTTP 403)\n");
  s = await collect({ probe: async () => "unreachable", claude: () => true });
  assert.equal(s.relay, "refused-at-handshake", "a refusal in the live log after a catch-up in the rotated one");
  rmSync(L.channelLog + ".1");

  // Once the relay admits the agent, the channel's catch-up makes it running, with no error.
  put(L.channelLog, "2026-01-01T00:00:04.000Z buzz-channel: the relay refused the connection at the handshake (HTTP 401, www-authenticate: Nostr); it needs Nostr HTTP auth\n2026-01-01T00:01:05.000Z buzz-channel: caught up: 0 stored message(s) in the window\n");
  s = await collect({ probe: async () => "unreachable", claude: () => true });
  assert.equal(s.relay, "connected");
  assert.equal(s.state, "running");
  assert.equal(s.error, null);
});
