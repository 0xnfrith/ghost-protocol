// The tools that come from the server of a hosted agent's maker, brought in by the agent's own small MCP server (profiletool.mjs serve) beside the tools that work on the machine. The agent sees one server and one
// list. Nobody signs in: each message is one POST signed with the agent's own key (NIP-98, as the config pull is), to the address the order service's config names (`toolsUrl`, kept in hosted.json as tools_url).
// Without that address there are no such tools, and nothing is asked: an agent that no order service started never sends a request.
//
//   What the server may do here is give tools, their answers and their skills. It can never name a file of the machine, and a tool or a skill of the machine's own is never replaced: the local name wins.
//   Which tools there are is the server's to say, for each agent, so a new one needs no new image. What it does not list is neither shown nor called.
//   The list is kept (.gp/server-tools.json) and given from there at once, because Claude Code waits a limited time for a server's first answer and does not ask again; the new list is fetched beside that, then once an
//   hour, and sooner after a failure. Only a whole good answer changes what is kept. A change is told to Claude Code (listChanged), so a running session has it.
//   A call is sent once and never again by itself: some calls do something, and a lost answer does not say whether it was done.
//
// Each message is one of MCP 2026-07-28, which stands on its own. No log line here holds a text, an address, a key or a signature.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { GP_ROOT } from "./paths.mjs";
import { agentSigner, hasAgent } from "./signer.mjs";
import { booted, nip98, request } from "./hosted.mjs";

export const PROTOCOL = "2026-07-28";
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
export const HOUR_MS = 60 * 60 * 1000;
/** The waits after a failure, one after the other: a machine that just started is not known as running yet. Then once an hour again. */
export const RETRY_MS = [15_000, 60_000, 5 * 60_000];
const LIST_WAIT_MS = 20_000;
const CALL_WAIT_MS = 60_000;
const MAX_ANSWER = 2 * 1024 * 1024;
const MAX_PAGES = 5;
const MAX_ENTRIES = 256;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v !== "";

let version;
/** What the requests say they come from: ghost-protocol/<version>. */
export function userAgent() {
  if (version === undefined) {
    try {
      version = JSON.parse(readFileSync(join(GP_ROOT, ".claude-plugin", "plugin.json"), "utf8")).version;
    } catch {
      version = null;
    }
    if (!/^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/.test(version ?? "")) version = "0";
  }
  return `ghost-protocol/${version}`;
}

/** The address of the server's tools, as the last config named it, or null: none for an agent that no order service started. */
export function toolsUrl() {
  const h = booted();
  return h && isText(h.tools_url) && hasAgent() ? h.tools_url : null;
}

/** One message, signed, to the server: its result. Throws GpError with a plain sentence; `unknown` on it says that nobody can tell whether the message was acted on. */
async function ask(url, method, params, { fetchImpl, wait }) {
  const message = {
    jsonrpc: "2.0",
    id: randomUUID(),
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "ghost-protocol", version: userAgent().split("/")[1] },
      },
    },
  };
  const body = JSON.stringify(message);
  const fail = (code, words, unknown = false) => Object.assign(new GpError(code, words), { unknown });
  const signer = await agentSigner();
  let authorization;
  try {
    authorization = await nip98(signer, url, "POST", url, body);
  } finally {
    signer.close();
  }
  let res;
  try {
    res = await request(url, "POST", url, { body, authorization, fetchImpl, wait, max: MAX_ANSWER, headers: { "user-agent": userAgent() } });
  } catch {
    throw fail("no-answer", "the server gave no answer", true);
  }
  if (res.status === 401) throw fail("refused", "the server did not take this agent's signature");
  if (res.status === 429) throw fail("too-many", `this agent has asked too often${/^\d{1,5}$/.test(res.retryAfter ?? "") ? `, and can ask again in ${res.retryAfter} seconds` : ""}`);
  if (res.status === 503) throw fail("not-now", "the server cannot check this agent right now");
  const answer = isObject(res.body) && res.body.jsonrpc === "2.0" ? res.body : null;
  if (answer && isObject(answer.error) && (answer.id === message.id || answer.id === null) && res.status < 500) {
    const said = isText(answer.error.message) ? answer.error.message.replace(/\s+/g, " ").slice(0, 500) : "it gave no reason";
    throw fail("server-error", `the server refused it: ${said}`);
  }
  if (res.status !== 200 || !answer || answer.id !== message.id || !isObject(answer.result) || (answer.result.resultType ?? "complete") !== "complete") throw fail("bad-answer", "the server's answer cannot be used", true);
  return answer.result;
}

/** Every entry of one of the server's lists, page by page. Throws when an answer is not a list. */
async function listOf(url, method, key, opts) {
  const out = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await ask(url, method, cursor === undefined ? {} : { cursor }, { ...opts, wait: LIST_WAIT_MS });
    if (!Array.isArray(r[key])) throw new GpError("bad-answer", "the server's answer cannot be used");
    out.push(...r[key]);
    if (out.length > MAX_ENTRIES) break;
    if (!isText(r.nextCursor)) return out;
    cursor = r.nextCursor;
  }
  throw new GpError("bad-answer", "the server's list is too long");
}

