#!/usr/bin/env node
// Buzz channel for Claude Code: an MCP server that declares the
// `claude/channel` capability and pushes each Buzz message that mentions the
// watched identity in one of the agent's rooms (a list, or every room it is
// in), and each message in a one-to-one DM with it, into the running session.
// A message in a thread carries the thread's messages since the agent's own
// last one there, as context.
//
// Start it through launch.mjs, which runs BUZZ_KEY_COMMAND and hands the key
// to this process in BUZZ_PRIVATE_KEY (or, in a key service, `launch.mjs
// serve channel`, which sets it from inside this same process). The key is
// removed from this process's environment at once, used only to answer the relay's AUTH challenge, and
// never logged or written to disk. When BUZZ_AUTH_TAG holds the owner's NIP-OA
// attestation, the AUTH answer carries it, so a key that is on the relay only
// through its owner can log in.
//
// With BUZZ_CHANNEL_LOCK=on, only one channel listens per cursor: a second
// one waits briefly for the first to stop, then refuses (src/lock.mjs).
//
// In the instance's own session it also publishes the agent's presence (on by
// default: BUZZ_PRESENCE) and its activity (on by default: BUZZ_ACTIVITY): the
// working dots in the thread or the conversation it works for, and the turn's telemetry to its
// owner (src/status.mjs, src/activity.mjs; README.md, "Presence and activity").
// And it posts the answer mark: for each message that was delivered, when its turn
// is over, one small event that names the answer or says why there is none
// (src/marks.mjs, docs/answer-mark.md).
// With BUZZ_STATUS=on (off by default) it publishes the agent's status
// line too (README.md, "Status line"), and serves two tools: `status`, with which the agent names its task or what it
// waits on, and `agent_status`, which reads the lines of the agents in
// BUZZ_STATUS_AGENTS (the latter also when only BUZZ_STATUS_AGENTS is set).
// The line is built from fixed words, event ids and the agent's own `status`
// words only: no message text reaches it.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { SenderAllowlist } from "./allowlist.mjs";
import { RelayClient, RelayError } from "./client.mjs";
import { ConfigError, loadConfig, parsePublicKey, relayHttpUrl, setting } from "./config.mjs";
import { inOrder, signerFromEnv } from "./signer.mjs";
import { Activity, activitySettings, typingTemplate } from "./activity.mjs";
import { acquireLock } from "./lock.mjs";
import { AnswerMarks, marksFileFor } from "./marks.mjs";
import { createLog } from "./log.mjs";
import { channelInfo, directPartners, KIND_GROUP_METADATA } from "./rooms.mjs";
import { ACTIONS, ADDING_ON, applyChange, KIND_MESSAGE, keyArg, listText as sendersListText, notice, readDoc, REFUSALS, saidRefusal, writeDoc } from "./senders.mjs";
import { RelayListener } from "./relay.mjs";
import { join } from "node:path";
import { parseAdvice, parseTurnEnd, watchTurnEnds } from "./session.mjs";
import { State, stateFileFor } from "./state.mjs";
import {
  instanceStateDir,
  KIND_PRESENCE,
  ownClaude,
  Presence,
  presenceSnapshot,
  readStatuses,
  statusSettings,
  StatusPublisher,
  StatusTextRefused,
  watchInstance,
} from "./status.mjs";
import { instructionsFor, skillHandlers } from "./channel-skills.mjs";
import { AGENT_STATUS_TOOL, LIST_REMINDERS_TOOL, REMOVE_REMINDER_TOOL, SENDERS_TOOL, SET_REMINDER_TOOL, STATUS_TOOL } from "./channel-tools.mjs";
import { ReminderStore } from "./reminder-store.mjs";
import { changeNotification, INSTRUCTIONS, messageNotification } from "./notify.mjs";
import { messageLink } from "./message-link.mjs";

const VERSION = "0.3.0";

// stderr only until the settings say where the log file is.
let log = createLog();

function fail(message, code = 2) {
  log(message);
  process.exit(code);
}

