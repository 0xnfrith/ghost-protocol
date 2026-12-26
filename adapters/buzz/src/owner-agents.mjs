// The owner's other agents: whom a hosted agent hears besides its owner and the senders on its list, with no list to keep.
//
// An agent's profile (kind 0) carries the tag its owner signed for it (NIP-OA `auth`, src/attestation.mjs). When a sender is on no list,
// the channel reads that sender's profile from its own relay, and hears it when the tag is signed by this agent's own owner. What such an
// agent writes is a request, never the owner's word: it is marked so in what the session gets (src/notify.mjs), and every check of the
// owner's word (the `senders` tool, `/allow`, a restart, a new name) looks at the author's own key, which is not the owner's.
//
// Two agents that answer each other could go on for ever. So an agent takes at most OWNER_AGENTS_MAX messages from its owner's other
// agents in OWNER_AGENTS_WINDOW_S with no message of the owner's own between them (src/state.mjs counts them, across restarts). The next
// one is not heard, so it gets no answer, and the exchange ends. Any message of the owner's that reaches the agent starts the count again.
//
// An agent that takes work from other people too says so in its profile (["shared", "others"], docker/gp/profile.mjs): what it asks may be somebody else's wish, so it is heard, and it opens none of the owner's
// connectors (src/starter.mjs). A change of that is known here within YES_MS.
import { profileOwner } from "./attestation.mjs";
import { KIND_PROFILE, latestProfiles } from "./extras.mjs";

/** The most messages of the owner's other agents taken without a word from the owner, and the time they are counted in. */
export const OWNER_AGENTS_MAX = 20;
export const OWNER_AGENTS_WINDOW_S = 24 * 60 * 60;
/** How long an answer is kept: a yes as long as a display name is, a no for a minute only, so that a new agent is soon known. */
export const YES_MS = 10 * 60_000;
export const NO_MS = 60_000;
const CACHE_MAX = 2000;
const READ_MAX = 200;
const HEX64 = /^[0-9a-f]{64}$/;

export class OwnerAgents {
  /**
   * @param {object} o
   * @param {string | undefined} o.owner the owner's key, on a hosted agent whose owner is known; without it nobody is the owner's agent
   * @param {(filters: object[]) => Promise<{events: object[], complete: boolean}>} o.read a one-shot read of the agent's own relay
   * @param {() => number} [o.nowMs]
   */
  constructor({ owner, read, nowMs = Date.now }) {
    this.owner = owner;
    this.read = read;
    this.nowMs = nowMs;
    this.answers = new Map(); // pubkey -> { yes, shared, at }
  }

  /** What is known of `key` now, without a read: "yes", "no", or "unknown". */
  known(key) {
    if (this.owner === undefined) return "no";
    const a = this.answers.get(key);
    if (!a || this.nowMs() - a.at >= (a.yes ? YES_MS : NO_MS)) return "unknown";
    return a.yes ? "yes" : "no";
  }

  /** Whether `key`, an agent of the owner's, takes work from other people too, as its profile last said. */
  shared(key) {
    return this.answers.get(key)?.shared === true;
  }

  /** Reads the profiles of those of `keys` that are not known yet. A read the relay does not finish teaches nothing: they stay unknown. */
  async learn(keys) {
    const missing = [...new Set(keys)].filter((k) => typeof k === "string" && HEX64.test(k) && this.known(k) === "unknown").slice(0, READ_MAX);
    if (missing.length === 0) return;
    const { events, complete } = await this.read([{ kinds: [KIND_PROFILE], authors: missing, limit: missing.length * 2 }]);
    if (!complete) return;
    const profiles = latestProfiles(events);
    const at = this.nowMs();
    for (const key of missing) {
      const profile = profiles.get(key);
      this.answers.delete(key); // a Map keeps insertion order: the newest answers go last
      this.answers.set(key, { yes: profile !== undefined && profileOwner(profile, Math.floor(at / 1000)) === this.owner, shared: profile?.tags.some((t) => t[0] === "shared" && t[1] === "others") === true, at });
    }
    while (this.answers.size > CACHE_MAX) this.answers.delete(this.answers.keys().next().value);
  }

  /** Whether `key` is another agent of the owner's: "yes", "no", or "unknown" when its profile could not be read, twice. */
  async ask(key) {
    for (let tries = 0; tries < 2 && this.known(key) === "unknown"; tries++) await this.learn([key]);
    return this.known(key);
  }
}
