// Which release the agent takes by itself, and when. It does so only where the update helper runs (that is what its owner said yes to at the install), and
// unless its owner wants to be asked first: `updates` in the owner's settings (owner.mjs) is auto, the default, or ask.
//
//   - the highest full release that came out at least a day ago (pick). A bad release shows within hours on agents that run it at once; it is then marked as a
//     pre-release again, and is never taken from then on. A younger one does not hold an older one back;
//   - never a version at or below `floor`: the highest one that failed here, or that the owner left with the way back. The next release is taken;
//   - at most one swap in 24 hours, counted from the last one of any kind;
//   - only between two tasks: `gp update begin` (update.mjs) waits for start's idle test, as it does for an update the owner asked for.
//
//   .gp/update-auto.json   {last: when a swap last began, floor: the version above, told: whether the owner heard that the agent updates itself,
//                          look: {newest, at}: with this newest version in the registry, the list of releases is worth a look from `at` on}
//
// The list of releases is GitHub's public one. Without a sign-in it answers 60 requests an hour for one internet address, so it is read only when the registry has
// a version that could be due (watch.mjs), and not again before one is old enough; and a refusal means "look again later": the owner hears nothing of it.
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { readOwner } from "./owner.mjs";
import { DIGEST_RE, firstDigest, pinned, remember } from "./releases.mjs";
import { STABLE, cmp } from "./versions.mjs";

export const DAY_MS = 24 * 60 * 60 * 1000;
/** How long the list's word on a release holds: a request that waits is looked up again at each hourly check, and one that was not (the computer slept, or the list did not answer) is not begun. */
export const HOLDS_MS = 90 * 60 * 1000;
/** Where the releases of an image repository are listed. The staging copy has no list of its own, so nothing is taken from it without a word of the owner. */
const LISTS = { "ghcr.io/0xnfrith/ghost-protocol": "https://api.github.com/repos/0xnfrith/ghost-protocol/releases?per_page=100" };

export const autoState = () => readJson(L.updateAuto, {});
const save = (change) => writeJson(L.updateAuto, { ...autoState(), ...change }, 0o644);

/** auto or ask: what the owner decided, else auto. */
export const updatesMode = () => readOwner().updates ?? "auto";

/** A swap begins now. */
export const swapBegan = (now = Date.now()) => save({ last: new Date(now).toISOString() });
/** The agent does not take `version`, or an older one, by itself any more. */
export function notAgain(version) {
  const { floor } = autoState();
  if (STABLE.test(version ?? "") && !(typeof floor === "string" && cmp(floor, version) >= 0)) save({ floor: version });
}
/** The owner heard that the agent updates itself. */
export const toldOwner = () => save({ told: true });

/** Whether a day has gone by since the last swap. A time in the future (a clock that was wrong) does not hold the updates back for ever. */
export function dayGone(now = Date.now()) {
  const last = Date.parse(autoState().last);
  return !Number.isFinite(last) || Math.abs(now - last) >= DAY_MS;
}

/** Whether the agent could take `version` by itself, but for the release's age. */
export const wanted = (version, current) => {
  const { floor } = autoState();
  return STABLE.test(version ?? "") && cmp(version, current) > 0 && !(typeof floor === "string" && cmp(version, floor) <= 0);
};

/**
 * Whether a request of the agent's own still holds for the version that runs now: the owner may want to be asked meanwhile, or have moved on by hand, or the
 * release may have been withdrawn since the list was read. One that does not hold is dropped, and the next check asks for what is due then.
 */
export const stillHolds = (request, current, now = Date.now()) => Math.abs(now - Date.parse(request.at)) < HOLDS_MS && updatesMode() === "auto" && dayGone(now) && wanted(request.to, current);

/** From GitHub's list of releases: {version: the one to take now, or null, next: when the next one is a day old (ms), or null}. */
export function pick(list, { current, now = Date.now() }) {
  const ok = (Array.isArray(list) ? list : [])
    .filter((r) => r && r.prerelease === false && r.draft !== true && typeof r.tag_name === "string")
    .map((r) => ({ version: r.tag_name.replace(/^v/, ""), at: Date.parse(r.published_at) + DAY_MS }))
    .filter((r) => Number.isFinite(r.at) && wanted(r.version, current));
  const old = ok.filter((r) => r.at <= now).map((r) => r.version).sort(cmp);
  const young = ok.filter((r) => r.at > now).map((r) => r.at);
  return { version: old.at(-1) ?? null, next: young.length ? Math.min(...young) : null };
}

/** GitHub's list of the releases of an image repository, or null when it has none that is known here. */
export async function listReleases(repo, { fetchFn = fetch } = {}) {
  if (!Object.hasOwn(LISTS, repo)) return null;
  const r = await fetchFn(LISTS[repo], { headers: { Accept: "application/vnd.github+json", "User-Agent": "ghost-protocol" }, signal: AbortSignal.timeout(30_000) });
  if (r.status !== 200) throw new Error(`the list of releases answered ${r.status}`);
  return r.json();
}

/**
 * One round, after a release check that found `newest` in the registry: asks the helper for the release that is due, by its digest. An own request that still
 * waits for the agent to be idle is looked at again, and dropped when its version is not to be taken any more (withdrawn, or the owner wants to be asked now).
 * Returns the version asked for, or null.
 */
export async function autoRequest({ repo, current, newest, helper, digestOf, now = Date.now(), releases = listReleases }) {
  const waiting = readJson(L.updateRequest, null);
  if ((waiting && !waiting.auto) || readJson(L.updateState, null)) return null; // the owner's own, or one under way
  const drop = () => {
    const r = readJson(L.updateRequest, null);
    if (r?.auto) writeJson(L.updateRequest, null, 0o644);
  };
  if (!helper || updatesMode() !== "auto" || !dayGone(now) || !wanted(newest, current)) {
    drop();
    return null;
  }
  const { look } = autoState();
  if (!waiting && look?.newest === newest && now < Date.parse(look.at) && Date.parse(look.at) - now <= DAY_MS) return null;
  const { version: to, next } = pick(await releases(repo), { current, now });
  if (!to) {
    drop();
    save({ look: { newest, at: new Date(Math.min(next ?? Infinity, now + DAY_MS)).toISOString() } });
    return null;
  }
  const at = new Date(now).toISOString();
  if (waiting?.to === to) {
    const r = readJson(L.updateRequest, null);
    if (r?.auto && r.to === to) writeJson(L.updateRequest, { ...r, at }, 0o644); // the list has it still
    return to;
  }
  const digest = await digestOf(repo, to);
  if (!DIGEST_RE.test(digest ?? "")) throw new Error(`no digest for ${repo}:${to}`);
  // The first digest seen, not the last: the check before this one has just noted what the tag names now.
  if ((firstDigest(repo, to) ?? digest) !== digest) throw new Error(`${repo}:${to} is another image than when it was first seen`);
  const image = pinned(repo, to, digest);
  // Meanwhile the owner may have asked for something themselves.
  const then = readJson(L.updateRequest, null);
  if ((then && !then.auto) || readJson(L.updateState, null)) return null;
  remember(to, image);
  writeJson(L.updateRequest, { action: "update", from: current, to, image, auto: true, at }, 0o644);
  return to;
}
