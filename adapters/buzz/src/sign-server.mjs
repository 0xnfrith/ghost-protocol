#!/usr/bin/env node
// The key process: it holds the agent's key as a user of its own and signs for the agent's programs, which cannot read it.
// `launch.mjs serve sign` runs it (README.md, "Key service"): systemd on a server, docker/keeper in a GHOST Protocol container. Its
// argument is the descriptor of the listening sign.sock. src/signer.mjs asks it.
//
// One line of JSON each way, any number on a connection, answered in the order asked:
//   {"op":"pubkey"}                      {"pubkey":<64 hex>}
//   {"op":"sign","event":{...}}          {"event":<the event, with its pubkey, id and sig>}
//   {"op":"encrypt","to":..,"text":..}   {"text":<NIP-44 v2>}
//   anything else                        {"error":<fixed words>}
//
// What it does not do, whoever asks:
//   - it signs whole events only, never a hash that is handed to it;
//   - only of the kinds our own programs sign (KINDS; test/sign-server.test.mjs holds the list to the code);
//   - never with a time more than AHEAD_SECONDS after its own clock, so that nobody can collect logins for later;
//   - it never says the key or a key it shares with another, and does not decrypt;
//   - for encrypt it makes the random number itself (signer.mjs): whoever may choose it can decrypt with it.
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { isAnswerMark, KIND_ANSWER_MARK } from "./mark-kind.mjs";
import { isReminder, isReminderOff, KIND_WORKFLOW } from "./reminders.mjs";
import { signerFromEnv } from "./signer.mjs";

export const KINDS = new Set([
  0, // a profile
  5, // a deletion: only of one of the agent's own workflows (a reminder taken off)
  7, // a reaction
  9, // a message
  20001, // presence
  20002, // typing
  22242, // the relay's login
  24200, // the activity, for the owner
  24242, // a media upload or fetch
  27235, // Nostr HTTP auth
  30315, // the status line
  30617, // a git repository
  30620, // a workflow: only a reminder, in its exact form (src/reminders.mjs)
  45010, // the answer mark (src/marks.mjs), and no other artifact
]);
/** A profile's time may be a second or two ahead (docker/gp/profile.mjs), and clocks differ a little. */
export const AHEAD_SECONDS = 60;
const LINE_MAX = 1024 * 1024;
const IDLE_MS = 60_000;
const FIELDS = new Set(["kind", "created_at", "tags", "content", "pubkey"]);
const HEX64 = /^[0-9a-f]{64}$/;

/** Why the event is not signed, or null. */
export function refusal(event, pubkey, now = Date.now()) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return "an event is an object";
  if (Object.keys(event).some((k) => !FIELDS.has(k))) return "an event to sign has a kind, a time, tags and a content, and nothing else";
  if (!KINDS.has(event.kind)) return "this kind of event is not signed here";
  if (!Number.isSafeInteger(event.created_at) || event.created_at < 0) return "the event's time is not a time in seconds";
  if (event.created_at > Math.floor(now / 1000) + AHEAD_SECONDS) return "the event's time is ahead of this machine's clock";
  if (!Array.isArray(event.tags) || !event.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string"))) return "the event's tags are not lists of words";
  if (typeof event.content !== "string") return "the event's content is not a text";
  if (event.kind === KIND_ANSWER_MARK && !isAnswerMark(event)) return "of this kind only the answer mark is signed here";
  if (event.kind === KIND_WORKFLOW && !isReminder(event)) return "of this kind only a reminder is signed here";
  if (event.kind === 5 && !isReminderOff(event, pubkey)) return "of this kind only the end of a reminder is signed here";
  if (event.pubkey !== undefined && event.pubkey !== pubkey) return "the event names another key";
  return null;
}

/** The answer to one line. */
export async function answer(line, signer) {
  let q;
  try {
    q = JSON.parse(line);
  } catch {
    return { error: "the question is not JSON" };
  }
  try {
    if (q?.op === "pubkey") return { pubkey: signer.pubkey };
    if (q?.op === "sign") {
      const no = refusal(q.event, signer.pubkey);
      if (no) return { error: no };
      const { kind, created_at, tags, content } = q.event;
      return { event: await signer.sign({ kind, created_at, tags, content }) };
    }
    if (q?.op === "encrypt") {
      if (!HEX64.test(q.to ?? "") || typeof q.text !== "string") return { error: "encrypt takes a public key and a text" };
      return { text: await signer.encrypt(q.to, q.text) };
    }
  } catch {
    return { error: "it could not be done" }; // never the library's own words: they may repeat what it was given
  }
  return { error: "the question is none this process answers" };
}

/** Serves one connection. */
export function serveConnection(socket, signer) {
  let kept = "";
  let last = Promise.resolve();
  socket.setEncoding("utf8");
  socket.setTimeout(IDLE_MS, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk) => {
    kept += chunk;
    for (let i = kept.indexOf("\n"); i >= 0; i = kept.indexOf("\n")) {
      const line = kept.slice(0, i);
      kept = kept.slice(i + 1);
      last = last.then(async () => {
        if (!socket.destroyed) socket.write(`${JSON.stringify(await answer(line, signer))}\n`);
      });
    }
    if (kept.length > LINE_MAX) socket.destroy();
  });
}

// Run by launch.mjs serve, which sets process.argv; a test imports it and nothing starts.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const signer = await signerFromEnv(process.env, { missing: "no private key: this process is started by launch.mjs serve sign" });
  const server = createServer((socket) => serveConnection(socket, signer));
  server.on("error", () => process.exit(1));
  server.listen({ fd: Number(process.argv[2]) });
}
