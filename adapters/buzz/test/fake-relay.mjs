// A small in-process Nostr relay for tests. It demands NIP-42 AUTH (checking
// the challenge, the relay tag and the signature), answers REQ with stored
// events newest first and then EOSE, and pushes new events to matching
// subscriptions. A client's EVENT is checked (logged in, a valid signature),
// stored and answered with OK; tests can make it refuse or never answer,
// start a relay that asks for no login at all (`requireAuth: false`, which
// answers a REQ without one too), or one that sends its challenge only after
// refusing a first EVENT or REQ with "auth-required:" (`authAfterEvent: true`). Like Buzz, it serves a NIP-11 document with its own signing
// key (`self`; a test can make it fail or hold it back) and signs channel
// rosters (39002), metadata (39000) and, for workflow tests, the messages a
// workflow posts (workflowMessage) with it.
// It records the `auth` tags (NIP-OA) of every AUTH event, and with
// hooks.requireAuthTag it refuses a login without exactly one, the way Buzz
// refuses a key that is on the relay only through its owner's attestation
// (it does not check the attestation's signature).
// Tests can drop every connection, refuse new ones, fail or stall the
// WebSocket handshake itself, gate it with Nostr HTTP auth (a 401 and
// `www-authenticate: Nostr` for an upgrade without a valid NIP-98
// `Authorization`, as some community relays do; hooks.httpAuthAdmits limits
// the keys it lets in), make the current connections go silent without
// closing, or make room or thread queries fail. A deletion (kind 5) a client
// publishes removes the events its `e` tags name that the same key wrote, as
// a relay that honours NIP-09 does (hooks.ignoreDeletions keeps them).
// Presence (kind 20001) works as Buzz's does: the content is the status, an
// "offline" one or the key's last connection closing clears it, nothing is
// stored, and POST /query with {kinds:[20001], authors} (NIP-98 signed, its
// proof checked) answers with relay-signed events, one `p` tag each.
// hooks.presenceHttp: "ok", "fail" (an HTTP 500) or "forged" (signed by
// another key).
// For a client that posts over HTTP, as Block's buzz-mcp does: POST /events
// (NIP-98 signed, its proof checked; the event's own signature checked, then
// stored as a client's EVENT is) and PUT /upload, a Blossom upload (its kind
// 24242 proof checked, with `t upload` and an `x` tag that is the body's
// sha256), answered as Buzz answers one: {url, sha256, size, type}. Both are
// recorded in stats.httpEvents and stats.uploads (the bytes too).
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { matchFilter } from "nostr-tools/filter";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { WebSocketServer } from "ws";

const tag = (event, name) => event.tags.find((t) => t[0] === name)?.[1];

// Replaceable events need strictly increasing timestamps to replace each other.
// They stay in the past, as on a real relay, so a `since: now` filter never
// replays them by accident.
let lastTime = Math.floor(Date.now() / 1000) - 100_000;
function nextTime() {
  lastTime += 1;
  return lastTime;
}

