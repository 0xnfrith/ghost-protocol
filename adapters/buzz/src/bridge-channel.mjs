#!/usr/bin/env node
// The Buzz channel in its Desktop bridge form (README.md, "Desktop bridge"): for an agent whose key Buzz Desktop holds.
// It holds no key and opens no connection to the relay. Buzz Desktop decides what wakes the agent (a message that
// mentions it, or a direct message to it), and the GHOST Protocol plugin hands each one to the hub (src/bridge.mjs),
// with its thread's messages; this server pushes it into the session as the channel always does: the same
// <channel ...> tag, the same attributes, the same <thread_context> block, and the same sender allowlist.
//
// Every event is checked here again as if it came from the relay: a well-formed, correctly signed kind 9 in exactly
// one channel that mentions the watched identity (or a DM from a trusted person), never the agent's own, from a sender
// the allowlist admits. So the plugin can hand over nothing the channel would not deliver itself.
//
// What the channel does with its key is not here: presence, the working dots, the status line and the task tools all
// sign their own events, and Desktop signs nothing for them. The agent's Buzz tools (src/bridge-mcp.mjs) still work.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { SenderAllowlist } from "./allowlist.mjs";
import { BridgeClient, DEFAULT_SOCKET } from "./bridge.mjs";
import { ConfigError, parsePublicKey, setting } from "./config.mjs";
import { createLog } from "./log.mjs";
import { INSTRUCTIONS, isoTime, threadBlock } from "./notify.mjs";
import { parentOf, rejectReason, threadContext, threadOf } from "./relay.mjs";
import { join } from "node:path";
import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const VERSION = "0.1.0";
/** How many delivered ids are remembered, so one handed over twice reaches the session once. */
const SEEN_MAX = 2000;
/** Waits between tries to reach the hub, growing to the last. */
const RETRY_MS = [500, 1000, 2000, 5000, 10_000];

const keys = (env, name) => {
  const raw = setting(env, name);
  return raw ? [...new Set(raw.split(/[\s,]+/).filter(Boolean).map((k) => parsePublicKey(k, name)))] : [];
};

/** The bridge channel's settings: the channel's own, less the ones that need a key or the relay. */
export function bridgeConfig(env) {
  const watch = setting(env, "BUZZ_WATCH_PUBKEY");
  if (!watch) throw new ConfigError("BUZZ_WATCH_PUBKEY is required in the Desktop bridge: the agent's public key");
  const watchPubkey = parsePublicKey(watch, "BUZZ_WATCH_PUBKEY");
  const list = setting(env, "BUZZ_CHANNELS") ?? "*";
  const entries = [...new Set(list.split(/[\s,]+/).filter(Boolean))];
  const allRooms = entries.includes("*");
  if (allRooms && entries.length > 1) throw new ConfigError("BUZZ_CHANNELS: use * on its own, or list channel ids");
  const dmMode = (setting(env, "BUZZ_DM_MESSAGES") ?? "mentions").toLowerCase();
  if (dmMode !== "all" && dmMode !== "mentions") throw new ConfigError("BUZZ_DM_MESSAGES must be all or mentions");
  const listedRaw = setting(env, "BUZZ_ALLOWED_PUBKEYS");
  const stateDir = setting(env, "BUZZ_STATE_DIR") ?? join(setting(env, "XDG_STATE_HOME") ?? join(homedir(), ".local", "state"), "ghost-protocol", "buzz");
  return {
    watchPubkey,
    allRooms,
    channels: allRooms ? [] : entries,
    dmAll: dmMode === "all",
    trusted: keys(env, "BUZZ_TRUSTED_PUBKEYS"),
    listed: listedRaw === undefined ? undefined : { keys: keys(env, "BUZZ_ALLOWED_PUBKEYS"), skipped: 0 },
    allowlistFile: setting(env, "BUZZ_ALLOWLIST_FILE"),
    socketPath: setting(env, "GP_BRIDGE_SOCKET") ?? DEFAULT_SOCKET,
    logFile: setting(env, "BUZZ_LOG_FILE") ?? join(stateDir, "channel.log"),
  };
}

const HEX64 = /^[0-9a-f]{64}$/;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The channel notification for one delivery, or `{ reason }` when it must not reach the session. `seen` holds the
 * ids already delivered; `allows` is the sender allowlist.
 */
