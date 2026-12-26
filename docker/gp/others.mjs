// Whether other people may talk to a hosted agent, the machine's side: the owner's switch, the people they picked and the connectors they opened. The order service holds the one truth of it; this keeps the
// last word of it here, for the adapter's allowlist, for the hook that keeps the owner's connectors shut (adapters/buzz/hooks/others-guard) and for the agent's `senders` tool.
//
//   gp hosted others          one light pull of the list alone, for the Buzz channel: before it refuses somebody for good, and before it gives the agent a message of somebody the owner let in
//   gp hosted others change   a change that the owner asked for in a message, on stdin: { event, on?, add?, remove?, open?, close? }, `event` being that message, signed
//
// WHAT GIVES MORE is made by the order service alone, which checks the owner's signature; nothing changes here until it has said yes. WHAT TAKES AWAY holds here at once, before the service is asked, and
// is owed to it while it does not answer (.gp/others-owed.json): until it has it, no pull brings back what the owner took away.
//
// WITH A SERVICE THAT HAS NO SUCH SWITCH nothing is changed here, and that is said: its own list would bring back at the next pull whom the owner took off.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { adapter } from "./paths.mjs";
import { readAllowlist, setOrderSenders } from "./allow.mjs";
import { consoleSignedIn } from "./signedin.mjs";

const PATH = "/v1/machine/others";
const HEX64 = /^[0-9a-f]{64}$/;
const SERVER = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PEOPLE = 7;
const MAX_OPEN = 20;
const MAX_BEFORE = 20;
const MAX_OWED = 20;
/** A light pull is for somebody who waits: it does not take the twenty seconds of a whole one. */
const WAIT_MS = 5_000;
/** An answer that is older than what is kept here is passed over, but only for so long after that was written: a service that was put back to an earlier state is believed again. */
const RACE_MS = 60_000;

const list = (v, shape, most) => Array.isArray(v) && v.length <= most && v.every((x) => typeof x === "string" && shape.test(x)) && new Set(v).size === v.length;

/** The list as the order service gives it, checked, or null for a service that has none. One of another shape is refused whole: `undefined`. */
export function othersFrom(o) {
  if (o === undefined || o === null) return null;
  if (typeof o !== "object" || typeof o.on !== "boolean" || !list(o.people, HEX64, MAX_PEOPLE) || !list(o.open, SERVER, MAX_OPEN) || !Number.isSafeInteger(o.rev)) return undefined;
  const reason = ["update", "sign_in", "plan"].includes(o.reason) ? o.reason : undefined;
  return { on: o.on, people: o.people, open: o.open, rev: o.rev, available: o.available === true, ...(reason ? { reason } : {}), ...(o.paused === true ? { paused: true } : {}), imported: o.imported !== false };
}

const owed = () => (Array.isArray(readJson(L.othersOwed).changes) ? readJson(L.othersOwed).changes : []);
const owe = (changes) => (changes.length ? writeJson(L.othersOwed, { changes: changes.slice(-MAX_OWED) }) : rmSync(L.othersOwed, { force: true }));

/** Keeps what the order service said. Returns "kept", or why not: "owed" while it has not taken what the owner took away, "older" for an answer that a later one overtook. */
export function keepOthers({ owner, senders, others }, now = Date.now()) {
  if (owed().length) {
    // Nobody comes back while something is owed; whom the service no longer lists goes all the same.
    setOrderSenders(owner, [owner, ...readAllowlist().filter((e) => e.source === "order" && senders.includes(e.pubkey)).map((e) => e.pubkey)]);
    const here = readJson(L.others);
    if (others && Array.isArray(here.people) && Array.isArray(here.open)) {
      writeJson(L.others, { ...here, on: here.on === true && others.on, people: here.people.filter((p) => others.people.includes(p)), open: here.open.filter((c) => others.open.includes(c)) });
    }
    return "owed";
  }
  if (others === null) {
    rmSync(L.others, { force: true });
    setOrderSenders(owner, senders);
    return "kept";
  }
  const had = readJson(L.others);
  if (Number.isSafeInteger(had.rev) && had.rev > others.rev && now - had.at < RACE_MS) return "older";
  // The list first: a person who was taken off is never heard with the connectors of a newer word.
  setOrderSenders(owner, others.on ? senders : [owner], { only: others.imported });
  writeJson(L.others, { ...others, at: now });
  return "kept";
}

