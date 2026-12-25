// gp update watch: the agent's own side of updates, run by the entrypoint
// beside the agent, as the agent's user. Every hour it looks for a newer
// release and puts it on offer (gp status --json carries it).
//
// The notes for the agent (dueNotes) are given by notes.mjs, which the plugin's
// notes hook asks at each prompt, as Claude Code's own additional context. An
// idle agent has no prompt coming, so while a note is due and it is idle, this
// watch types it one fixed line (NUDGE_TEXT, with no note in it) every
// NUDGE_AGAIN_MS, at most NUDGES times for the same notes, and the hook carries
// the note with that prompt. The notes:
//
//   - a newer release (U1), when the owner wants to be asked or there is no update
//     helper (else the agent takes it by itself, autoupdate.mjs): once per version, a note asks the agent to ask
//     its operator on Buzz (named by their key, the owner in config.json, so
//     that a note that is the first prompt of a session still says who that
//     is) whether to update, and on a yes to run
//     `gp update request`. With no update helper, the note asks it to tell
//     the operator instead, who updates by hand.
//   - after an update, a way back or a failed one (U5): a note asks the agent
//     to confirm it to its operator, in the thread where they said yes. Of an
//     update the agent took by itself the operator hears the first time, and
//     when one failed.
//   - the owner's onboarding, and a brand to join (onboarding.mjs, brand.mjs).
//   - an entry of the owner's settings that is not in force (owner.mjs, ownerNote).
// Each note starts with "[GHOST Protocol]".
//
// Releases are the image repository's tags (GP_IMAGE_REPO, which the release
// build sets), read with the registry's own anonymous pull token. Only
// ghcr.io/0xnfrith/ghost-protocol and ghcr.io/0xnfrith/ghost-protocol-staging
// are checked (releases.mjs, RELEASE_REPOS); any other repository fails the
// check. Only plain x.y.z tags count. With no GP_IMAGE_REPO (a build of one's
// own) there is no check. A newer version is
// put on offer only with its image pinned by its release manifest's digest
// (<repo>:<version>@sha256:<64 hex>), which gp status --json carries.
//   gp update check   one check now: GP_UPDATE_AVAILABLE=yes|no, GP_UPDATE_VERSION,
//                     GP_UPDATE_IMAGE, GP_UPDATE_DIGEST
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { L, NAME } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { agentIdle, updaterSeen } from "./update.mjs";
import { DIGEST_RE, pinned, offer, isReleaseRepo, RELEASE_REPOS } from "./releases.mjs";
import { onboardingNote } from "./onboarding.mjs";
import { brandNote } from "./brand.mjs";
import { ownerNote } from "./owner.mjs";
import { autoRequest, autoState, toldOwner, updatesMode } from "./autoupdate.mjs";
import { STABLE, cmp } from "./versions.mjs";

export { cmp };

export const CHECK_EVERY_MS = 60 * 60 * 1000;
export const NOTE_EVERY_MS = 15 * 1000;
// The nudge: after one typing, no other for the same notes until this has passed (a turn that took the note makes them not due), and at most NUDGES in all.
export const NUDGE_AGAIN_MS = 90 * 1000;
export const NUDGES = 4;
export const NUDGE_TEXT = "[GHOST Protocol] A note for you is with this message.";
const WATCH_STARTED = Date.now();
// The first stretch of a start, in which an update helper that is there has not yet had its first poll: the note about an update waits it out, so that it says whether there is one.
export const HELPER_GRACE_MS = 30 * 1000;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const currentVersion = () => process.env.GP_IMAGE_VERSION || (() => { try { return readFileSync("/etc/gp-image-version", "utf8").trim(); } catch { return "unknown"; } })();

/** The newest plain x.y.z tag newer than current, or null. */
export function newest(tags, current) {
  const ok = tags.filter((t) => STABLE.test(t) && cmp(t, current) > 0).sort(cmp);
  return ok.length ? ok[ok.length - 1] : null;
}

