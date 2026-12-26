// The agent's reminders as the relay holds them: set, list, remove, and the look that keeps them good (src/reminders.mjs has the
// definitions and the arithmetic). Every answer that says "set" or "off" is what the relay gave back when asked again after the
// change, never what was sent: the agent passes that answer on as a promise to its owner.
import { randomBytes, randomUUID } from "node:crypto";
import { verifyEvent } from "nostr-tools/pure";
import { RelayError } from "./client.mjs";
import { messageLink } from "./message-link.mjs";
import {
  dayAndTime, definitions, KIND_WORKFLOW, MAX_HOURLY, MAX_REMINDERS, nameIn, nextTime, reminderLine, ReminderRefused, remindersOf, ruleText, same, schedules, specOf,
} from "./reminders.mjs";

const KIND_MEMBERS = 39002;
/** How old the owner's message may be: a day, since a question about the time zone may come between. */
const SAID_S = 86_400;
const HEX64 = /^[0-9a-f]{64}$/;
const DAY = 86_400;
/** A rule that ends (a monthly one) is written again when it has less than this left. */
const RENEW_S = 2 * 365 * DAY;
export const NOT_HOSTED =
  "not set: this agent runs on its owner's own computer, and nothing wakes it there when that computer sleeps, so a reminder can't be promised. Tell your owner so in plain words, promise nothing, and don't use a timer of your own session instead";
const NO_OWNER = "not set: this agent doesn't know its owner's key, so it can't tell whose word this is. Tell your owner";
const NOT_SAID = "not set: `said` must be the event id of your owner's own message that asks for the reminder, as this relay has it";
const FAILED = "the relay could not be reached or did not take it. Tell your owner that it is not certain, and look with list_reminders before you try again";

const tagsNamed = (e, name) => (Array.isArray(e?.tags) ? e.tags.filter((t) => Array.isArray(t) && t[0] === name && typeof t[1] === "string") : []);
const refused = (text) => ({ text, refused: true });

export class ReminderStore {
  /** `ownerDm(client, channel)` says whether a room is the owner's one-to-one direct message with the agent. */
  constructor({ connect, relayKey, ownerDm, agent, owner, hosted, now, log }) {
    Object.assign(this, { connect, relayKey, ownerDm, agent, owner, hosted, now, log });
    this.queue = Promise.resolve(); // one change at a time, so two calls never both take the last place
  }

