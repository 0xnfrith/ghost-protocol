// What the owner decided about their agent, in one typed place: /data/.gp/owner.json. Before it, these could only be prose in the owner's core memory.
//   keeps            the decisions the owner keeps for themselves: the agent asks first, and waits for their word
//   reading.phone    the owner reads on a phone (true or false)
//   reading.colours  colours the owner cannot tell apart: red-green, blue-yellow or all (none: unset)
//   ids              the id prefixes of the owner's own systems (ABC for ABC-12), which the bare-ids guard (hooks/guards) holds to their plain names
//   guards.*         what the guards take from the owner: the markers of a message for someone else (agent_marker, owner_marker), the approval
//                    ask's title marker and the kinds of decision it names (approval_marker, approval_kinds), and secret shapes of their own
//                    (secret_shapes, [{what, pattern}])
//
//   gp owner show                          the settings, one GP_OWNER line of JSON
//   gp owner set <key> <value>             a single value (reading.phone, reading.colours, guards.*)
//   gp owner add keeps <decision>          one decision kept; gp owner remove keeps <decision>
//   gp owner add ids <prefix>              one id prefix; gp owner remove ids <prefix>
//   gp owner add guards.approval_kinds <kind>, gp owner add guards.secret_shapes <what> <pattern>, and remove for each
//   gp owner unset <key>                   back to the default
//
// The file is data that a page (an agent's settings in Buzz, say) may write later: checkOwner is the one check of its shape, used on every read and every
// write, and it fails closed (a file that fails it is read as no settings at all, and said). Each change also writes the rules file the agent reads
// (rules.mjs, owner.md), so it reaches the next turn.
//
// `tasks` was a setting of earlier releases (task roots and their reactions). A file that still has it is good: whatever it holds is left out, and said.
import { existsSync } from "node:fs";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";

export const SCHEMA = 1;
export const COLOURS = ["red-green", "blue-yellow", "all"];
export const LIMITS = { keeps: 20, keep: 200, ids: 20, marker: 60, kinds: 10, kind: 40, shapes: 20, what: 80, pattern: 200 };
export const GUARD_KEYS = ["agent_marker", "owner_marker", "approval_marker", "approval_kinds", "secret_shapes"];
/** The plugin's options that `tasks` gave until the plugin had them no more: setup takes back the ones it wrote, and the managed baseline still knows them. */
export const OLD_OPTIONS = ["task_roots", "task_open_emoji", "task_open_emoji_url", "task_done_emoji", "task_done_emoji_url", "task_emergency_emoji", "task_emergency_emoji_url"];
const ONE_LINE = /^[^\u0000-\u001f\u007f\u2028\u2029]+$/u;
const ID_PREFIX = /^[A-Za-z][A-Za-z0-9]{0,9}$/;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Whether a pattern is one a guard can use: a JavaScript regular expression of at most LIMITS.pattern characters that matches no empty text. */
export function patternOk(p) {
  if (typeof p !== "string" || !p.length || p.length > LIMITS.pattern || !ONE_LINE.test(p)) return false;
  try {
    return !new RegExp(p, "u").test("");
  } catch {
    return false;
  }
}

