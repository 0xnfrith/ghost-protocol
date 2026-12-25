// owner-settings.mjs: the one reader of what the owner decided about their agent (owner.json; docker/gp/owner.mjs says what each entry is and
// writes the file). The rules file, `gp owner` and the guards all read it here. It needs no package, never throws and never writes.
//
// It reads entry by entry (ENTRIES), so that one bad entry never takes another one with it:
//   a broken entry    counts as its last good value, from the copy beside the file (owner.last.json, kept at each good write), or as its
//                     default when the copy has none
//   an unknown entry  (a newer version's, say) is named, stays in the file and stops nothing
//   a broken file     (not a JSON object, or it cannot be read) is read from the copy
//   an older schema   is read as today's; a newer one too, as far as its entries are known (`newer`: the file is then never written)
// What it says of an entry is its name and what is wrong with it, never its value.
import { readFileSync } from "node:fs";

export const SCHEMA = 1;
export const COLOURS = ["red-green", "blue-yellow", "all"];
export const UPDATES = ["auto", "ask"];
export const LIMITS = { keeps: 20, keep: 200, ids: 20, marker: 60, kinds: 10, kind: 40, shapes: 20, what: 80, pattern: 200 };
const ONE_LINE = /^[^\u0000-\u001f\u007f\u2028\u2029]+$/u;
const ID_PREFIX = /^[A-Za-z][A-Za-z0-9]{0,9}$/;

export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const line = (x, max) => typeof x === "string" && x.trim() !== "" && x.length <= max && ONE_LINE.test(x);

/** Whether a pattern is one a guard can use: a JavaScript regular expression of at most LIMITS.pattern characters that matches no empty text. */
export function patternOk(p) {
  if (typeof p !== "string" || !p.length || p.length > LIMITS.pattern || !ONE_LINE.test(p)) return false;
  try {
    return !new RegExp(p, "u").test("");
  } catch {
    return false;
  }
}

const marker = (v) => (line(v, LIMITS.marker) ? "" : `must be one line of 1 to ${LIMITS.marker} characters`);
/** Every entry this version knows, each with its check: what is wrong with a value, or "" when it is good. */
export const ENTRIES = {
  keeps: (v) => {
    if (!Array.isArray(v) || v.length > LIMITS.keeps) return `must be a list of at most ${LIMITS.keeps}`;
    if (!v.every((x) => line(x, LIMITS.keep))) return `must hold lines of 1 to ${LIMITS.keep} characters`;
    return new Set(v).size === v.length ? "" : "has the same decision twice";
  },
  "reading.phone": (v) => (typeof v === "boolean" ? "" : "must be true or false"),
  "reading.colours": (v) => (COLOURS.includes(v) ? "" : `must be one of ${COLOURS.join(", ")}`),
  updates: (v) => (UPDATES.includes(v) ? "" : `must be one of ${UPDATES.join(", ")}`),
  ids: (v) => {
    if (!Array.isArray(v) || v.length > LIMITS.ids) return `must be a list of at most ${LIMITS.ids}`;
    if (!v.every((x) => typeof x === "string" && ID_PREFIX.test(x))) return "must hold prefixes of 1 to 10 letters and digits, starting with a letter (ABC for ABC-12)";
    return new Set(v.map((x) => x.toUpperCase())).size === v.length ? "" : "has the same prefix twice";
  },
  "guards.agent_marker": marker,
  "guards.owner_marker": marker,
  "guards.approval_marker": marker,
  "guards.approval_kinds": (v) => {
    if (!Array.isArray(v) || v.length > LIMITS.kinds || !v.every((x) => line(x, LIMITS.kind))) return `must be a list of at most ${LIMITS.kinds} words of 1 to ${LIMITS.kind} characters`;
    return new Set(v).size === v.length ? "" : "has the same kind twice";
  },
  "guards.secret_shapes": (v) => {
    if (!Array.isArray(v) || v.length > LIMITS.shapes) return `must be a list of at most ${LIMITS.shapes}`;
    for (const [i, e] of v.entries()) {
      if (!isObject(e) || Object.keys(e).sort().join() !== "pattern,what") return `must hold {what, pattern} and nothing else (number ${i + 1} does not)`;
      if (!line(e.what, LIMITS.what)) return `needs a what of one line of 1 to ${LIMITS.what} characters (number ${i + 1})`;
      if (!patternOk(e.pattern)) return `needs a pattern that is a regular expression of at most ${LIMITS.pattern} characters and matches something (number ${i + 1})`;
    }
    return "";
  },
};
/** The entries that are held together under one key: { reading: ["phone", "colours"], guards: [...] }. */
export const GROUPS = {};
for (const k of Object.keys(ENTRIES)) {
  const [top, sub] = k.split(".");
  if (sub) (GROUPS[top] ??= []).push(sub);
}
/** Entries of earlier releases that nothing reads any more: left out, and taken out of the file at its next change. */
export const RETIRED = ["tasks"];

