// What the owner decided about their agent, in one typed place: /data/.gp/owner.json. Before it, these could only be prose in the owner's core memory.
//   keeps            the decisions the owner keeps for themselves: the agent asks first, and waits for their word
//   reading.phone    the owner reads on a phone (true or false)
//   reading.colours  colours the owner cannot tell apart: red-green, blue-yellow or all (none: unset)
//   updates          auto (the default): the agent takes a new release by itself, where its update helper runs; ask: it asks its owner first (autoupdate.mjs)
//   ids              the id prefixes of the owner's own systems (ABC for ABC-12), which the bare-ids guard (hooks/guards) holds to their plain names
//   guards.*         what the guards take from the owner: the markers of a message for someone else (agent_marker, owner_marker), the approval
//                    ask's title marker and the kinds of decision it names (approval_marker, approval_kinds), and secret shapes of their own
//                    (secret_shapes, [{what, pattern}])
//
//   gp owner show                          the settings, one GP_OWNER line of JSON
//   gp owner set <key> <value>             a single value (reading.phone, reading.colours, updates, guards.*)
//   gp owner add keeps <decision>          one decision kept; gp owner remove keeps <decision>
//   gp owner add ids <prefix>              one id prefix; gp owner remove ids <prefix>
//   gp owner add guards.approval_kinds <kind>, gp owner add guards.secret_shapes <what> <pattern>, and remove for each
//   gp owner unset <key>                   back to the default
//   gp owner repair                        a broken file: its last good entries put back, the broken file kept as owner.broken-<time>.json
//
// The file is data that a page (an agent's settings in Buzz, say) may write later. hooks/lib/owner-settings.mjs is the one reader of it, for this module, the
// rules file and the guards: it reads entry by entry, so a broken entry counts as its last good value (or its default) and an entry this version does not know
// is kept and stops nothing. Here is what writes it:
//   - Each good write keeps a copy beside the file, owner.last.json, which is where a last good value comes from. A start refreshes it (keepLast).
//   - A broken file is never written over: a change is refused and says which entry is broken, until `gp owner repair`. Nor is one a newer version made.
//   - Changes wait for each other: each takes a lock (owner.json.lock), reads the file again under it, and only then writes.
//   - The owner hears once of the entries that are not in force (ownerNote, a note for the agent: notes.mjs).
// Each change also writes the rules file the agent reads (rules.mjs, owner.md), so it reaches the next turn.
//
// `tasks` was a setting of earlier releases (task roots and their reactions). A file that still has it is good: whatever it holds is left out, and said.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { shared } from "./paths.mjs";
import { readJson, writeFileAtomic, writeJson } from "./files.mjs";

const { GROUPS, LIMITS, RETIRED, SCHEMA, isObject, judge, lastPath, put, readSettings, sayable } = await import(shared("owner-settings.mjs"));
const { ownerWords } = await import(shared("owner-words.mjs"));

/** The plugin's options that `tasks` gave until the plugin had them no more: setup takes back the ones it wrote, and the managed baseline still knows them. */
export const OLD_OPTIONS = ["task_roots", "task_open_emoji", "task_open_emoji_url", "task_done_emoji", "task_done_emoji_url", "task_emergency_emoji", "task_emergency_emoji_url"];

const names = (list) => {
  const all = [...new Set(list.map(sayable))];
  return all.length > 10 ? `${all.slice(0, 10).join(", ")} and ${all.length - 10} more` : all.join(", ");
};
const REPAIR = "`gp owner repair` puts the last good entries back and keeps the broken file under another name";
/** What is broken in a file, in one line: the entries and what is wrong with each, never a value. */
const brokenWords = (r) => (r.fileWhy ? `the file ${r.fileWhy}` : r.broken.map(({ key, why }) => `${key} ${why}`).join("; "));

/** What a reader of the file has to say about it, one line each. */
export function ownerLines(r, path = L.owner) {
  const lines = [];
  if (r.fileWhy) lines.push(`${path} ${r.fileWhy}: ${r.broken[0].used === "last" ? "the last good settings count" : "no owner settings are used"}; ${REPAIR}`);
  else if (r.broken.length) lines.push(`${path} is broken in part (${brokenWords(r)}): ${r.broken.map(({ key, used }) => `${key} counts as ${used === "last" ? "its last good value" : "its default"}`).join(", ")}; ${REPAIR}`);
  if (r.retired.length) lines.push(`${path} still has tasks (task roots and their reactions): no longer used, and ignored`);
  if (r.unknown.length) lines.push(`${path} has what this version does not know (${names(r.unknown)}): kept in the file, and not used`);
  if (r.newer) lines.push(`${path} was made by a newer version of GHOST Protocol: what this one knows counts, and nothing is written`);
  return lines;
}

