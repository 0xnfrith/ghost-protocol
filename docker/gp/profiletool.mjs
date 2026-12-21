// gp profile mcp: the agent's own profile tool, profile_update, as an MCP server over stdio, and, for an agent whose order service gives it storage, its two storage tools and their skills
// (storagetool.mjs, storageskills.mjs) (the user-level MCP server `gp-profile`,
// mcpentry.mjs setProfileTool, which setup puts in at each start).
//
// buzz-mcp's agent_update cannot change the agent itself on this install ("Agent changes are unavailable on this host": it is Buzz
// Desktop's, for the owner's own agents, and drafts for the owner to save), and no buzz-mcp tool publishes a profile. This one does,
// for the agent's own key only:
//   profile_update {about?, picture_path?}
//     about         the profile's "about" text (at most ABOUT_MAX characters; "" clears it)
//     picture_path  an image (PNG, JPEG, WebP or GIF, at most PICTURE_MAX bytes) in /data/work or one of the owner's folders under
//                   /host, checked as the attach hook checks a file (every link followed, a hard link refused); it is uploaded to the
//                   community's media (Blossom, signed by the agent) and its address becomes the profile's "picture"
//   It reads the profile the relay has now, keeps every other field, and publishes one kind-0 signed by the agent's key, with the
//   owner's NIP-OA tag when there is one. It takes no kind, tags or other fields. The name is not one of its fields: it is the
//   owner's to change (gp name set, on the owner's signed word), so each call sets name and display_name to the configured name,
//   which puts back a name changed on the relay another way. The about text is public: text that looks like a key or a token is
//   refused, with the status line's rule (paths and addresses are allowed). A picture uploaded for a profile the relay then refuses
//   stays uploaded, and the refusal gives its address.
// When Buzz Desktop holds the agent's key (no key in the data volume), it changes nothing and says that the owner edits the agent in
// Buzz Desktop.
import { existsSync, lstatSync, openSync, readFileSync, readSync, closeSync, fstatSync, realpathSync, statSync } from "node:fs";
import { GpError } from "./out.mjs";
import { L, ROOT } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { adapter } from "./paths.mjs";
import { hostMounts } from "./folders.mjs";
import { KIND_PROFILE, ownerTag } from "./profile.mjs";

export const ABOUT_MAX = 2000;
export const PICTURE_MAX = 5 * 1024 * 1024;
export const TOOL = Object.freeze({
  name: "profile_update",
  description:
    "Update your own Buzz profile: its about text and its picture. Keeps every other field, except your name: that is your owner's to change (they say it to you, and gp name set does it), so each call sets name and display_name to the name your owner gave, putting back a name changed some other way. " +
    "The profile is public: about text that looks like a key or a token is refused, and nothing changes. " +
    "picture_path is an image file (PNG, JPEG, WebP or GIF, at most 5 MiB) in /data/work or in one of your owner's shared folders under /host; any image there can be published, so pick only one meant to be public. The picture is uploaded to the community's media, where it stays: nothing here takes it down, and if the profile is then refused the answer gives the uploaded picture's address. " +
    "Read this tool's skill first (the resource skill://gp-profile/profile_update of this server).",
  inputSchema: {
    type: "object",
    properties: {
      about: { type: "string", description: `The about text, at most ${ABOUT_MAX} characters, public; no key or token. An empty string clears it.` },
      picture_path: { type: "string", description: "An image file to use as your picture." },
    },
    additionalProperties: false,
  },
});

export const BRIDGED =
  "Buzz Desktop holds this agent's key, so this agent cannot sign its own profile: your owner changes its name, about and picture in Buzz Desktop (the agent's Edit).";

const inside = (p, dir) => p === dir || p.startsWith(`${dir.replace(/\/$/, "")}/`);

/** The picture file, checked: {bytes, type}. Throws GpError("picture") with the reason. */
export function readPicture(path, { root = ROOT, mounts = hostMounts(safeRead("/proc/self/mountinfo")) } = {}) {
  if (typeof path !== "string" || !path.startsWith("/")) throw new GpError("picture", "picture_path must be a full path");
  let real;
  try {
    real = realpathSync(path);
  } catch {
    throw new GpError("picture", `${path} cannot be read`);
  }
  const rootReal = existsSync(root) ? realpathSync(root) : root;
  if (!inside(real, rootReal) && ![...mounts].some((m) => inside(real, m)))
    throw new GpError("picture", `${path} is outside the folders a picture can come from: ${root}, and your owner's shared folders`);
  const fd = openSync(real, "r");
  try {
    const st = fstatSync(fd);
    const before = statSync(real);
    if (!st.isFile()) throw new GpError("picture", `${path} is not a file`);
    if (st.ino !== before.ino || st.dev !== before.dev || lstatSync(real).isSymbolicLink()) throw new GpError("picture", `${path} changed while it was read`);
    if (st.nlink > 1) throw new GpError("picture", `${path} has more than one name (a hard link): copy it and use the copy`);
    if (st.size > PICTURE_MAX) throw new GpError("picture", `${path} is over ${PICTURE_MAX / 1024 / 1024} MiB`);
    const bytes = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, bytes, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    const type = imageType(bytes.subarray(0, got));
    if (!type) throw new GpError("picture", `${path} is not a PNG, JPEG, WebP or GIF image`);
    return { bytes: bytes.subarray(0, got), type };
  } finally {
    closeSync(fd);
  }
}