let signer;
let config;
let statusConf;
try {
  signer = await signerFromEnv(process.env, { missing: "no private key: start this server through launch.mjs with BUZZ_KEY_COMMAND set" });
  config = loadConfig(process.env, signer);
  statusConf = statusSettings(process.env, parsePublicKey);
} catch (err) {
  fail(err instanceof ConfigError ? err.message : "could not read the configuration");
}

log = createLog({ file: config.logFile });
// Settings of the task tools, which this channel no longer has: their names are known still, so that settings that hold one never stop it.
const oldNames = Object.keys(process.env).filter((k) => k.startsWith("BUZZ_TASK_") && setting(process.env, k) !== undefined).sort();
if (oldNames.length) log(`${oldNames.join(", ")}: ignored (the task tools and task roots are gone; mark a thread with the Buzz react tool)`);

// Presence, the activity and the status line: only for the instance's own
// session. In the session's own process tree the channel tells that itself
// (the first claude above it is the one start wrote to pane-pid) and reads the
// turn marker. In a key service it runs as the key's user, who can do neither:
// the pipe, the session's side, does both and says so in a notification line
// (src/session.mjs), which is advice and nothing else. The status line takes
// its turns from that advice, and nothing else of the session: what the
// advice does not carry, a permission denial the unattended-deny hook leaves
// in the instance's state folder, never reaches it, so a line of "waiting for
// a person to allow a step" is not published there; every other line is.
const keyService = globalThis[Symbol.for("ghost-protocol.buzz.key-service")] === true;
const signalsConf = activitySettings(process.env);
for (const problem of [...statusConf.problems, ...signalsConf.problems]) log(problem);
const instanceDir = instanceStateDir(process.env);
const wanted = [statusConf.on && "the status line", signalsConf.presence && "presence", signalsConf.activity && "the activity"].filter(Boolean);
let status = null;
let presence = null;
let activity = null;
// What the pipe last said of its session; own is false until it says so.
let advice = { own: false, turn: null };
// Presence, the status line, the dots and the telemetry go out in the order they were made, however long a signature takes: an
// "offline" never before an "online", an end of a turn never before its start. The login does not wait here (relay.mjs signs it).
const publishInOrder = inOrder(signer, (event) => listener.publishEvent(event));
const sendPresence = (value) => publishInOrder({ kind: KIND_PRESENCE, created_at: Math.floor(Date.now() / 1000), tags: [], content: value });
/** The activity, with its owner: the one the relay knows the agent by, the attestation's. Without one there is no telemetry, only the dots. */
function makeActivity(own) {
  const owner = config.authTag?.[1] ?? null;
  if (!owner) log("activity: the login carries no owner attestation, so there is no telemetry to the owner (the working dots still go out)");
  log("activity on");
  return new Activity({ send: publishInOrder, signer, agent: config.ownPubkey, owner, own, log, ...signalsConf.timings });
}
if (wanted.length && keyService) {
  const own = () => advice.own === true;
  if (statusConf.on) {
    // The status line owns the presence beat, as it does in the session's own process tree; its turns arrive as the pipe's advice changes (below).
    status = new StatusPublisher({
      send: publishInOrder,
      presence: signalsConf.presence ? sendPresence : null,
      own,
      log,
      settleMs: statusConf.timings.settleMs,
      gapMs: statusConf.timings.gapMs,
      presenceMs: statusConf.timings.presenceMs,
    });
    log("status line on, with its turns from the session's pipe, when the pipe says it is the instance's own claude");
  } else if (signalsConf.presence) {
    presence = new Presence({ send: sendPresence, own, log, presenceMs: statusConf.timings.presenceMs });
  }
  if (signalsConf.presence) log("presence on, when the session's pipe says it is the instance's own claude");
  if (signalsConf.activity) activity = makeActivity(own);
} else if (wanted.length && !instanceDir) {
  log(`${wanted.join(", ")}: off, because this session is not an instance that install/service/start runs (no GP_INSTANCE_NAME)`);
} else if (wanted.length) {
  const own = () => ownClaude(instanceDir);
  if (statusConf.on) {
    status = new StatusPublisher({
      send: publishInOrder,
      presence: signalsConf.presence ? sendPresence : null,
      own,
      log,
      settleMs: statusConf.timings.settleMs,
      gapMs: statusConf.timings.gapMs,
      presenceMs: statusConf.timings.presenceMs,
    });
    log("status line on");
  } else if (signalsConf.presence) {
    presence = new Presence({ send: sendPresence, own, log, presenceMs: statusConf.timings.presenceMs });
  }
  if (signalsConf.presence) log("presence on");
  if (signalsConf.activity) activity = makeActivity(own);
  if (status || activity) {
    watchInstance({
      stateDir: instanceDir,
      onTurn: (kind) => {
        status?.turn(kind);
        activity?.turnMarker(kind);
      },
      onDenied: () => status?.denied(),
      everyMs: statusConf.timings.pollMs,
    });
  }
}
// The answer marks: for the instance's own session, as above. In a key service the pipe says when a turn ended.
let marks = null;
if (keyService || instanceDir) {
  marks = new AnswerMarks({
    file: marksFileFor(config.stateDir, config.relayUrl, config.watchPubkey),
    agent: config.ownPubkey,
    own: keyService ? () => advice.own === true : () => ownClaude(instanceDir),
    query: (filters) => listener.query(filters),
    publish: async (template) => listener.publishWithReason(await signer.sign(template)),
    log,
  });
  if (!keyService) watchTurnEnds({ onReport: (report) => marks.report(report) });
}
// On a hosted agent with an allowlist file. With the owner's key unknown it is still listed, and refuses, saying why.
const sendersOn = config.allowlistFile !== undefined && config.hosted;
const listedTools = [...(sendersOn ? [SENDERS_TOOL] : []), SET_REMINDER_TOOL, LIST_REMINDERS_TOOL, REMOVE_REMINDER_TOOL, ...(status ? [STATUS_TOOL] : []), ...(statusConf.on || statusConf.agents.length ? [AGENT_STATUS_TOOL] : [])];