/** The copy of the last good settings, beside the file: owner.json's is owner.last.json. */
export const lastPath = (path) => path.replace(/(\.json)?$/, ".last.json");

/** An entry's name as it may be said: a key that someone else's program wrote could hold anything. */
export const sayable = (key) => (/^[A-Za-z0-9_.-]{1,60}$/.test(key) ? key : "an entry with an odd name");

/** Looks at each entry of a JSON object: { good: {<entry>: value}, broken: [{key, why}], unknown: [key], retired: [key], schema: "older" | "today" | "newer" }. */
export function judge(raw) {
  const r = { good: {}, broken: [], unknown: [], retired: [], schema: "today" };
  const look = (key, v) => {
    const why = ENTRIES[key](v);
    if (why) r.broken.push({ key, why });
    else r.good[key] = v;
  };
  for (const [k, v] of Object.entries(raw)) {
    if (k === "schema") {
      if (!Number.isSafeInteger(v) || v < 0) r.broken.push({ key: k, why: "must be a whole number" });
      else if (v !== SCHEMA) r.schema = v < SCHEMA ? "older" : "newer";
    } else if (RETIRED.includes(k)) r.retired.push(k);
    else if (Object.hasOwn(GROUPS, k)) {
      if (!isObject(v)) r.broken.push({ key: k, why: "must be an object" });
      else
        for (const [sub, x] of Object.entries(v)) {
          if (GROUPS[k].includes(sub)) look(`${k}.${sub}`, x);
          else r.unknown.push(`${k}.${sub}`);
        }
    } else if (Object.hasOwn(ENTRIES, k) && !k.includes(".")) look(k, v);
    else r.unknown.push(k);
  }
  return r;
}

/**
 * The secret shapes that are good by themselves in a list that is broken: [{what, pattern}]. The list counts as its last good value like any other entry, but a
 * shape its owner added, perhaps since that copy, must not stop guarding because another one beside it is bad. Only the guards take these, on top of the list.
 */
function goodShapes(raw) {
  const list = isObject(raw.guards) ? raw.guards.secret_shapes : null;
  if (!Array.isArray(list) || !ENTRIES["guards.secret_shapes"](list)) return [];
  return list.filter((e) => isObject(e) && patternOk(e.pattern)).map((e) => ({ what: line(e.what, LIMITS.what) ? e.what : "a secret of the owner's own", pattern: e.pattern }));
}

/** The JSON object in a file: { raw } or, when it holds none, { missing: true } or { why }. */
function load(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return err?.code === "ENOENT" || err?.code === "ENOTDIR" ? { missing: true } : { why: "cannot be read" };
  }
  try {
    const raw = JSON.parse(text);
    if (isObject(raw)) return { raw };
  } catch {
    // said below
  }
  return { why: "is not a JSON object" };
}

/** Puts the value of an entry in its place in a settings object. */
export function put(settings, key, value) {
  const [top, sub] = key.split(".");
  if (sub === undefined) settings[top] = value;
  else (settings[top] ??= {})[sub] = value;
}

/**
 * The owner's settings as they count now:
 *   settings  the entries in force, {} when there is no file
 *   raw       the object the file holds (the copy's when the file is broken), or null
 *   fileWhy   why the whole file is broken, or ""
 *   broken    [{key, why, used: "last" | "default"}]: the entries that are broken, and what counts instead; with a broken file, one of key ""
 *   unknown   the names of the entries this version does not know
 *   retired   the names of the entries that nothing reads any more
 *   shapes    the good secret shapes of a broken list, for the guards ([] when the list is good)
 *   newer     a newer version made the settings: read as far as they are known, and never written
 */
export function readSettings(path) {
  const none = { settings: {}, raw: null, fileWhy: "", broken: [], unknown: [], retired: [], shapes: [], newer: false };
  const file = load(path);
  if (file.missing) return none;
  const copy = () => load(lastPath(path)).raw ?? null;
  const settings = { schema: SCHEMA };
  if (!file.raw) {
    const last = copy();
    const j = judge(last ?? {});
    for (const [k, v] of Object.entries(j.good)) put(settings, k, v);
    return { settings, raw: last, fileWhy: file.why, broken: [{ key: "", why: file.why, used: last ? "last" : "default" }], unknown: j.unknown, retired: [], shapes: [], newer: j.schema === "newer" };
  }
  const j = judge(file.raw);
  for (const [k, v] of Object.entries(j.good)) put(settings, k, v);
  const last = j.broken.length ? judge(copy() ?? {}).good : {};
  const broken = j.broken.map(({ key, why }) => {
    const from = Object.keys(last).filter((k) => k === key || k.startsWith(`${key}.`));
    for (const k of from) put(settings, k, last[k]);
    return { key, why, used: from.length ? "last" : "default" };
  });
  return { settings, raw: file.raw, fileWhy: "", broken, unknown: j.unknown, retired: j.retired, shapes: goodShapes(file.raw), newer: j.schema === "newer" };
}
