// The owner's guard on the Buzz tools of a hosted agent. The agent runs with no one to confirm a step, so the tools that delete, archive, leave or remove something in Buzz, and `repo` (which hands out a
// short-lived push credential for a channel's repository: a force-push with it could rewrite that repository), are refused unless the owner allowed them. The owner sends the agent `/allow <tool> ...`
// (or `/allow all`, or `/allow none` to take it back), in their direct message with the agent: one in a room, where the same words may be meant for another agent, is not read. `gp guard watch` (docker/gp/guard.mjs) keeps the owner's newest signed `/allow` message in a file, and the hook (hooks/hosted-guard.mjs) checks its
// signature, its kind and its author on every call, so a file the agent edits, or a message signed by anyone else, allows nothing. A tool on no list is refused like a destructive one until it is classified.
//
// What this is not: the agent's claude runs as the same user as the guard, and its key is in the volume, so a model set on it could write to the relay without these tools. The guard stops mistakes and
// instructions planted in what the agent reads; it is not a wall against the agent itself.
import { readFileSync } from "node:fs";
import { verifyEvent } from "nostr-tools/pure";

const KIND_MESSAGE = 9;

/** Refused unless the owner allowed the tool. adapters/buzz/hooks/destructive-deny.py's list, and `repo`. */
export const DESTRUCTIVE = [
  "delete", "mem_rm", "notes_rm", "channel_delete", "channel_archive", "channel_leave", "channel_move", "member_remove", "solo_worker_archive", "solo_worker_stop", "repo",
];

/** Tools that delete nothing and that a hosted agent uses: reads, its own words, additions that keep what was there. */
export const SAFE = [
  "agent_read", "agent_types", "buzz_help", "canvas_get", "canvas_history", "channel_get", "channel_list", "media_get", "mem_get", "member_list", "notes_get", "read", "search", "tabs", "team_read", "users", "workspace_list",
  "dm", "edit", "pin", "react", "reply_in_subthread", "self_handoff", "send",
  "canvas_restore", "canvas_set", "channel_create", "channel_join", "channel_unarchive", "channel_update", "mem_set", "member_add", "notes_set",
];

/** Tools a hosted agent has no use for, or that act on its owner's own devices: off, and the owner cannot turn them on. */
export const OFF = [
  "agent_create", "agent_update", "team_update", "solo_worker_connections", "solo_worker_create", "solo_worker_list", "solo_worker_read", "solo_worker_readiness", "solo_worker_send",
];

/**
 * The buzz channel's own tools (src/channel.mjs), which the hook sees as `buzz-channel__<tool>`: none deletes anything. `senders` changes who the agent listens to only on the owner's own signed message, which
 * it checks itself (src/senders.mjs); the reminder tools make and take off the agent's own reminders alone (src/reminders.mjs); and the rest read or set the agent's own status line. A channel tool on no list is off.
 */
export const CHANNEL_SAFE = ["status", "agent_status", "senders", "set_reminder", "list_reminders", "remove_reminder"];

/** `destructive` (the owner's word is needed), `safe`, or `off`: a tool that is on no list is off. `channel` is true for the buzz channel's own tools. */
export const classify = (tool, channel = false) =>
  channel ? (CHANNEL_SAFE.includes(tool) ? "safe" : "off") : DESTRUCTIVE.includes(tool) ? "destructive" : SAFE.includes(tool) ? "safe" : "off";

// The words of a tool's name that say it deletes or takes away.
const TAKES_AWAY = new Set(["delete", "remove", "rm", "erase", "destroy", "purge", "wipe", "revoke", "archive", "cancel", "drop", "clear", "leave", "kick", "ban", "unpublish"]);
const namesTakingAway = (tool) => /^[a-z0-9]+(_[a-z0-9]+)+$/.test(tool) && tool.split("_").some((w) => TAKES_AWAY.has(w));

/**
 * A tool of the agent's own server (`buzz-megatech__<tool>`): `destructive` for a name of DESTRUCTIVE, or one with a word that deletes or takes away in it, however it is written; else `safe`. The server that
 * hosts the agent adds tools there without a new version of this file, so a new one is not off, and one that deletes needs the owner's `/allow` from its first day. Its name is what counts, not the server's `destructiveHint`: that is set on a tool that only sends something for good, too.
 */
export function serverToolKind(tool) {
  const words = tool.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z])([A-Z][a-z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/);
  return DESTRUCTIVE.includes(tool.toLowerCase()) || words.some((w) => TAKES_AWAY.has(w)) ? "destructive" : "safe";
}

/** Whether the owner's allowed tools cover this one: it is named, or every tool that Buzz has of the kind is (`/allow all`). */
export const allows = (allowed, tool) => allowed.has(tool.toLowerCase()) || DESTRUCTIVE.every((t) => allowed.has(t));

/**
 * What an `/allow` message gives, or null when it is not one. `/allow` alone shows the list, `/allow none` empties it, `/allow all` is every destructive tool, and `/allow` and tool names
 * only is those tools. Anything else changes nothing and says which words it did not understand: the guard takes a word as a tool or not at all, never as part of a sentence, so
 * `/allow nothing at all` and `/allow delete but never channel_delete` are refused and not read as `all` and as two tools. A word may end with a full stop, `!` or a backtick.
 */