const stateFile = stateFileFor(config.stateDir, config.relayUrl, config.watchPubkey);
const lockMode = (setting(process.env, "BUZZ_CHANNEL_LOCK") ?? "off").toLowerCase();
if (lockMode !== "on" && lockMode !== "off") fail("BUZZ_CHANNEL_LOCK must be on or off");
if (lockMode === "on") {
  let held;
  try {
    held = await acquireLock(`${stateFile}.lock`, {
      log,
      onLost: () => {
        log("another channel took over this cursor's lock; stopping");
        shutdown(1);
      },
    });
  } catch {
    fail("could not create the channel lock in the state directory (BUZZ_STATE_DIR)");
  }
  if (!held) fail("another channel is listening with this cursor (BUZZ_CHANNEL_LOCK is on); stopping, so two never share it", 1);
}

const now = () => Math.floor(Date.now() / 1000);
let state;
try {
  state = new State(stateFile, {
    now,
  }).load();
} catch {
  fail("could not read or write the state directory (BUZZ_STATE_DIR)");
}

const allowlist = new SenderAllowlist({
  listed: config.allowedPubkeys,
  file: config.allowlistFile,
  trusted: config.trusted,
  // A hosted agent whose owner is not known fails closed: null, and only the order service's entries count.
  owner: config.hosted ? (config.hostedOwner ?? null) : undefined,
  self: config.ownPubkey,
  // The owner's one-to-one DM with the agent, as the relay's own room metadata says (src/rooms.mjs), never as the file says; undefined until
  // the rooms are read. `listener` is made below and asked only at a decision.
  ownerDms: () => {
    try {
      return listener.roomsRead
        ? new Set([...directPartners([...listener.info.keys()], listener.info, config.ownPubkey)].filter(([, who]) => who === config.hostedOwner).map(([c]) => c))
        : undefined;
    } catch {
      return undefined; // the listener is not made yet (the allowlist's first read)
    }
  },
  log,
});

