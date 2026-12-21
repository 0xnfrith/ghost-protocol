// The sender allowlist: whose messages may reach the session.
//
// It is off unless BUZZ_ALLOWED_PUBKEYS or BUZZ_ALLOWLIST_FILE is set. When
// it is on, a message is delivered only if its author is listed in
// BUZZ_ALLOWED_PUBKEYS, in the file, or among the trusted people
// (BUZZ_TRUSTED_PUBKEYS). The file is checked for a change before each
// decision and read again when it changed.
//
// Everything fails closed and nothing here throws: a missing, unreadable or
// malformed file allows nobody from the file, and an entry that is not a
// public key allows nobody. The log names counts, never keys or paths.
//
// On a hosted agent (the owner's key given as `owner`: GP_GUARD_OWNER, which
// the container's entrypoint sets for an agent an order service made), the
// file's entries count only when the order service wrote them (`source`
// "order") or when they carry the owner's own signed message that names them,
// addressed to the agent, recorded as that add, and with no later remove kept
// (`source` "owner", src/senders.mjs ownerEntry). A `local` entry allows nobody
// there. The file is the agent user's to write, so this narrows what a hand edit
// can do; it is not a wall against the agent itself.
import { readFileSync, statSync } from "node:fs";
import { parsePublicKey } from "./config.mjs";
import { ownerEntry, proofHolds } from "./senders.mjs";

const MAX_FILE_BYTES = 1024 * 1024;
const FORMAT = '{"entries":[{"pubkey":"<hex or npub1>"}]}';

const entries = (n) => `${n} ${n === 1 ? "entry" : "entries"}`;

/**
 * The public keys in an allowlist file, shaped {"entries":[{"pubkey":…}]},
 * and how many entries were skipped. Only `pubkey` is read, and with `owner`
 * (a hosted agent) `source` and `event` too: then only an order service's
 * entry, or one the owner's signed message names, counts, and the rest are
 * `uncounted`. Returns null when the text is not that shape at all.
 */
export function parseAllowlistFile(text, { owner, self, ownerDms } = {}) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !Array.isArray(doc.entries)) return null;
  const keys = new Set();
  // A hosted agent's `owner` entries, judged on each decision (the owner's DM may become known later): key -> their messages.
  const owned = new Map();
  const used = Array.isArray(doc.used) ? doc.used.filter((u) => typeof u === "string") : [];
  const removed = Array.isArray(doc.removed) ? doc.removed.filter((r) => r && typeof r === "object") : [];
  let skipped = 0;
  let uncounted = 0;
  for (const entry of doc.entries) {
    let key;
    try {
      if (!entry || typeof entry !== "object" || typeof entry.pubkey !== "string") throw new Error("no pubkey");
      key = parsePublicKey(entry.pubkey, "pubkey");
    } catch {
      skipped++;
      continue;
    }
    if (owner !== undefined && entry.source === "owner") {
      const holds = ownerEntry({ key, event: entry.event, owner, self, ownerDms: ownerDms?.(), used, removed });
      if (holds === "no") uncounted++;
      else owned.set(key, [...(owned.get(key) ?? []), entry.event]);
      continue;
    }
    if (owner !== undefined && entry.source !== "order") {
      uncounted++;
      continue;
    }
    keys.add(key);
  }
  return { keys, owned, used, removed, skipped, uncounted };
}

export class SenderAllowlist {
  /**
   * @param {object} o
   * @param {{keys: string[], skipped: number} | undefined} o.listed BUZZ_ALLOWED_PUBKEYS, parsed; undefined when unset
   * @param {string | undefined} o.file BUZZ_ALLOWLIST_FILE; undefined when unset
   * @param {string[]} o.trusted BUZZ_TRUSTED_PUBKEYS, always allowed when the allowlist is on
   * @param {(msg: string) => void} o.log
   * @param {string | null | undefined} o.owner the owner's key on a hosted agent (GP_GUARD_OWNER): only proven entries of the file count; null on a
   *   hosted agent whose owner is not known, where only the order service's entries count (it fails closed); undefined when not hosted
   * @param {string | undefined} o.self the agent's own key: an owner's message that mentions it is addressed to it
   * @param {(() => Set<string> | undefined) | undefined} o.ownerDms the owner's one-to-one DMs with the agent, from the relay's room metadata (undefined until read)
   */
  constructor({ listed, file, trusted = [], log, owner, self, ownerDms, fs = { readFileSync, statSync } }) {
    this.enabled = listed !== undefined || file !== undefined;
    this.listed = new Set([...(listed?.keys ?? []), ...trusted]);
    this.file = file;
    this.fromFile = new Set();
    this.readCleanly = file === undefined; // the file's last read gave its keys
    this.seen = undefined;
    this.log = log;
    this.owner = owner;
    this.self = self;
    this.ownerDms = ownerDms;
    this.owned = new Map();
    this.ownedLists = { used: [], removed: [] };
    this.vetoed = new Set(); // keys an add of the senders tool could not tell the owner of, nor undo: never heard in this process
    this.pending = false;
    if (owner === null) log("hosted agent with no owner key known (GP_GUARD_OWNER): only the order service's senders count from the file");
    this.fs = fs;
    if (!this.enabled) {
      log(
        "no sender allowlist: anyone who mentions the agent in its rooms reaches the session " +
          "(set BUZZ_ALLOWED_PUBKEYS or BUZZ_ALLOWLIST_FILE to limit who can)",
      );
      return;
    }
    if (listed?.skipped) {
      log(`BUZZ_ALLOWED_PUBKEYS: skipped ${entries(listed.skipped)} that are not hex or npub1 public keys`);
    }
    log(
      `sender allowlist on: ${listed?.keys.length ?? 0} listed and ${trusted.length} trusted key(s)` +
        (file === undefined ? "" : ", plus BUZZ_ALLOWLIST_FILE"),
    );
    try {
      this.reload();
    } catch {
      // allows() tries again, and fails closed meanwhile
    }
  }