/** The owner's settings in force, {} when there is no file; `note` hears what in the file does not count, and why. */
export function readOwner({ path = L.owner, note = () => {} } = {}) {
  const r = readSettings(path);
  for (const l of ownerLines(r, path)) note(l);
  return r.settings;
}

/**
 * Writes the settings, and the copy of the last good ones after them. Refused when an entry is broken; one this version does not know goes in as it is. Empty
 * containers go, so an owner who unsets everything has {"schema":1}. Whoever changes a file that is there holds its lock (withLock).
 */
export function writeOwner(v, path = L.owner) {
  const o = structuredClone(v);
  for (const k of RETIRED) delete o[k];
  o.schema = SCHEMA;
  if (isObject(o.guards)) for (const k of ["approval_kinds", "secret_shapes"]) if (Array.isArray(o.guards[k]) && !o.guards[k].length) delete o.guards[k];
  for (const k of Object.keys(GROUPS)) if (isObject(o[k]) && !Object.keys(o[k]).length) delete o[k];
  for (const k of ["keeps", "ids"]) if (Array.isArray(o[k]) && !o[k].length) delete o[k];
  const { broken } = judge(o);
  if (broken.length) throw new GpError("bad-owner", `those settings cannot be kept: ${broken.map(({ key, why }) => `${key} ${why}`).join("; ")}`, 2);
  writeJson(path, o, 0o644);
  // The settings are kept by now. Without the copy a later broken entry falls back further, which is no reason to call this change failed.
  try {
    writeJson(lastPath(path), o, 0o644);
  } catch {
    // the next good write, or the next start, makes it
  }
  return o;
}

// ---- one change at a time

/** A holder needs the lock for some milliseconds. One this old (by the clock, either way) was left by a process that is gone, and is taken over. */
export const STALE_MS = 10_000;
export const WAIT_MS = 20_000;
class LostLock extends Error {}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `fn(sure)` with the lock of the settings file. `fn` calls sure() right before it writes: when the lock was taken over meanwhile (this process stood still
 * for longer than STALE_MS), nothing is written and `fn` runs again, with the lock and from the file as it is then.
 */
export async function withLock(fn, { path = L.owner, waitMs = WAIT_MS, staleMs = STALE_MS } = {}) {
  const lock = `${path}.lock`;
  const token = `${process.pid} ${randomBytes(12).toString("hex")}\n`;
  const mine = () => {
    try {
      return readFileSync(lock, "utf8") === token;
    } catch {
      return false;
    }
  };
  const old = (p) => Math.abs(Date.now() - statSync(p).mtimeMs) > staleMs;
  const until = Date.now() + waitMs;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      writeFileSync(lock, token, { flag: "wx", mode: 0o600 });
    } catch (err) {
      if (err.code !== "EEXIST") throw new GpError("owner-write", `the settings cannot be written (${err.code ?? "unknown"})`);
      try {
        if (old(lock)) {
          // Taken aside first and looked at again: between the look and the move another process may have taken it over, and then this one is a live lock.
          const aside = `${lock}-${randomBytes(6).toString("hex")}`;
          renameSync(lock, aside);
          if (old(aside)) rmSync(aside, { force: true });
          else renameSync(aside, lock);
          continue;
        }
      } catch {
        continue; // released, or taken over, meanwhile
      }
      if (Date.now() > until) throw new GpError("owner-busy", "another change of the owner's settings is under way: try again");
      await pause(10 + Math.random() * 30);
      continue;
    }
    try {
      return await fn(() => {
        if (!mine()) throw new LostLock();
      });
    } catch (err) {
      if (!(err instanceof LostLock)) throw err;
    } finally {
      if (mine()) rmSync(lock, { force: true });
    }
  }
}

/** Refuses a change of a file that must not be written over: a newer version's, or a broken one (which a repair may replace). */
function writable(r, { repair = false } = {}) {
  if (r.newer) throw new GpError("newer-owner", "a newer version of GHOST Protocol made these settings: this version uses what it knows of them and changes nothing. Update the agent, then make the change");
  if (r.broken.length && !repair) throw new GpError("broken-owner", `nothing was changed, because the settings are broken (${brokenWords(r)}). ${REPAIR}; then make the change again`);
}

