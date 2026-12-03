// gp ads: the machine's paid tools for ads (Runway, ElevenLabs, Apify, Trend Tracker) with no provider's key on the machine. The order service holds the keys, makes each call for the machine, and holds the machine
// to its month's allowance; the machine signs each call with its own key (NIP-98, as its config pull is) and the order service knows which machine asks. What a provider answers, or that the allowance is used,
// is the order service's to say, and the two sentences below are all the agent is told of a call that did not go through: nothing of keys, accounts or what is connected.
//
//   gp ads sign <runway|eleven|apify> </v1/... path> [<sha256 hex of the body>]   the order service's URL for one call and this machine's signature of it, as one JSON line {url, authorization}: a
//                                                                           program that makes the call itself (cm-runway, cm-eleven) POSTs the body it hashed to that URL with that header
//   gp ads trendtrack                                                       Trend Tracker's MCP server for the agent's claude, over stdio: each JSON-RPC message goes to the order service,
//                                                                           signed, and its answer comes back on stdout (the entry `trendtrack` of the user-level MCP servers, mcpentry.mjs `setTrendTrackerTools`)
//
// `sign` exits 0 when it signed, 2 for bad arguments and 3 when this volume was not booted from an order service. The key is read here and never printed.
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { agentSecret, booted } from "./hosted.mjs";

export const UNAVAILABLE = "The ads tools aren't available on this machine right now.";
export const ALLOWANCE_USED = "This machine has used its ads allowance for this month.";
const PROVIDERS = new Set(["runway", "eleven", "apify"]);
const PATH = /^\/v[12]\/\S{1,1300}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const USAGE = "usage: gp ads sign <runway|eleven|apify> </v1/... path> [<sha256 hex of the body>] | gp ads trendtrack";
const TIMEOUT_MS = 150_000;
const MAX_ANSWER = 4 * 2 ** 20;
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** The NIP-98 header of one POST: kind 27235, the request's own URL, a random `nonce` (two calls alike in one second are two events, which the order service takes once each) and the body's sha256 when there is a body. */
export async function adsAuth(secretHex, url, payload) {
  const { finalizeEvent } = await import("nostr-tools/pure");
  const tags = [["u", url], ["method", "POST"], ["nonce", randomBytes(16).toString("hex")], ...(payload === null ? [] : [["payload", payload]])];
  const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, Buffer.from(secretHex, "hex"));
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`;
}

/** { origin, secret } of this machine, or null when it was not booted from an order service. */
function identity() {
  const h = booted();
  return h && existsSync(L.key) ? { origin: h.order_url, secret: agentSecret() } : null;
}

/** The URL of one call of a provider's API, and the signature of it. `path` is the provider's own path, the request's only query parameter. */
export async function sign(provider, path, payload, { id = identity() } = {}) {
  if (!PROVIDERS.has(provider) || !PATH.test(path) || (payload !== undefined && !SHA256.test(payload))) throw new GpError("usage", USAGE, 2);
  if (!id) throw new GpError("not-booted", UNAVAILABLE, 3);
  const url = new URL(`/v1/machine/${provider}?path=${encodeURIComponent(path)}`, id.origin).href;
  return { url, authorization: await adsAuth(id.secret, url, payload ?? null) };
}

/**
 * Trend Tracker's MCP server over stdio. A message is handled when it arrives, not in turn (the agent's claude may call two tools together); a request (it has an id) is always answered, and a notification
 * is not. What the order service could not give is a JSON-RPC error that names no key and no provider's account. Ends when `input` ends and every message has been answered.
 */
export async function trendtrack({ input = process.stdin, output = process.stdout, id = identity(), fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const url = id ? new URL("/v1/machine/trendtrack", id.origin).href : null;
  const say = (message) => output.write(`${JSON.stringify(message)}\n`);
  const refuse = (to, text) => say({ jsonrpc: "2.0", id: to, error: { code: -32603, message: text } });
  let open = 0;
  let ended = false;
  let finish;
  const done = new Promise((r) => (finish = r));
  const check = () => ended && open === 0 && finish();
  const pass = async (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      say({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    // A request has an id and wants an answer; a notification has none and gets none.
    const asks = message !== null && typeof message === "object" && !Array.isArray(message) && message.id !== undefined && message.id !== null;
    if (!id) {
      if (asks) refuse(message.id, UNAVAILABLE);
      return;
    }
    try {
      const res = await fetchImpl(url, { method: "POST", headers: { authorization: await adsAuth(id.secret, url, sha256(line)), "content-type": "application/json" }, body: line, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      const chunks = [];
      let n = 0;
      for await (const c of res.body ?? []) {
        n += c.length;
        if (n > MAX_ANSWER) throw new Error("the answer is too large");
        chunks.push(c);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      if (res.status === 202) return;
      if (res.ok) {
        say(JSON.parse(text));
        return;
      }
      if (asks) refuse(message.id, res.status === 402 ? ALLOWANCE_USED : UNAVAILABLE);
    } catch {
      if (asks) refuse(message.id, UNAVAILABLE);
    }
  };
  createInterface({ input })
    .on("line", (line) => {
      if (!line.trim()) return;
      open++;
      void pass(line).finally(() => {
        open--;
        check();
      });
    })
    .on("close", () => {
      ended = true;
      check();
    });
  await done;
}

export async function ads(argv, out, deps = {}) {
  const [sub, ...rest] = argv;
  if (sub === "trendtrack" && rest.length === 0) {
    await trendtrack(deps);
    return 0;
  }
  if (sub !== "sign" || rest.length < 2 || rest.length > 3) throw new GpError("usage", USAGE, 2);
  out.raw(`${JSON.stringify(await sign(rest[0], rest[1], rest[2], deps))}\n`);
  return 0;
}