// Each listed tool's skill (skills/<tool>.md), served as a resource and a prompt (src/channel-skills.mjs).
const skills = skillHandlers(listedTools.map((t) => t.name));
if (skills.missing.length) log(`skills: no skill file could be read for ${skills.missing.join(", ")}; those are not served`);
const mcp = new Server(
  { name: "buzz-channel", version: VERSION },
  {
    capabilities: { experimental: { "claude/channel": {} }, tools: {}, resources: {}, prompts: {} },
    instructions: `${INSTRUCTIONS} ${instructionsFor(listedTools.map((t) => t.name).filter((n) => !skills.missing.includes(n)))}`.trim(),
  },
);

// The pipe's advice (src/session.mjs), when this channel runs in a key service. Anything but exactly that
// notification is dropped, as it is without one; and the advice only says whether this connection may show the
// agent online and working, when its turns begin and end, and which of the messages delivered here an ended turn
// took: it opens no tool and relaxes no check.
if (keyService) {
  mcp.fallbackNotificationHandler = async (notification) => {
    const ended = parseTurnEnd(notification);
    if (ended) marks?.report(ended);
    const next = parseAdvice(notification);
    if (!next) return;
    const before = advice;
    advice = next;
    if (next.own && !before.own) {
      presence?.beat();
      status?.beating.beat();
    }
    if (next.own && next.turn && next.turn !== before.turn) {
      activity?.turnMarker(next.turn);
      status?.turn(next.turn);
    }
  };
}

