// The relay connection's WebSocket, which can carry Nostr HTTP auth on the upgrade.
//
// Some relays gate the WebSocket upgrade itself: they answer an upgrade with no
// credentials `401` and `www-authenticate: Nostr`, and never get as far as a
// NIP-42 challenge. Node's own WebSocket cannot set a header, so this one is
// the `ws` package's, and it dials once more with `Authorization: Nostr
// <base64 kind-27235>` (src/nip98.mjs, signed by the agent's signer, for a GET of
// the relay's own address) when the first answer is that challenge. NIP-42
// stays as it was: a relay that takes the upgrade and then asks for a login
// gets it from the caller, as before.
//
// It looks like Node's WebSocket to the callers (onopen, onmessage with a
// `data` string, onerror, onclose with a `code`, readyState, send, close), and
// keeps what the callers are written for: a failed opening handshake is one
// `error` event and no `close`; and every event after the opening (a frame, an
// error, the close) comes in its own task, in order, so a caller that sets
// onmessage after awaiting the opening still gets the relay's first frame
// (`ws` itself can emit that frame in the same tick as the opening).
//
// A handshake the relay answers with an HTTP status in place of the upgrade
// sets `refused` to { status, wwwAuthenticate } before that error, so a caller
// can name the refusal instead of calling the relay unreachable. A 401 that
// was answered with the header and refused again is that refusal too.
import WebSocket from "ws";
import { nip98 } from "./nip98.mjs";

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;
/** A `www-authenticate` that asks for Nostr HTTP auth (NIP-98): the scheme `Nostr`, alone or with parameters. */
export const NOSTR_CHALLENGE = /^\s*Nostr(?:$|[\s,])/i;
/** The longest `www-authenticate` kept: it is the relay's text, shown and logged. */
const MAX_CHALLENGE = 200;

/** A relay-supplied header as short text on one line. */
const oneLine = (value) => String(value ?? "").slice(0, MAX_CHALLENGE).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();

/** How a refused handshake is said in a log line and in a detail: `HTTP 401, www-authenticate: Nostr`. */
export const describeRefusal = (refused) => `HTTP ${refused.status}${refused.wwwAuthenticate ? `, www-authenticate: ${refused.wwwAuthenticate}` : ""}`;

/**
 * True when the relay itself said no to the upgrade: an HTTP 4xx. Any other status in place of the upgrade (a 5xx from a relay
 * that is restarting or from its proxy, a redirect) says the relay is not there now, and is no refusal.
 */
export const isRefusal = (refused) => Number.isInteger(refused?.status) && refused.status >= 400 && refused.status < 500;

/** True when a refusal is one that Nostr HTTP auth answers: 401 with a `Nostr` challenge. */
export const needsNostrHttpAuth = (refused) => refused?.status === 401 && NOSTR_CHALLENGE.test(refused.wwwAuthenticate ?? "");

export class RelaySocket {
  /**
   * @param {string} url the relay's websocket URL
   * @param {object} [o]
   * @param {{sign: (event: object) => Promise<object>}} [o.signer] the agent's signer (src/signer.mjs), which signs the upgrade's NIP-98 header; without it a Nostr challenge is a refusal
   * @param {typeof WebSocket} [o.WebSocketImpl] the `ws`-shaped class to dial with (for the tests)
   */
  constructor(url, { signer, WebSocketImpl = WebSocket } = {}) {
    this.url = url;
    this.signer = signer ?? null;
    this.Impl = WebSocketImpl;
    this.onopen = this.onmessage = this.onerror = this.onclose = null;
    this.refused = null; // { status, wwwAuthenticate } once a handshake was answered with a status
    this.httpAuth = false; // the upgrade carried Authorization: Nostr
    this.ended = false; // a failed handshake was reported, or close() was called before the opening
    this.opened = false;
    this.queue = []; // events after the opening, each delivered in its own task
    this.dial(null);
  }

  get readyState() {
    if (this.ended) return CLOSED;
    return this.ws ? this.ws.readyState : CONNECTING;
  }