/** Puts the last good entries back in a broken file, which is kept beside it: returns { kept, left, settings } (left: how many good secret shapes were over the limit), or null when nothing is broken. For a holder of the lock. */
function repairOwner(sure, path) {
  const r = readSettings(path);
  writable(r, { repair: true });
  if (!r.broken.length) return null;
  const next = structuredClone(r.raw ?? {});
  // Out with what is broken, then in with what counts instead. What this version does not know stays.
  for (const { key } of judge(next).broken) {
    const [top, sub] = key.split(".");
    if (sub === undefined) delete next[top];
    else delete next[top][sub];
  }
  for (const [k, v] of Object.entries(judge(r.settings).good)) put(next, k, v);
  // The good secret shapes of a broken list guard now, beside the last good ones (the guards take both), so a repair keeps them.
  let left = 0;
  if (r.shapes.length) {
    const all = new Map([...(next.guards?.secret_shapes ?? []), ...r.shapes].map((e) => [JSON.stringify([e.what, e.pattern]), e]));
    put(next, "guards.secret_shapes", [...all.values()].slice(0, LIMITS.shapes));
    left = Math.max(0, all.size - LIMITS.shapes);
  }
  sure();
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
  let kept = join(dirname(path), `owner.broken-${stamp}.json`);
  for (let n = 2; existsSync(kept); n++) kept = join(dirname(path), `owner.broken-${stamp}-${n}.json`);
  try {
    copyFileSync(path, kept);
  } catch {
    // one that cannot be read is moved
    rmSync(kept, { force: true });
    renameSync(path, kept);
  }
  return { kept, left, settings: writeOwner(next, path) };
}

/**
 * At a start: the copy of the last good settings made from a good file that has none, or another one (an earlier release, or a hand, wrote the file). Returns
 * "kept" when it wrote the copy, "current", "none" (no settings), or "left" for a file that is broken or a newer version's.
 */
export function keepLast({ path = L.owner, waitMs = 1000 } = {}) {
  return withLock(
    (sure) => {
      const r = readSettings(path);
      if (!r.raw && !r.broken.length) return "none";
      if (r.broken.length || r.newer) return "left";
      const text = `${JSON.stringify(r.raw, null, 2)}\n`;
      try {
        if (readFileSync(lastPath(path), "utf8") === text) return "current";
      } catch {
        // none yet
      }
      sure();
      writeFileAtomic(lastPath(path), text, 0o644);
      return "kept";
    },
    { path, waitMs },
  );
}

// ---- telling the owner

// Each entry in words an owner knows, and what counts when it has no last good value.
const WORDS = {
  keeps: ["the decisions they keep for themselves", "none, so you know of no decision to ask about first"],
  reading: ["how they read", "nothing is known of it"],
  "reading.phone": ["whether they read on a phone", "it is not known"],
  "reading.colours": ["the colours they cannot tell apart", "none are known"],
  updates: ["whether you update yourself or ask them first", "that you update yourself"],
  ids: ["the id prefixes of their own systems", "none"],
  guards: ["how messages are marked, and their own secret shapes", "GHOST Protocol's own markers, and no secret shape of theirs"],
  "guards.agent_marker": ["the marker of your message to someone else", 'GHOST Protocol\'s own, "[agent]"'],
  "guards.owner_marker": ["the marker of a message that passes on their decision", 'GHOST Protocol\'s own, "[agent, from the owner]"'],
  "guards.approval_marker": ["the opening of an ask for their approval", 'GHOST Protocol\'s own, "Approval needed:"'],
  "guards.approval_kinds": ["the kinds of decision an ask for approval names", "none"],
  "guards.secret_shapes": ["the secret shapes of their own", "each of theirs that is good by itself, and the general ones"],
  schema: ["the mark of the version that wrote the settings", "this version's"],
  "": ["all of the settings, since the file cannot be read as settings", "none of them, and every default counts"],
};

/**
 * The note that asks the agent to tell its owner, once, which entries of their settings are not in force and what counts instead: { key, text, mark }, or null.
 * An entry that was told of is told of again only after it was good in between. It names entries and never says what a bad one held. `tell` words the sentence for the owner (ownerWords, hooks/lib/owner-words.mjs).
 */
