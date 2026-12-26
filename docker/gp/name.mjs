// gp name: the agent's name in Buzz, kept as it was given and changed only on its owner's own word.
//
//   gp name show
//       Prints GP_NAME=<the name> and GP_SLUG=<its slug>, from .gp/config.json.
//   gp name set <name> --said <event id>
//       Changes the name, once the owner has said it: <event id> is the id of a Buzz message of the OWNER's that holds the name. The agent's own words are never enough, so
//       the message is read from the relay and checked here: it is signed (its id is the hash of what it says, its signature is the owner's), it is a chat message by the
//       owner's key, it is addressed to this agent (it is in the owner's direct message with the agent, or it mentions the agent, as `/allow` is read in the direct message only because
//       the same words in a room may be meant for another agent), it is not older than a day or dated ahead of the clock, its text holds the name as it is given, and it has not
//       changed the name before (.gp/name-said.json keeps the ids it has used). Only then does anything change, in this order, and a failure before the last step leaves the earlier ones as they were:
//         1. the order service keeps the name (POST /v1/machine/name, signed by the agent), when the agent was started by one, so that a restart or a new box starts under it;
//         2. .gp/config.json takes the name and its slug, and the message's id is kept as used;
//         3. the profile is published (gp profile publish).
//       Prints GP_NAME=<the name> and GP_NAME_STATE=published (Buzz shows it) or saved (kept, and shown at the next start: the profile could not be published now).
//       A refusal prints GP_NAME_REFUSED=<reason> and ends with GP_ERROR=name-refused, and nothing has changed:
//         bad-name     not a name (name.mjs `nameOf`, the rule the order service holds too)
//         not-said     the message is not there, is not signed, is not a chat message of the owner's, is not addressed to this agent, or its text does not hold the name
//         too-old      the message is more than a day old
//         used         the message has changed the name already
//         limit        the order service has kept ten names for this machine today
//         unavailable  the relay or the order service did not answer, or the order service refused for another reason
//
// The tool for changing an agent that Buzz has (`agent_update`) stays off for a hosted agent (adapters/buzz/src/owner-guard.mjs): this is the one way, and it is the owner's.
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { adapter } from "./paths.mjs";
import { slugOf } from "./setup.mjs";
import { signed } from "./stop.mjs";

export const NAME_MAX = 64;
export const SAID_LIFE_S = 24 * 60 * 60;
export const AHEAD_S = 300;
export const USED_KEPT = 200;
const KIND_MESSAGE = 9;
const ID = /^[0-9a-f]{64}$/;
const USAGE = "usage: gp name show | gp name set <name> --said <event id of the owner's message that holds it>";
// The C0 and C1 controls and the two line separators (U+2028, U+2029), made from their code points so that no tool turns them into line breaks in this file: a name is one line of text.
const FORBIDDEN = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f" + String.fromCharCode(0x2028, 0x2029) + "]");

/** The name this value is, trimmed, or null: a well-formed string of 1 to NAME_MAX characters (code points) with no control character or line separator. The order service holds the same rule. */
export function nameOf(value) {
  if (typeof value !== "string" || !value.isWellFormed()) return null;
  const name = value.trim();
  const length = [...name].length;
  return length >= 1 && length <= NAME_MAX && !FORBIDDEN.test(name) ? name : null;
}

const refuse = (out, reason, message) => {
  out.header();
  out.kv("NAME_REFUSED", reason);
  throw new GpError("name-refused", message);
};

function parse(argv) {
  const [sub, ...rest] = argv;
  if (sub === "show" && rest.length === 0) return { sub };
  if (sub !== "set") throw new GpError("usage", USAGE, 2);
  const i = rest.indexOf("--said");
  const said = rest[i + 1];
  const others = rest.filter((_, k) => k !== i && k !== i + 1);
  if (i < 0 || others.length !== 1 || typeof said !== "string" || !ID.test(said)) throw new GpError("usage", USAGE, 2);
  return { sub, name: others[0], said };
}

/**
 * The owner's message `id`, as the relay has it: null unless it is signed, is a chat message, and is the owner's. `Client` is the adapter's relay client.
 */
async function messageOf({ id, owner, url, signer, authTag, Client }) {
  const client = await new Client({ url, signer, authTag, timeoutMs: 30_000 }).open();
  try {
    // With its kind: a relay can search for seconds for an id asked for alone.
    const found = await client.query([{ ids: [id], kinds: [KIND_MESSAGE], limit: 1 }]);
    const m = found.find((e) => e?.id === id);
    const channel = Array.isArray(m?.tags) && m.tags.some((t) => Array.isArray(t) && t[0] === "h" && typeof t[1] === "string" && t[1] !== "");
    return m && signed(m) && m.kind === KIND_MESSAGE && m.pubkey === owner && channel && typeof m.content === "string" && Number.isInteger(m.created_at) ? m : null;
  } finally {
    client.close();
  }
}

