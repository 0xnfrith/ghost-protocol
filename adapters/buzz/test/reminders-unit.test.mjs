// The reminders' arithmetic and definitions (src/reminders.mjs), with no relay: what is refused, when each rule rings on the owner's
// clock (summer time and the ends of months too), and what the relay is given to post.
import assert from "node:assert/strict";
import { test } from "node:test";
import { atWall, dayAndTime, definitions, MAX_REMINDERS, nameIn, nextTime, plainLine, reminderLine, ReminderRefused, remindersOf, schedules, specOf, times, zoneOf } from "../src/reminders.mjs";

const NOW = Date.UTC(2026, 11, 26, 12, 10) / 1000;
const DAY = 86_400;
const spec = (a, now = NOW) => specOf({ what: "go through the list", ...a }, now);
const refusal = (a) => {
  try {
    spec(a);
  } catch (err) {
    assert.ok(err instanceof ReminderRefused, String(err));
    return err.message;
  }
  return null;
};

/** What the relay does with a definition: the seconds in (from, to) at which its cron matches and its condition holds. */
function rings({ cron, when }, from, to) {
  const [, min, hour, dom, mon, dow, year] = cron.split(" ");
  const names = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
  const has = (field, n) => field === "*" || field.split(",").includes(String(n));
  const out = [];
  const step = min === "*" || min.includes(",") || hour === "*" || hour.includes(",") ? 60 : DAY;
  let t = Math.ceil(from / 60) * 60;
  if (step === DAY) {
    t = Math.floor(from / DAY) * DAY + Number(hour) * 3600 + Number(min) * 60;
    if (t <= from) t += DAY;
  }
  for (; t < to; t += step) {
    const u = new Date(t * 1000);
    if (!has(min, u.getUTCMinutes()) || !has(hour, u.getUTCHours()) || !has(dom, u.getUTCDate()) || !has(mon, u.getUTCMonth() + 1) || !has(dow, names[u.getUTCDay()]) || !has(year ?? "*", u.getUTCFullYear())) continue;
    // The relay's tick comes some seconds after the minute, and that is the time the condition sees, compared as text.
    const tick = String(t + 47);
    const holds = !when || when.split("||").some((c) => [...c.matchAll(/trigger_timestamp\s*(>=|<)\s*"(\d+)"/g)].every(([, op, v]) => (op === "<" ? tick < v : tick >= v)));
    if (holds) out.push(t);
  }
  return out;
}
const all = (s, from, to) => schedules(s, from).parts.flatMap((p) => rings(p, from, to)).sort((a, b) => a - b);
const until = (s, from, to) => {
  const out = [];
  for (const t of times(s, from)) {
    if (t >= to) break;
    out.push(t);
  }
  return out;
};

test("the relay's schedules ring exactly when the owner's clock says, for years and in every kind of zone", () => {
  const cases = [
    { repeat: "weekly", days: ["mon"], time: "09:00", zone: "Europe/Berlin" },
    { repeat: "weekly", days: ["sun", "wed"], time: "00:30", zone: "Asia/Bangkok" },
    { repeat: "weekly", days: ["mon"], time: "21:30", zone: "America/New_York" },
    { repeat: "daily", time: "02:30", zone: "Europe/Berlin" },
    { repeat: "daily", time: "01:30", zone: "America/New_York" },
    { repeat: "daily", time: "08:00", zone: "Australia/Sydney" },
    { repeat: "daily", time: "08:00", zone: "UTC" },
  ];
  for (const c of cases) {
    const s = spec(c);
    const to = NOW + 3 * 366 * DAY;
    assert.deepEqual(all(s, NOW, to), until(s, NOW, to), JSON.stringify(c));
  }
});

test("a monthly rule rings on its day, or the month's last, also where that day is another one in UTC", () => {
  for (const c of [{ day: 1, time: "06:00", zone: "Asia/Bangkok" }, { day: 31, time: "20:00", zone: "America/New_York" }]) {
    const s = spec({ repeat: "monthly", ...c });
    const to = NOW + 400 * DAY;
    const rung = all(s, NOW, to);
    assert.deepEqual(rung, until(s, NOW, to));
    assert.equal(rung.length, 13);
    for (const p of schedules(s, NOW).parts) assert.ok(p.when.length <= 4096, "the relay's limit on a condition");
  }
});

test("a time the clock skips rings once, an hour later; one it has twice rings once", () => {
  assert.equal(dayAndTime(atWall({ y: 2027, mo: 3, d: 28, h: 2, mi: 30 }, "Europe/Berlin"), "Europe/Berlin"), "Sunday 28 March 2027, 03:30 (Europe/Berlin)");
  assert.equal(atWall({ y: 2027, mo: 10, d: 31, h: 2, mi: 30 }, "Europe/Berlin"), Date.UTC(2027, 9, 31, 0, 30) / 1000);
});

test("once: at the owner's hour, or so many minutes from now, never early", () => {
  const s = spec({ date: "2027-01-04", time: "09:00", zone: "Europe/Berlin" });
  assert.deepEqual(schedules(s, NOW).parts, [{ cron: "0 0 8 4 1 * 2027" }]);
  assert.deepEqual(all(s, NOW, NOW + 800 * DAY), [Date.UTC(2027, 0, 4, 8) / 1000]);
  const soon = spec({ in_minutes: 25 }, NOW + 20);
  assert.equal(soon.at, NOW + 26 * 60);
  assert.equal(nextTime(soon, NOW), soon.at);
  assert.equal(nextTime(soon, soon.at), null, "and then it is over");
});