export async function startFakeRelay({
  filterOnRelay = true,
  publishKey = true,
  requireAuth = true,
  authAfterEvent = false,
} = {}) {
  const relaySecret = generateSecretKey();
  const relayPubkey = getPublicKey(relaySecret);
  const presence = new Map();
  const http = createServer((req, res) => {
    const routes = { "POST /query": queryHttp, "POST /events": eventsHttp, "PUT /upload": uploadHttp };
    if (req.method === "GET" && String(req.url).startsWith("/media/")) {
      mediaHttp(req, res);
      return;
    }
    const route = routes[`${req.method} ${req.url}`];
    if (route) {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => route(req, res, Buffer.concat(chunks)));
      return;
    }
    if (!String(req.headers.accept ?? "").includes("application/nostr+json")) {
      res.writeHead(404).end();
      return;
    }
    // The NIP-11 document: answered, answered with an error, or held until releaseNip11().
    const answer = () => {
      if (hooks.nip11 === "fail") {
        res.writeHead(500).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/nostr+json" });
      res.end(JSON.stringify({ name: "fake relay", ...(publishKey ? { self: relayPubkey } : {}) }));
    };
    if (hooks.holdNip11) held.push(answer);
    else answer();
  });
  const held = [];
  // The handshake: "accept", "reject" (an HTTP 503 instead of the upgrade, as
  // a restarting relay or its proxy answers), "hang" (never answered) or
  // "nostr-auth" (401 with `www-authenticate: Nostr` unless the upgrade has a
  // valid NIP-98 Authorization for a GET of the relay's address, signed by a
  // key in hooks.httpAuthAdmits when that is set).
  let handshake = "accept";
  const sockets = new Set();
  http.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const verifyClient = (info, done) => {
    stats.handshakes += 1;
    if (handshake === "reject") {
      stats.rejected += 1;
      done(false, 503, "Service Unavailable");
    } else if (handshake === "hang") {
      stats.hung += 1;
    } else if (handshake === "nostr-auth") {
      const proof = info.req.headers.authorization === undefined ? null : proofOf(info.req);
      const valid = Boolean(
        proof && proof.kind === 27235 && verifyEvent(proof) && fresh(proof) && tagOf(proof, "method") === "GET" && sameAddress(tagOf(proof, "u"), info.req.url),
      );
      const admitted = valid && (!hooks.httpAuthAdmits || hooks.httpAuthAdmits.includes(proof.pubkey));
      stats.upgrades.push({ authorization: proof !== null, valid, admitted, pubkey: proof?.pubkey ?? null });
      if (admitted) done(true);
      else {
        stats.rejected += 1;
        done(false, 401, "Unauthorized", { "www-authenticate": hooks.httpAuthChallenge });
      }
    } else {
      done(true);
    }
  };
  const sha256 = (data) => createHash("sha256").update(data).digest("hex");
  /** The signed event in an `Authorization: Nostr <base64>` header, or null. */
  const proofOf = (req) => {
    try {
      const auth = String(req.headers.authorization ?? "");
      return JSON.parse(Buffer.from(auth.replace(/^Nostr /, ""), "base64").toString("utf8"));
    } catch {
      return null;
    }
  };
  const tagOf = (event, name) => event?.tags?.find((t) => t[0] === name)?.[1];
  const fresh = (event) => Math.abs(event.created_at - Date.now() / 1000) < 60;
  /** The upgrade's own address: the NIP-98 `u` names the relay's ws:// address and the request's path. */
  const sameAddress = (u, path) => {
    try {
      return new URL(u).href === new URL(path, url).href;
    } catch {
      return false;
    }
  };
  /** A NIP-98 proof for a POST of `body` to `path`. */
  const nip98 = (req, body, path) => {
    const proof = proofOf(req);
    return Boolean(
      proof && proof.kind === 27235 && verifyEvent(proof) && fresh(proof) && tagOf(proof, "u") === `${httpBase}${path}` &&
        tagOf(proof, "method") === "POST" && tagOf(proof, "payload") === sha256(body),
    );
  };
  // POST /query: only the presence snapshot, after the NIP-98 proof's checks.
  const queryHttp = (req, res, body) => {
    stats.httpQueries.push({ headers: req.headers, body: body.toString("utf8") });
    if (!nip98(req, body, "/query")) {
      res.writeHead(401).end(JSON.stringify({ error: "bad proof" }));
      return;
    }
    if (hooks.presenceHttp === "fail") {
      res.writeHead(500).end();
      return;
    }
    const filters = JSON.parse(body.toString("utf8"));
    const authors = filters[0]?.kinds?.[0] === 20001 ? (filters[0].authors ?? []) : [];
    const signer = hooks.presenceHttp === "forged" ? generateSecretKey() : relaySecret;
    const now = Math.floor(Date.now() / 1000);
    const events = authors
      .filter((a) => presence.has(a))
      .map((a) => finalizeEvent({ kind: 20001, created_at: now, content: presence.get(a), tags: [["p", a]] }, signer));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(events));
  };
  // POST /events: a signed event, stored and pushed as a client's EVENT is.
  const eventsHttp = (req, res, body) => {
    let event = null;
    try {
      event = JSON.parse(body.toString("utf8"));
    } catch {
      // answered below
    }
    const ok = nip98(req, body, "/events") && event && verifyEvent(event);
    stats.httpEvents.push({ event, accepted: Boolean(ok) });
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { accepted: true, message: "" } : { accepted: false, message: "invalid: bad proof or signature" }));
    if (ok) relay.publish(event);
  };
  // GET /media/<sha256>[.ext]: a stored file (relay.addMedia, or an upload), as Buzz serves one (BUD-01), to a
  // request with a valid kind 24242 `t get` proof that has not expired; hooks.mediaStatus answers every one
  // with that status instead. Recorded in stats.mediaGets (the proof's key and the x-auth-tag header).
  const mediaHttp = (req, res) => {
    const proof = (() => {
      try {
        return JSON.parse(Buffer.from(String(req.headers.authorization ?? "").replace(/^Nostr /, ""), "base64url").toString("utf8"));
      } catch {
        return null;
      }
    })();
    const name = String(req.url).slice("/media/".length);
    stats.mediaGets.push({ name, pubkey: proof?.pubkey, authTag: req.headers["x-auth-tag"] });
    const ok = proof && proof.kind === 24242 && verifyEvent(proof) && tagOf(proof, "t") === "get" && Number(tagOf(proof, "expiration")) > Date.now() / 1000;
    if (hooks.mediaStatus) {
      res.writeHead(hooks.mediaStatus).end("test");
      return;
    }
    if (!ok) {
      res.writeHead(401).end("bad get proof");
      return;
    }
    const file = media.get(name.slice(0, 64));
    if (!file) {
      res.writeHead(404).end("no such blob");
      return;
    }
    res.writeHead(200, { "content-type": file.type, "content-length": String(file.data.length) });
    res.end(file.data);
  };
  // PUT /upload: a Blossom upload, kept in memory and described as Buzz describes one.
  const uploadHttp = (req, res, body) => {
    const proof = (() => {
      try {
        const auth = String(req.headers.authorization ?? "").replace(/^Nostr /, "");
        return JSON.parse(Buffer.from(auth, "base64url").toString("utf8"));
      } catch {
        return null;
      }
    })();
    const hash = sha256(body);
    const ok =
      proof && proof.kind === 24242 && verifyEvent(proof) && tagOf(proof, "t") === "upload" && tagOf(proof, "x") === hash &&
      Number(tagOf(proof, "expiration")) > Date.now() / 1000 && req.headers["x-sha-256"] === hash;
    const type = String(req.headers["content-type"] ?? "application/octet-stream");
    stats.uploads.push({ sha256: hash, size: body.length, type, data: body, accepted: Boolean(ok), pubkey: proof?.pubkey });
    if (ok) media.set(hash, { data: body, type });
    if (!ok) {
      res.writeHead(401).end("bad upload proof");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ url: `${httpBase}/media/${hash}`, sha256: hash, size: body.length, type }));
  };
  const wss = new WebSocketServer({ server: http, verifyClient });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const url = `ws://127.0.0.1:${http.address().port}`;
  const httpBase = `http://127.0.0.1:${http.address().port}`;
  const stored = [];
  const conns = new Set();
  const stats = { connections: 0, auths: 0, reqs: [], handshakes: 0, rejected: 0, hung: 0, upgrades: [], events: [], authTags: [], httpQueries: [], httpEvents: [], uploads: [], mediaGets: [] };
  const media = new Map(); // sha256 -> { data, type }
  let refuse = false;
  // refuseEvents: a reason to refuse every client EVENT with; silentEvents:
  // never answer one; refuseAuth: refuse every login.
  const hooks = {
    extraBeforeEose: () => [],
    failRoomQueries: false,
    failThreadQueries: false,
    refuseEvents: "",
    silentEvents: false,
    refuseAuth: false,
    requireAuthTag: false,
    ignoreDeletions: false,
    scopedReads: false,
    refuseDeletions: false,
    holdNip11: false, // the NIP-11 document is not answered until releaseNip11()
    mediaStatus: 0, // when set, every GET /media/ is answered with this HTTP status
    nip11: "ok", // or "fail": an HTTP 500
    presenceHttp: "ok", // or "fail" (an HTTP 500), or "forged" (signed by another key)
    httpAuthAdmits: null, // with handshake "nostr-auth": the keys whose NIP-98 upgrade is let in (null: any valid one)
    httpAuthChallenge: "Nostr", // with handshake "nostr-auth": the www-authenticate of its 401
  };

  const send = (conn, message) => {
    if (!conn.deaf && conn.socket.readyState === 1) conn.socket.send(JSON.stringify(message));
  };
  const matches = (filters, event) => !filterOnRelay || filters.some((f) => matchFilter(f, event));

  wss.on("connection", (socket) => {
    stats.connections += 1;
    if (refuse) {
      socket.terminate();
      return;
    }
    const conn = { socket, authed: null, subs: new Map(), deaf: false, challenge: randomBytes(8).toString("hex") };
    conns.add(conn);
    socket.on("close", () => {
      conns.delete(conn);
      // Like Buzz: the key's last connection closing clears its presence.
      if (conn.authed && ![...conns].some((c) => c.authed === conn.authed)) presence.delete(conn.authed);
    });
    if (requireAuth && !authAfterEvent) send(conn, ["AUTH", conn.challenge]);
    socket.on("message", (raw) => {
      if (conn.deaf) return;
      const message = JSON.parse(String(raw));
      if (message[0] === "AUTH") {
        const event = message[1];
        const ok =
          !hooks.refuseAuth &&
          event.kind === 22242 &&
          verifyEvent(event) &&
          tag(event, "challenge") === conn.challenge &&
          tag(event, "relay") === url;
        const authTags = (event.tags ?? []).filter((t) => t[0] === "auth");
        stats.authTags.push(authTags);
        const admitted = ok && (!hooks.requireAuthTag || authTags.length === 1);
        if (admitted) {
          conn.authed = event.pubkey;
          stats.auths += 1;
        }
        const reason = !ok ? "auth-required: bad auth event" : admitted ? "" : "restricted: not a relay member";
        send(conn, ["OK", event.id, admitted, reason]);
      } else if (message[0] === "REQ") {
        const [, subId, ...filters] = message;
        if (requireAuth && !conn.authed) {
          send(conn, ["CLOSED", subId, "auth-required: not authenticated"]);
          if (authAfterEvent && !conn.challenged) {
            conn.challenged = true;
            send(conn, ["AUTH", conn.challenge]);
          }
          return;
        }
        if (hooks.failRoomQueries && filters.some((f) => f.kinds?.includes(39002) || f.kinds?.includes(39000))) {
          send(conn, ["CLOSED", subId, "error: room query failed (test)"]);
          return;
        }
        // A relay that serves channel content (reactions, messages) only to a
        // read scoped to channels (#h in the filter).
        if (hooks.scopedReads && filters.some((f) => (f.kinds ?? []).some((k) => k === 7 || k === 9) && !Array.isArray(f["#h"]))) {
          send(conn, ["CLOSED", subId, "restricted: scope the read to a channel (test)"]);
          return;
        }
        if (hooks.failThreadQueries && filters.some((f) => f["#e"])) {
          send(conn, ["CLOSED", subId, "error: thread query failed (test)"]);
          return;
        }
        stats.reqs.push({ subId, filters });
        conn.subs.set(subId, filters);
        const limit = Math.min(...filters.map((f) => f.limit ?? Infinity));
        const hits = stored
          .filter((e) => matches(filters, e))
          .sort((a, b) => b.created_at - a.created_at)
          .slice(0, limit);
        for (const event of hits) send(conn, ["EVENT", subId, event]);
        for (const frame of hooks.extraBeforeEose(subId)) conn.socket.send(frame);
        send(conn, ["EOSE", subId]);
      } else if (message[0] === "CLOSE") {
        conn.subs.delete(message[1]);
      } else if (message[0] === "EVENT") {
        const event = message[1];
        const id = typeof event?.id === "string" ? event.id : "";
        if (requireAuth && !conn.authed) {
          send(conn, ["OK", id, false, "auth-required: not authenticated"]);
          if (authAfterEvent && !conn.challenged) {
            conn.challenged = true;
            send(conn, ["AUTH", conn.challenge]);
          }
        } else if (hooks.silentEvents) {
          // never answered
        } else if (hooks.refuseEvents) {
          send(conn, ["OK", id, false, hooks.refuseEvents]);
        } else if (typeof hooks.refuseEventsIf === "function" && hooks.refuseEventsIf(event)) {
          send(conn, ["OK", id, false, hooks.refuseEventsIf(event)]);
        } else if (hooks.refuseDeletions && event?.kind === 5) {
          send(conn, ["OK", id, false, "blocked: deletions refused (test)"]);
        } else if (!verifyEvent(event)) {
          send(conn, ["OK", id, false, "invalid: bad signature"]);
        } else if (event.kind === 45010 && stored.some((e) => e.kind === 45010 && tag(e, "d") === tag(event, "d"))) {
          send(conn, ["OK", id, false, "conflict: artifact identity is taken"]); // as Buzz does
        } else {
          stats.events.push(event);
          if (event.kind === 20001) {
            if (event.content === "offline") presence.delete(event.pubkey);
            else presence.set(event.pubkey, event.content.slice(0, 128));
            send(conn, ["OK", id, true, ""]);
            return;
          }
          if (event.kind === 5 && !hooks.ignoreDeletions) {
            const gone = new Set(event.tags.filter((t) => t[0] === "e").map((t) => t[1]));
            for (let i = stored.length - 1; i >= 0; i--) {
              if (gone.has(stored[i].id) && stored[i].pubkey === event.pubkey) stored.splice(i, 1);
            }
            // A workflow (kind 30620) is deleted by its address: kind, author and d tag.
            const at = new Set(event.tags.filter((t) => t[0] === "a").map((t) => t[1]));
            for (let i = stored.length - 1; i >= 0; i--) if (stored[i].kind === 30620 && stored[i].pubkey === event.pubkey && at.has(`30620:${event.pubkey}:${tagOf(stored[i], "d")}`)) stored.splice(i, 1);
          }
          // One saved again under its d tag takes the older one's place.
          if (event.kind === 30620) {
            const i = stored.findIndex((e) => e.kind === 30620 && e.pubkey === event.pubkey && tagOf(e, "d") === tagOf(event, "d"));
            if (i >= 0) stored.splice(i, 1);
          }
          stored.push(event);
          send(conn, ["OK", id, true, ""]);
        }
      }
    });
  });

  const relay = {
    url,
    stats,
    hooks,
    /** Sends a raw text frame, well-formed or not, to every logged-in connection. */
    inject(frame) {
      for (const conn of conns) if (conn.authed && !conn.deaf) conn.socket.send(frame);
    },
    relayPubkey,
    httpBase,
    /** The presence the relay holds now: pubkey -> status. */
    presence: () => new Map(presence),
    /** The stored events, as a query would find them. */
    stored: () => [...stored],
    /** Stores an event and pushes it to every live matching subscription. */
    publish(event) {
      if (event.kind >= 30000 && event.kind < 40000) {
        const d = tag(event, "d");
        for (let i = stored.length - 1; i >= 0; i--) {
          const old = stored[i];
          if (old.kind === event.kind && old.pubkey === event.pubkey && tag(old, "d") === d) stored.splice(i, 1);
        }
      }
      stored.push(event);
      // Like Buzz, channel-scoped group state (39000-39003) goes live only to
      // subscriptions scoped to channels, that is, with `#h` in every filter.
      const channelScoped = event.kind >= 39000 && event.kind <= 39003;
      for (const conn of conns) {
        if (!conn.authed) continue;
        for (const [subId, filters] of conn.subs) {
          if (channelScoped && !filters.every((f) => Array.isArray(f["#h"]))) continue;
          if (matches(filters, event)) send(conn, ["EVENT", subId, event]);
        }
      }
    },
    dropAll() {
      for (const conn of conns) conn.socket.terminate();
    },
    setRefuse(value) {
      refuse = value;
    },
    /** How the WebSocket handshake is answered from now on: "accept", "reject", "hang" or "nostr-auth". */
    setHandshake(mode) {
      handshake = mode;
    },
    /** The current connections stay open but never answer again. */
    deafenAll() {
      for (const conn of conns) conn.deaf = true;
    },
    liveConnections() {
      return [...conns].filter((c) => !c.deaf && c.authed).length;
    },
    /** Answers the NIP-11 requests held by hooks.holdNip11, and holds no more. */
    releaseNip11() {
      hooks.holdNip11 = false;
      for (const answer of held.splice(0)) answer();
    },
    /** Signs an event template with this relay's key. */
    sign(template) {
      return finalizeEvent(template, relaySecret);
    },
    /** A message as the relay posts it for a workflow (see workflowMessage), signed by this relay. */
    workflowMessage(options) {
      return workflowMessage(relaySecret, options);
    },
    /** Publishes a channel's member roster (kind 39002), signed by the relay unless `signer` is given. */
    roster(channel, members, { signer = relaySecret } = {}) {
      const tags = [["d", channel], ...members.map((m) => ["p", m, "member"])];
      this.publish(finalizeEvent({ kind: 39002, created_at: nextTime(), content: "", tags }, signer));
    },
    /** Publishes a channel's metadata (kind 39000), signed by the relay unless `signer` is given. */
    metadata(channel, { type = "stream", members = [], archived = false, visibility, name = "test room", labels = [], signer = relaySecret } = {}) {
      const tags = [
        ["d", channel],
        ["name", name],
        ["t", type],
        ...labels.map((l) => ["t", l]),
        ...(visibility ? [[visibility]] : []),
        ...(archived ? [["archived"]] : []),
        ...members.map((m) => ["p", m]),
      ];
      this.publish(finalizeEvent({ kind: 39000, created_at: nextTime(), content: "", tags }, signer));
    },
    /** Stores a file as Blossom media and returns its URL (`<http base>/media/<sha256>.<ext>`) and sha256. */
    addMedia(data, type = "application/octet-stream", ext = "bin") {
      const buf = Buffer.from(data);
      const hash = sha256(buf);
      media.set(hash, { data: buf, type });
      return { url: `${httpBase}/media/${hash}.${ext}`, sha256: hash, size: buf.length };
    },
    /** The relay's notice that `member` was added to (44100) or removed from (44101) `channel`. */
    notify(kind, channel, member) {
      const tags = [["p", member], ["h", channel]];
      this.publish(finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), content: "{}", tags }, relaySecret));
    },
    /** The channel ids the newest main subscription listens in, and the DM-only filter's ids. */
    latestSubscription() {
      const req = [...stats.reqs].reverse().find((r) => r.subId.startsWith("buzz-channel-sub-"));
      if (!req) return null;
      // The DM filter is the chat filter without a `#p`; the canvas and note filters ask for other kinds.
      const chat = (f) => Array.isArray(f?.kinds) && f.kinds.includes(9);
      const direct = req.filters.slice(1).find((f) => chat(f) && !f["#p"]);
      return {
        subId: req.subId,
        mentions: [...(req.filters[0]?.["#h"] ?? [])].sort(),
        direct: [...(direct?.["#h"] ?? [])].sort(),
        canvas: req.filters.find((f) => f?.kinds?.includes(40100)) ?? null,
        notes: req.filters.find((f) => f?.kinds?.includes(30023)) ?? null,
      };
    },
    async close() {
      for (const conn of conns) conn.socket.terminate();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => http.close(resolve));
    },
  };
  return relay;
}