export function parseAllow(content) {
  if (typeof content !== "string") return null;
  const m = /^\s*\/allow\b(.*)$/is.exec(content.replace(/nostr:npub1[0-9a-z]+|@\S+/g, " ").trim());
  if (!m) return null;
  const words = (m[1] ?? "").toLowerCase().split(/[\s,;]+/).map((w) => w.replace(/^`+|[`.!]+$/g, "")).filter(Boolean);
  if (words.length === 0) return { show: true };
  if (words.length === 1 && words[0] === "none") return { tools: [], unknown: [] };
  if (words.length === 1 && words[0] === "all") return { tools: [...DESTRUCTIVE], unknown: [] };
  const unknown = [...new Set(words.filter((w) => !DESTRUCTIVE.includes(w) && !namesTakingAway(w)))];
  return unknown.length ? { tools: [], unknown } : { tools: [...new Set(words)], unknown: [] };
}

/** The owner's newest `/allow` that `file` keeps, as the signed event, or null. Anything wrong (no file, bad JSON, a bad signature, another author, another kind, not an `/allow` that names tools) is null. */
export function keptEvent(file, owner) {
  try {
    if (!owner || !file) return null;
    const event = JSON.parse(readFileSync(file, "utf8"))?.event;
    if (event === null || typeof event !== "object" || event.pubkey !== owner || event.kind !== KIND_MESSAGE || verifyEvent(event) !== true) return null;
    const parsed = parseAllow(event.content);
    return parsed && "tools" in parsed ? event : null;
  } catch {
    return null;
  }
}

/** The tools the owner's newest `/allow` (kept in `file`) allows: none when the file keeps nothing that checks. */
export function allowedTools(file, owner) {
  const event = keptEvent(file, owner);
  return event ? new Set(parseAllow(event.content).tools) : new Set();
}

// `gp guard watch` takes the owner's `/allow` at its next look, some seconds after the agent has read it.
const JUST_ALLOWED = "If your owner sent you `/allow` for it a moment ago, wait ten seconds and try once more. Otherwise don't retry, and don't look for another way to do it.";

/** Said when the agent reaches for Claude Code's own timer. */
export const SESSION_TIMER =
  "Refused: a timer of this session ends when the machine sleeps, which it does between messages, so it would not come. Nothing was set. For your owner, use the `set_reminder` tool of the Buzz channel (its skill is skill://buzz-channel/set_reminder): the relay keeps that one, and it wakes you. If it can't be used here, tell your owner that nothing is set.";

/** Said to the agent when a call is refused. Never an argument of the call. */
export const refusal = (tool, channel = false) =>
  classify(tool, channel) === "destructive"
    ? `Refused: \`${tool}\` can delete, archive, remove or rewrite something in Buzz, and your owner has not allowed it. Nothing was changed. ${JUST_ALLOWED} ` +
      `Tell your owner in the thread what you wanted to do and why. If they agree, they can allow it by sending you \`/allow ${tool}\` in their direct message with you.`
    : `Refused: \`${tool}\` is not one this machine uses, or is new and has not been checked for what it deletes, so it is off. Nothing was changed. Don't retry. Tell your owner in the thread what you wanted to do.`;

/** The same for a tool of the agent's own server. `tool` is the name as the log may hold it. */
export const serverRefusal = (tool) =>
  tool === "other"
    ? "Refused: this tool can delete or take something away, and your owner has not allowed it. Nothing was changed. Don't retry and don't look for another way to do it. Tell your owner in the thread what you wanted to do and why."
    : `Refused: \`${tool}\` can delete or take something away, and your owner has not allowed it. Nothing was changed. ${JUST_ALLOWED} ` +
      `Tell your owner in the thread what you wanted to do and why. If they agree, they can allow it by sending you \`/allow ${tool}\` in their direct message with you.`;

/** What the machine answers an `/allow` with: the list as it now stands. */
export function answer(tools, unknown = []) {
  const list = [...tools];
  const head =
    DESTRUCTIVE.every((t) => list.includes(t))
      ? "You've allowed me to use every tool that deletes, archives, leaves or removes something in Buzz, and every tool of the server that hosts me that does."
      : list.length
        ? `You've allowed me to use: ${list.map((t) => `\`${t}\``).join(", ")}. Every other delete, archive, leave or remove is still refused.`
        : "I can't delete, archive, leave or remove anything in Buzz: every tool that does is refused.";
  const bad = unknown.length ? ` I didn't change anything: I take \`/allow\` with tool names, or \`all\` alone, or \`none\` alone, and I didn't recognise ${unknown.map((t) => `\`${t}\``).join(", ")}.` : "";
  const how = ` To change it, send \`/allow <tool> ...\` (the tools are ${DESTRUCTIVE.map((t) => `\`${t}\``).join(", ")}), \`/allow all\`, or \`/allow none\`.`;
  return head + bad + how;
}
