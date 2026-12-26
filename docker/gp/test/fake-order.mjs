// A stand-in for an order service on 127.0.0.1, for the tests of hosted.mjs: the routes the agent asks (boot, config, status, media and usage) and the pack's address. As the real one does,
// boot gives the key once and answers 401 to every later token; config and status take a NIP-98 event only if it is the agent's, fresh, for this URL and method, carries the
// body's sha256 where there is a body, and was not used before. Every field of the returned `s` can be changed by a test, and `calls` says what was asked.
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { signAuthTag } from "../nipoa.mjs";

const hex = (u8) => Buffer.from(u8).toString("hex");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

export async function fakeOrder({ pack = null } = {}) {
  const agentSecret = generateSecretKey();
  const ownerSecret = generateSecretKey();
  const s = {
    token: "a1".repeat(16),
    spent: false,
    agentSecretKey: hex(agentSecret),
    agentPubkey: getPublicKey(agentSecret),
    ownerSecret,
    ownerPubkey: getPublicKey(ownerSecret),
    relayUrl: "wss://93.184.216.34",
    senders: null,
    attestation: null,
    pack: pack && { name: "test-pack-v1.tar.gz", bytes: pack, sha256: sha256(pack), headerSha256: undefined, query: "n=test-pack-v1.tar.gz&s=signature-of-the-test" },
    calls: [],
    statuses: [],
    told: [],
    posted: [],
    stopAsks: [],
    stopQueue: [],
    names: [],
    seen: new Set(),
    origin: "",
  };
  s.senders = [s.ownerPubkey];
  s.attestation = signAuthTag(ownerSecret, s.agentPubkey);
  const config = () => ({
    agentPubkey: s.agentPubkey,
    ownerPubkey: s.ownerPubkey,
    relayUrl: s.relayUrl,
    attestation: s.attestation,
    senders: s.others ? (s.others.on ? [s.ownerPubkey, ...s.others.people] : [s.ownerPubkey]) : s.senders,
    ...(s.others === undefined ? {} : { others: { ...s.others } }),
    claudeToken: null,
    ...(s.name === undefined ? {} : { name: s.name }),
    ...(s.onboarding === undefined ? {} : { onboarding: s.onboarding }),
    ...(s.zernioKey === undefined ? {} : { zernioKey: s.zernioKey }),
    ...(s.trendtrack === undefined ? {} : { trendtrack: s.trendtrack }),
    ...(s.storage === undefined ? {} : { storage: s.storage }),
    ...(s.instructions === undefined ? {} : { instructions: s.instructions }),
    ...(s.picture === undefined ? {} : { picture: s.picture }),
    ...(s.toolsUrl === undefined ? {} : { toolsUrl: s.toolsUrl }),
    ...(s.backup === undefined ? {} : { backup: s.backup }),
    ...(s.paused === undefined ? {} : { paused: s.paused }),
    ...(s.silentBefore === undefined ? {} : { silentBefore: s.silentBefore }),
    ...(s.restoreUrl ? { restore: { run: s.restore.run, url: s.restoreUrl } } : {}),
    ...(s.pack === null ? { pack: null } : { pack: { name: s.pack.name, sha256: s.pack.sha256, url: s.packUrl ?? `${s.origin}/v1/machine/pack?${s.pack.query}`, expiresAt: Date.now() + 300_000 } }),
  });
  // Whether the request carries the agent's own fresh, unused event for this URL and method (and this body).
  const agentEvent = (req, body) => {
    try {
      const m = /^Nostr ([A-Za-z0-9+/]+={0,2})$/.exec(req.headers.authorization ?? "");
      const e = JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
      const tag = (n) => e.tags.filter((t) => t[0] === n).map((t) => t[1]);
      const payload = tag("payload");
      const ok = verifyEvent(e) && e.kind === 27235 && e.content === "" && e.pubkey === s.agentPubkey && Math.abs(Date.now() / 1000 - e.created_at) <= 60 && !s.seen.has(e.id) &&
        tag("u").length === 1 && tag("u")[0] === `${s.origin}${req.url}` && tag("method")[0] === req.method && (body.length ? payload[0] === sha256(body) : payload.length === 0);
      if (ok) s.seen.add(e.id);
      return ok;
    } catch {
      return false;
    }
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const send = (code, obj, headers = {}) => {
      s.calls.push([req.method, req.url.split("?")[0], code]);
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(typeof obj === "string" || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
    };
    const refused = () => send(401, { ok: false, error: "unauthorized" });
    if (req.method === "POST" && req.url === "/v1/machine/boot") {
      if (s.bootStatus) return send(s.bootStatus, { ok: false, error: "unavailable" });
      let token;
      try {
        token = JSON.parse(body.toString("utf8")).token;
      } catch {
        return send(400, { ok: false, error: "bad_request" });
      }
      if (token !== s.token || s.spent) return refused();
      s.spent = true;
      const { pack: _pack, ...rest } = config();
      return send(200, { ok: true, config: { ...rest, agentSecretKey: s.agentSecretKey } });
    }
    if (req.method === "GET" && req.url === "/v1/machine/config") {
      if (s.configRedirect) return send(302, "", { location: "/v1/machine/other" });
      if (s.configStatus) return send(s.configStatus, { ok: false, error: "unavailable" });
      if (s.hugeAnswer) return send(200, Buffer.alloc(100_000, 32));
      return agentEvent(req, body) ? send(200, { ok: true, config: config() }) : refused();
    }
    if (req.method === "POST" && req.url === "/v1/machine/status") {
      if (!agentEvent(req, body)) return refused();
      if (s.statusRefused) return send(503, { ok: false, error: "unavailable" });
      s.told.push(JSON.parse(body.toString("utf8")));
      s.statuses.push(s.told.at(-1).status);
      return send(200, { ok: true });
    }
    // The agent's media and usage routes: what a test posts is kept in `posted`, and `postAnswer` and `postStatus` say what comes back.
    if (req.method === "POST" && (req.url === "/v1/machine/media" || req.url === "/v1/machine/usage")) {
      if (!agentEvent(req, body)) return refused();
      s.posted.push([req.url, body.toString("utf8")]);
      if (s.postRedirect) return send(302, "", { location: "/v1/machine/other" });
      return send(s.postStatus ?? 200, s.postAnswer ?? { ok: true, url: "https://media.test/signed" });
    }
    // The restore routes (restore.mjs): `restore` is { run, nonce } as the boot answer gave it. A recipient is taken with that nonce, and the same one again is no conflict;
    // `restoreEnded` ("restore_taken", "restore_done" or "restore_over") is a run that has ended, and `restoreNoReasons` an older service, which takes a recipient once and gives a
    // conflict no reason. `restoreAway` answers so many calls with 503 first; each recipient sent is in `restoreTold`.
    if (req.method === "POST" && (req.url === "/v1/machine/restore-recipient" || req.url === "/v1/machine/restore-done")) {
      if (!agentEvent(req, body)) return refused();
      const b = JSON.parse(body.toString("utf8"));
      const conflict = (reason) => send(409, { ok: false, error: "conflict", ...(s.restoreNoReasons ? {} : { reason }) });
      if (s.restoreAway > 0) return s.restoreAway--, send(503, { ok: false, error: "unavailable" });
      if (!s.restore || b.run !== s.restore.run || b.nonce !== s.restore.nonce) return conflict("restore_taken");
      if (req.url.endsWith("recipient")) {
        (s.restoreTold ??= []).push(b.recipient);
        if (s.restoreEnded) return conflict(s.restoreEnded);
        if (s.restoreRecipient && (s.restoreNoReasons || s.restoreRecipient !== b.recipient)) return conflict("restore_taken");
        s.restoreRecipient = b.recipient;
      } else {
        if (s.restoreEnded && s.restoreEnded !== "restore_done") return conflict(s.restoreEnded);
        s.restoreDone = true;
        s.restoreMarker = b.marker;
      }
      return send(200, { ok: true });
    }
    // The owner's switch for other people: `others` is the state the service holds, { on, people, open, rev, available, reason?, imported }, and undefined for a service that has none. Each change asked for is in
    // `othersAsks`; `othersStatus` (and `othersReason`) answers it with something else. A message changes it once: the same one again is answered with the state as it is.
    if (req.method === "POST" && req.url === "/v1/machine/others") {
      if (!agentEvent(req, body)) return refused();
      const b = JSON.parse(body.toString("utf8"));
      (s.othersAsks ??= []).push(b);
      if (!s.others) return send(404, { ok: false, error: "not_found" });
      if (s.othersStatus) return send(s.othersStatus, { ok: false, error: "refused" });
      const o = s.others;
      if (b.before) {
        if (b.before.some((e) => e.event.created_at > (s.othersUntil ?? Infinity))) return send(400, { ok: false, error: "bad_request" });
        for (const { key } of b.before) if (!o.people.includes(key)) o.people.push(key);
        Object.assign(o, { imported: true, on: o.on || b.before.length > 0, rev: o.rev + 1 });
      } else if (b.event.id !== s.othersWord) {
        s.othersWord = b.event.id;
        if (b.on !== undefined) o.on = b.on;
        o.people = [...o.people.filter((p) => !(b.remove ?? []).includes(p)), ...(b.add ?? [])];
        o.open = [...o.open.filter((c) => !(b.close ?? []).includes(c)), ...(b.open ?? [])];
        o.rev += 1;
      }
      if (s.othersSlow) await new Promise((r) => setTimeout(r, s.othersSlow)); // made, and answered late
      const { imported: _, ...others } = o;
      return send(200, { ok: true, others });
    }
    // The backup routes (gp backup run): `backupKey` is the answer of the key route (a test sets it; `backupHeld` refuses one, as while a restore runs), and each report is
    // kept in `backupsDone`. Each failure told is in `backupsFailed`; `backupFailedStatus` answers it with something else, 404 as a service with no such route.
    if (req.method === "POST" && req.url === "/v1/machine/backup-key") {
      if (!agentEvent(req, body)) return refused();
      if (body.toString("utf8") !== "{}") return send(400, { ok: false, error: "bad_request" });
      await s.onBackupKey?.(); // a test's look at the box while it waits for its key
      if (s.backupNoPlace) return send(409, { ok: false, error: "conflict", reason: "no_place" });
      if (s.backupHeld) return send(409, { ok: false, error: "conflict", reason: "restore_open" });
      return s.backupKey ? send(200, { ok: true, ...s.backupKey }) : send(409, { ok: false, error: "conflict" });
    }
    if (req.method === "POST" && req.url === "/v1/machine/backup-done") {
      if (!agentEvent(req, body)) return refused();
      // A test sets `backupDoneStatus` (and `backupDoneAnswer`) to have the report refused, or `backupDoneHang` to have it get no answer; each try is kept in `backupDoneTries`. `onBackupDone` runs before the answer.
      (s.backupDoneTries ??= []).push(JSON.parse(body.toString("utf8")));
      await s.onBackupDone?.();
      if (s.backupDoneHang) return req.socket.destroy();
      if (s.backupDoneStatus) return send(s.backupDoneStatus, s.backupDoneAnswer ?? { ok: false, error: "unavailable" });
      (s.backupsDone ??= []).push(JSON.parse(body.toString("utf8")));
      return send(200, { ok: true });
    }
    if (req.method === "POST" && req.url === "/v1/machine/backup-failed") {
      if (!agentEvent(req, body)) return refused();
      if (s.backupFailedStatus) return send(s.backupFailedStatus, { ok: false, error: "not_found" });
      const b = JSON.parse(body.toString("utf8"));
      if (!/^[a-z][a-z0-9-]{0,39}$/.test(b.step ?? "") || !Number.isInteger(b.count) || b.count < 1 || b.count > 1_000_000 || Object.keys(b).length !== 2) return send(400, { ok: false, error: "bad_request" });
      (s.backupsFailed ??= []).push(b);
      return send(200, { ok: true });
    }
    // The agent's stop route (the owner's Stop in Buzz): each call is kept in `stopAsks` with its body, and answers the next of `stopQueue` (true: there was a request), `stopStatus` and `stopAnswer` replace the answer.
    if (req.method === "POST" && req.url === "/v1/machine/stop") {
      if (!agentEvent(req, body)) return refused();
      s.stopAsks.push(body.toString("utf8"));
      if (s.stopStatus && s.stopStatus !== 200) return send(s.stopStatus, s.stopAnswer ?? { ok: false, error: "unavailable" });
      return send(200, s.stopAnswer ?? { ok: true, stop: s.stopQueue.shift() === true });
    }
    // The agent's name route: `nameStatus` and `nameAnswer` say what comes back, `names` is what was asked, and a name that was kept is the config's from then on, as the real service has it.
    if (req.method === "POST" && req.url === "/v1/machine/name") {
      if (!agentEvent(req, body)) return refused();
      const name = JSON.parse(body.toString("utf8")).name;
      s.names.push(name);
      if (s.nameStatus && s.nameStatus !== 200) return send(s.nameStatus, s.nameAnswer ?? { ok: false, error: "unavailable" });
      s.name = name;
      return send(200, s.nameAnswer ?? { ok: true, name });
    }
    if (req.method === "GET" && req.url.startsWith("/v1/machine/pack?") && s.pack !== null) {
      if (s.packRedirect && !req.url.includes("elsewhere")) return send(302, "", { location: s.packRedirect });
      return send(200, s.pack.bytes, { "content-type": "application/octet-stream", "x-content-sha256": s.pack.headerSha256 ?? s.pack.sha256 });
    }
    return send(404, { ok: false, error: "not_found" });
  });
  server.unref();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  s.origin = `http://127.0.0.1:${server.address().port}`;
  s.close = () => new Promise((resolve) => (server.close(resolve), server.closeAllConnections()));
  return s;
}