/** registry host and path of a repository reference (docker.io's own names included). */
export function registryOf(repo) {
  const parts = repo.split("/");
  if (parts.length > 1 && (parts[0].includes(".") || parts[0].includes(":") || parts[0] === "localhost")) {
    return { host: parts[0], path: parts.slice(1).join("/") };
  }
  return { host: "registry-1.docker.io", path: parts.length === 1 ? `library/${repo}` : repo };
}

/** A GET on the repository's registry API (/v2/<path>/<rest>), with the registry's anonymous pull token when it asks for one. */
async function registryGet(repo, rest, { fetchFn = fetch, headers = {} } = {}) {
  const { host, path } = registryOf(repo);
  const scheme = /^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http" : "https";
  const url = `${scheme}://${host}/v2/${path}/${rest}`;
  let r = await fetchFn(url, { headers });
  if (r.status === 401) {
    const h = r.headers.get("www-authenticate") || "";
    const realm = h.match(/realm="([^"]+)"/)?.[1];
    if (!realm || !/^Bearer /i.test(h)) throw new Error("the registry asked for a login of a kind not known here");
    const q = new URLSearchParams();
    const service = h.match(/service="([^"]+)"/)?.[1];
    if (service) q.set("service", service);
    q.set("scope", h.match(/scope="([^"]+)"/)?.[1] || `repository:${path}:pull`);
    const t = await fetchFn(`${realm}?${q}`);
    if (t.status !== 200) throw new Error(`the registry's token service answered ${t.status}`);
    const j = await t.json();
    r = await fetchFn(url, { headers: { ...headers, Authorization: `Bearer ${j.token || j.access_token}` } });
  }
  if (r.status !== 200) throw new Error(`the registry answered ${r.status} for ${repo} (${rest})`);
  return r;
}

/** The repository's tags. */
export async function listTags(repo, { fetchFn = fetch } = {}) {
  return (await (await registryGet(repo, "tags/list", { fetchFn })).json()).tags || [];
}

// The release's manifest is the tag's top manifest: the multi-architecture
// index the release pushes (single-image manifests are accepted too). Its
// digest is the sha256 of the bytes the registry serves, the same digest the
// release notes and get.sh carry.
const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** The digest (sha256:<64 hex>) of the release manifest of repo:tag, computed from its bytes. */
export async function manifestDigest(repo, tag, { fetchFn = fetch } = {}) {
  const r = await registryGet(repo, `manifests/${tag}`, { fetchFn, headers: { Accept: MANIFEST_TYPES } });
  const body = Buffer.from(await r.arrayBuffer());
  const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
  const said = r.headers.get("docker-content-digest");
  if (said && said.toLowerCase() !== digest) throw new Error(`the registry's digest for ${repo}:${tag} does not match its manifest`);
  return digest;
}

/**
 * One check: notes the newest release when it is newer, with its image pinned
 * by the digest of its release manifest (never a bare tag: no digest, no
 * offer). Returns {version, image, digest} or null.
 */
export async function check({ repo = process.env.GP_IMAGE_REPO || "", current = currentVersion(), list = listTags, digestOf = manifestDigest } = {}) {
  if (!repo) return null;
  if (!isReleaseRepo(repo)) throw new Error(`${repo} is not a release repository (only ${RELEASE_REPOS.join(" or ")})`);
  const version = newest(await list(repo), current);
  if (!version) return null;
  const digest = await digestOf(repo, version);
  if (!DIGEST_RE.test(digest ?? "")) throw new Error(`no digest for ${repo}:${version}`);
  const image = pinned(repo, version, digest);
  offer(version, { image });
  return { version, image, digest };
}

/**
 * Every note for the agent now, in the order it is given, each with its key, its text and what marks it given (none is marked here): the confirm after an update, the owner's onboarding, a brand to
 * join, an entry of the owner's settings that is not in force, a newer release to ask about (unless `holdAsk`).
 */
