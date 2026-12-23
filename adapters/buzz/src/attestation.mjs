// NIP-OA owner attestations, the check: whether an owner's key signed for an agent's key. (The image's docker/gp/nipoa.mjs adds the
// signing, and passes these on.) The owner signs SHA256("nostr:agent-auth:" + <agent pubkey hex> + ":" + <conditions>) with BIP-340
// Schnorr; the tag is
//   ["auth", <owner pubkey hex>, <conditions>, <signature hex>].
// Conditions are empty, or clauses kind=<n>, created_at<<t> and created_at><t> joined by &, with no spaces and no leading zeros.
import { createHash } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const CLAUSE = /^(?:(kind=)|(created_at[<>]))(0|[1-9][0-9]*)$/;

const unhex = (h) => Uint8Array.from(Buffer.from(h, "hex"));

export function conditionsOk(c) {
  return c === "" || (typeof c === "string" && c.split("&").every((x) => CLAUSE.test(x)));
}

export function digest(agentPubkey, conditions) {
  return createHash("sha256").update(`nostr:agent-auth:${agentPubkey}:${conditions}`).digest();
}

/** Whether tag is a well-formed NIP-OA tag whose signature holds for agentPubkey. Its conditions are read for their form only. */
export function verifyAuthTag(tag, agentPubkey) {
  if (!Array.isArray(tag) || tag.length !== 4 || tag[0] !== "auth") return false;
  const [, owner, conditions, sig] = tag;
  if (![owner, conditions, sig].every((x) => typeof x === "string")) return false;
  if (!HEX64.test(owner) || !HEX128.test(sig) || !conditionsOk(conditions) || owner === agentPubkey) return false;
  try {
    return schnorr.verify(unhex(sig), digest(agentPubkey, conditions), unhex(owner));
  } catch {
    return false;
  }
}

/** Whether the conditions hold for something of `kind` (any kind, when it is left out) made at `created_at`. */
export function conditionsHold(conditions, { kind, created_at }) {
  if (!conditionsOk(conditions)) return false;
  if (conditions === "") return true;
  return conditions.split("&").every((clause) => {
    const [, isKind, time, digits] = CLAUSE.exec(clause);
    if (isKind) return kind === undefined || kind === Number(digits);
    return time === "created_at<" ? created_at < Number(digits) : created_at > Number(digits);
  });
}

/**
 * The key that owns the author of `profile`, by the one `auth` tag it carries, or undefined. The caller has checked the profile's own
 * signature. The tag's conditions must hold for the profile, as Buzz reads them, and their times for `now` (seconds) too: an
 * attestation whose time is up says nothing any more, though the profile that carries it is older.
 */
export function profileOwner(profile, now) {
  const tags = Array.isArray(profile?.tags) ? profile.tags.filter((t) => Array.isArray(t) && t[0] === "auth") : [];
  if (tags.length !== 1 || !verifyAuthTag(tags[0], profile.pubkey)) return undefined;
  const [, owner, conditions] = tags[0];
  return conditionsHold(conditions, profile) && conditionsHold(conditions, { created_at: now }) ? owner : undefined;
}
