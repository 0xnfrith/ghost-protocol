// NIP-98: the `Authorization` of an HTTP request, signed by a Nostr key.
//
// One kind-27235 event that names the request's own URL and method, and the
// sha256 of its body when there is one, base64-encoded after `Nostr `. The
// image's order-service calls (docker/gp/hosted.mjs) and the relay connection's
// WebSocket upgrade (src/socket.mjs) both use this one.
import { createHash, randomBytes } from "node:crypto";
import { finalizeEvent } from "nostr-tools/pure";

export const KIND_HTTP_AUTH = 27235;

/**
 * @param {string|Uint8Array} secret the key: 64 hex characters or 32 bytes
 * @param {string} origin the address the path is read against
 * @param {string} method the HTTP method
 * @param {string} path the request's path, or its full address
 * @param {string|Buffer} [body] the request's body, when it has one
 * @returns {string} `Nostr <base64 of the signed event>`
 */
export function nip98(secret, origin, method, path, body) {
  const key = typeof secret === "string" ? Buffer.from(secret, "hex") : secret;
  // The nonce keeps two requests of one second from being one event, which a service may take once only.
  const tags = [["u", new URL(path, origin).href], ["method", method], ["nonce", randomBytes(8).toString("hex")], ...(body === undefined ? [] : [["payload", createHash("sha256").update(body).digest("hex")]])];
  const event = finalizeEvent({ kind: KIND_HTTP_AUTH, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, key);
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`;
}
