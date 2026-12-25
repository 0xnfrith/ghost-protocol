// The Desktop bridge (README.md, "Desktop bridge"): how an agent whose key Buzz Desktop holds reaches Buzz. That is an
// agent on a community that requires NIP-FI, which admits an agent only with evidence that Desktop mints and attaches
// itself, so the key, and every signature, stay in Desktop.
//
// GHOST Protocol's Buzz plugin starts `gp bridge` in the agent's container (`docker exec -i`) and keeps it running while
// Desktop runs the agent. Its stdin and stdout carry JSON lines, one object per line, to and from the plugin:
//
//   plugin -> container  {"t":"hello","v":1,"agent":<pubkey>,"relay":<wss://...>}
//                        {"t":"delivery","id":<string>,"event":<the mention, a signed kind 9>,"context":[<events of its thread>],"dm":true}
//                        {"t":"mcp-reply","id":<string>,"message":<a JSON-RPC response>}
//   container -> plugin  {"t":"hello","v":1}
//                        {"t":"mcp","id":<string>,"message":<a JSON-RPC request or notification>}
//
// `dm` is there, and true, only for a message in a direct message with the agent: the hub hands the mark on to the channel,
// which delivers a trusted person's direct message without a mention.
//
// The plugin answers each `mcp` message with Desktop's own Buzz tools for the agent, which sign as it and attach the
// NIP-FI evidence. Nothing here holds a key or a token.
//
// Inside the container the hub (this file's `startHub`) serves the two Buzz servers of the agent's claude over a unix
// socket only its user can open: the channel (src/bridge-channel.mjs) takes the deliveries, and the Buzz tools
// (src/bridge-mcp.mjs) send their requests through it and get their replies back. Neither side trusts the other's lines:
// a line over MAX_LINE bytes is dropped whole, and one that is not a JSON object of a known shape is dropped and logged
// by its type only, never its text.
// A request for a method or a tool the bridge does not carry is refused here, whoever sent it (src/bridge-tools.mjs, `refusal`).
import { createServer, connect } from "node:net";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { refusal } from "./bridge-tools.mjs";

export const BRIDGE_VERSION = 1;
/** The longest line either side takes, in bytes: a longer one is dropped whole. */
export const MAX_LINE = 1024 * 1024;
/** Deliveries kept while no channel listens, oldest dropped first. */
export const QUEUE_MAX = 100;
/** Requests one hub keeps waiting for Desktop's answer at once; another is refused at once. */
export const IN_FLIGHT_MAX = 32;
export const DESKTOP_GONE = "Buzz Desktop is not connected: it is closed, or it does not run this agent now";
/** The default socket: in the container's own filesystem, never the agent's data volume. */
export const DEFAULT_SOCKET = "/tmp/gp-bridge/hub.sock";

const ID = /^[A-Za-z0-9._:-]{1,64}$/;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Calls `onLine(text)` for each complete line of `stream`, and `onDropped(reason)` for one it drops: a line longer
 * than `max` bytes is dropped whole, up to its newline. A last line without a newline is dropped at the end.
 */
export function readLines(stream, { max = MAX_LINE, onLine, onDropped = () => {} }) {
  let parts = [];
  let size = 0;
  let skipping = false;
  stream.on("data", (chunk) => {
    let buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    for (;;) {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) {
        if (!skipping) {
          size += buf.length;
          if (size > max) {
            skipping = true;
            parts = [];
            size = 0;
            onDropped("oversize");
          } else parts.push(buf);
        }
        return;
      }
      const head = buf.subarray(0, nl);
      buf = buf.subarray(nl + 1);
      if (skipping) {
        skipping = false;
        continue;
      }
      if (size + head.length > max) {
        parts = [];
        size = 0;
        onDropped("oversize");
        continue;
      }
      parts.push(head);
      const text = Buffer.concat(parts).toString("utf8");
      parts = [];
      size = 0;
      onLine(text);
    }
  });
}