async function post(change, { fetchImpl }) {
  const { booted, nip98, request } = await import("./hosted.mjs");
  const { agentSigner } = await import("./signer.mjs");
  const h = booted();
  const body = JSON.stringify(change);
  try {
    return await request(h.order_url, "POST", PATH, { body, authorization: await nip98(await agentSigner(), h.order_url, "POST", PATH, body), fetchImpl, wait: WAIT_MS });
  } catch (err) {
    if (err instanceof GpError) return { status: 0, body: null };
    throw err;
  }
}
/** Whether the service gave an answer to the change itself: anything else (nothing, a 5xx, a clock it does not take, too many calls, a 404 of a service put back to one with no switch) is asked again. */
const answered = (status) => status === 200 || [400, 403, 409, 413].includes(status);

const kept = (res, now) => {
  const others = res.status === 200 && res.body?.ok === true ? othersFrom(res.body.others) : undefined;
  const { owner } = readJson(L.config);
  if (others) keepOthers({ owner, senders: [owner, ...others.people], others }, now);
  return Boolean(others);
};

/** Tells the order service what the owner took away while it did not answer. One it refuses was overtaken by a later word of the owner's, and goes. False while something is still owed, else its answer to the last one. */
export async function sendOwed({ fetchImpl = fetch } = {}) {
  let changes = owed();
  let status = 200;
  while (changes.length) {
    const res = await post(changes[0], { fetchImpl });
    if (!answered(res.status)) return false;
    status = res.status;
    changes = owed().slice(1);
    owe(changes);
  }
  return status;
}

/** Hands over, once, the people the owner had let in by a message before there was a switch: those the adapter still counts, each with the owner's signed message. */
export async function handOver({ fetchImpl = fetch, now = Date.now() } = {}) {
  const state = readJson(L.others, null);
  if (!state || state.imported !== false || owed().length) return "none";
  const { ownerEntry } = await import(adapter("src/senders.mjs"));
  const { owner } = readJson(L.config);
  const file = readJson(L.allowlist);
  let before = readAllowlist()
    .filter((e) => e.source === "owner" && ownerEntry({ key: e.pubkey, event: e.event, owner, self: readJson(L.hosted).agent_pubkey, used: file.used, removed: file.removed }) !== "no")
    .sort((a, b) => a.event.created_at - b.event.created_at)
    .slice(0, MAX_BEFORE)
    .map((e) => ({ key: e.pubkey, event: e.event }));
  let res = await post({ before }, { fetchImpl });
  // It refuses the whole for one person let in after it got the switch, when this machine was not updated yet. The newest go, one by one, until it takes the rest: else it would take nobody over, ever, and nobody could be taken off by word.
  while (res.status === 400 && before.length) {
    before = before.slice(0, -1);
    res = await post({ before }, { fetchImpl });
  }
  return kept(res, now) ? "done" : `not taken (${res.status})`;
}

/** Which Claude account the agent works on, read from its files alone: "plan", "console", or null. With both, the plan: it is the one that people may not share without a word on it. */
export function accountOf() {
  try {
    if (readFileSync(L.token, "utf8").trim()) return "plan";
  } catch {
    // none
  }
  if (readJson(L.claudeCredentials).claudeAiOauth?.accessToken) return "plan";
  return consoleSignedIn() ? "console" : null;
}

/** What every status tells the order service: that this machine shuts the owner's connectors for other people, whose Claude account it works on, and the connectors the agent has called. */
export const othersReport = () => ({ account: accountOf(), seen: list(readJson(L.othersSeen).names, SERVER, MAX_OPEN) ? readJson(L.othersSeen).names : [] });

/** Whether the agent takes work from other people now: its profile says so (profile.mjs), for the owner's other agents. */
export const shared = () => readJson(L.others).on === true;