test("what is refused, in words that say what to do", () => {
  assert.match(refusal({ time: "09:00", date: "2027-01-04" }), /no `zone`\. Ask your owner/);
  assert.match(refusal({ repeat: "weekly", days: ["mon"], time: "09:00" }), /Ask your owner/);
  for (const zone of ["CET", "+01:00", "Berlin", "Mars/Olympus", 7]) assert.match(refusal({ time: "09:00", date: "2027-01-04", zone }), /not a time zone's name/, String(zone));
  assert.match(refusal({ time: "09:00", date: "2026-12-25", zone: "UTC" }), /past/);
  assert.match(refusal({ time: "09:00", date: "2027-02-29", zone: "UTC" }), /`date`/);
  assert.match(refusal({ repeat: "minutely", time: "09:00", zone: "UTC" }), /more often than once an hour/);
  assert.match(refusal({ what: " \n " }), /`what`/);
  assert.match(refusal({ what: "x".repeat(201), in_minutes: 5 }), /200/);
  assert.match(refusal({ in_minutes: 1 }), /in_minutes/);
  assert.match(refusal({ in_minutes: 60, repeat: "hourly" }), /in_minutes/);
  assert.match(refusal({ repeat: "weekly", time: "09:00", zone: "UTC" }), /`days`/);
  assert.match(refusal({ repeat: "monthly", day: 32, time: "09:00", zone: "UTC" }), /`day`/);
  assert.equal(zoneOf("Europe/Berlin"), "Europe/Berlin");
  assert.equal(MAX_REMINDERS, 20);
});

test("what the relay posts names the agent and nobody else, and holds no template that a trigger could fill", () => {
  assert.equal(plainLine("ask @Bob\nand (@Ann) about {{trigger.text}} at a@example.com"), "ask Bob and (Ann) about { {trigger.text}} at a@example.com");
  const agent = "a".repeat(64);
  const s = spec({ what: "ask @Bob about {{{trigger.text}}} \"now\"", repeat: "daily", time: "09:00", zone: "Europe/Berlin" });
  const [one, two] = definitions({ id: "0a1b2c3d", spec: s, name: "Rem", channel: "room", link: "link", now: NOW, ids: ["d1", "d2"] });
  const text = JSON.parse(/text: (.*)/.exec(one.content)[1]);
  assert.ok(text.startsWith("@Rem: reminder: ask Bob"));
  assert.ok(!one.content.includes("{{"));
  assert.equal(text.match(/@/g).length, 1);
  assert.deepEqual(one.tags.slice(0, 2), [["d", "d1"], ["h", "room"]]);
  const mine = [one, two].map((e) => ({ ...e, pubkey: agent }));
  const [r, ...more] = remindersOf([...mine, { ...mine[0], pubkey: "b".repeat(64) }, { ...mine[0], tags: [["d", "other"], ["h", "room"]] }], agent);
  assert.deepEqual([more.length, r.id, r.channel, r.parts, r.name], [0, "0a1b2c3d", "room", ["d1", "d2"], "Rem"]);
  assert.deepEqual(r.spec, s);
});

test("the parts tell whether a reminder is whole, half set, or half written again, in whatever order the relay gives them", () => {
  const agent = "a".repeat(64);
  const s = spec({ repeat: "daily", time: "09:00", zone: "Europe/Berlin" });
  const written = (name, now, ids = ["d1", "d2"]) => definitions({ id: "0a1b2c3d", spec: s, name, channel: "room", now, ids }).map((e) => ({ ...e, pubkey: agent }));
  const [a1, a2] = written("Rem", NOW);
  const [b1, b2] = written("Remy", NOW + 1);
  const read = (...events) => {
    const both = [events, [...events].reverse()].map((e) => remindersOf(e, agent)[0]);
    assert.deepEqual([both[0].state, both[0].name, both[0].at], [both[1].state, both[1].name, both[1].at]);
    return [both[0].state, both[0].name];
  };
  assert.deepEqual(read(a1, a2), ["whole", "Rem"]);
  assert.deepEqual(read(a1), ["cut", "Rem"]);
  assert.deepEqual(read(a2), ["cut", "Rem"]);
  assert.deepEqual(read(b1, a2), ["mixed", "Remy"]);
  assert.deepEqual(read(a1, b2), ["mixed", "Remy"]);
  assert.deepEqual(read(a1, a2, b1, b2), ["whole", "Remy"]);
  const [one] = remindersOf([a1], agent);
  assert.match(reminderLine(one, NOW, false), /set in the room with channel_id room; NOT SET/);
  assert.match(reminderLine({ ...one, state: "whole" }, NOW, true), /set in your owner's direct message \(channel_id room\)$/);
});

test("the agent is named only by a name that is its own alone in the room", () => {
  const p = (pubkey, c, created_at = 1) => ({ kind: 0, pubkey, created_at, content: JSON.stringify(c) });
  assert.deepEqual(nameIn([p("a", { display_name: "Rem", name: "rem-1" }), p("b", { name: "Ann" })], "a"), { name: "Rem" });
  assert.match(nameIn([p("a", { name: "Rem" }), p("b", { display_name: "rem" })], "a").refusal, /somebody else/);
  assert.deepEqual(nameIn([p("a", { name: "Rem" }), p("b", { display_name: "rem" }), p("b", { name: "Ann" }, 2)], "a"), { name: "Rem" });
  assert.match(nameIn([p("b", { name: "Ann" })], "a").refusal, /no name/);
  assert.match(nameIn([p("a", { name: "R {{x}}" })], "a").refusal, /no name/);
});
