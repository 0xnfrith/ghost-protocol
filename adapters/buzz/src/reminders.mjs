// The reminders an agent keeps for its owner, as schedules of its own that the RELAY runs (a Buzz workflow, kind 30620): the relay
// keeps the time, also while the agent's machine sleeps, posts the reminder in the room where it was asked for, and names the
// agent, which is what wakes a hosted one. Nothing here touches the network: this file makes the definitions, reads them back and
// does the arithmetic of days, hours and time zones. src/channel.mjs (the tools set_reminder, list_reminders and remove_reminder)
// signs and sends them.
//
// ONE REMINDER is one or more workflow definitions, its parts, each with the tag ["gp-reminder", <id>, <what it says, as JSON>].
// The relay's schedules are in UTC and know no time zone, so:
//   - a zone whose clock changes twice a year gets one part for each of its two UTC offsets, and each part's step has a condition
//     (`if:`) with the seasons in which it holds, for ten years. An hour the clock skips rings an hour later that day, and an hour
//     it goes through twice rings once;
//   - a monthly rule is one part whose condition names each of its times for five years, because "the 1st at 06:00" can be the last
//     day of the month before in UTC, which a schedule cannot say. A day the month does not have is its last day.
// THE TEXT the relay posts is fixed when the reminder is set. It holds no template of the relay's (`{{`) and names nobody but the
// agent: whatever the reminder is about, it can neither fill itself in from a message nor wake another agent.
export const KIND_WORKFLOW = 30620;
export const TAG = "gp-reminder";
/** The most reminders one agent keeps, and the most of them that ring every hour. */
export const MAX_REMINDERS = 20;
export const MAX_HOURLY = 1;
/** The most messages of its own schedules an agent takes: twenty reminders at one time and the hourly one again, which can come some seconds under an hour later; and a day of them with the hourly one. */
export const OWN_SCHEDULE_HOUR = 21;
export const OWN_SCHEDULE_DAY = 48;
export const WHAT_MAX = 200;
export const REPEATS = Object.freeze(["once", "hourly", "daily", "weekly", "monthly"]);
export const DAYS = Object.freeze(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;
const SEASON_YEARS = 10;
const MONTHLY_YEARS = 5;
/** The relay looks at its schedules once a minute: a time closer than this could be past before it has the definition. */
const SOONEST_S = 90;
const FURTHEST_S = 2 * 366 * DAY;

/** A reminder that cannot be set, with words the agent can pass on. */
export class ReminderRefused extends Error {}
const refuse = (why) => {
  throw new ReminderRefused(why);
};

// --- time zones ---------------------------------------------------------------------------------------------------------------

const formats = new Map();
function format(zone) {
  let f = formats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    formats.set(zone, f);
  }
  return f;
}

/** The IANA zone as this machine knows it ("Europe/Berlin", "UTC"), or null. An offset ("+02:00") or a short name ("CET", "EST") is none: neither says when the clock changes. */
export function zoneOf(value) {
  if (typeof value !== "string" || !/^(UTC|[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+)$/.test(value.trim())) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value.trim() }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** The wall clock of `zone` at `at` (seconds): { y, mo, d, h, mi }, and `as`, the same digits read as UTC. */
function wall(at, zone) {
  const p = Object.fromEntries(format(zone).formatToParts(new Date(at * 1000)).map((x) => [x.type, Number(x.value)]));
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, as: Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 };
}
const offsetAt = (at, zone) => wall(at, zone).as - Math.floor(at);

/** The time (seconds) at which the clock of `zone` shows y-mo-d h:mi. An hour it skips is taken by the clock before the change; of an hour it has twice, the first. */
export function atWall({ y, mo, d, h, mi }, zone) {
  const as = Date.UTC(y, mo - 1, d, h, mi) / 1000;
  const [before, after] = [offsetAt(as - DAY, zone), offsetAt(as + DAY, zone)];
  for (const off of [before, after]) if (offsetAt(as - off, zone) === off) return as - off;
  return as - before;
}