export function dueNotes({ current = currentVersion(), helper = updaterSeen(), holdAsk = false } = {}) {
  const due = [];
  // Who the operator is, by key: at a first prompt (a start with a release already out) nothing else in the conversation says.
  const owner = readJson(L.config, {})?.owner;
  const who = /^[0-9a-f]{64}$/i.test(owner ?? "") ? `your operator (their Buzz key is ${owner.toLowerCase()}; open the DM with that key if there is none yet)` : "your operator";
  const h = readJson(L.handoff, null);
  const heard = h?.auto && h.result === "done" && autoState().told === true;
  if (h && h.told === false && !heard) {
    let text;
    if (h.auto && h.result === "done") text = `[GHOST Protocol] You updated yourself from version ${h.from} to ${h.to}. Tell ${who} once, in your DM with them on Buzz, in one short message: you now update yourself, a day after a release came out and between two tasks; you run ${h.to}; and if they would rather be asked first, they only have to say so. When they say so, run \`gp owner set updates ask\`. You will not be asked to tell them of later updates.`;
    else if (h.auto) text = `[GHOST Protocol] You tried to update yourself to version ${h.to}, and it did not work (${h.reason || "see the helper's docker logs"}); you run ${current} as before. Tell ${who} once, in your DM with them on Buzz, in one line. They need to do nothing: you take the next release by yourself.`;
    else if (h.result === "done" && h.action === "rollback") text = `[GHOST Protocol] You were moved back from version ${h.from} to ${h.to}, as asked. Tell your operator on Buzz, in the thread where they asked for it, that you now run ${h.to}.`;
    else if (h.result === "done") text = `[GHOST Protocol] You were updated from version ${h.from} to ${h.to}, as your operator asked. Confirm it to them on Buzz, in the thread where they said yes: you now run ${h.to}.`;
    else text = `[GHOST Protocol] The ${h.action === "rollback" ? "way back" : "update"} to version ${h.to} did not work (${h.reason || "see the helper's docker logs"}); you still run ${current}. Tell your operator on Buzz, in the thread where they asked for it.`;
    due.push({ key: `handoff ${h.action} ${h.from} ${h.to} ${h.result}`, text, mark: () => {
      writeJson(L.handoff, { ...h, told: true }, 0o644);
      if (h.auto && h.result === "done") toldOwner();
    } });
  }
  // The owner's onboarding comes before an offer of an update: it is the first thing the agent does, and once at each of its starts until it is done.
  const since = (() => {
    try {
      return readFileSync(L.agentState, "utf8").split(/\s+/)[1] ?? "";
    } catch {
      return "";
    }
  })();
  const ob = onboardingNote({ since });
  if (ob) due.push(ob);
  // A machine that waits to join a brand, and was added to a channel with a repository, is told once.
  const brand = brandNote();
  if (brand) due.push(brand);
  // What the owner decided and is not in force (a broken entry of their settings, or one this version does not know) is said to them once.
  const settings = ownerNote({ who });
  if (settings) due.push(settings);
  const avail = readJson(L.updateAvailable, null)?.version;
  const asked = readJson(L.updateAsked, { versions: [] });
  if (!holdAsk && !(helper && updatesMode() === "auto") && avail && avail !== current && !asked.versions.includes(avail)) {
    const text = helper
      ? `[GHOST Protocol] Version ${avail} of GHOST Protocol is out; you run ${current}. Ask ${who} once, in your DM with them on Buzz, whether to update now. If they say yes, run \`gp update request\`: the update waits until your turn has ended, then you come back on ${avail} with this conversation and your memory. If they say no, do nothing; you will not be asked about ${avail} again.`
      : `[GHOST Protocol] Version ${avail} of GHOST Protocol is out; you run ${current}. Tell ${who} once, in your DM with them on Buzz. This install has no update helper, so they update by hand, as the quick start says; your key, memory and sign-ins are kept.`;
    due.push({ key: `ask ${avail}`, text, mark: () => writeJson(L.updateAsked, { versions: [...asked.versions, avail].slice(-50) }, 0o644) });
  }
  return due;
}

/** The first of them, or null. */
export const nextNote = (opts) => dueNotes(opts)[0] ?? null;

