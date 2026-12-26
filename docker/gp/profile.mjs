// gp profile: the agent's own Buzz profile, a kind-0 event signed by the
// agent's key, with the name given to init (--name). The plugin publishes no
// profile; the agent does, on its first start.
//
//   gp profile publish [--retry]
//       Publishes the profile when the name, the relay or the key differ from
//       the last one the relay accepted (.gp/profile.json), so a new name from
//       a second init goes out, and an unchanged one is not sent again. The
//       picture an order service gave (config.json's `picture`) counts too. It
//       logs in as the channel does (with the owner's tag when there is one).
//       Prints GP_PROFILE=published or GP_PROFILE=unchanged. A failure is
//       GP_ERROR=profile-failed. With --retry it tries again until the relay
//       takes it: after 15 seconds, then twice as long each time, at most
//       5 minutes apart (the tag may not be there yet). The entrypoint runs it
//       so, beside the agent.
//
// The profile's content is {"name", "display_name"}, both the agent's name,
// with the about and picture the agent set itself (profile_update,
// profiletool.mjs, kept in .gp/profile.json's content) left as they are. The
// order service's picture is put there once, when it changes (.gp/profile.json
// `order_picture` is the last one put), so one the agent set after it stays. Its first tag is the owner's NIP-OA `auth` tag
// when the agent has it (.gp/tag): the owner's signed proof that this agent is
// theirs, which Buzz's app reads off the profile to know whose agent it is (and
// so to show it online, with the owner's attestation, and to show its activity).
// Without the tag, no tags. A tag that arrives later, or changes, is published
// as a new profile. An agent that takes work from other people too (others.mjs) says so in
// a second tag, ["shared", "others"]: the owner's other agents then do not take what it asks
// for the owner's own work (adapters/buzz/src/owner-agents.mjs).
import { existsSync, readFileSync } from "node:fs";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { adapter } from "./paths.mjs";
import { agentSigner } from "./signer.mjs";
import { shared } from "./others.mjs";

export const KIND_PROFILE = 0;
export const RETRY_FIRST_MS = 15 * 1000;
export const RETRY_MAX_MS = 5 * 60 * 1000;
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8").trim() : "");
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** The kind-0 content for a name. */
export const profileContent = (name) => JSON.stringify({ name, display_name: name });

/** The owner's `auth` tag as the tag file holds it, or null when there is none or it is not one: ["auth", owner, conditions, signature]. */
export function ownerTag(text) {
  try {
    const t = text ? JSON.parse(text) : null;
    return Array.isArray(t) && t.length === 4 && t[0] === "auth" && t.every((part) => typeof part === "string") ? t : null;
  } catch {
    return null;
  }
}

/** The profile's tags: the owner's proof, and whether the agent takes work from other people. */
export const profileTags = (tag, others = shared()) => [...(tag ? [tag] : []), ...(others ? [["shared", "others"]] : [])];

/**
 * One try. Returns "published" or "unchanged"; throws GpError("profile-failed").
 * check is relayCheck's shape (for the tests).
 */
export async function publishOnce({ now = Date.now(), check } = {}) {
  const cfg = readJson(L.config);
  if (!cfg.name || !cfg.relay_url) throw new GpError("profile-failed", "the agent is not set up yet (run init first)");
  const { relaySocketUrl } = await import(adapter("src/config.mjs"));
  let signer;
  try {
    signer = await agentSigner();
  } catch {
    throw new GpError("profile-failed", "the agent's key is missing from the data volume (run init first)");
  }
  try {
    const pubkey = signer.pubkey;
    const last = readJson(L.profile, {});
    const tag = ownerTag(read(L.tag));
    const proof = tag ? tag[3] : null; // the signature stands for the whole tag: a new attestation is a new one
    const others = shared();
    const picture = cfg.picture ?? null;
    const before = last.pubkey === pubkey ? (last.order_picture ?? null) : null;
    const sameOrder = before === picture;
    if (last.pubkey === pubkey && last.name === cfg.name && last.relay_url === cfg.relay_url && (last.proof ?? null) === proof && (last.shared === true) === others && sameOrder) return "unchanged";
    // What the agent set itself (profile_update: about, picture) stays; the name is init's or the owner's (gp name).
    const kept = last.pubkey === pubkey && last.content && typeof last.content === "object" ? { ...last.content } : {};
    if (!sameOrder && picture !== null) kept.picture = picture;
    else if (!sameOrder && kept.picture === before) delete kept.picture; // an order with no picture any more takes its own away, and no other
    // A kind-0 replaces the older one by created_at: never go back in time.
    const created_at = Math.max(Math.floor(now / 1000), (last.created_at ?? 0) + 1);
    const event = await signer.sign({ kind: KIND_PROFILE, created_at, tags: profileTags(tag, others), content: JSON.stringify({ ...kept, ...JSON.parse(profileContent(cfg.name)) }) });
    const run = check ?? (await import("./relaycheck.mjs")).relayCheck;
    const r = await run({ url: relaySocketUrl(cfg.relay_url), signer, tag: tag ?? undefined, event, timeoutMs: 15000 });
    if (r.relay !== "connected") throw new GpError("profile-failed", `the relay did not take the login: ${r.relay}${r.detail ? ` (${r.detail})` : ""}`);
    if (!r.sent) throw new GpError("profile-failed", `the relay refused the profile${r.detail ? `: ${r.detail}` : ""}`);
    writeJson(L.profile, { pubkey, name: cfg.name, relay_url: cfg.relay_url, proof, shared: others, event_id: event.id, created_at, content: JSON.parse(event.content), at: new Date(now).toISOString(), ...(picture === null ? {} : { order_picture: picture }) });
    return "published";
  } finally {
    signer.close();
  }
}

export async function profile(argv, out, { check, sleep = sleepMs } = {}) {
  const [sub, ...rest] = argv;
  if (sub === "mcp" && rest.length === 0) return (await import("./profiletool.mjs")).serve();
  const retry = rest.length === 1 && rest[0] === "--retry";
  if (sub !== "publish" || (rest.length > 0 && !retry)) throw new GpError("usage", "usage: gp profile publish [--retry]", 2);
  out.header();
  let wait = RETRY_FIRST_MS;
  for (;;) {
    try {
      out.kv("PROFILE", await publishOnce({ check }));
      return 0;
    } catch (err) {
      if (!retry || !(err instanceof GpError)) throw err;
      out.log(`gp profile: ${err.message}; trying again in ${Math.round(wait / 1000)} s`);
      await sleep(wait);
      wait = Math.min(wait * 2, RETRY_MAX_MS);
    }
  }
}