const values = (m, tag) => m.tags.filter((t) => Array.isArray(t) && t[0] === tag && typeof t[1] === "string").map((t) => t[1]);

/**
 * Whether the owner's message is meant for this agent: it mentions the agent (a `p` tag of its key), or it is in the owner's direct message with the agent (the channel buzz-mcp's `dm` tool names). The
 * owner's words in a room that is about something else, or to another agent, do not count: a name found in one of them is not a request to this agent.
 */
async function addressed(m, { agent, owner, relay, authTag }, openDm) {
  if (values(m, "p").includes(agent)) return true;
  return values(m, "h").includes(await openDm({ owner, relay, authTag }));
}

/** Step 1: the order service keeps the name. Returns nothing when it did, and the refusal's reason when it did not. */
async function keep({ name, fetchImpl }) {
  const { booted, nip98, request } = await import("./hosted.mjs");
  const { agentSigner } = await import("./signer.mjs");
  const h = booted();
  if (!h) return null; // an agent no order service started: its volume's config is the one place its name is
  const body = JSON.stringify({ name });
  let res;
  try {
    res = await request(h.order_url, "POST", "/v1/machine/name", { body, authorization: await nip98(await agentSigner(), h.order_url, "POST", "/v1/machine/name", body), fetchImpl });
  } catch (err) {
    if (err instanceof GpError) return "unavailable";
    throw err;
  }
  if (res.status === 200 && res.body?.ok === true && res.body.name === name) return null;
  return res.status === 429 ? "limit" : res.status === 400 ? "bad-name" : "unavailable";
}

export async function name(argv, out, deps = {}) {
  const asked = parse(argv);
  const cfg = readJson(L.config);
  if (asked.sub === "show") {
    out.header();
    out.kv("NAME", cfg.name ?? "none");
    out.kv("SLUG", cfg.slug ?? "none");
    return 0;
  }
  const given = nameOf(asked.name);
  if (given === null) refuse(out, "bad-name", `a name is 1 to ${NAME_MAX} characters on one line, with no control character`);
  const { settings } = await import("./signin.mjs");
  const s = await (deps.settings ?? settings)();
  const Client = deps.Client ?? (await import(adapter("src/client.mjs"))).RelayClient;
  const now = (deps.now ?? Date.now)();
  const used = readJson(L.nameSaid, { ids: [] }).ids;
  if (Array.isArray(used) && used.includes(asked.said)) refuse(out, "used", "that message has changed the name already");
  let m;
  try {
    m = await messageOf({ id: asked.said, owner: s.owner, url: s.relay, signer: s.signer, authTag: s.authTag, Client });
  } catch {
    refuse(out, "unavailable", "the relay did not answer");
  }
  // The name is in the owner's own signed message to this agent, so a text the agent read somewhere (a page, a file, a message of someone else's) can not ask for a rename. What the owner meant by the words
  // around the name is the agent's reading of them, as it is for everything else the owner tells it; what is bounded here is what a wrong reading can do: the one name, once, at most ten a day.
  if (m === null || !m.content.includes(given) || m.created_at > Math.floor(now / 1000) + AHEAD_S) refuse(out, "not-said", "the owner's message with that name is not there");
  let to;
  try {
    to = await addressed(m, s, deps.openDm ?? (await import("./signin.mjs")).openDm);
  } catch {
    refuse(out, "unavailable", "Buzz did not answer");
  }
  if (!to) refuse(out, "not-said", "the owner's message is not to this agent: say it in your direct message with it, or mention it");
  if (Math.floor(now / 1000) - m.created_at > SAID_LIFE_S) refuse(out, "too-old", "the owner's message is more than a day old");
  if (given !== cfg.name) {
    const why = await keep({ name: given, fetchImpl: deps.fetchImpl ?? fetch });
    if (why !== null) refuse(out, why, why === "limit" ? "the name has been changed ten times today" : why === "bad-name" ? "the order service does not take that name" : "the order service did not keep the name");
    writeJson(L.config, { ...cfg, name: given, slug: slugOf(given) });
  }
  writeJson(L.nameSaid, { ids: [...(Array.isArray(used) ? used : []), asked.said].slice(-USED_KEPT) });
  let state = "published";
  try {
    await (deps.publish ?? (await import("./profile.mjs")).publishOnce)({ now });
  } catch (err) {
    // The name is kept: whatever stopped the profile, the next start publishes it (gp profile publish --retry).
    out.log(`gp name: the profile was not published now: ${err?.message ?? err}`);
    state = "saved";
  }
  out.header();
  out.kv("NAME", given);
  out.kv("NAME_STATE", state);
  return 0;
}