/** A signed kind-9 channel message. */
export function message(secret, { channel, mention, content = "hello", createdAt, tags = [] }) {
  const t = [["h", channel], ...(mention ? [["p", mention]] : []), ...tags];
  return finalizeEvent(
    { kind: 9, created_at: createdAt ?? Math.floor(Date.now() / 1000), content, tags: t },
    secret,
  );
}

/**
 * A kind-9 message as the relay posts it for a workflow's send_message step,
 * signed by `secret` (the relay's, for a real one): the owner's `p` tag first
 * (marked `owner`, so it is no mention), the workflow and owner stamps, a
 * plain `p` tag for each of `mentions` and a `buzz:workflow-mention` stamp for
 * each of `stamped`, by default the mentions: the targets named in the
 * owner's own step text.
 */
export function workflowMessage(secret, { channel, owner, mentions = [], stamped = mentions, content = "from a workflow", createdAt, tags = [] }) {
  const t = [
    ["p", owner, "", "owner"],
    ["h", channel],
    ["buzz:workflow", "true"],
    ["buzz:workflow-owner", owner],
    ...mentions.map((m) => ["p", m]),
    ...stamped.map((m) => ["buzz:workflow-mention", m]),
    ...tags,
  ];
  return finalizeEvent({ kind: 9, created_at: createdAt ?? Math.floor(Date.now() / 1000), content, tags: t }, secret);
}