  dial(authorization) {
    // Plain frames: the connection asks for no compression, which nothing here needs.
    const ws = new this.Impl(this.url, { perMessageDeflate: false, ...(authorization ? { headers: { authorization } } : {}) });
    this.ws = ws;
    ws.on("unexpected-response", (req, res) => {
      if (ws !== this.ws || this.ended) return;
      const refused = { status: res.statusCode, wwwAuthenticate: oneLine(res.headers["www-authenticate"]) };
      res.resume();
      req.destroy();
      if (!authorization && this.signer && needsNostrHttpAuth(refused)) {
        // The relay asks for Nostr HTTP auth on the upgrade: once more, with it.
        this.httpAuth = true;
        this.redial(refused);
        return;
      }
      this.refuse(refused);
    });
    ws.on("open", () => {
      if (ws !== this.ws || this.ended) return;
      this.opened = true;
      this.onopen?.({ type: "open" });
    });
    ws.on("message", (data, isBinary) => {
      if (ws !== this.ws) return;
      this.later("onmessage", { type: "message", data: isBinary ? data : data.toString("utf8") });
    });
    ws.on("error", (err) => {
      if (ws !== this.ws || this.ended) return;
      if (!this.opened) this.fail(err?.message ?? "could not connect");
      else this.later("onerror", { type: "error", message: err?.message ?? "connection error" });
    });
    ws.on("close", (code, reason) => {
      // Before the opening, the error said it all (Node's WebSocket sends no close then).
      if (ws !== this.ws || !this.opened) return;
      this.later("onclose", { type: "close", code, reason: Buffer.isBuffer(reason) ? reason.toString("utf8") : String(reason ?? "") });
    });
  }

  /**
   * The second dial, once its header is signed. Until then there is no socket: the first one's own error and close, which its
   * destroyed request still brings, are nobody's, and a caller that closes meanwhile ends it here.
   */
  async redial(refused) {
    this.ws = null;
    let authorization;
    try {
      authorization = await nip98(this.signer, this.url, "GET", this.url);
    } catch {
      this.httpAuth = false;
      this.refuse(refused);
      return;
    }
    if (this.ended) return;
    try {
      this.dial(authorization);
    } catch (err) {
      this.fail(err?.message ?? "could not connect");
    }
  }

  /** The relay's own no to the upgrade. */
  refuse(refused) {
    this.refused = refused;
    this.fail(`the relay refused the connection (${describeRefusal(refused)})`);
  }

  /** Delivers an event after the opening in a task of its own, after the ones before it, to the handler set then. */
  later(handler, event) {
    this.queue.push([handler, event]);
    if (this.queue.length > 1) return;
    const next = () => {
      const [name, e] = this.queue[0];
      try {
        this[name]?.(e);
      } finally {
        this.queue.shift();
        if (this.queue.length > 0) setImmediate(next);
      }
    };
    setImmediate(next);
  }

  /** The failed opening handshake: one error event, and the socket is closed. */
  fail(message) {
    if (this.ended || this.failing) return;
    // The error comes first, while readyState is still CONNECTING, as Node's does.
    this.failing = true;
    try {
      this.onerror?.({ type: "error", message, refused: this.refused });
    } finally {
      this.ended = true;
      this.drop();
    }
  }

  drop() {
    try {
      this.ws.terminate();
    } catch {
      // already gone
    }
  }

  /** As Node's WebSocket: a send before the opening throws, a send after the close is dropped. */
  send(data) {
    const state = this.readyState;
    if (state === CONNECTING) throw new Error("the connection is not open yet");
    if (state === OPEN) this.ws.send(data);
  }

  close(code, reason) {
    if (!this.opened) {
      // Nothing to close cleanly before the opening: stop dialing, quietly.
      this.ended = true;
      this.drop();
      return;
    }
    try {
      this.ws.close(code, reason);
    } catch {
      this.drop();
    }
  }

  /** Stops at once, with no close handshake. */
  terminate() {
    if (!this.opened) this.ended = true;
    this.drop();
  }
}