const toolText = (text, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

const toolAnswer = ({ text, refused = false }) => toolText(text, refused);

/** The `status` tool: the agent's own words for its task and its wait. */
function statusTool(args) {
  const a = args && typeof args === "object" ? args : {};
  const task = typeof a.task === "string" ? a.task : undefined;
  const waitsOn = typeof a.waits_on === "string" ? a.waits_on : undefined;
  if (task === undefined && waitsOn === undefined) {
    return { content: [{ type: "text", text: "give task, waits_on, or both (\"\" clears one)" }], isError: true };
  }
  let line;
  try {
    line = status.named({ task, waitsOn });
  } catch (err) {
    if (!(err instanceof StatusTextRefused)) throw err;
    log("status: refused the agent's words (they looked like a key, a token or a path)");
    return { content: [{ type: "text", text: err.message }], isError: true };
  }
  log("status: the agent named its task or wait");
  return { content: [{ type: "text", text: `${line}\n(the line goes out within a few seconds; every member of the relay can read it)` }] };
}

/** The `agent_status` tool: the agents' lines and presence, on a connection of its own. */
async function agentStatusTool(args) {
  const a = args && typeof args === "object" ? args : {};
  let agents;
  try {
    agents = Array.isArray(a.agents) && a.agents.length
      ? [...new Set(a.agents.slice(0, 50).map((k) => parsePublicKey(String(k), "agents")))]
      : [...new Set([...statusConf.agents, config.ownPubkey])];
  } catch (err) {
    return { content: [{ type: "text", text: err instanceof ConfigError ? err.message : "agents: not a list of public keys" }], isError: true };
  }
  const client = new RelayClient({ url: config.relayUrl, signer, authTag: config.authTag });
  try {
    await client.open();
    const relayKey = await listener.ensureRelayKey(true);
    const rows = await readStatuses({
      query: (filters) => client.query(filters),
      presence: (who) =>
        presenceSnapshot({ httpUrl: relayHttpUrl(config.relayUrl), signer, authTag: config.authTag, relayKey, agents: who }),
      agents,
      now: Math.floor(Date.now() / 1000),
    });
    return { content: [{ type: "text", text: rows.map((r) => JSON.stringify(r)).join("\n") }] };
  } catch (err) {
    const why = err instanceof RelayError ? err.message : "the status read failed";
    log(`agent_status: ${why.slice(0, 200)}`);
    return { content: [{ type: "text", text: why }], isError: true };
  } finally {
    client.close();
  }
}

/** The one-to-one DM of the owner with this agent, by the relay's own word on its members; null when there is none or it cannot be read. */
async function ownerDm(client, channel) {
  const relayKey = await listener.ensureRelayKey(true);
  if (!relayKey) return null;
  const meta = await client.query([{ kinds: [KIND_GROUP_METADATA], "#d": [channel], limit: 5 }]);
  return directPartners([channel], channelInfo(meta, relayKey), config.ownPubkey).get(channel) === config.hostedOwner ? channel : null;
}

/** Where the owner is told: the owner's DM with the agent that the listener knows, else the thread of the message they asked in. */
function noticePlace(event) {
  for (const [channel, who] of listener.partners ?? new Map()) if (who === config.hostedOwner) return { channel, tags: [] };
  const channel = event.tags.find((t) => t[0] === "h")[1];
  const root = event.tags.find((t) => t[0] === "e" && (t[3] === "root" || t[3] === "reply"))?.[1] ?? event.id;
  return { channel, tags: [["e", root, "", "reply"]] };
}

/** The `senders` tool: reads the owner's message from the relay, checks it, changes the file, then tells the owner (or undoes it). */
async function sendersTool(args) {
  const a = args && typeof args === "object" ? args : {};
  const refuse = (why) => {
    log(`senders: refused (${why})`);
    return toolText(`refused, nothing changed: ${REFUSALS[why]}`, true);
  };
  if (config.hostedOwner === undefined) return refuse("no-owner");
  const action = ACTIONS.includes(a.action) ? a.action : undefined;
  if (!action) return refuse("usage");
  if (action === "add" && !ADDING_ON) return refuse("adding-off");
  let doc;
  try {
    doc = readDoc(config.allowlistFile);
  } catch {
    return refuse("unwritable");
  }
  if (action === "list") return toolText(sendersListText(doc, { hosted: true }));
  let pubkey;
  if (action !== "clear") {
    const k = keyArg(a.pubkey, { owner: config.hostedOwner, self: config.ownPubkey });
    if (k.refusal) return refuse(k.refusal);
    pubkey = k.key;
  }
  if (typeof a.said !== "string" || !/^[0-9a-f]{64}$/.test(a.said)) return refuse("usage");
  const client = new RelayClient({ url: config.relayUrl, signer, authTag: config.authTag });
  try {
    await client.open();
    // Only from the agent's own relay: a message given in the call is never believed, it is read here by its id.
    // With its kind: a relay can search for seconds for an id asked for alone.
    const found = (await client.query([{ ids: [a.said], kinds: [KIND_MESSAGE], limit: 1 }])).find((e) => e?.id === a.said);
    const channel = Array.isArray(found?.tags) ? found.tags.find((t) => Array.isArray(t) && t[0] === "h" && typeof t[1] === "string")?.[1] : undefined;
    const mentioned = Array.isArray(found?.tags) && found.tags.some((t) => Array.isArray(t) && t[0] === "p" && t[1] === config.ownPubkey);
    const addressed = Boolean(found) && (mentioned || (channel !== undefined && (await ownerDm(client, channel)) !== null));
    const why = saidRefusal(found, { owner: config.hostedOwner, now: now(), addressed });
    if (why) return refuse(why);
    // Read again just before the write, so that a pull of the order service's senders in between is not undone.
    doc = readDoc(config.allowlistFile);
    const change = applyChange(doc, { action, pubkey, event: found });
    if (change.refusal) return refuse(change.refusal);
    if (!change.changed) return toolText(action === "add" ? "already listed: nothing to change" : "nobody to remove: nothing changed");
    try {
      writeDoc(config.allowlistFile, change.doc);
    } catch {
      return refuse("unwritable");
    }
    const place = noticePlace(found);
    try {
      await client.publish({
        kind: 9,
        created_at: now(),
        content: notice({ action, pubkey, link: messageLink(channel, found.id) }),
        tags: [["h", place.channel], ...place.tags, ["p", config.hostedOwner]],
      });
    } catch {
      // The owner is told of every change, or there is none: the change is undone (its use stays recorded, so it is never replayed).
      try {
        const back = readDoc(config.allowlistFile);
        writeDoc(config.allowlistFile, { ...back, entries: doc.entries });
      } catch {
        log("senders: the owner could not be told, and the change could not be undone");
        if (action === "add") {
          // Never a sender the owner was not told of: shut them out here, whatever the file says.
          allowlist.veto(pubkey);
          return toolText(
            "your owner could not be told of the add, and it could not be undone: the file still lists them, but you will not take their messages until you restart. Tell your owner at once",
            true,
          );
        }
        return toolText(`your owner could not be told of the ${action}, and it could not be undone: the ${action} stands. Tell your owner at once`, true);
      }
      return refuse("not-told");
    }
    log(`senders: ${action}${pubkey ? ` ${pubkey.slice(0, 8)}` : ""} on the owner's message ${found.id.slice(0, 8)}; the owner was told`);
    return toolText(`done: ${action}${pubkey ? ` ${pubkey}` : ""}. Your owner was told.\n${sendersListText(change.doc, { hosted: true })}`);
  } catch (err) {
    log(`senders: ${err instanceof RelayError ? err.message.slice(0, 200) : "failed"}`);
    return refuse("unavailable");
  } finally {
    client.close();
  }
}

// The agent's reminders, on the relay (src/reminder-store.mjs). Each call has a connection of its own, as the other tools' do.
const reminders = new ReminderStore({
  connect: () => new RelayClient({ url: config.relayUrl, signer, authTag: config.authTag }).open(),
  relayKey: () => listener.ensureRelayKey(true),
  ownerDm: async (client, channel) => (await ownerDm(client, channel)) !== null,
  agent: config.ownPubkey,
  owner: config.hostedOwner,
  hosted: config.hosted,
  now,
  log,
});
// A reminder names the agent by its display name, so one set under an older name would wake nobody: looked at after each login and now and then.
const REMINDERS_SYNC_MS = 10 * 60 * 1000;
let remindersSynced = 0;
function syncReminders() {
  if (stopping || !config.hosted || Date.now() - remindersSynced < REMINDERS_SYNC_MS / 2) return;
  remindersSynced = Date.now();
  reminders.sync().catch((err) => log(`reminders: not looked at (${err instanceof RelayError ? err.message.slice(0, 200) : "failed"})`));
}
if (config.hosted) setInterval(syncReminders, REMINDERS_SYNC_MS).unref();

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listedTools }));
mcp.setRequestHandler(ListResourcesRequestSchema, async () => skills.listResources());
mcp.setRequestHandler(ReadResourceRequestSchema, async (request) => skills.readResource(request.params.uri));
mcp.setRequestHandler(ListPromptsRequestSchema, async () => skills.listPrompts());
mcp.setRequestHandler(GetPromptRequestSchema, async (request) => skills.getPrompt(request.params.name));
mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  if (name === "senders" && sendersOn) return sendersTool(args);
  if (name === "set_reminder") return toolAnswer(await reminders.set(args));
  if (name === "list_reminders") return toolAnswer(await reminders.list());
  if (name === "remove_reminder") return toolAnswer(await reminders.remove(args));
  if (name === "status" && status) return statusTool(args);
  if (name === "agent_status" && listedTools.includes(AGENT_STATUS_TOOL)) return agentStatusTool(args);
  return toolText(`no tool named ${String(name).slice(0, 40)}`, true);
});