/** The changes of the zone's offset in [from, to): { at, was, is }, in order. */
export function changes(zone, from, to) {
  const out = [];
  for (let a = from; a < to; ) {
    const b = Math.min(a + 7 * DAY, to);
    const [was, is] = [offsetAt(a, zone), offsetAt(b, zone)];
    if (was !== is) {
      let [lo, hi] = [a, b];
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (offsetAt(mid, zone) === was) lo = mid;
        else hi = mid;
      }
      out.push({ at: hi, was, is });
    }
    a = b;
  }
  return out;
}

// --- what is asked for ----------------------------------------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, "0");
const lastDay = (y, mo) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
/** Text for one line that the relay posts as it is: no line break, no template of the relay's, and no @name it would notify. */
export function plainLine(value) {
  return String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\{(?=\{)/g, "{ ")
    .replace(/(^|[\s(])@+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * What the tool was given, checked: { what, repeat, zone, time, days, day, date, at }. Throws ReminderRefused, in words for the
 * agent. Only `in_minutes` needs no time zone; every other form names one, and is refused without it.
 */
export function specOf(args, now) {
  const a = args && typeof args === "object" ? args : {};
  const what = plainLine(typeof a.what === "string" ? a.what : "");
  if (!what) refuse("say in `what` what the reminder is for, in one line");
  if ([...what].length > WHAT_MAX) refuse(`\`what\` is one line of at most ${WHAT_MAX} characters`);
  const repeat = a.repeat ?? "once";
  if (!REPEATS.includes(repeat)) refuse(`\`repeat\` is one of ${REPEATS.join(", ")}: nothing rings more often than once an hour`);
  const zone = a.zone === undefined ? null : zoneOf(a.zone);
  if (a.zone !== undefined && !zone) refuse("`zone` is not a time zone's name, such as Europe/Berlin or America/New_York. If you don't know your owner's, ask them which city's time they go by, and set nothing until they answer");
  if (a.in_minutes !== undefined) {
    if (repeat !== "once" || a.time !== undefined || a.date !== undefined) refuse("`in_minutes` is for one reminder, once, without `time` and `date`");
    if (!Number.isInteger(a.in_minutes) || a.in_minutes < 2 || a.in_minutes > 7 * 24 * 60) refuse("`in_minutes` is a whole number from 2 to 10080 (a week)");
    // The schedule has whole minutes: the next whole one, so that it never comes early.
    return { what, repeat, zone: zone ?? "UTC", at: Math.ceil((now + a.in_minutes * MINUTE) / MINUTE) * MINUTE };
  }
  if (!zone) refuse("no `zone`. Ask your owner which city's time they go by, and set nothing until they answer");
  const t = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(a.time ?? "");
  if (!t) refuse("`time` is the hour and minute on your owner's clock, as 09:00 or 17:30");
  const [h, mi] = [Number(t[1]), Number(t[2])];
  const spec = { what, repeat, zone, time: a.time };
  if (repeat !== "weekly" && a.days !== undefined) refuse("`days` is for a weekly reminder");
  if (repeat !== "monthly" && a.day !== undefined) refuse("`day` is for a monthly reminder");
  if (repeat !== "once" && a.date !== undefined) refuse("`date` is for a reminder that comes once");
  if (repeat === "weekly") {
    if (!Array.isArray(a.days) || a.days.length === 0 || !a.days.every((d) => DAYS.includes(d))) refuse(`\`days\` lists the weekdays: ${DAYS.join(", ")}`);
    spec.days = DAYS.filter((d) => a.days.includes(d));
  }
  if (repeat === "monthly") {
    if (!Number.isInteger(a.day) || a.day < 1 || a.day > 31) refuse("`day` is the day of the month, 1 to 31");
    spec.day = a.day;
  }
  if (repeat === "once") {
    const d = /^(\d{4})-(\d\d)-(\d\d)$/.exec(a.date ?? "");
    const [y, mo, day] = d ? d.slice(1).map(Number) : [];
    if (!d || mo < 1 || mo > 12 || day < 1 || day > lastDay(y, mo)) refuse("`date` is the day it comes, as 2027-03-01 (or give `in_minutes`)");
    const at = atWall({ y, mo, d: day, h, mi }, zone);
    if (at < now + SOONEST_S) refuse(`that time is past, or less than two minutes away: it is ${dayAndTime(now, zone)} now`);
    if (at > now + FURTHEST_S) refuse("that is more than two years away");
    return { ...spec, date: a.date, at };
  }
  return spec;
}

/** The times (seconds) a rule rings after `from`, soonest first. */
export function* times(spec, from) {
  if (spec.repeat === "once") {
    if (spec.at > from) yield spec.at;
    return;
  }
  const [h, mi] = spec.time.split(":").map(Number);
  if (spec.repeat === "hourly") {
    // Every hour of the zone's clock at the minute, whatever its offset.
    const off = offsetAt(from, spec.zone);
    let at = Math.floor((from + off) / HOUR) * HOUR + mi * MINUTE - off;
    while (at <= from) at += HOUR;
    for (; ; at += HOUR) yield at;
  }
  const start = wall(from - DAY, spec.zone);
  for (let i = 0; ; i += 1) {
    const u = new Date(Date.UTC(start.y, start.mo - 1, start.d + i));
    const [y, mo, d] = [u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate()];
    if (spec.repeat === "weekly" && !spec.days.includes(DAYS[(u.getUTCDay() + 6) % 7])) continue;
    if (spec.repeat === "monthly" && d !== Math.min(spec.day, lastDay(y, mo))) continue;
    const at = atWall({ y, mo, d, h, mi }, spec.zone);
    if (at > from) yield at;
  }
}
/** The next time it rings after `from`, or null when it is over. */
export const nextTime = (spec, from) => {
  if (Number.isFinite(spec.until) && from >= spec.until) return null;
  const at = times(spec, from).next().value ?? null;
  return at !== null && Number.isFinite(spec.until) && at > spec.until ? null : at;
};

// --- what it says ---------------------------------------------------------------------------------------------------------------

/** "Monday 4 January 2027, 09:00 (Europe/Berlin)" */
export function dayAndTime(at, zone) {
  const w = wall(at, zone);
  const u = new Date(Date.UTC(w.y, w.mo - 1, w.d));
  const month = u.toLocaleString("en-US", { month: "long", timeZone: "UTC" });
  return `${DAY_NAMES[(u.getUTCDay() + 6) % 7]} ${w.d} ${month} ${w.y}, ${pad(w.h)}:${pad(w.mi)} (${zone})`;
}
const listed = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
/** The rule in words, with its time zone: "every Monday at 09:00 (Europe/Berlin)". */
export function ruleText(spec) {
  if (spec.repeat === "once") return `once, on ${dayAndTime(spec.at, spec.zone)}`;
  const at = `at ${spec.time} (${spec.zone})`;
  if (spec.repeat === "hourly") return `every hour, at minute ${spec.time.slice(3)}`;
  if (spec.repeat === "daily") return `every day ${at}`;
  if (spec.repeat === "weekly") return `every ${spec.days.length === 7 ? "day" : listed(spec.days.map((d) => DAY_NAMES[DAYS.indexOf(d)]))} ${at}`;
  return `every month on day ${spec.day}${spec.day > 28 ? " (or the month's last day)" : ""} ${at}`;
}

// --- the relay's schedules ------------------------------------------------------------------------------------------------------

// The relay's schedule counts weekdays from Sunday as 1, unlike the usual cron, so they are always written as names.
const CRON_DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const since = (at) => `trigger_timestamp >= "${at}"`;
const before = (at) => `trigger_timestamp < "${at}"`;
const numbers = (set) => [...set].sort((x, y) => x - y).join(",");

/** The schedules that keep a rule: [{ cron, when? }], `when` the condition its step has, and `until` for a rule that ends. */
export function schedules(spec, now) {
  if (spec.repeat === "once") {
    const u = new Date(spec.at * 1000);
    return { parts: [{ cron: `0 ${u.getUTCMinutes()} ${u.getUTCHours()} ${u.getUTCDate()} ${u.getUTCMonth() + 1} * ${u.getUTCFullYear()}` }] };
  }
  const [h, mi] = spec.time.split(":").map(Number);
  if (spec.repeat === "monthly") {
    const until = now + MONTHLY_YEARS * 365 * DAY;
    const at = [];
    for (const t of times(spec, now)) {
      if (t > until) break;
      at.push(t);
    }
    const u = at.map((t) => new Date(t * 1000));
    const cron = `0 ${numbers(new Set(u.map((x) => x.getUTCMinutes())))} ${numbers(new Set(u.map((x) => x.getUTCHours())))} ${numbers(new Set(u.map((x) => x.getUTCDate())))} * * *`;
    // The relay's clock tick comes up to a minute after the time.
    return { parts: [{ cron, when: at.map((t) => `(${since(t)}&&${before(t + 90)})`.replaceAll(" ", "")).join("||") }], until: at.at(-1) };
  }
  const cronAt = (off) => {
    // The local day and time, moved to UTC: the weekday moves with it.
    const total = h * HOUR + mi * MINUTE - off;
    const shift = Math.floor(total / DAY);
    const s = total - shift * DAY;
    const [uh, um] = [Math.floor(s / HOUR), Math.floor((s % HOUR) / MINUTE)];
    if (spec.repeat === "hourly") return `0 ${um} * * * * *`;
    const days = spec.repeat === "weekly" ? [...new Set(spec.days.map((d) => (DAYS.indexOf(d) + 1 + shift + 7) % 7))].sort((x, y) => x - y).map((d) => CRON_DAYS[d]).join(",") : "*";
    return `0 ${um} ${uh} * * ${days} *`;
  };
  // One season for each stretch of one offset. Where the clock goes on by an hour, the season before it lasts that hour longer (its
  // skipped times ring once, an hour later); where it goes back, the season after it begins that hour later (its doubled ones ring once).
  const seasons = [{ off: offsetAt(now, spec.zone), from: null, to: null }];
  for (const c of changes(spec.zone, now, now + SEASON_YEARS * 365 * DAY)) {
    seasons.at(-1).to = c.at + Math.max(0, c.is - c.was);
    seasons.push({ off: c.is, from: c.at + Math.max(0, c.was - c.is), to: null });
  }
  const byCron = new Map();
  for (const s of seasons) byCron.set(cronAt(s.off), [...(byCron.get(cronAt(s.off)) ?? []), s]);
  if (byCron.size === 1) return { parts: [{ cron: [...byCron.keys()][0] }] };
  return {
    parts: [...byCron].map(([cron, ss]) => ({ cron, when: ss.map((s) => `(${[s.from === null ? "" : since(s.from), s.to === null ? "" : before(s.to)].filter(Boolean).join(" && ")})`).join(" || ") })),
  };
}

/** The line the relay posts: the agent's name first, which is what wakes it. */
export const postText = ({ name, spec, link }) => `@${name}: reminder: ${spec.what}\n\n(${ruleText(spec)}${link ? `. Asked for here: ${link}` : ""})`;

// A JSON string is a YAML string in double quotes.
const q = JSON.stringify;

/** The events of one reminder, unsigned: one for each part. `ids` gives each part's own id (a UUID). */
export function definitions({ id, spec, name, channel, link, now, ids }) {
  const { parts, until } = schedules(spec, now);
  const kept = { v: 1, parts: parts.length, spec: { ...spec, ...(until ? { until } : {}) }, name, ...(link ? { link } : {}) };
  return parts.map((p, i) => ({
    kind: KIND_WORKFLOW,
    created_at: now,
    tags: [["d", ids[i]], ["h", channel], [TAG, id, JSON.stringify(kept)]],
    content: [
      `name: ${q(`Reminder: ${spec.what}`)}`,
      `description: ${q(`${ruleText(spec)}. ${name} set it, and takes it off when asked.${parts.length > 1 ? ` Part ${i + 1} of ${parts.length}: the zone's clock changes with the season.` : ""}`)}`,
      "trigger:",
      "  on: schedule",
      `  cron: ${q(p.cron)}`,
      "steps:",
      "  - id: remind",
      ...(p.when ? [`    if: ${q(p.when)}`] : []),
      "    action: send_message",
      `    text: ${q(postText({ name, spec, link }))}`,
      "",
    ].join("\n"),
  }));
}

const tagOf = (event, name) => event?.tags?.find((t) => Array.isArray(t) && t[0] === name);

/**
 * The reminders among the agent's own workflow definitions: [{ id, channel, spec, name, link, parts: [d tag], at, state }], oldest
 * first. What is no reminder of this file's making is left out. The parts of one writing have one time (created_at) and say how many
 * they are, so a connection that dropped halfway shows, in `state`:
 *   "whole"  every part of one writing is there
 *   "mixed"  parts of two writings: writing it again (a new name) stopped halfway. It is still promised, and has to be written again
 *   "cut"    one writing with a part missing: setting it, or taking it off, stopped halfway. It is not set, and what is left goes
 * What a reminder says is what its newest part says.
 */
export function remindersOf(events, agent) {
  const newest = new Map();
  for (const e of events) {
    const d = tagOf(e, "d")?.[1];
    if (e?.kind !== KIND_WORKFLOW || e.pubkey !== agent || typeof d !== "string") continue;
    if (!newest.has(d) || newest.get(d).created_at < e.created_at) newest.set(d, e);
  }
  const out = new Map();
  for (const [d, e] of newest) {
    const [, id, text] = tagOf(e, TAG) ?? [];
    const channel = tagOf(e, "h")?.[1];
    let kept;
    try {
      kept = JSON.parse(text);
    } catch {
      continue;
    }
    if (typeof id !== "string" || typeof channel !== "string" || kept?.v !== 1 || !REPEATS.includes(kept.spec?.repeat) || !zoneOf(kept.spec.zone)) continue;
    const r = out.get(id) ?? { id, parts: [], at: -Infinity, writings: new Set() };
    r.parts.push(d);
    r.writings.add(e.created_at);
    if (e.created_at > r.at) Object.assign(r, { channel, spec: kept.spec, name: kept.name, link: kept.link, at: e.created_at, count: kept.parts });
    out.set(id, r);
  }
  const all = [...out.values()].map(({ writings, count, ...r }) => ({ ...r, state: writings.size > 1 ? "mixed" : r.parts.length === count ? "whole" : "cut" }));
  return all.sort((x, y) => x.at - y.at || (x.id < y.id ? -1 : 1));
}

/** Whether two rules are the same reminder in the same room: a call made twice sets one. */
export const same = (x, y) => {
  const key = ({ channel, spec }) => JSON.stringify([channel, spec.what.toLowerCase(), spec.repeat, spec.zone, spec.time ?? null, spec.days ?? null, spec.day ?? null, spec.at ?? null]);
  return key(x) === key(y);
};

const STATE_TEXT = {
  whole: "",
  mixed: "; only a part of it has your new name yet, so it may not come until it is written again, within ten minutes",
  cut: "; NOT SET: only a part of it is on the relay, and that is taken off by itself. Tell your owner, and set it again if they still want it",
};
/** One reminder in a line, for the agent: with the room it was set in, since what was set in a direct message is not for a room with others. `dm`: that room is the owner's direct message. */
export function reminderLine(r, now, dm) {
  const next = nextTime(r.spec, now);
  const where = dm ? `set in your owner's direct message (channel_id ${r.channel})` : `set in the room with channel_id ${r.channel}`;
  return `${r.id}: "${r.spec.what}", ${ruleText(r.spec)}; ${next === null ? "over" : r.spec.repeat === "once" ? "still to come" : `next on ${dayAndTime(next, r.spec.zone)}`}${r.spec.until ? `; it runs until ${dayAndTime(r.spec.until, r.spec.zone)}` : ""}; ${where}${STATE_TEXT[r.state]}`;
}

/**
 * Whether the relay will know `agent` by its name in this room. It matches the name in the reminder's text against the display
 * names of the room's members, and a name that two of them have names nobody. `profiles` are the members' kind 0 events, unchecked
 * but for their author, as the relay reads them. Answers { name } or { refusal }.
 */
export function nameIn(profiles, agent) {
  const newest = new Map();
  for (const e of profiles) if (e?.kind === 0 && (!newest.has(e.pubkey) || newest.get(e.pubkey).created_at < e.created_at)) newest.set(e.pubkey, e);
  const names = new Map();
  for (const [key, e] of newest) {
    try {
      const c = JSON.parse(e.content);
      const n = c.display_name ?? c.name;
      if (typeof n === "string" && n.trim()) names.set(key, n);
    } catch {
      // a profile that cannot be read names nobody
    }
  }
  const name = names.get(agent);
  if (!name || /[\r\n]|\{\{/.test(name) || name !== name.trim()) return { refusal: "your own profile on this relay has no name that a reminder could call you by. Give yourself one first (profile_update), then set it again" };
  if ([...names].some(([key, n]) => key !== agent && n.toLowerCase() === name.toLowerCase())) return { refusal: `somebody else in this room is called "${name}" too, so a reminder here could not wake you. Tell your owner: one of the two needs another name, or the reminder can be set in your direct message` };
  return { name };
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TEXT = String.raw`"(?:[^"\\\n]|\\.)*"`;
const FORM = new RegExp(
  [
    `^name: ${TEXT}`, `description: ${TEXT}`, "trigger:", "  on: schedule",
    String.raw`  cron: "0 \d{1,2}(?:,\d{1,2})? [\d,*]+ [\d,*]+ [\d*]+ [A-Z,*]+ [\d*]+"`,
    "steps:", `  - id: remind\n(?:    if: ${TEXT}\n)?    action: send_message`, `    text: ${TEXT}\n$`,
  ].join("\n"),
);
const QUOTED = new RegExp(TEXT, "g");
// What the relay reads is the text with its escapes undone, so that is what is looked at; and it is written only as JSON.stringify writes it, so that no escape says one thing here and another there.
const plain = (quoted) => {
  try {
    const text = JSON.parse(quoted);
    return q(text) === quoted && !text.includes("{{");
  } catch {
    return false;
  }
};
/** Whether a workflow event has exactly the form of definitions() above: on a schedule, at one or two minutes of an hour, one message, no template. The key process signs no other workflow (src/sign-server.mjs). */
export const isReminder = (event) =>
  event?.kind === KIND_WORKFLOW && event.tags.length === 3 && event.tags.map((t) => t[0]).join() === `d,h,${TAG}` && UUID.test(event.tags[0][1]) && UUID.test(event.tags[1][1]) && FORM.test(event.content) && event.content.match(QUOTED).every(plain);
/** Whether a deletion (kind 5) takes off one workflow of `agent`'s and nothing else. */
export const isReminderOff = (event, agent) => {
  const [t, ...more] = event?.tags ?? [];
  const [kind, owner, d, ...rest] = String(t?.[1]).split(":");
  return event?.kind === 5 && event.content === "" && more.length === 0 && t?.length === 2 && t[0] === "a" && kind === String(KIND_WORKFLOW) && owner === agent && UUID.test(d) && rest.length === 0;
};