function safeRead(p) {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

/** The image type from the file's first bytes, or null. */
export function imageType(b) {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  return null;
}

/** The agent's key, relay and tag; throws GpError("bridged") when the key is not in the volume. */
export async function identity() {
  const cfg = readJson(L.config);
  if (!cfg.relay_url) throw new GpError("profile-failed", "the agent is not set up yet");
  if (cfg.bridge === true || !existsSync(L.key)) throw new GpError("bridged", BRIDGED);
  const { parseSecretKey, publicKeyOf, relaySocketUrl, relayHttpUrl } = await import(adapter("src/config.mjs"));
  const secret = parseSecretKey(readFileSync(L.key, "utf8").trim());
  const tagText = existsSync(L.tag) ? readFileSync(L.tag, "utf8").trim() : "";
  return { cfg, secret, pubkey: publicKeyOf(secret), base: relayHttpUrl(relaySocketUrl(cfg.relay_url)).replace(/\/$/, ""), tag: ownerTag(tagText), tagText: ownerTag(tagText) ? tagText : "" };
}

/** One HTTP call to the relay, signed (NIP-98), with the owner's tag. Returns the parsed JSON. */
async function call(id, path, body, fetchImpl) {
  const { nip98 } = await import(adapter("src/nip98.mjs"));
  const res = await fetchImpl(`${id.base}${path}`, {
    method: "POST",
    headers: { authorization: nip98(id.secret, id.base, "POST", `${id.base}${path}`, body), "content-type": "application/json", ...(id.tagText ? { "x-auth-tag": id.tagText } : {}) },
    body,
    redirect: "error",
  });
  const text = await res.text();
  if (!res.ok) throw new GpError("profile-failed", `the relay answered ${res.status} for ${path}`);
  return JSON.parse(text);
}

/** The agent's profile content as the relay has it now: the newest kind-0 by the agent's key, signature checked; {} when none. */
export async function currentContent(id, fetchImpl = fetch) {
  const { verifyEvent } = await import("nostr-tools/pure");
  const events = await call(id, "/query", JSON.stringify([{ kinds: [KIND_PROFILE], authors: [id.pubkey], limit: 1 }]), fetchImpl);
  const mine = (Array.isArray(events) ? events : []).filter((e) => e && e.kind === KIND_PROFILE && e.pubkey === id.pubkey && verifyEvent(e));
  mine.sort((a, b) => b.created_at - a.created_at);
  try {
    const c = mine.length ? JSON.parse(mine[0].content) : {};
    return c && typeof c === "object" && !Array.isArray(c) ? { content: c, created_at: mine[0]?.created_at ?? 0 } : { content: {}, created_at: 0 };
  } catch {
    return { content: {}, created_at: mine[0]?.created_at ?? 0 };
  }
}

/** Uploads the picture to the community's media (Blossom BUD-02, signed by the agent); returns its address. */
async function upload(id, picture, fetchImpl) {
  const { finalizeEvent } = await import("nostr-tools/pure");
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(picture.bytes).digest("hex");
  const now = Math.floor(Date.now() / 1000);
  const auth = finalizeEvent({ kind: 24242, created_at: now, content: "Upload file", tags: [["t", "upload"], ["x", hash], ["expiration", String(now + 60)], ["server", new URL(id.base).host]] }, id.secret);
  const res = await fetchImpl(`${id.base}/upload`, {
    method: "PUT",
    headers: { authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString("base64url")}`, "content-type": picture.type, "x-sha-256": hash, ...(id.tagText ? { "x-auth-tag": id.tagText } : {}) },
    body: picture.bytes,
    redirect: "error",
  });
  const text = await res.text();
  if (!res.ok) throw new GpError("profile-failed", `the picture upload was refused (${res.status})`);
  const url = JSON.parse(text)?.url;
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new GpError("profile-failed", "the picture upload gave no address");
  return url;
}

/** profile_update. Returns the published content. */
export async function updateProfile(input, { fetchImpl = fetch, now = Date.now(), pictureOpts } = {}) {
  const keys = Object.keys(input ?? {});
  if (keys.some((k) => k !== "about" && k !== "picture_path")) throw new GpError("usage", "profile_update takes about and picture_path only");
  if (input.about === undefined && input.picture_path === undefined) throw new GpError("usage", "give about, picture_path or both");
  if (input.about !== undefined && (typeof input.about !== "string" || input.about.length > ABOUT_MAX)) throw new GpError("usage", `about is text of at most ${ABOUT_MAX} characters`);
  if (input.about) {
    // The status line's rule for public words, but paths and addresses are allowed: an about names a site or a folder as a matter of course.
    const { refusedText } = await import(adapter("src/status.mjs"));
    const why = refusedText(input.about.replace(/[/\\]/g, " "));
    if (why) throw new GpError("usage", `about refused: ${why}. Nothing was changed`);
  }
  const picture = input.picture_path !== undefined ? readPicture(input.picture_path, pictureOpts) : null;
  const id = await identity();
  try {
    const { content: current, created_at: seen } = await currentContent(id, fetchImpl);
    const last = readJson(L.profile, {});
    const content = { ...current };
    if (id.cfg.name) Object.assign(content, { name: id.cfg.name, display_name: id.cfg.name });
    if (input.about !== undefined) {
      if (input.about === "") delete content.about;
      else content.about = input.about;
    }
    if (picture) content.picture = await upload(id, picture, fetchImpl);
    const { finalizeEvent } = await import("nostr-tools/pure");
    const created_at = Math.max(Math.floor(now / 1000), (last.created_at ?? 0) + 1, seen + 1);
    const event = finalizeEvent({ kind: KIND_PROFILE, created_at, tags: id.tag ? [id.tag] : [], content: JSON.stringify(content) }, id.secret);
    // The picture is uploaded by now: a profile that does not go out says where it is, so it is never lost from sight.
    const uploaded = picture ? ` (the picture was uploaded, and stays at ${content.picture}; no profile points at it)` : "";
    let reply;
    try {
      reply = await call(id, "/events", JSON.stringify(event), fetchImpl);
    } catch (err) {
      if (uploaded && err instanceof GpError) throw new GpError(err.code, `${err.message}${uploaded}`);
      throw err;
    }
    if (!reply?.accepted && !String(reply?.message ?? "").startsWith("duplicate")) throw new GpError("profile-failed", `the relay refused the profile${reply?.message ? `: ${reply.message}` : ""}${uploaded}`);
    writeJson(L.profile, { ...last, pubkey: id.pubkey, name: id.cfg.name, relay_url: id.cfg.relay_url, proof: id.tag ? id.tag[3] : null, event_id: event.id, created_at, content, at: new Date(now).toISOString() });
    return content;
  } finally {
    id.secret.fill(0);
  }
}

/**
 * What the server answers, by its request's method: profile_update and its skill always, and the two storage tools with their skills (as resources and prompts, and the server's instructions) only for an agent
 * whose order service gives it storage (storagetool.mjs hasStorage, read once at the server's start). Returns { capabilities, instructions, handlers }, for serve and for the tests.
 */
export async function handlersFor({ storage, runStorage } = {}) {
  const on = storage ?? (await import("./storagetool.mjs")).hasStorage();
  const st = on ? await import("./storagetool.mjs") : null;
  const sk = await import("./storageskills.mjs");
  const run = runStorage ?? st?.runTool;
  const handlers = {
    "tools/list": async () => ({ tools: [TOOL, ...(on ? st.TOOLS : [])] }),
    "tools/call": async (params) => {
      if (on && st.TOOLS.some((t) => t.name === params.name)) return run(params.name, params.arguments ?? {});
      if (params.name !== TOOL.name) return { isError: true, content: [{ type: "text", text: `no tool ${params.name}` }] };
      try {
        const content = await updateProfile(params.arguments ?? {});
        const shown = { about: content.about, picture: content.picture };
        return { content: [{ type: "text", text: `Your profile is published: ${JSON.stringify(shown)}` }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err instanceof GpError ? err.message : `the profile was not published: ${err?.message ?? err}` }] };
      }
    },
  };
  // Every tool listed has its skill served: profile_update's always, the storage tools' with storage on.
  handlers["resources/list"] = async () => ({ resources: sk.listResources(on) });
  handlers["resources/read"] = async (params) => {
    const r = sk.readResource(params.uri, on);
    if (!r) throw new Error(`no resource ${params.uri}`);
    return r;
  };
  handlers["prompts/list"] = async () => ({ prompts: sk.listPrompts(on) });
  handlers["prompts/get"] = async (params) => {
    const p = sk.getPrompt(params.name, on);
    if (!p) throw new Error(`no prompt ${params.name}`);
    return p;
  };
  return { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: on ? `${sk.PROFILE_INSTRUCTIONS} ${sk.INSTRUCTIONS}` : sk.PROFILE_INSTRUCTIONS, handlers };
}

/** The MCP server, over stdio. */
export async function serve() {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const types = await import("@modelcontextprotocol/sdk/types.js");
  const { capabilities, instructions, handlers } = await handlersFor();
  const server = new Server({ name: "gp-profile", version: "1" }, { capabilities, ...(instructions ? { instructions } : {}) });
  const SCHEMAS = { "tools/list": types.ListToolsRequestSchema, "tools/call": types.CallToolRequestSchema, "resources/list": types.ListResourcesRequestSchema, "resources/read": types.ReadResourceRequestSchema, "prompts/list": types.ListPromptsRequestSchema, "prompts/get": types.GetPromptRequestSchema };
  for (const [method, handler] of Object.entries(handlers)) server.setRequestHandler(SCHEMAS[method], async (req) => handler(req.params ?? {}));
  await server.connect(new StdioServerTransport());
  await new Promise(() => {});
}