/**
 * Where a delivered message's files are fetched to (BUZZ_MEDIA_DIR): that
 * folder; none for "off"; and when unset, the channel's state folder, except
 * in a key service, whose folders the session's user cannot read: there the
 * agent fetches a file itself, with the Buzz MCP server's media_get.
 */
function mediaSetting() {
  const dir = config.mediaDir;
  if (dir?.toLowerCase() === "off" || (dir === undefined && keyService)) return null;
  return { dir: dir ?? join(config.stateDir, "media"), maxBytes: config.mediaMaxBytes };
}

/**
 * The working dots while a message's files are on their way: over a slow line that takes a while, and the agent must not
 * look idle meanwhile. They are pulses of their own, beside the activity's: the message is not delivered yet, so no turn
 * may count it as its own, and the dots of a turn that runs elsewhere stay where they are. Returns what ends them. A
 * message that is delivered goes on with the activity's dots; one that is not, after all, has none from then on.
 */
function fetchingDots({ channel, event, root }) {
  if (!activity?.typing) return () => {};
  const pulse = () => {
    if (activity.ready()) activity.publish(typingTemplate({ channel, root, parent: root ? event : null, at: Math.floor(Date.now() / 1000) }));
  };
  const timer = setInterval(pulse, activity.typingMs);
  pulse();
  return () => clearInterval(timer);
}