  /**
   * Shuts `pubkey` out for the life of this process, whatever the file says (the configured and trusted keys excepted): for an add the owner
   * could not be told of and that could not be undone, so the file still lists them.
   */
  veto(pubkey) {
    this.vetoed.add(pubkey);
  }

  /** Whether a message by `pubkey` may reach the session. Never throws; on any error, no. */
  allows(pubkey) {
    if (!this.enabled) return true;
    try {
      this.pending = false;
      if (this.listed.has(pubkey)) return true;
      if (this.vetoed.has(pubkey)) return false;
      this.reload();
      if (this.fromFile.has(pubkey)) return true;
      // An owner's entry, judged now: the owner's DM may have become known since the file was read.
      for (const event of this.owned.get(pubkey) ?? []) {
        const holds = ownerEntry({ key: pubkey, event, owner: this.owner, self: this.self, ownerDms: this.ownerDms?.(), ...this.ownedLists });
        if (holds === "yes") return true;
        if (holds === "pending") this.pending = true;
      }
      return false;
    } catch {
      this.readCleanly = false;
      return false;
    }
  }

  /**
   * Whether the last "no" from allows() was a definite one: the file, if
   * there is one, was read and parsed. A "no" while it is missing,
   * unreadable, too large or malformed (mid-rewrite, say) only fails closed
   * for now: the sender may be in the file once it can be read, so that
   * refusal must not be kept.
   */
  settled() {
    // A "no" while an owner's entry waits for the owner's DM to be known is not definite either.
    return this.readCleanly && !this.pending;
  }

  /** Reads the file again when its identity, size or times changed since the last read. */
  reload() {
    if (this.file === undefined) return;
    let stat;
    let signature;
    try {
      stat = this.fs.statSync(this.file);
      signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch (err) {
      signature = `unreadable:${err?.code ?? ""}`;
    }
    if (signature === this.seen) return;
    this.seen = signature;
    this.fromFile = new Set();
    this.owned = new Map();
    this.readCleanly = false;
    if (!stat) {
      this.log("BUZZ_ALLOWLIST_FILE cannot be read; nobody is allowed from it until it can be");
      return;
    }
    if (stat.size > MAX_FILE_BYTES) {
      this.log("BUZZ_ALLOWLIST_FILE is larger than 1 MB; nobody is allowed from it until it is smaller");
      return;
    }
    let parsed;
    try {
      parsed = parseAllowlistFile(this.fs.readFileSync(this.file, "utf8"), { owner: this.owner, self: this.self, ownerDms: this.ownerDms });
    } catch {
      this.log("BUZZ_ALLOWLIST_FILE cannot be read; nobody is allowed from it until it can be");
      return;
    }
    if (!parsed) {
      this.log(`BUZZ_ALLOWLIST_FILE is not shaped ${FORMAT}; nobody is allowed from it until it is fixed`);
      return;
    }
    this.fromFile = parsed.keys;
    this.owned = parsed.owned;
    this.ownedLists = { used: parsed.used, removed: parsed.removed };
    this.readCleanly = true;
    this.log(
      `BUZZ_ALLOWLIST_FILE read: ${parsed.keys.size} key(s)` +
        (parsed.skipped ? `; skipped ${entries(parsed.skipped)} without a hex or npub1 pubkey` : "") +
        (parsed.uncounted ? `; ${entries(parsed.uncounted)} not counted (on a hosted agent only the order service's and the owner's proven ones count)` : ""),
    );
  }
}
