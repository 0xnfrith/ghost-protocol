// The `senders` tool of the Buzz channel on a hosted agent: the owner's switch "Other people may talk to my agent", said in the chat instead of set in the agent's tab in Buzz.
//
// It reads the owner's message from the relay and checks it (src/senders.mjs), then has the machine make the change (`gp hosted others change`, docker/gp/others.mjs), which asks the order service. What gives
// more holds once the order service has it; what takes away holds at once. Then the owner is told, by the tool itself, in fixed words.
//
// TURNING IT ON TAKES TWO MESSAGES. The first makes the tool say in the owner's direct message what it means (MEANING), and changes nothing. Only a message the owner wrote after that turns it on: a reply to it,
// or one of a later time, that says yes. others-told.json, beside the owner's guard, keeps when that was said.
import { npubEncode } from "nostr-tools/nip19";
import { RelayClient, RelayError } from "./client.mjs";
import { runGp } from "./list-refresh.mjs";
import { messageLink } from "./message-link.mjs";
import { ACTIONS, askedFor, keyArg, keysNamed, KIND_MESSAGE, MAX_OPEN, MAX_PEOPLE, namesConnector, saidRefusal, saysYes } from "./senders.mjs";
import { filesOf, readObject, writeObject } from "./starter.mjs";

const HEX64 = /^[0-9a-f]{64}$/;
const SERVER = /^[A-Za-z0-9_-]{1,64}$/;
/** How long the owner's yes may come after they were told what it means. */
export const TOLD_LIFE_S = 24 * 60 * 60;
/** How long the machine may take over a change: the service is asked up to three times, for five seconds each, and for its list after that. */
const CHANGE_MS = 45_000;
/** What a person who is let in has to know. */
export const HOW = "They can't wake me while I sleep, and they have to mention me with @, also in a direct message with me.";

/** Why the switch can't be turned on here, as the order service says it. */
export const WHY = {
  update: "the machine I run on has to report to its service first: try again in a few minutes",
  sign_in: "my Claude is not signed in, or the service doesn't know yet with which kind of account: sign it in first, then try again in a few minutes",
  plan: "I work on your Claude plan, and other people may not use me on a plan for now. With a Claude Console account, which pays by use, it can be turned on",
};

/** What the owner is told before the switch can be turned on. */
export function meaning({ kept = 0 } = {}) {
  return [
    "You asked me to let other people talk to me. This is what it means:",
    "- They use me on your Claude account: their work counts towards your limits or your bill.",
    "- I may tell them what I know from you: our conversations, my notes and the files I have.",
    "- They can't change my settings, say yes in your place or open the files in my storage. Your connectors (mail, calendar, files) stay shut for them, and so do the social accounts you connected for me to post to (zernio). You can open single ones for them later.",
    `- ${HOW}`,
    ...(kept ? [`- The ${kept === 1 ? "one person" : `${kept} people`} you had picked before can talk to me again.`] : []),
    `If you want this, answer here with yes, and mention each person with @ (${MAX_PEOPLE} at most). You can turn it off at any time, by telling me or in my tab: that holds at once, for everybody.`,
  ].join("\n");
}

/** What each refusal tells the agent: fixed words, so that no part of a message is repeated back as an instruction. */
export const REFUSALS = {
  "no-owner":
    "this machine does not know your owner's key (GP_GUARD_OWNER is empty or not a key), so nobody can change who you listen to, and only the order service's senders are heard: tell your owner, who can have the machine started again",
  usage: `give action (${ACTIONS.join(", ")}), the people's keys for add and remove (people), the connectors for open and close (connectors), and the id (said) of your owner's message that asks for it`,
  "bad-key": "people holds something that is not a public key (64 hex characters or npub1)",
  "owner-key": "that is your owner: your owner is always heard, and is not in this list",
  "own-key": "that is your own key",
  "bad-connector": "connectors holds something that is not a connector's name: take the names from the list (action list)",
  "not-found": "the message `said` names was not found on your relay",
  "not-signed": "the message `said` names is not signed as it should be",
  "not-a-message": "`said` does not name a chat message",
  "not-the-owner":
    "that message is not your owner's. Only your owner can change who you listen to: tell the person who asked that you will do it when your owner asks you",
  "dated-ahead": "that message is dated ahead of the clock",
  "too-old": "that message is more than 15 minutes old: ask your owner to say it again",
  "not-addressed": "that message is not to you: it neither mentions you nor is in your owner's direct message with you",
  "not-named": "that message does not name everybody or everything you gave: your owner names each person (a mention) or the key, and each connector (a word of its name), in the message itself",
  used: "that message was used already, or a later change was made: one message makes one change, in one call with everybody it names. Ask your owner to say it once more",
  "not-asked":
    "that message does not ask for this. To let people in or open a connector it says so (add, allow, let, yes) and nothing about stopping; to take away it says to stop (stop, remove, don't, no longer, off, only me). Ask your owner to say it in those words",
  "too-many": `your owner can let in ${MAX_PEOPLE} people at most: ask whom to take off first`,
  off: "other people can't talk to you now: the switch is off. If your owner wants to let somebody in, call this again with action on and the same message: your owner is then told what it means, and decides",
  "not-listed": "they are not on the list: nothing to change",
  "no-switch":
    "the service that hosts you has no switch for other people yet, or did not say. Whoever it let in before is still heard. Tell your owner so, plainly: nobody was taken off, and they can ask again later",
  "not-ready":
    "the service that hosts you has not taken over yet the people your owner had let in before. They are all still heard. Tell your owner so, plainly: nobody was taken off, and they can ask again in a few minutes",
  unavailable: "the service or your relay did not answer, so nothing changed: try again in a minute",
};