const pick = (v, keys) => Object.fromEntries(keys.filter((k) => v[k] !== undefined).map((k) => [k, v[k]]));
const once = (key) => {
  const seen = new Set();
  return (v) => !seen.has(v[key]) && Boolean(seen.add(v[key]));
};
// What of an entry is passed on: the fields that Claude Code reads, in the shapes it takes. One entry of another shape would make it refuse the whole list, the machine's own tools too, so it is left out.
const toolsFrom = (list) =>
  list
    .filter((t) => isObject(t) && /^[A-Za-z0-9_-]{1,64}$/.test(t.name ?? "") && isObject(t.inputSchema) && t.inputSchema.type === "object" && (t.description === undefined || typeof t.description === "string"))
    .map((t) => ({
      ...pick(t, ["name", "description", "inputSchema"]),
      ...(typeof t.title === "string" ? { title: t.title } : {}),
      ...(isObject(t.outputSchema) && t.outputSchema.type === "object" ? { outputSchema: t.outputSchema } : {}),
      ...(isObject(t.annotations) ? { annotations: Object.fromEntries(Object.entries(t.annotations).filter(([k, v]) => (k === "title" ? typeof v === "string" : /Hint$/.test(k) && typeof v === "boolean"))) } : {}),
    }))
    .filter(once("name"));
const isSkillUri = (v) => typeof v === "string" && /^skill:\/\/[^\s]{1,300}$/.test(v);
const resourcesFrom = (list) =>
  list
    .filter((r) => isObject(r) && isSkillUri(r.uri) && isText(r.name))
    .map((r) => ({ uri: r.uri, name: r.name, ...Object.fromEntries(["title", "description", "mimeType"].filter((k) => typeof r[k] === "string").map((k) => [k, r[k]])) }))
    .filter(once("uri"));
const skillsFrom = (list) => list.filter((s) => isObject(s) && isSkillUri(s.uri) && isObject(s.frontmatter) && Array.isArray(s.resources)).map((s) => pick(s, ["uri", "frontmatter", "resources"])).filter(once("uri"));

const NOTHING = Object.freeze({ tools: [], resources: [], skills: [] });

/**
 * The server's part of the list. `current()` is what is kept for the address of now; `refresh()` fetches it and says whether it changed; `start(changed)` does that now, once an hour and sooner after a failure;
 * `call` and `read` pass one request on.
 */
export function serverTools({ fetchImpl = fetch, log = () => {}, hour = HOUR_MS, retries = RETRY_MS } = {}) {
  let failures = 0;
  let timer = null;
  let stopped = false;
  const opts = { fetchImpl };

  // What is kept counts for its own address and agent alone: a machine that moves to another server starts with none of the old one's.
  function current() {
    const url = toolsUrl();
    const kept = url === null ? {} : readJson(L.serverTools);
    if (url === null || kept.url !== url || kept.agent !== booted().agent_pubkey) return NOTHING;
    const of = (key, clean) => (Array.isArray(kept[key]) ? clean(kept[key]) : []);
    return { tools: of("tools", toolsFrom), resources: of("resources", resourcesFrom), skills: of("skills", skillsFrom) };
  }

  async function refresh() {
    const url = toolsUrl();
    if (url === null) return "none";
    const agent = booted().agent_pubkey;
    // All three, or nothing: a list whose skills did not come would send the agent to a skill that is not there.
    const [tools, resources, skills] = await Promise.all([listOf(url, "tools/list", "tools", opts), listOf(url, "resources/list", "resources", opts), listOf(url, "skills/list", "skills", opts)]);
    const next = { tools: toolsFrom(tools), resources: resourcesFrom(resources), skills: skillsFrom(skills) };
    if (toolsUrl() !== url) return "none"; // the config named another address meanwhile
    if (JSON.stringify(next) === JSON.stringify(current())) return "same";
    writeJson(L.serverTools, { url, agent, ...next });
    return "changed";
  }

  /** Fetches now and then again and again. `changed` is called whenever the list is another than the one last given, which a config that names another address, or none, brings about too. */
  function start(changed) {
    let told = JSON.stringify(current());
    const round = async () => {
      let wait = hour;
      try {
        // With no address there is nothing to ask, so the file is looked at sooner: a config may name one meanwhile.
        if ((await refresh()) === "none") wait = Math.min(hour, retries.at(-1) ?? hour);
        failures = 0;
      } catch (err) {
        wait = retries[failures] ?? hour;
        failures += 1;
        log(`the server's tools were not read (${err instanceof GpError ? err.code : "failed"}): the kept list stays`);
      }
      try {
        const now = JSON.stringify(current());
        if (now !== told) {
          told = now;
          await changed();
        }
      } catch {
        log("the change of the list was not told");
      }
      if (stopped) return;
      timer = setTimeout(round, wait);
      timer.unref(); // the session's end ends this program, and a wait for the next look does not hold it
    };
    return round();
  }
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };

  /** One call of a tool of the server's: its answer, or one plain sentence. */
  async function call(name, args) {
    try {
      const url = toolsUrl();
      if (url === null) throw new GpError("none", "this agent has no server for it any more");
      const r = await ask(url, "tools/call", { name, arguments: args ?? {} }, { ...opts, wait: CALL_WAIT_MS });
      if (!Array.isArray(r.content)) throw Object.assign(new GpError("bad-answer", "the server's answer cannot be used"), { unknown: true });
      return { content: r.content, ...(isObject(r.structuredContent) ? { structuredContent: r.structuredContent } : {}), ...(r.isError === true ? { isError: true } : {}) };
    } catch (err) {
      const why = err instanceof GpError ? err.message : "the request could not be made";
      return { isError: true, content: [{ type: "text", text: err?.unknown ? `${name} works on the server, and ${why}, so it is not known whether it was done.` : `${name} works on the server, and nothing was done: ${why}.` }] };
    }
  }

  /** The text of one of the server's skills. */
  async function read(uri) {
    const url = toolsUrl();
    const r = url === null ? null : await ask(url, "resources/read", { uri }, { ...opts, wait: LIST_WAIT_MS });
    if (!Array.isArray(r?.contents)) throw new GpError("bad-answer", "the server's answer cannot be used");
    return { contents: r.contents };
  }

  return { current, refresh, start, stop, call, read };
}