/** The reasons a value is not owner settings this module would keep: [] when it is. It never says what a value was. */
export function checkOwner(v) {
  if (!isObject(v)) return ["not a JSON object"];
  const bad = [];
  for (const k of Object.keys(v)) if (!["schema", "keeps", "reading", "ids", "guards"].includes(k)) bad.push(`key ${k} is not allowed`);
  if ("schema" in v && v.schema !== SCHEMA) bad.push(`schema must be ${SCHEMA}`);
  if ("keeps" in v) {
    const ks = v.keeps;
    if (!Array.isArray(ks) || ks.length > LIMITS.keeps) bad.push(`keeps must be a list of at most ${LIMITS.keeps}`);
    else {
      if (ks.some((x) => typeof x !== "string" || !x.trim() || x.length > LIMITS.keep || !ONE_LINE.test(x))) bad.push(`each of keeps must be one line of 1 to ${LIMITS.keep} characters`);
      if (new Set(ks).size !== ks.length) bad.push("keeps has the same decision twice");
    }
  }
  if ("reading" in v) {
    const r = v.reading;
    if (!isObject(r)) bad.push("reading must be an object");
    else {
      for (const k of Object.keys(r)) if (!["phone", "colours"].includes(k)) bad.push(`reading.${k} is not allowed`);
      if ("phone" in r && typeof r.phone !== "boolean") bad.push("reading.phone must be true or false");
      if ("colours" in r && !COLOURS.includes(r.colours)) bad.push(`reading.colours must be one of ${COLOURS.join(", ")}`);
    }
  }
  if ("ids" in v) {
    const ids = v.ids;
    if (!Array.isArray(ids) || ids.length > LIMITS.ids) bad.push(`ids must be a list of at most ${LIMITS.ids}`);
    else {
      if (ids.some((x) => typeof x !== "string" || !ID_PREFIX.test(x))) bad.push("each of ids must be a prefix of 1 to 10 letters and digits, starting with a letter (ABC for ABC-12)");
      if (new Set(ids.map((x) => String(x).toUpperCase())).size !== ids.length) bad.push("ids has the same prefix twice");
    }
  }
  if ("guards" in v) {
    const g = v.guards;
    if (!isObject(g)) bad.push("guards must be an object");
    else {
      for (const k of Object.keys(g)) if (!GUARD_KEYS.includes(k)) bad.push(`guards.${k} is not allowed`);
      for (const k of ["agent_marker", "owner_marker", "approval_marker"])
        if (k in g && (typeof g[k] !== "string" || !g[k].trim() || g[k].length > LIMITS.marker || !ONE_LINE.test(g[k]))) bad.push(`guards.${k} must be one line of 1 to ${LIMITS.marker} characters`);
      if ("approval_kinds" in g) {
        const ks = g.approval_kinds;
        if (!Array.isArray(ks) || ks.length > LIMITS.kinds || ks.some((x) => typeof x !== "string" || !x.trim() || x.length > LIMITS.kind || !ONE_LINE.test(x)))
          bad.push(`guards.approval_kinds must be a list of at most ${LIMITS.kinds} words of 1 to ${LIMITS.kind} characters`);
        else if (new Set(ks).size !== ks.length) bad.push("guards.approval_kinds has the same kind twice");
      }
      if ("secret_shapes" in g) {
        const sh = g.secret_shapes;
        if (!Array.isArray(sh) || sh.length > LIMITS.shapes) bad.push(`guards.secret_shapes must be a list of at most ${LIMITS.shapes}`);
        else
          for (const e of sh) {
            if (!isObject(e) || Object.keys(e).sort().join() !== "pattern,what") bad.push("each of guards.secret_shapes must be {what, pattern} and nothing else");
            else if (typeof e.what !== "string" || !e.what.trim() || e.what.length > LIMITS.what || !ONE_LINE.test(e.what)) bad.push(`a secret shape's what must be one line of 1 to ${LIMITS.what} characters`);
            else if (!patternOk(e.pattern)) bad.push(`the secret shape "${e.what}" is not a regular expression of at most ${LIMITS.pattern} characters that matches something`);
          }
      }
    }
  }
  return bad;
}

/** The owner's settings, or {} when there are none or the file fails checkOwner; `note` hears why a file was not used. */
export function readOwner({ path = L.owner, note = () => {} } = {}) {
  if (!existsSync(path)) return {};
  const v = readJson(path, null);
  if (v === null) {
    note(`${path} is not a JSON object: no owner settings are used`);
    return {};
  }
  if (isObject(v) && "tasks" in v) {
    delete v.tasks;
    note(`${path} still has tasks (task roots and their reactions): no longer used, and ignored`);
  }
  const bad = checkOwner(v);
  if (bad.length) {
    note(`${path} is refused (${bad.join("; ")}): no owner settings are used`);
    return {};
  }
  return v;
}

/** Writes the settings after checkOwner; empty containers go, so an owner who unsets everything has {"schema":1}. */
export function writeOwner(v, path = L.owner) {
  const o = { ...v, schema: SCHEMA };
  if (isObject(o.guards)) for (const k of ["approval_kinds", "secret_shapes"]) if (Array.isArray(o.guards[k]) && !o.guards[k].length) delete o.guards[k];
  for (const k of ["reading", "guards"]) if (isObject(o[k]) && !Object.keys(o[k]).length) delete o[k];
  for (const k of ["keeps", "ids"]) if (Array.isArray(o[k]) && !o[k].length) delete o[k];
  const bad = checkOwner(o);
  if (bad.length) throw new GpError("bad-owner", `those settings cannot be kept: ${bad.join("; ")}`, 2);
  writeJson(path, o, 0o644);
  return o;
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

const KEYS = ["reading.phone", "reading.colours", "guards.agent_marker", "guards.owner_marker", "guards.approval_marker"];
const LISTS = ["keeps", "ids", "guards.approval_kinds", "guards.secret_shapes"];
const parseValue = (key, raw) => (key === "reading.phone" ? ({ true: true, yes: true, on: true, false: false, no: false, off: false })[String(raw).toLowerCase()] ?? raw : raw);

/** One change of the settings, as the CLI asks it: returns the new settings, unchecked (writeOwner checks). */
export function change(o, [verb, key, ...rest]) {
  const v = structuredClone(o);
  const usage = () => {
    throw new GpError("usage", "usage: gp owner show | set <key> <value> | unset <key> | add|remove keeps <decision> | add|remove ids <prefix> | add|remove guards.approval_kinds <kind> | add guards.secret_shapes <what> <pattern> | remove guards.secret_shapes <what>", 2);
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
      if (sub === undefined) delete v[top];
      else if (isObject(v[top])) delete v[top][sub];
    } else {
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
  const notes = [];
  const have = readOwner({ note: (l) => notes.push(l) });
  for (const l of notes) out.log(l);
  if (argv.length === 1 && argv[0] === "show") {
    out.kv("OWNER", JSON.stringify(have));
    return 0;
  }
  const next = writeOwner(change(have, argv));
  const { syncRules } = await import("./rules.mjs");
  const r = syncRules({ owner: next });
  out.kv("OWNER", JSON.stringify(next));
  out.kv("OWNER_RULES", r.state);
  return 0;
}