export function notificationFor(delivery, { config, allows, seen, now = Math.floor(Date.now() / 1000) }) {
  const event = delivery.event;
  if (!isObject(event)) return { reason: "malformed" };
  if (typeof event.id === "string" && seen.has(event.id)) return { reason: "already delivered" };
  // The channel is the event's own `h` tag: with BUZZ_CHANNELS=* any one channel Desktop delivers from, otherwise one
  // on the list. rejectReason checks the rest: shape, signature, the agent's own, the mention and the allowlist.
  const hs = Array.isArray(event.tags) ? [...new Set(event.tags.filter((t) => Array.isArray(t) && t[0] === "h" && typeof t[1] === "string").map((t) => t[1]))] : [];
  const channels = config.allRooms ? hs.slice(0, 1) : config.channels;
  const dm = delivery.dm === true;
  // In a one-to-one DM with a trusted person, every message from them is delivered, mentioned or not (BUZZ_DM_MESSAGES=all).
  const partners = new Map(dm && config.dmAll && hs.length === 1 && config.trusted.includes(event.pubkey) ? [[hs[0], event.pubkey]] : []);
  const reason = rejectReason(event, { channels, watchPubkey: config.watchPubkey, ownPubkey: config.watchPubkey, partners, allows, now });
  if (reason) return { reason };
  const channel = hs[0];
  const thread = threadOf(event);
  const parent = parentOf(event);
  let context;
  if (thread) {
    const events = Array.isArray(delivery.context) ? delivery.context.filter(isObject) : null;
    context = events
      ? { thread, ...threadContext(events, { thread, channel, delivered: event, agents: [config.watchPubkey], watchPubkey: config.watchPubkey, allows, now }) }
      : { thread, unavailable: true };
  }
  return {
    notification: {
      method: "notifications/claude/channel",
      params: {
        content: event.content + threadBlock(context),
        meta: {
          channel_id: channel,
          event_id: event.id,
          author: event.pubkey,
          sent_at: isoTime(event.created_at),
          ...(dm ? { dm: "true" } : {}),
          ...(thread && HEX64.test(thread) ? { thread_id: thread } : {}),
          ...(parent && HEX64.test(parent) ? { parent_id: parent } : {}),
        },
      },
    },
  };
}

async function main() {
  let log = createLog();
  let config;
  try {
    config = bridgeConfig(process.env);
  } catch (err) {
    log(`buzz-channel (bridge): ${err instanceof ConfigError ? err.message : "bad settings"}`);
    process.exit(2);
  }
  log = createLog({ file: config.logFile });
  const say = (m) => log(`buzz-channel: ${m}`);
  const allowlist = new SenderAllowlist({ listed: config.listed, file: config.allowlistFile, trusted: config.trusted, log: say });
  const allows = (pubkey) => allowlist.allows(pubkey);
  const seen = new Set();
  const remember = (id) => {
    seen.add(id);
    if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value);
  };

  const mcp = new Server(
    { name: "buzz-channel", version: VERSION },
    { capabilities: { experimental: { "claude/channel": {} }, tools: {} }, instructions: INSTRUCTIONS },
  );
  // The task tools sign their own reactions, so they are not offered here (README.md, "Desktop bridge").
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  mcp.setRequestHandler(CallToolRequestSchema, async (request) => ({
    content: [{ type: "text", text: `no tool named ${String(request.params.name).slice(0, 40)}: the channel's own tools are off in the Desktop bridge` }],
    isError: true,
  }));

  let stopping = false;
  let client = null;
  let tries = 0;
  const attach = async () => {
    if (stopping) return;
    const next = new BridgeClient({
      socketPath: config.socketPath,
      log: say,
      onGone: () => {
        if (client === next) {
          client = null;
          say("lost Buzz Desktop (the bridge closed); waiting for it");
          setTimeout(attach, RETRY_MS[0]);
        }
      },
    });
    try {
      await next.open();
    } catch {
      const wait = RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)];
      if (tries === 1) say("Buzz Desktop is not connected yet (no bridge); waiting for it");
      setTimeout(attach, wait);
      return;
    }
    tries = 0;
    client = next;
    say("connected to Buzz Desktop through the bridge");
    next.subscribe(async (delivery) => {
      const out = notificationFor(delivery, { config, allows, seen });
      if (out.reason) {
        say(`not delivered (${out.reason})${typeof delivery.event?.id === "string" && HEX64.test(delivery.event.id) ? `: ${delivery.event.id}` : ""}`);
        return;
      }
      remember(delivery.event.id);
      try {
        await mcp.notification(out.notification);
        say(`delivered ${delivery.event.id} from ${delivery.event.pubkey.slice(0, 12)}`);
      } catch {
        say("the session can no longer be written to; stopping");
        shutdown(1);
      }
    });
  };

  const shutdown = (code) => {
    if (stopping) return;
    stopping = true;
    client?.close();
    say(`stopped (pid ${process.pid})`);
    process.exit(code);
  };
  // Deliver nothing until the session has finished its handshake: a notification sent earlier is dropped.
  mcp.oninitialized = () => {
    say("session ready; reaching Buzz Desktop through the bridge");
    attach();
  };
  mcp.onclose = () => shutdown(0);
  process.stdin.on("end", () => shutdown(0));
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => shutdown(0));
  await mcp.connect(new StdioServerTransport());
  say(`started in the Desktop bridge (pid ${process.pid}); Buzz Desktop holds the key, and wakes ${config.watchPubkey.slice(0, 12)} for mentions and direct messages`);
}

const started = (() => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (started) await main();