export function ownerNote({ tell = ownerWords(null).tell, path = L.owner, told = L.ownerTold } = {}) {
  const r = readSettings(path);
  const now = [...r.broken.map(({ key, used }) => `broken ${key} ${used}`), ...r.unknown.map((k) => `unknown ${k}`)];
  const rec = readJson(told).told;
  const had = Array.isArray(rec) ? rec : [];
  const still = had.filter((x) => now.includes(x));
  if (still.length !== had.length) {
    if (still.length) writeJson(told, { told: still }, 0o644);
    else rmSync(told, { force: true });
  }
  if (now.every((x) => still.includes(x))) return null;
  const parts = r.broken.map(({ key, used }) => {
    const [what, instead] = WORDS[key];
    return `${key ? `${key} (${what})` : what}: broken, and what counts instead is ${used === "last" ? "the last good value" : instead}.`;
  });
  if (r.unknown.length) parts.push(`${names(r.unknown)}: this version does not know it, so it does nothing here; it stays in the file.`);
  let next = "";
  if (r.newer) next = " A newer version of GHOST Protocol made these settings, so nothing in them can be changed until you run that version again: say that too.";
  else if (r.broken.length) next = " Until it is repaired no setting can be changed. Ask them whether to repair it, and on a yes run `gp owner repair`: it puts the last good entries back and keeps the broken file under another name.";
  return {
    key: `owner-settings ${now.map((x) => sayable(x.replaceAll(" ", "."))).join(" ")}`,
    text: `[GHOST Protocol] Part of what your owner decided about you (their settings, \`gp owner\`) is not in force. ${tell("Tell", `, in plain words, which entries and what counts instead. Never quote what a broken entry holds. ${parts.join(" ")}${next}`)}`,
    mark: () => writeJson(told, { told: now }, 0o644),
  };
}

/**
 * The rules file made from the settings (rules.mjs puts it in the rules folder as owner.md), or "" when the owner decided nothing it speaks of. Facts only:
 * the rules that say what to do with them are GHOST Protocol's rules files.
 */
export function ownerRules(o) {
  const lines = [];
  if (Array.isArray(o.keeps) && o.keeps.length) {
    lines.push("## Decisions your owner keeps", "", "Ask your owner first, and wait for their word, before you decide any of these:", "");
    for (const k of o.keeps) lines.push(`- ${k.trim()}`);
    lines.push("");
  }
  const r = isObject(o.reading) ? o.reading : {};
  const how = [];
  if (r.phone === true) how.push("- Your owner reads on a phone: keep a message short, and use no wide table and no long code block in one.");
  if (r.phone === false) how.push("- Your owner reads on a computer screen.");
  if (r.colours === "all") how.push("- Your owner cannot tell colours apart: never let a colour alone carry a meaning; say it in words or a symbol too.");
  else if (r.colours) how.push(`- Your owner cannot tell ${r.colours.replace("-", " from ")} apart: never let those colours alone carry a meaning; say it in words or a symbol too.`);
  if (how.length) lines.push("## How your owner reads", "", ...how, "");
  if (Array.isArray(o.ids) && o.ids.length) {
    lines.push("## Your owner's ids", "", `Ids that start ${o.ids.map((p) => `${p}-`).join(", ")} name things in your owner's own systems. Give each one with its plain name beside it.`, "");
  }
  const g = isObject(o.guards) ? o.guards : {};
  const marks = [];
  if (g.agent_marker) marks.push(`- A message of yours to someone other than your owner starts with "${g.agent_marker}".`);
  if (g.owner_marker) marks.push(`- One that passes on your owner's decision starts with "${g.owner_marker}".`);
  if (g.approval_marker) marks.push(`- An ask for your owner's approval opens with "${g.approval_marker}".`);
  if (Array.isArray(g.approval_kinds) && g.approval_kinds.length) marks.push(`- Its second line names the kind of decision: ${g.approval_kinds.join(", ")}.`);
  if (marks.length) lines.push("## How your owner marks messages", "", ...marks, "");
  if (!lines.length) return "";
  return ["# What your owner decided", "", "GHOST Protocol writes this file from your owner's settings (`gp owner`); an edit here is replaced at the next change or start.", "", ...lines].join("\n");
}

const KEYS = ["reading.phone", "reading.colours", "updates", "guards.agent_marker", "guards.owner_marker", "guards.approval_marker"];
const LISTS = ["keeps", "ids", "guards.approval_kinds", "guards.secret_shapes"];
const parseValue = (key, raw) => (key === "reading.phone" ? ({ true: true, yes: true, on: true, false: false, no: false, off: false })[String(raw).toLowerCase()] ?? raw : raw);

