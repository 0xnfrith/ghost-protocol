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
// It also serves the task tools (src/task.mjs): `task` and `task_list` set a
// task root's state and list the roots, `task_open` posts a new task root and
// its first reply, and `task_update` changes a root's title or staffing. They
// sign with the key this process holds, so in a key service they run on the
// key's side; `task_open`, `task_update` and `task` keep the task index
// (src/task-index.mjs), one file in this channel's state folder, which this
// process alone writes and checks. With
// BUZZ_TASK_ROOTS=on its instructions make every top-level DM from a trusted
// person a task root (the "DM task roots" rules below); the reply guard
// (hooks/reply-guard) checks them when a turn ends.
//
// In the instance's own session it also publishes the agent's presence (on by
// default: BUZZ_PRESENCE) and its activity (on by default: BUZZ_ACTIVITY): the
// working dots in the thread it works for, and the turn's telemetry to its
// owner (src/status.mjs, src/activity.mjs; README.md, "Presence and activity").
// With BUZZ_STATUS=on (off by default) it publishes the agent's status
// line too (README.md, "Status line"), and serves two more tools: `status`, with which the agent names its task or what it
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
import { finalizeEvent } from "nostr-tools/pure";
import { ConfigError, loadConfig, parsePublicKey, parseSecretKey, relayHttpUrl, setting } from "./config.mjs";
import { Activity, activitySettings } from "./activity.mjs";
import { acquireLock } from "./lock.mjs";
import { createLog } from "./log.mjs";
import { channelInfo, directPartners, KIND_GROUP_METADATA } from "./rooms.mjs";
import { ACTIONS, applyChange, keyArg, listText as sendersListText, notice, readDoc, REFUSALS, saidRefusal, writeDoc } from "./senders.mjs";
import { RelayListener } from "./relay.mjs";
import { join } from "node:path";
import { parseAdvice } from "./session.mjs";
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
import { AGENT_STATUS_TOOL, SENDERS_TOOL, STATUS_TOOL, TOOLS } from "./channel-tools.mjs";
import { changeNotification, INSTRUCTIONS, messageNotification } from "./notify.mjs";
import { channelSetting, indexFileFor, labelSetting, messageLink, TaskIndex } from "./task-index.mjs";
import {
  formsLine,
  listTasks,
  listText,
  openTask,
  recordState,
  setTask,
  TaskError,
  taskFormsOrError,
  taskRootsOn,
  updateTask,
} from "./task.mjs";

const VERSION = "0.3.0";
const SLACK_SECONDS = 120;

/**
 * The DM task roots rules, added to the instructions when BUZZ_TASK_ROOTS is
 * on. `who` names the operator: by key when the channel knows it.
 */
const taskRootsRules = (who) => [
  `DM task roots are on. In a direct message (dm="true") from your operator${who}, every top-level message (no thread_id) is a task root, and its thread is the task.`,
  '(1) The moment one arrives, set its state to open with this server\'s `task` tool: channel=<channel_id>, id=<event_id>, state="open".',
  "A root that only names a topic (one word, such as a project's name) opens it: set it open and send nothing; the question follows in its thread. A short request (a status, a count, a command) is a task like any other: answer it in its thread.",
  "(2) Do all the work and every reply about it in its thread, flat to the root: send with reply=<the root's event_id>. Never answer at the top level.",
  '(3) When nothing is left, set it to state="done", and make the last line of your final answer in the thread a one-line closing report: finished, answered, or moved (with the new root\'s link).',
  "A quick ask (a status, a count) is answered, then set done at once. A done root is never reopened: new work in it gets a new root.",
  "(4) When a new topic comes up inside a thread, give it a root of its own without asking: post a short top-level message (five lines at most), set it open, answer there with a link back to where it was asked, and leave one line in the old thread that points to the new root.",
  "(5) Your own top-level messages in that DM are task roots too (a result you start there), as are the alerts this instance sends: set each open when you post it, and done when nothing is left.",
  "(6) Asked what is open, answer in that thread with one list from this server's `task_list` tool, one line per open root with its link; then set that ask done.",
  "In a DM with anyone else, answer in the message's thread as always, with no task states.",
  "The reply guard checks (1) and (2) when your turn ends: a top-level DM from your operator needs a state and an answer in its thread.",
].join(" ");

const TASK_TOOLS = TOOLS.map((t) => t.name);

// stderr only until the settings say where the log file is.
let log = createLog();

function fail(message, code = 2) {
  log(message);
  process.exit(code);
}

const rawKey = process.env.BUZZ_PRIVATE_KEY;
delete process.env.BUZZ_PRIVATE_KEY;