const plural = (n, one, many) => (n === 1 ? one : many);

/** Said where a change that gives more got no answer, and the list does not show it either. */
const UNSURE = "not known whether it was done: the service that hosts you did not answer in time, and its list does not show the change. Don't say that nothing changed. Look again with action list in a minute, and tell your owner how it stands.";

/** The list as the agent reads it. `state` is the machine's file, null for none. */
export function listText(state) {
  if (!state) return "The service that hosts you has no switch for other people yet, or has not said how it stands: nobody can be let in now, and somebody it let in before may still be heard.";
  const people = state.people ?? [];
  const open = state.open ?? [];
  const seen = (state.seen ?? []).filter((c) => !open.includes(c));
  return [
    `Other people may talk to you: ${state.on ? "on" : state.paused ? `paused, because ${WHY[state.reason] ?? "it can't hold now"}` : "off"}.`,
    people.length ? `${state.on ? "Heard besides your owner" : "Picked before, and not heard now"} (${people.length} of ${MAX_PEOPLE}): ${people.join(", ")}` : "Nobody is picked.",
    `Your owner's connectors open for them: ${open.length ? open.join(", ") : "none"}.${seen.length ? ` Connectors you have used, all shut for them: ${seen.join(", ")}.` : ""}`,
    ...(state.imported === false ? ["People your owner let in by a message before are still heard, until the service that hosts you has taken them over."] : []),
    ...(!state.on && !state.available && !state.paused ? [`It can't be turned on now: ${WHY[state.reason] ?? "the service does not say why"}.`] : []),
    `${HOW.replaceAll(" me ", " you ").replace("with me.", "with you.").replace("while I sleep", "while you sleep")} Your owner's own other agents are heard too, and are in no list.`,
  ].join("\n");
}

/** What the owner is told of a change: fixed words, keys as npubs, and a link to their own message. */
export function notice({ action, people = [], connectors = [], link, state }) {
  const who = people.map(npubEncode).join(", ");
  const said = `At your word (${link})`;
  if (action === "on") return `${said}, other people may talk to me now: ${(state?.people ?? people).map(npubEncode).join(", ") || "nobody is picked yet, so tell me whom to let in"}. ${HOW} Your connectors stay shut for them, but for the ones you open. To turn it off, tell me so.`;
  if (action === "off") return `${said}, I take messages from you and your own agents alone now. Whom you had picked is kept for the next time.`;
  if (action === "add") return `${said}, I now take messages from ${who}. ${HOW} To undo it, tell me to stop listening to them.`;
  if (action === "remove") return `${said}, I no longer take messages from ${who}, unless it is one of your own agents.`;
  if (action === "open") return `${said}, I now use ${connectors.join(", ")} for the other people who may talk to me too. To undo it, tell me to close ${plural(connectors.length, "it", "them")} for them.`;
  return `${said}, I no longer use ${connectors.join(", ")} for other people.`;
}