/** Types one line into the agent's claude, in the pane start recorded, after clearing its input line (C-u); true when it was sent. */
export function typeIntoClaude(text, { exec = execFileSync } = {}) {
  let pane;
  try {
    pane = readFileSync(`${L.startState}/pane-id`, "utf8").trim();
  } catch {
    return false;
  }
  if (!/^%\d+$/.test(pane)) return false;
  try {
    exec("tmux", ["-L", NAME, "send-keys", "-t", pane, "C-u"], { stdio: "ignore", timeout: 10000 });
    exec("tmux", ["-L", NAME, "send-keys", "-t", pane, "-l", text.replace(/[\r\n]+/g, " ")], { stdio: "ignore", timeout: 10000 });
    exec("tmux", ["-L", NAME, "send-keys", "-t", pane, "Enter"], { stdio: "ignore", timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * One round of the nudge: when a note is due and claude runs and is idle (start's idle test, so never into a turn), types NUDGE_TEXT once; the notes hook then puts the note itself in that
 * prompt and marks it given. Nothing due: nothing typed, and the record of earlier nudges is gone. The same notes are not nudged again within NUDGE_AGAIN_MS, nor more than NUDGES times.
 * Returns "typed" or false.
 */
export function nudge({
  idle = agentIdle,
  type = typeIntoClaude,
  now = Date.now(),
  started = WATCH_STARTED,
  helper = updaterSeen(now),
  log = () => {},
} = {}) {
  const due = dueNotes({ helper, holdAsk: !helper && now - started < HELPER_GRACE_MS });
  const p = readJson(L.noteNudge, null);
  if (!due.length) {
    if (p) writeJson(L.noteNudge, null, 0o644);
    return false;
  }
  const keys = due.map((n) => n.key).join("\n");
  const same = p && p.keys === keys ? p : null;
  if (same && (same.tries >= NUDGES || now - same.at < NUDGE_AGAIN_MS)) return false;
  let phase = "";
  try {
    phase = readFileSync(L.agentState, "utf8").split(/\s+/)[0];
  } catch {
    return false;
  }
  if (phase !== "running" || !idle().idle) return false;
  const tries = (same ? same.tries : 0) + 1;
  // Written before it is typed: a typing that is cut short still counts as a try.
  writeJson(L.noteNudge, { keys, at: now, tries }, 0o644);
  if (!type(NUDGE_TEXT)) {
    writeJson(L.noteNudge, same, 0o644);
    return false;
  }
  log(`a nudge went to the agent (${due.map((n) => n.key.split(" ")[0]).join(", ")}; try ${tries} of ${NUDGES})`);
  return "typed";
}

export async function watch({ log = (l) => process.stderr.write(`${new Date().toISOString()} gp-update-watch: ${l}\n`), sleep = sleepMs, nudgeNow = nudge, checkNow = check, auto = autoRequest } = {}) {
  let lastCheck = 0;
  let started = WATCH_STARTED;
  let round = Date.now();
  let look = null; // what the last check found, until the update helper is there to take it: at a start it has not been seen yet, and a computer may not be on for an hour
  for (;;) {
    // The computer slept: the helper gets its first stretch again to be seen, before the agent says that there is none.
    if (Date.now() - round > 4 * NOTE_EVERY_MS) started = Date.now();
    round = Date.now();
    if (Date.now() - lastCheck >= CHECK_EVERY_MS) {
      lastCheck = Date.now();
      try {
        const v = await checkNow();
        if (v) log(`version ${v.version} is out (${v.image})`);
        look = { newest: v?.version };
      } catch (e) {
        log(`the release check did not work: ${e.message}`);
      }
    }
    if (look && updaterSeen()) {
      const { newest } = look;
      look = null;
      try {
        const to = await auto({ repo: process.env.GP_IMAGE_REPO || "", current: currentVersion(), newest, helper: true, digestOf: manifestDigest });
        if (to) log(`version ${to} is due: the update helper swaps to it between two tasks`);
      } catch (e) {
        log(`the look for a release that is due did not work: ${e.message}`);
      }
    }
    try {
      nudgeNow({ log, started });
    } catch (e) {
      log(`could not nudge the agent: ${e.message}`);
    }
    await sleep(NOTE_EVERY_MS);
  }
}