/** How long a stop waits for the last events to be signed and sent. */
const GOODBYE_MS = 1000;
let stopping = false;

const listener = new RelayListener({
  ...config,
  signer,
  state,
  log,
  allows: (pubkey) => allowlist.allows(pubkey),
  allowsSettled: () => allowlist.settled(),
  media: mediaSetting(),
  onFetching: fetchingDots,
  // Every attribute is either from the allowlist or checked by rejectReason
  // (hex ids and keys, a sane timestamp), or a name cut to one safe line
  // (src/extras.mjs, attributeLabel); a value that fails a check is left out.
  format: (event, info) =>
    info.change ? changeNotification(event, info) : messageNotification(event, { ...info, watchPubkey: config.watchPubkey }),
  // The status line learns only the delivered message's root id, and whether
  // its room is a public channel (only there may the line show that id).
  deliver: async (notification, room) => {
    // Going: not delivered, so the cursor stays and the next start delivers it.
    if (stopping) throw new Error("the channel is stopping");
    const meta = notification.params.meta;
    status?.delivered(meta.thread_id ?? meta.event_id, { public: room?.public === true });
    // Only ids go to the dots and the telemetry: where the message is, never what it says.
    // A message outside a thread has no root there: Buzz shows its bubble and its Stop button in the conversation only for a turn without one.
    activity?.delivered({ channel: meta.channel_id, event: meta.event_id, root: meta.thread_id });
    // A changed canvas or note asks for no answer.
    if (!meta.change) marks?.delivered({ id: meta.event_id, channel: meta.channel_id, root: meta.thread_id, author: meta.author, chat: meta.dm === "true" || meta.solo === "true" });
    return mcp.notification(notification);
  },
  onLive: () => {
    if (stopping) return;
    status?.connected();
    presence?.connected();
    activity?.connected();
    marks?.connected();
    syncReminders();
  },
  onLost: () => {
    status?.disconnected();
    presence?.disconnected();
    activity?.disconnected();
  },
  onDeliveryError: () => {
    // The session can no longer be written to. The cursor did not move, so
    // the next start delivers this message again.
    shutdown(1);
  },
});

async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  status?.stop();
  presence?.stop();
  activity?.stop();
  marks?.stop(); // what is not posted yet is in its file, for the next start
  // Those said goodbye ("offline", the end of the turn): the connection stays until they are signed and sent, for a moment at most.
  await Promise.race([publishInOrder.settled(), new Promise((done) => setTimeout(done, GOODBYE_MS))]);
  listener.stop();
  try {
    state.flush();
  } catch {
    log("could not save the refused ids (BUZZ_STATE_DIR)");
  }
  log(`stopped (pid ${process.pid})`);
  process.exit(code);
}

// Deliver nothing until the session has finished its handshake: a
// notification sent earlier is dropped without an error, and the cursor
// would have moved past it.
mcp.oninitialized = () => {
  log("session ready; connecting to the relay");
  listener.start();
};
mcp.onclose = () => shutdown(0);
process.stdin.on("end", () => shutdown(0));
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => shutdown(0));

await mcp.connect(new StdioServerTransport());
log(
  `started (pid ${process.pid}); watching ${config.allRooms ? "every channel the agent is in" : `${config.channels.length} channel(s)`} for mentions of ${config.watchPubkey.slice(0, 12)}${config.authTag ? `; logs in with the owner attestation (NIP-OA) of ${config.authTag[1].slice(0, 12)}` : ""}`,
);