let secret;
let config;
let statusConf;
let taskRoots;
let forms;
let formsError;
let taskChannel;
let assigneeLabel;
let openError;
try {
  if (!rawKey) throw new ConfigError("no private key: start this server through launch.mjs with BUZZ_KEY_COMMAND set");
  secret = parseSecretKey(rawKey);
  config = loadConfig(process.env, secret);
  taskRoots = taskRootsOn(process.env);
  statusConf = statusSettings(process.env, parsePublicKey);
  // A bad emoji setting never stops the channel (its only way in): the task
  // tools answer with the problem instead, and the log says it at start.
  ({ forms, error: formsError } = taskFormsOrError(process.env));
  // Nor does a bad task channel or label: task_open and task_update say why.
  try {
    taskChannel = channelSetting(setting(process.env, "BUZZ_TASK_CHANNEL"));
    assigneeLabel = labelSetting(setting(process.env, "BUZZ_TASK_ASSIGNEE_LABEL"));
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    openError = err.message;
  }
} catch (err) {
  fail(err instanceof ConfigError ? err.message : "could not read the configuration");
}

log = createLog({ file: config.logFile });
// The operator, as the reply guard reads it (buzz_operator_pubkeys, else the
// trusted people): only to check that they are trusted, for the warning below.
const operators = [];
for (const k of (setting(process.env, "BUZZ_OPERATOR_PUBKEYS") ?? "").split(/[\s,]+/).filter(Boolean)) {
  try {
    operators.push(parsePublicKey(k, "BUZZ_OPERATOR_PUBKEYS"));
  } catch {
    // the reply guard skips it as well
  }
}
log(
  `task roots ${taskRoots ? "on" : "off"}; ${formsError ? `the task tools are off: ${formsError}` : `task reactions: ${formsLine(forms)}`}`,
);
log(openError ? `task_open and task_update are off: ${openError}` : `task channel: ${taskChannel ?? "none (task_open needs a channel named)"}`);
// The operator's keys, as the reply guard reads them: buzz_operator_pubkeys,
// else the trusted people. Public keys: they go into the instructions.
const operatorKeys = operators.length ? operators : config.trusted;
if (taskRoots) {
  const untrusted = operators.filter((k) => !config.trusted.includes(k));
  if (!config.dmAll || config.trusted.length === 0 || untrusted.length > 0) {
    log(
      "BUZZ_TASK_ROOTS=on, but a top-level DM without a mention reaches the session only with BUZZ_DM_MESSAGES=all and the operator in BUZZ_TRUSTED_PUBKEYS" +
        (untrusted.length ? ` (not trusted: ${untrusted.map((k) => k.slice(0, 12)).join(", ")})` : ""),
    );
  }
}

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
const sign = (template) => finalizeEvent(template, secret);
const sendPresence = (value) => listener.publishEvent(sign({ kind: KIND_PRESENCE, created_at: Math.floor(Date.now() / 1000), tags: [], content: value }));
/** The activity, with its owner: the one the relay knows the agent by, the attestation's. Without one there is no telemetry, only the dots. */
function makeActivity(own) {
  const owner = config.authTag?.[1] ?? null;
  if (!owner) log("activity: the login carries no owner attestation, so there is no telemetry to the owner (the working dots still go out)");
  log("activity on");
  return new Activity({ send: (template) => listener.publishEvent(sign(template)), secret, agent: config.ownPubkey, owner, own, log, ...signalsConf.timings });
}
if (wanted.length && keyService) {
  const own = () => advice.own === true;
  if (statusConf.on) {
    // The status line owns the presence beat, as it does in the session's own process tree; its turns arrive as the pipe's advice changes (below).
    status = new StatusPublisher({
      send: (template) => listener.publishEvent(sign(template)),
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
      send: (template) => listener.publishEvent(sign(template)),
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
// On a hosted agent with an allowlist file. With the owner's key unknown it is still listed, and refuses, saying why.
const sendersOn = config.allowlistFile !== undefined && config.hosted;
const statusTools = [...(sendersOn ? [SENDERS_TOOL] : []), ...(status ? [STATUS_TOOL] : []), ...(statusConf.on || statusConf.agents.length ? [AGENT_STATUS_TOOL] : [])];

const stateFile = stateFileFor(config.stateDir, config.relayUrl, config.watchPubkey);
const taskIndex = new TaskIndex(indexFileFor(config.stateDir, config.relayUrl, config.ownPubkey));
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
    slack: SLACK_SECONDS,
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
const listedTools = [...TOOLS, ...statusTools];
const skills = skillHandlers(listedTools.map((t) => t.name));
if (skills.missing.length) log(`skills: no skill file could be read for ${skills.missing.join(", ")}; those are not served`);
const baseInstructions = taskRoots
  ? `${INSTRUCTIONS} ${taskRootsRules(operatorKeys.length ? ` (author ${operatorKeys.join(" or ")})` : "")}`
  : INSTRUCTIONS;
const mcp = new Server(
  { name: "buzz-channel", version: VERSION },
  {
    capabilities: { experimental: { "claude/channel": {} }, tools: {}, resources: {}, prompts: {} },
    instructions: `${baseInstructions} ${instructionsFor(listedTools.map((t) => t.name).filter((n) => !skills.missing.includes(n)))}`,
  },
);

// The pipe's advice (src/session.mjs), when this channel runs in a key service. Anything but exactly that
// notification is dropped, as it is without one; and the advice only says whether this connection may show the
// agent online and working, and when its turns begin and end: it opens no tool and relaxes no check.
if (keyService) {
  mcp.fallbackNotificationHandler = async (notification) => {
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

/** The task index's entries, and a note when some were left out or it cannot be read (a list then reads the relay alone). */
function indexEntries() {
  try {
    const { tasks, dropped } = taskIndex.read();
    if (dropped) log(`task index: ${dropped} entry(ies) failed a check and were left out`);
    return { tasks, note: dropped ? `(${dropped} entry(ies) of the task index failed a check and were left out)` : null };
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    log(`task index: ${err.message}`);
    return { tasks: [], note: `(${err.message}: listed from the relay alone)` };
  }
}

const toolText = (text, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
const rootLink = (channel, id) => messageLink(channel, id);

/** One task tool call, on a connection of its own; a refusal or a relay failure is a tool error. */
async function taskTool(name, args) {
  const a = args && typeof args === "object" ? args : {};
  if (formsError) return toolText(`the task tools are off: ${formsError}`, true);
  if ((name === "task_open" || name === "task_update") && openError) return toolText(`${name} is off: ${openError}`, true);
  const client = new RelayClient({ url: config.relayUrl, secret, authTag: config.authTag });
  try {
    await client.open();
    if (name === "task") {
      const r = await setTask(client, { channel: a.channel, id: a.id, state: a.state, reopen: a.reopen === true, self: config.ownPubkey, forms });
      log(`task ${r.line} in ${a.channel}${r.note ? ` (${r.note})` : ""}`);
      status?.taskSet(a.id, a.state);
      // The state is set: the index only follows it (closed_at), and a failure there is a note.
      let note = r.note;
      try {
        const e = await recordState(taskIndex, { channel: a.channel, id: a.id, state: a.state });
        if (e) log(`task index: ${e.root.slice(0, 8)} ${e.closed_at ? "closed" : "reopened"}`);
      } catch (err) {
        const why = err instanceof TaskError ? err.message : "the task index could not be written";
        log(`task index: ${why}`);
        note = note ? `${note}; ${why}` : why;
      }
      return toolText(note ? `${r.line}\n(${note})` : r.line);
    }
    if (name === "task_open") {
      const r = await openTask(client, { index: taskIndex, args: a, self: config.ownPubkey, forms, label: assigneeLabel, defaultChannel: taskChannel });
      if (r.duplicate) {
        const d = r.duplicate;
        log(`task_open: refused, the ref already has an open root, ${d.root.slice(0, 8)}`);
        return toolText(
          `refused: ref ${d.ref} already has an open root (${r.state}), so nothing was posted. Work in it:\nchannel=${d.channel} root=${d.root}\nlink: ${rootLink(d.channel, d.root)}`,
          true,
        );
      }
      const e = r.entry;
      log(`task_open: ${e.root.slice(0, 8)} in ${e.channel}${r.problems.length ? ` (${r.problems.length} step(s) failed)` : ""}`);
      if (r.line) status?.taskSet(e.root, "open");
      const lines = [r.line ?? `${e.root.slice(0, 8)}: posted`, `channel=${e.channel} root=${e.root} reply=${e.reply ?? "(none)"}`, `link: ${rootLink(e.channel, e.root)}`];
      // The root is on the relay: never an error, so an agent that retries on error posts no second root.
      if (r.problems.length) {
        return toolText(
          [`posted, but ${r.problems.length} step(s) not done: finish them as each line says, and never call task_open again for this task`, ...lines, ...r.problems.map((p) => `not done: ${p}`)].join("\n"),
        );
      }
      return toolText(lines.join("\n"));
    }
    if (name === "task_update") {
      const r = await updateTask(client, { index: taskIndex, args: a, self: config.ownPubkey, label: assigneeLabel });
      log(`task_update: ${r.entry.root.slice(0, 8)}${r.edited ? " edited" : ", the root's text unchanged"}`);
      return toolText(
        `${r.entry.root.slice(0, 8)}: ${r.edited ? "root edited" : "root text unchanged"}, task index updated\nchannel=${r.entry.channel} root=${r.entry.root}`,
      );
    }
    const max = Number.isSafeInteger(a.max) && a.max >= 1 && a.max <= 200 ? a.max : 20;
    const { tasks, note } = indexEntries();
    // The channels it listens in and those of the index's roots (the task channel among them), or the one named.
    const channels = a.channel !== undefined ? [a.channel] : [...new Set([...listener.channels, ...tasks.map((t) => t.channel)])];
    const r = await listTasks(client, {
      channels,
      self: config.ownPubkey,
      forms,
      trusted: config.trusted,
      index: tasks,
      filters: { state: a.state, ref: a.ref, assignee: a.assignee, origin: a.origin },
    });
    const text = listText(r, { max, forms });
    return toolText(note ? `${text}\n${note}` : text);
  } catch (err) {
    const why = err instanceof TaskError || err instanceof RelayError ? err.message : "the task tool failed";
    log(`${name}: ${why.slice(0, 200)}`);
    if (name === "task_open" && err instanceof TaskError && err.posted && /^[0-9a-f]{64}$/.test(err.posted)) {
      // Posted, but not recorded: still not an error, or a retry would post it again.
      return toolText(
        `posted, but not recorded: ${why}. It will not be found by its ref; never call task_open again for this task. Work in it:\nchannel=${err.channel} root=${err.posted}\nlink: ${rootLink(err.channel, err.posted)}`,
      );
    }
    return toolText(why, true);
  } finally {
    client.close();
  }
}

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
  const client = new RelayClient({ url: config.relayUrl, secret, authTag: config.authTag });
  try {
    await client.open();
    const relayKey = await listener.ensureRelayKey(true);
    const rows = await readStatuses({
      query: (filters) => client.query(filters),
      presence: (who) =>
        presenceSnapshot({ httpUrl: relayHttpUrl(config.relayUrl), secret, authTag: config.authTag, relayKey, agents: who, sign: finalizeEvent }),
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
  const client = new RelayClient({ url: config.relayUrl, secret, authTag: config.authTag });
  try {
    await client.open();
    // Only from the agent's own relay: a message given in the call is never believed, it is read here by its id.
    const found = (await client.query([{ ids: [a.said], limit: 1 }])).find((e) => e?.id === a.said);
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

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listedTools }));
mcp.setRequestHandler(ListResourcesRequestSchema, async () => skills.listResources());
mcp.setRequestHandler(ReadResourceRequestSchema, async (request) => skills.readResource(request.params.uri));
mcp.setRequestHandler(ListPromptsRequestSchema, async () => skills.listPrompts());
mcp.setRequestHandler(GetPromptRequestSchema, async (request) => skills.getPrompt(request.params.name));
mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  if (name === "senders" && sendersOn) return sendersTool(args);
  if (name === "status" && status) return statusTool(args);
  if (name === "agent_status" && statusTools.includes(AGENT_STATUS_TOOL)) return agentStatusTool(args);
  if (!TASK_TOOLS.includes(name)) return { content: [{ type: "text", text: `no tool named ${String(name).slice(0, 40)}` }], isError: true };
  return taskTool(name, args);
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

const listener = new RelayListener({
  ...config,
  secret,
  state,
  log,
  allows: (pubkey) => allowlist.allows(pubkey),
  allowsSettled: () => allowlist.settled(),
  media: mediaSetting(),
  // Every attribute is either from the allowlist or checked by rejectReason
  // (hex ids and keys, a sane timestamp), or a name cut to one safe line
  // (src/extras.mjs, attributeLabel); a value that fails a check is left out.
  format: (event, info) =>
    info.change ? changeNotification(event, info) : messageNotification(event, { ...info, watchPubkey: config.watchPubkey }),
  // The status line learns only the delivered message's root id, and whether
  // its room is a public channel (only there may the line show that id).
  deliver: (notification, room) => {
    const meta = notification.params.meta;
    status?.delivered(meta.thread_id ?? meta.event_id, { public: room?.public === true });
    // Only ids go to the dots and the telemetry: where the message is, never what it says.
    activity?.delivered({ channel: meta.channel_id, event: meta.event_id, root: meta.thread_id ?? meta.event_id });
    return mcp.notification(notification);
  },
  onLive: () => {
    status?.connected();
    presence?.connected();
    activity?.connected();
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

let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  status?.stop();
  presence?.stop();
  activity?.stop();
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