/** One change of the settings, as the CLI asks it: returns the new settings, unchecked (writeOwner checks). */
export function change(o, [verb, key, ...rest]) {
  const v = structuredClone(o);
  const usage = () => {
    throw new GpError("usage", "usage: gp owner show | repair | set <key> <value> | unset <key> | add|remove keeps <decision> | add|remove ids <prefix> | add|remove guards.approval_kinds <kind> | add guards.secret_shapes <what> <pattern> | remove guards.secret_shapes <what>", 2);
  };
  if (typeof key === "string" && /^tasks(\.|$)/.test(key)) {
    // Nothing is left to change: unset is done already, and a set would do nothing, so it says so.
    if (verb === "unset") return v;
    throw new GpError("gone", "task roots and their reactions are gone: the agent marks a thread with a plain reaction, ⭕ when the work starts and ✅ when it is done", 2);
  }
  if (verb === "set" || verb === "unset") {
    if (!KEYS.includes(key) && !(verb === "unset" && [...LISTS, "reading", "guards"].includes(key))) usage();
    if (verb === "set" && rest.length !== 1) usage();
    if (verb === "unset" && rest.length) usage();
    const [top, sub] = key.split(".");
    if (verb === "unset") {
      if (sub === undefined && GROUPS[top] && isObject(v[top])) for (const k of GROUPS[top]) delete v[top][k]; // what this version does not know stays
      else if (sub === undefined) delete v[top];
      else if (isObject(v[top])) delete v[top][sub];
    } else if (sub === undefined) v[top] = rest[0];
    else {
      if (!isObject(v[top])) v[top] = {};
      v[top][sub] = parseValue(key, rest[0]);
    }
    return v;
  }
  if ((verb === "add" || verb === "remove") && LISTS.includes(key)) {
    const [top, sub] = key.split(".");
    const holder = sub === undefined ? v : (v[top] = isObject(v[top]) ? v[top] : {});
    const name = sub ?? top;
    const list = Array.isArray(holder[name]) ? holder[name] : [];
    const shapes = name === "secret_shapes";
    if (rest.length !== (verb === "add" && shapes ? 2 : 1)) usage();
    const text = rest[0].trim();
    const same = (x) => (shapes ? x.what === text : name === "ids" ? x.toUpperCase() === text.toUpperCase() : x === text);
    if (verb === "add") {
      if (list.some(same)) throw new GpError("already", `${key} has that already`, 1);
      holder[name] = [...list, shapes ? { what: text, pattern: rest[1] } : name === "ids" ? text.toUpperCase() : text];
    } else {
      if (!list.some(same)) throw new GpError("not-there", `${key} has no such entry`, 1);
      holder[name] = list.filter((x) => !same(x));
    }
    return v;
  }
  return usage();
}

export async function owner(argv, out) {
  out.header();
  if (argv.length === 1 && argv[0] === "show") {
    const r = readSettings(L.owner);
    for (const l of ownerLines(r)) out.log(l);
    out.kv("OWNER", JSON.stringify(r.settings));
    // Entries by name, and what counts instead of a broken one: "last" or "default"; the whole file is "file".
    if (r.broken.length) out.kv("OWNER_BROKEN", JSON.stringify(Object.fromEntries(r.broken.map(({ key, used }) => [key || "file", used]))));
    if (r.unknown.length) out.kv("OWNER_UNKNOWN", JSON.stringify(r.unknown.map(sayable)));
    if (r.newer) out.kv("OWNER_NEWER", "yes");
    return 0;
  }
  const { syncRules } = await import("./rules.mjs");
  const repair = argv.length === 1 && argv[0] === "repair";
  // The rules file is written under the lock too, so that of two changes the later one's is the one that stays.
  await withLock((sure) => {
    let settings;
    if (repair) {
      const done = repairOwner(sure, L.owner);
      out.kv("OWNER_REPAIR", done ? "repaired" : "nothing-broken");
      if (done) out.kv("OWNER_KEPT", done.kept);
      if (done?.left) out.log(`${done.left} secret shapes are left out, over the limit of ${LIMITS.shapes}: they are in the broken file that was kept`);
      settings = readSettings(L.owner).settings;
    } else {
      const r = readSettings(L.owner);
      for (const l of ownerLines(r)) out.log(l);
      writable(r);
      const next = change(r.raw ?? {}, argv);
      sure();
      writeOwner(next);
      settings = readSettings(L.owner).settings;
    }
    const rules = syncRules({ owner: settings });
    out.kv("OWNER", JSON.stringify(settings));
    out.kv("OWNER_RULES", rules.state);
  });
  return 0;
}