/** What a change takes away, held here at once. */
function takeHere(change, now) {
  const { owner } = readJson(L.config);
  const gone = change.remove ?? [];
  const had = readJson(L.others, null);
  const on = change.on !== false && had.on !== false;
  setOrderSenders(owner, on ? [owner, ...readAllowlist().filter((e) => e.source === "order" && !gone.includes(e.pubkey)).map((e) => e.pubkey)] : [owner], { only: !on, without: gone });
  writeJson(L.others, { ...had, on, people: had.people.filter((p) => !gone.includes(p)), open: had.open.filter((c) => !(change.close ?? []).includes(c)), at: now });
}

const refusedWith = (status) => ({ state: "refused", reason: status === 403 ? "not_allowed" : status === 409 ? "conflict" : status === 400 ? "bad_request" : "unavailable" });

/**
 * One change of the owner's. Returns { state: "done" } when the order service has it, { state: "owed" } for one that takes away and holds here while the service does not answer, or { state: "refused", reason }:
 * "no_switch" (the service is not known to have one), "not_ready" (it has not taken over yet the people from before the switch, who are all still heard), "unavailable" (no answer), "not_allowed" (the switch can not be turned on here), "conflict" (a later change was made, or the message was used), "bad_request".
 */
export async function changeOthers(change, { fetchImpl = fetch, now = Date.now() } = {}) {
  const gives = change.on === true || change.add?.length > 0 || change.open?.length > 0;
  if (gives) {
    if (!(await sendOwed({ fetchImpl }))) return { state: "refused", reason: "unavailable" };
    let res = await post(change, { fetchImpl });
    // It may have been made, and only its answer lost: the same message again changes nothing twice, and is answered with the list as it is.
    if (res.status === 0 || res.status >= 500) res = await post(change, { fetchImpl });
    if (kept(res, now)) return { state: "done" };
    return refusedWith(res.status);
  }
  if (readJson(L.others, null) === null) return { state: "refused", reason: "no_switch" };
  // The people from before go to the service first: a change made before that would drop them all here, and the service would take over nobody after it. Turning it off names them all, and never waits.
  await handOver({ fetchImpl, now });
  if (readJson(L.others).imported === false && change.on !== false) return { state: "refused", reason: "not_ready" };
  takeHere(change, now);
  owe([...owed(), change]);
  const status = await sendOwed({ fetchImpl });
  return status === false ? { state: "owed" } : status === 200 ? { state: "done" } : refusedWith(status);
}

/** `gp hosted others [change]`. `pull` is one light pull (hosted.mjs), `publish` the profile, which says whether the agent takes work from other people. */
export async function othersCommand(arg, out, { fetchImpl = fetch, stdin = process.stdin, pull, publish }) {
  if (arg === "change") {
    let text = "";
    for await (const c of stdin) text += c;
    let change;
    try {
      change = JSON.parse(text);
    } catch {
      throw new GpError("usage", "the change is JSON on stdin", 2);
    }
    const known = ["event", "on", "add", "remove", "open", "close"];
    if (!change || typeof change !== "object" || Array.isArray(change) || !Object.keys(change).every((k) => known.includes(k)) || !HEX64.test(change.event?.id ?? "")) throw new GpError("usage", "the change is { event, on?, add?, remove?, open?, close? }", 2);
    // Whether the service has the switch is asked first where it is not known.
    if (readJson(L.others, null) === null) await pull().catch(() => {});
    const r = await changeOthers(change, { fetchImpl });
    // The service's own word on the list as it stands now, also after a change that it refused.
    await pull().catch(() => {});
    out.kv("OTHERS", r.state);
    if (r.reason) out.kv("REASON", r.reason);
  } else {
    await pull();
    out.kv("OTHERS", "ok");
  }
  if (existsSync(L.profile) && (readJson(L.profile).shared === true) !== shared()) {
    try {
      out.kv("PROFILE", await publish());
    } catch (err) {
      out.log(`profile: ${err?.message ?? err}`);
    }
  }
  return 0;
}