  /** Runs `work` with a connection, after what is running; a failure of the relay's is an answer, not a crash. */
  run(what, work) {
    const next = this.queue.then(async () => {
      let client;
      try {
        client = await this.connect();
        return await work(client);
      } catch (err) {
        if (err instanceof ReminderRefused) return refused(`not set: ${err.message}`);
        this.log(`${what}: ${err instanceof RelayError ? err.message.slice(0, 200) : "failed"}`);
        return refused(`${what}: ${FAILED}`);
      } finally {
        client?.close();
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }

  async read(client) {
    return remindersOf(await client.query([{ kinds: [KIND_WORKFLOW], authors: [this.agent], limit: 500 }]), this.agent);
  }

  /** The name the relay knows the agent by in this room, or why it knows it by none. */
  async name(client, channel) {
    const relayKey = await this.relayKey();
    const rosters = (await client.query([{ kinds: [KIND_MEMBERS], "#d": [channel], limit: 5 }])).filter((e) => e.pubkey === relayKey);
    const roster = rosters.sort((a, b) => b.created_at - a.created_at)[0];
    const members = [...new Set([this.agent, ...tagsNamed(roster, "p").map((t) => t[1])])].filter((k) => HEX64.test(k));
    const profiles = [];
    for (let i = 0; i < members.length; i += 100) profiles.push(...(await client.query([{ kinds: [0], authors: members.slice(i, i + 100), limit: 200 }])));
    return nameIn(profiles, this.agent);
  }

  async publishAll(client, events) {
    for (const e of events) await client.publish(e);
  }

  async deleteParts(client, parts) {
    for (const d of parts) await client.publish({ kind: 5, created_at: this.now(), tags: [["a", `${KIND_WORKFLOW}:${this.agent}:${d}`]], content: "" });
  }

  /** The reminders that stand. What is left of one that was set or taken off only halfway is no reminder: it goes. */
  async standing(client) {
    const all = await this.read(client);
    for (const r of all.filter((x) => x.state === "cut")) {
      await this.deleteParts(client, r.parts);
      this.log(`reminders: ${r.id} was on the relay only in part, and is off`);
    }
    return all.filter((r) => r.state !== "cut");
  }

  /** Writes one again under `name`, in the place of its old parts. */
  async writeAgain(client, r, name, now) {
    const { until: _, ...spec } = r.spec;
    const count = schedules(spec, now).parts.length;
    const ids = Array.from({ length: count }, (_x, i) => r.parts[i] ?? randomUUID());
    // Later than the one it replaces, whatever this machine's clock says.
    const events = definitions({ id: r.id, spec, name, channel: r.channel, link: r.link, now: Math.max(now, r.at + 1), ids });
    // The old parts' places last: as long as one of them is still the old one, it shows that this is not done ("mixed").
    await this.publishAll(client, events.reverse());
    await this.deleteParts(client, r.parts.slice(count));
  }

  /** One in a line, with the room it was set in. Whether that is the owner's direct message is a help: the channel_id is there without it. */
  async line(client, r, now) {
    return reminderLine(r, now, await this.ownerDm(client, r.channel).catch(() => false));
  }

  set(args) {
    if (!this.hosted) return Promise.resolve(refused(NOT_HOSTED));
    if (!this.owner) return Promise.resolve(refused(NO_OWNER));
    const said = args?.said;
    if (typeof said !== "string" || !HEX64.test(said)) return Promise.resolve(refused(NOT_SAID));
    return this.run("set_reminder", async (client) => {
      const now = this.now();
      const spec = specOf(args, now);
      // Read from the relay by its id, never believed from the call; with its kind, so that the relay need not search for it.
      const message = (await client.query([{ ids: [said], kinds: [9], limit: 1 }])).find((e) => e?.id === said);
      const rooms = tagsNamed(message, "h");
      if (!message || message.pubkey !== this.owner || rooms.length !== 1 || !verifyEvent(message)) return refused(NOT_SAID);
      const channel = rooms[0][1];
      // Said to this agent, and lately: an older word of the owner's, or one to somebody else, is no request of now.
      if (message.created_at < now - SAID_S || message.created_at > now + 600) return refused("not set: that message is older than a day. Give the event id of your owner's newest message about it");
      if (!tagsNamed(message, "p").some((t) => t[1] === this.agent) && !(await this.ownerDm(client, channel))) return refused(NOT_SAID);
      const had = (await this.standing(client)).filter((r) => nextTime(r.spec, now) !== null);
      let twin = had.find((r) => same(r, { channel, spec }));
      if (twin?.state === "mixed") {
        const { name, refusal } = await this.name(client, channel);
        if (refusal) return refused(`it was set before, but it can't wake you now: ${refusal}`);
        await this.writeAgain(client, twin, name, now);
        twin = (await this.read(client)).find((r) => r.id === twin.id);
        if (twin?.state !== "whole") return refused(`set_reminder: ${FAILED}`);
      }
      if (twin) return { text: `it was set already, and is there once: ${await this.line(client, twin, now)}` };
      if (had.length >= MAX_REMINDERS) return refused(`not set: you keep ${MAX_REMINDERS} reminders already, the most there can be. Tell your owner, and ask which one to take off`);
      if (spec.repeat === "hourly" && had.filter((r) => r.spec.repeat === "hourly").length >= MAX_HOURLY) return refused("not set: one hourly reminder is the most, and you have one. Tell your owner, and ask whether to take that one off");
      const { name, refusal } = await this.name(client, channel);
      if (refusal) return refused(`not set: ${refusal}`);
      const id = randomBytes(4).toString("hex");
      const count = schedules(spec, now).parts.length;
      const events = definitions({ id, spec, name, channel, link: messageLink(channel, said), now, ids: Array.from({ length: count }, () => randomUUID()) });
      let there;
      try {
        await this.publishAll(client, events);
        there = (await this.read(client)).find((r) => r.id === id);
      } catch (err) {
        await this.deleteParts(client, events.map((e) => e.tags[0][1])).catch(() => {});
        throw err;
      }
      if (there?.state !== "whole") {
        await this.deleteParts(client, events.map((e) => e.tags[0][1]));
        return refused("not set: the relay did not keep it. Tell your owner that it is not set");
      }
      this.log(`set_reminder: ${id} set (${spec.repeat}, ${count} part(s)); ${had.length + 1} kept`);
      const next = nextTime(there.spec, now);
      // Asked for in minutes, with no zone known: UTC is no hour of the owner's, so the minutes are what to say.
      const plain = args.in_minutes !== undefined && args.zone === undefined;
      return { text: `set, id ${id}: "${spec.what}", ${plain ? `in ${Math.round((spec.at - now) / 60)} minutes, at ${dayAndTime(spec.at, "UTC")}; you gave no time zone, so say the minutes and not this hour` : ruleText(there.spec)}${spec.repeat === "once" ? "" : `. It comes first on ${dayAndTime(next, spec.zone)}`}. Say this back to your owner, with the time zone.` };
    });
  }

  list() {
    return this.run("list_reminders", async (client) => {
      const now = this.now();
      const had = (await this.read(client)).filter((r) => nextTime(r.spec, now) !== null);
      const lines = [];
      for (const r of had) lines.push(await this.line(client, r, now));
      return { text: had.length === 0 ? "no reminders are set" : `${had.filter((r) => r.state !== "cut").length} of at most ${MAX_REMINDERS}:\n${lines.join("\n")}` };
    });
  }

  remove(args) {
    const id = args?.id;
    if (typeof id !== "string" || !/^[0-9a-f]{8}$/.test(id)) return Promise.resolve(refused("nothing changed: give the reminder's `id`, as list_reminders shows it"));
    return this.run("remove_reminder", async (client) => {
      const r = (await this.read(client)).find((x) => x.id === id);
      if (!r) return refused("nothing changed: you have no reminder with that id. list_reminders shows them");
      await this.deleteParts(client, r.parts);
      if ((await this.read(client)).some((x) => x.id === id)) return refused("the relay still has it, so it is not off. Tell your owner, and try once more");
      this.log(`remove_reminder: ${id} is off`);
      return { text: `off: "${r.spec.what}", ${ruleText(r.spec)}. It will not come again.` };
    });
  }

  /**
   * Keeps the reminders good: one that is over is taken off the relay; one that names the agent by a name it no longer has, or
   * whose rule runs out within two years, is written again, as is one where that stopped halfway; and parts left over go.
   */
  sync() {
    return this.run("reminders", async (client) => {
      const now = this.now();
      let written = 0;
      let over = 0;
      const names = new Map();
      for (const r of await this.standing(client)) {
        if (nextTime(r.spec, now) === null) {
          // An hour's grace: a reminder that just rang is still being posted.
          if (nextTime(r.spec, now - 3600) === null) {
            await this.deleteParts(client, r.parts);
            over += 1;
          }
          continue;
        }
        if (!names.has(r.channel)) names.set(r.channel, await this.name(client, r.channel));
        const { name } = names.get(r.channel);
        if (!name) {
          this.log(`reminders: ${r.id} cannot name the agent in its room now, so it would not wake it`);
          continue;
        }
        if (r.state === "whole" && name === r.name && !(r.spec.until && r.spec.until < now + RENEW_S)) continue;
        await this.writeAgain(client, r, name, now);
        written += 1;
      }
      if (written || over) this.log(`reminders: ${written} written again, ${over} over and taken off`);
      return { text: `${written} ${over}` };
    });
  }
}