/** The JSON object a line holds, or undefined. */
export function parseLine(text) {
  try {
    const v = JSON.parse(text);
    return isObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** One line to write: the object as JSON, and a newline. */
export const line = (obj) => `${JSON.stringify(obj)}\n`;

/** Why a line from the plugin is not one the hub takes, or null when it is one. */
export function pluginLineProblem(msg) {
  if (!msg) return "not a JSON object";
  switch (msg.t) {
    case "hello":
      if (msg.v !== BRIDGE_VERSION) return "hello: another bridge version";
      if (typeof msg.agent !== "string" || !/^[0-9a-f]{64}$/.test(msg.agent)) return "hello: no agent";
      if (typeof msg.relay !== "string" || !/^wss?:\/\//.test(msg.relay)) return "hello: no relay";
      return null;
    case "delivery":
      if (typeof msg.id !== "string" || !ID.test(msg.id)) return "delivery: no id";
      if (!isObject(msg.event)) return "delivery: no event";
      if (msg.context !== undefined && !Array.isArray(msg.context)) return "delivery: context is not a list";
      return null;
    case "mcp-reply":
      if (typeof msg.id !== "string" || !ID.test(msg.id)) return "mcp-reply: no id";
      if (!isObject(msg.message)) return "mcp-reply: no message";
      return null;
    default:
      return "unknown type";
  }
}

/** Why a line from a local client is not one the hub takes, or null when it is one. */
export function clientLineProblem(msg) {
  if (!msg) return "not a JSON object";
  switch (msg.t) {
    case "subscribe":
    case "state":
      return null;
    case "mcp":
      if (typeof msg.id !== "string" || !ID.test(msg.id)) return "mcp: no id";
      if (!isObject(msg.message) || msg.message.jsonrpc !== "2.0" || typeof msg.message.method !== "string") return "mcp: not a JSON-RPC request";
      return null;
    default:
      return "unknown type";
  }
}

/** A JSON-RPC error answer to `message`, or undefined for a notification, which gets none. */
export function rpcError(message, text, code = -32000) {
  if (!isObject(message) || message.id === undefined || message.id === null) return undefined;
  return { jsonrpc: "2.0", id: message.id, error: { code, message: text } };
}

/** Makes the socket's folder, only its user's. An earlier hub's socket may be there, to be replaced; anything else is refused. */
function prepareSocket(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (!st.isSocket()) throw new Error(`${path} exists and is not a socket`);
}

/** The socket file at `path`, by its inode, or null when there is none. */
function inodeOf(path) {
  try {
    return lstatSync(path, { bigint: true }).ino;
  } catch {
    return null;
  }
}

/**
 * The hub: the plugin's lines on `input` and `output` (the bridge's stdin and stdout), and the local clients on the
 * socket at `socketPath`. Resolves with `{ done }` once it listens; `done` settles when the plugin's side ends (its
 * input closes), after every waiting client was told Desktop is gone and the socket was taken away, unless a later hub
 * has put its own there by then.
 */
export async function startHub({ input, output, socketPath = DEFAULT_SOCKET, log = () => {}, queueMax = QUEUE_MAX, inFlightMax = IN_FLIGHT_MAX }) {
  const clients = new Set();
  const pending = new Map(); // hub id -> { client, id, rpcId }
  const queue = [];
  let hello = null;
  let seq = 0;
  let ended = false;
  const dropped = new Map();
  const drop = (side, why) => {
    const n = (dropped.get(`${side}: ${why}`) ?? 0) + 1;
    dropped.set(`${side}: ${why}`, n);
    // The first of each kind, then every hundredth: never the line itself.
    if (n === 1 || n % 100 === 0) log(`bridge: dropped a line from ${side} (${why}; ${n} so far)`);
  };
  const toPlugin = (obj) => {
    if (!ended) output.write(line(obj));
  };
  const toClient = (client, obj) => {
    if (!client.destroyed) client.write(line(obj));
  };
  const deliver = (msg) => {
    const listeners = [...clients].filter((c) => c.subscribed);
    if (listeners.length === 0) {
      queue.push(msg);
      if (queue.length > queueMax) {
        queue.shift();
        drop("Desktop", "a delivery was dropped: no channel listened");
      }
      return;
    }
    for (const c of listeners) toClient(c, { t: "delivery", id: msg.id, event: msg.event, ...(msg.context ? { context: msg.context } : {}), ...(msg.dm === true ? { dm: true } : {}) });
  };

  prepareSocket(socketPath);
  const server = createServer((client) => {
    clients.add(client);
    client.subscribed = false;
    client.on("error", () => {});
    client.on("close", () => {
      clients.delete(client);
      for (const [hid, p] of pending) if (p.client === client) pending.delete(hid);
    });
    readLines(client, {
      onDropped: (why) => drop("a local client", why),
      onLine: (text) => {
        const msg = parseLine(text);
        const problem = clientLineProblem(msg);
        if (problem) return drop("a local client", problem);
        if (msg.t === "state") return toClient(client, { t: "state", attached: !ended, ...(hello ? { agent: hello.agent, relay: hello.relay } : {}) });
        if (msg.t === "subscribe") {
          client.subscribed = true;
          for (const m of queue.splice(0)) deliver(m);
          return;
        }
        // An `mcp` request. What the tools' MCP server would refuse is refused here too, so a client that skipped that server gets no more through (the log says
        // that one was refused, never what it asked for).
        const why = refusal(msg.message);
        if (why) {
          drop("a local client", "an mcp request outside the allowlist");
          return toClient(client, { t: "mcp-reply", id: msg.id, message: rpcError(msg.message, why, -32601) ?? {} });
        }
        // Otherwise: to the plugin, under an id of the hub's own, so two clients' ids never meet.
        if (ended) return toClient(client, { t: "mcp-reply", id: msg.id, message: rpcError(msg.message, DESKTOP_GONE) ?? {} });
        if (msg.message.id !== undefined && pending.size >= inFlightMax) {
          return toClient(client, { t: "mcp-reply", id: msg.id, message: rpcError(msg.message, "too many Buzz requests at once; try again") });
        }
        const hid = String(++seq);
        if (msg.message.id !== undefined) pending.set(hid, { client, id: msg.id, rpcId: msg.message.id, message: msg.message });
        toPlugin({ t: "mcp", id: hid, message: msg.message });
      },
    });
  });
  // Two hubs can overlap: the plugin starts a new bridge without waiting for the old one's end. So each listens on a name of
  // its own and moves that into place. Node's server.close() deletes the name it listened on, whoever's file is there by
  // then: that is this hub's own name, gone since the move, and never the shared one. The name is as long as "hub.sock",
  // since a unix socket's path has room for about a hundred bytes. A bridge killed between the two steps leaves one small
  // socket file behind, which nobody opens.
  const ownPath = join(dirname(socketPath), `hub-${randomBytes(3).toString("base64url")}`);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(ownPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  let inode;
  try {
    chmodSync(ownPath, 0o600);
    inode = inodeOf(ownPath);
    renameSync(ownPath, socketPath);
  } catch (err) {
    server.close();
    throw err;
  }

  let finish;
  const done = new Promise((resolve) => (finish = resolve));
  const end = () => {
    if (ended) return;
    ended = true;
    for (const [, p] of pending) {
      const answer = rpcError(p.message, DESKTOP_GONE);
      if (answer) toClient(p.client, { t: "mcp-reply", id: p.id, message: answer });
    }
    pending.clear();
    for (const c of clients) {
      toClient(c, { t: "gone" });
      c.end();
    }
    // Only this hub's own socket is taken away: a later hub may have moved its own there. Looked at before the close, since
    // the inode is surely this hub's only while its socket is open; after that a new file may get the same number.
    try {
      if (inode !== null && inodeOf(socketPath) === inode) rmSync(socketPath, { force: true });
    } catch {
      // already gone
    }
    server.close();
    log("bridge: Buzz Desktop's side closed");
    finish();
  };
  readLines(input, {
    onDropped: (why) => drop("Desktop", why),
    onLine: (text) => {
      const msg = parseLine(text);
      const problem = pluginLineProblem(msg);
      if (problem) return drop("Desktop", problem);
      if (msg.t === "hello") {
        hello = { agent: msg.agent, relay: msg.relay };
        log(`bridge: Desktop runs agent ${msg.agent.slice(0, 12)} on ${msg.relay}`);
        return;
      }
      if (msg.t === "delivery") return deliver(msg);
      const p = pending.get(msg.id);
      if (!p) return drop("Desktop", "mcp-reply: nothing waits for it");
      pending.delete(msg.id);
      // The reply answers the client's request: its JSON-RPC id is the client's own, whatever Desktop's line says.
      toClient(p.client, { t: "mcp-reply", id: p.id, message: { ...msg.message, jsonrpc: "2.0", id: p.rpcId } });
    },
  });
  input.on("end", end);
  input.on("close", end);
  toPlugin({ t: "hello", v: BRIDGE_VERSION });
  log(`bridge: listening on ${socketPath}`);
  return { done, server };
}

/**
 * A local client of the hub: `request(message)` sends a JSON-RPC message to Desktop and resolves with its answer
 * (undefined for a notification), `subscribe(onDelivery)` takes the deliveries, `state()` asks whether Desktop is
 * attached. `onGone` is called once when the hub or Desktop goes away; then every waiting request is answered with
 * DESKTOP_GONE, and the client is done: make a new one to try again.
 */
export class BridgeClient {
  constructor({ socketPath = DEFAULT_SOCKET, onGone = () => {}, log = () => {} } = {}) {
    Object.assign(this, { socketPath, onGone, log, waiting: new Map(), seq: 0, gone: false, onDelivery: null, stateWaiters: [] });
  }

  open() {
    return new Promise((resolve, reject) => {
      const sock = connect(this.socketPath);
      this.sock = sock;
      sock.once("connect", () => resolve(this));
      sock.once("error", (err) => {
        if (!this.connected) reject(err);
        this.close();
      });
      sock.on("connect", () => (this.connected = true));
      sock.on("close", () => this.close());
      readLines(sock, {
        onDropped: (why) => this.log(`bridge client: dropped a line from the hub (${why})`),
        onLine: (text) => this.take(parseLine(text)),
      });
    });
  }

  take(msg) {
    if (!msg) return;
    if (msg.t === "gone") return this.close();
    if (msg.t === "state") {
      for (const w of this.stateWaiters.splice(0)) w(msg);
      return;
    }
    if (msg.t === "delivery") return this.onDelivery?.(msg);
    if (msg.t === "mcp-reply" && typeof msg.id === "string") {
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      w(msg.message);
    }
  }

  send(obj) {
    if (this.gone) return false;
    this.sock.write(line(obj));
    return true;
  }

  /** Sends a JSON-RPC request (resolves with the answer) or notification (resolves with undefined). */
  request(message) {
    const notification = message.id === undefined || message.id === null;
    const id = `c${++this.seq}`;
    if (this.gone) return Promise.resolve(notification ? undefined : rpcError(message, DESKTOP_GONE));
    if (notification) {
      this.send({ t: "mcp", id, message });
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      this.waiting.set(id, (answer) => resolve(answer));
      this.waiting.get(id).message = message;
      this.send({ t: "mcp", id, message });
    });
  }

  subscribe(onDelivery) {
    this.onDelivery = onDelivery;
    this.send({ t: "subscribe" });
  }

  state() {
    if (this.gone) return Promise.resolve({ attached: false });
    return new Promise((resolve) => {
      this.stateWaiters.push(resolve);
      this.send({ t: "state" });
    });
  }

  close() {
    if (this.gone) return;
    this.gone = true;
    for (const [, w] of this.waiting) w(rpcError(w.message, DESKTOP_GONE));
    this.waiting.clear();
    for (const w of this.stateWaiters.splice(0)) w({ attached: false });
    this.sock?.destroy();
    this.onGone();
  }
}