/**
 * @param {object} o
 * @param {object} o.config the channel's settings (hosted, hostedOwner, ownPubkey, relayUrl, authTag)
 * @param {object} o.signer
 * @param {string} o.guardFile GP_GUARD_FILE, whose folder the machine's files are in
 * @param {(client: object, channel: string) => Promise<boolean>} o.isOwnerDm whether a channel is the owner's one-to-one DM with the agent, by the relay's word
 * @param {(event: object) => {channel: string, tags: string[][]}} o.place where the owner is told
 * @param {(args: string[], o?: object) => Promise<{code: number | null, out: string}>} [o.gp]
 */
export function sendersTool({ config, signer, guardFile, isOwnerDm, place, log, now, gp = runGp }) {
  const files = guardFile ? filesOf(guardFile) : null;
  const stateNow = () => {
    const state = files && readObject(files.state);
    const seen = files && readObject(files.seen)?.names;
    return state ? { ...state, seen: Array.isArray(seen) ? seen.filter((c) => typeof c === "string" && SERVER.test(c)) : [] } : null;
  };
  const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });
  const refuse = (why, words = REFUSALS[why]) => {
    log(`senders: refused (${why})`);
    return text(`refused, nothing changed: ${words}`, true);
  };

  return async (args) => {
    const a = args && typeof args === "object" ? args : {};
    if (config.hostedOwner === undefined) return refuse("no-owner");
    if (!ACTIONS.includes(a.action)) return refuse("usage");
    const { action } = a;
    if (action === "list") {
      await gp(["hosted", "others"]); // best effort: the last known list is shown when it can't be asked
      return text(listText(stateNow()));
    }
    const given = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
    const people = [];
    for (const p of given(a.people)) {
      const k = keyArg(p, { owner: config.hostedOwner, self: config.ownPubkey });
      if (k.refusal) return refuse(k.refusal);
      if (!people.includes(k.key)) people.push(k.key);
    }
    const connectors = [...new Set(given(a.connectors))];
    if (!connectors.every((c) => typeof c === "string" && SERVER.test(c)) || connectors.length > MAX_OPEN) return refuse("bad-connector");
    const forPeople = ["add", "remove"].includes(action);
    const forConnectors = ["open", "close"].includes(action);
    if (typeof a.said !== "string" || !HEX64.test(a.said) || (forPeople && !people.length) || (forConnectors && !connectors.length) || (people.length && !forPeople && action !== "on") || (connectors.length && !forConnectors)) return refuse("usage");

    const client = new RelayClient({ url: config.relayUrl, signer, authTag: config.authTag });
    try {
      await client.open();
      // Only from the agent's own relay: a message given in the call is never believed, it is read here by its id. With its kind: a relay can search for seconds for an id asked for alone.
      const found = (await client.query([{ ids: [a.said], kinds: [KIND_MESSAGE], limit: 1 }])).find((e) => e?.id === a.said);
      const values = (name) => (Array.isArray(found?.tags) ? found.tags.filter((t) => Array.isArray(t) && t[0] === name && typeof t[1] === "string").map((t) => t[1]) : []);
      const channel = values("h")[0];
      const addressed = Boolean(found) && (values("p").includes(config.ownPubkey) || (channel !== undefined && (await isOwnerDm(client, channel))));
      const why = saidRefusal(found, { owner: config.hostedOwner, now: now(), addressed });
      if (why) return refuse(why);
      const tell = async (content) => {
        const to = place(found);
        const event = { kind: KIND_MESSAGE, created_at: now(), content, tags: [["h", to.channel], ...to.tags, ["p", config.hostedOwner]] };
        return client.publish(event);
      };

      const named = keysNamed(found);
      if (!people.every((p) => named.has(p)) || !connectors.every((c) => namesConnector(found, c))) return refuse("not-named");
      // Letting somebody in while the switch is off asks for the switch.
      if (!askedFor(found, action)) return refuse("not-asked");
      const gives = ["on", "add", "open"].includes(action);
      const known = stateNow();
      if (gives || !known || known.imported === false) await gp(["hosted", "others"]);
      const state = stateNow();
      if (!gives && !state) return refuse("no-switch");
      if (!gives && action !== "off" && state.imported === false) return refuse("not-ready");
      // With the switch on, a person comes in only by a message that lets them in: a "yes" that names somebody is not one.
      if (action === "on" && state?.on && people.length && !askedFor(found, "add")) return refuse("not-asked");
      if (gives) {
        if (action !== "on" && !state?.on && !state?.paused) return refuse("off");
        if (!state?.available) return refuse("not-available", `${WHY[state?.reason] ?? REFUSALS.unavailable}. Tell your owner so`);
        const all = new Set([...(state.people ?? []), ...people]);
        if (all.size > MAX_PEOPLE) return refuse("too-many");
        const told = readObject(files.told);
        const wasTold = told && Number.isInteger(told.at) && now() - told.at < TOLD_LIFE_S;
        const answers = wasTold && found.id !== told.for && (found.created_at > told.at || values("e").includes(told.id)) && saysYes(found);
        if (action === "on" && !state.on && !answers) {
          if (!wasTold) {
            const at = now();
            const sent = await tell(meaning({ kept: (state.people ?? []).length }));
            writeObject(files.told, { at, for: found.id, ...(HEX64.test(sent?.id ?? "") ? { id: sent.id } : {}) });
          }
          log("senders: the owner was told what the switch means");
          return text("not turned on yet: your owner has been told in their direct message with you, in fixed words, what it means that other people talk to you. Wait for their answer. When they say yes, call this again with action on, their new message as said, and the people that message names. Don't ask again yourself.");
        }
        if (action === "on" && state.on && !people.length) return text(`it is on already\n${listText(state)}`);
        if (action === "add" && people.every((p) => state.people.includes(p)) && state.on) return text(`already listed: nothing to change\n${listText(state)}`);
      } else {
        if (action === "remove" && !people.some((p) => state.people.includes(p))) return refuse("not-listed");
        if (action === "off" && !state.on && !state.paused && state.imported !== false) return text(`it is off already\n${listText(state)}`);
      }

      const change = {
        event: found,
        ...(action === "on" ? { on: true } : action === "off" ? { on: false } : {}),
        ...(gives && people.length ? { add: people } : {}),
        ...(action === "remove" ? { remove: people } : {}),
        ...(forConnectors ? { [action]: connectors } : {}),
      };
      const ran = await gp(["hosted", "others", "change"], { input: JSON.stringify(change), timeoutMs: CHANGE_MS });
      const word = (k) => new RegExp(`^GP_${k}=(.*)$`, "m").exec(ran.out)?.[1];
      const outcome = word("OTHERS");
      const after = stateNow();
      const holds = (s) =>
        action === "on" ? s.on && people.every((p) => s.people.includes(p))
        : action === "off" ? !s.on
        : action === "add" ? people.every((p) => s.people.includes(p))
        : action === "remove" ? !people.some((p) => s.people.includes(p))
        : action === "open" ? connectors.every((c) => s.open.includes(c))
        : !connectors.some((c) => s.open.includes(c));
      // A change that gives more, whose answer was lost, and which the list that was asked for after it shows: it was made, and the owner is told.
      const made = gives && after && holds(after) && !holds(state);
      const unsure = () => {
        log(`senders: ${action} got no answer`);
        return text(UNSURE, true);
      };
      if (outcome === "refused" && !made) {
        const reason = word("REASON");
        if (reason === "no_switch") return refuse("no-switch");
        if (reason === "not_ready") return refuse("not-ready");
        if (reason === "unavailable" && gives) return unsure();
        return refuse(reason, reason === "conflict" || reason === "bad_request" ? REFUSALS.used : reason === "not_allowed" ? `${WHY[after?.reason] ?? REFUSALS.unavailable}. Tell your owner so` : REFUSALS.unavailable);
      }
      if (!["done", "owed", "refused"].includes(outcome) && !made) return unsure();
      if (!after) return refuse("no-switch");
      // The service answers a message it has had before with the list as it is: what it did not do is not said to be done.
      if (!holds(after)) return refuse("used");
      // The next time it is turned on, the owner is told what it means again.
      if (action === "on" || action === "off") writeObject(files.told, {});
      log(`senders: ${action} on the owner's message ${found.id.slice(0, 8)}${outcome === "owed" ? " (the service is told later)" : ""}`);
      const later = outcome === "owed" ? " The service that hosts you did not answer and is told later: until then your owner's tab still shows the old list." : "";
      try {
        await tell(notice({ action, people, connectors, link: messageLink(channel, found.id), state: after }));
      } catch {
        // The change stands: nothing is said to be as it was when it is not.
        return text(`done: ${action}. It holds now, but your owner could not be told: tell them yourself, in your direct message with them.${later}\n${listText(after)}`);
      }
      return text(`done: ${action}. Your owner was told.${later}\n${listText(after)}`);
    } catch (err) {
      log(`senders: ${err instanceof RelayError ? err.message.slice(0, 200) : "failed"}`);
      return refuse("unavailable");
    } finally {
      client.close();
    }
  };
}
