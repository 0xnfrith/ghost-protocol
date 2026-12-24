// A stand-in, on 127.0.0.1, for the server whose tools a hosted agent gets (servertools.mjs). It is as strict as the real one: one POST of one MCP 2026-07-28 message, signed by the agent for this address and this body,
// each signature once. A test sets `tools`, `resources`, `skills` and `mode`; `calls` says what came.
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { verifyEvent } from "nostr-tools/pure";

export const tool = (name, more = {}) => ({ name, title: name, description: `${name}, from the server`, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true }, ...more });
export const skillOf = (name) => ({ uri: `skill://far/${name}/SKILL.md`, frontmatter: { name, description: `how to use ${name}`, human: `uses ${name}` }, resources: [{ uri: `skill://far/${name}/SKILL.md`, digest: "sha256:0", size: 1 }] });

export async function fakeToolsServer(agent) {
  const s = { tools: [], skills: [], mode: "ok", calls: [], refusedSignatures: 0, answer: null };
  const seen = new Set();
  const waiting = new Set();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString("utf8");
    const send = (code, obj, headers = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(typeof obj === "string" ? obj : JSON.stringify(obj));
    };
    let m = null;
    try {
      const e = JSON.parse(Buffer.from(/^Nostr (.+)$/.exec(req.headers.authorization)[1], "base64").toString("utf8"));
      const tag = (n) => e.tags.filter((t) => t[0] === n).map((t) => t[1]);
      m = JSON.parse(body);
      const ok = verifyEvent(e) && e.kind === 27235 && e.pubkey === agent && Math.abs(Date.now() / 1000 - e.created_at) <= 60 && !seen.has(e.id) && tag("u").join() === s.url && tag("method").join() === "POST" &&
        tag("payload").join() === createHash("sha256").update(body).digest("hex") && req.method === "POST" && m.params._meta["io.modelcontextprotocol/protocolVersion"] === "2026-07-28" && req.headers["content-type"] === "application/json";
      if (!ok) throw new Error("no");
      seen.add(e.id);
    } catch {
      s.refusedSignatures += 1;
      return send(401, { jsonrpc: "2.0", error: { code: -32001, message: "no" }, id: null });
    }
    s.calls.push({ method: m.method, params: m.params, agent: req.headers["user-agent"], authorization: req.headers.authorization });
    const error = (code, message, status = 200) => send(status, { jsonrpc: "2.0", id: m.id, error: { code, message } });
    const result = (r) => send(200, { jsonrpc: "2.0", id: m.id, result: { resultType: "complete", ...r } });
    if (s.mode === "hang") return void waiting.add(res);
    if (s.mode === "refuse") return send(401, { jsonrpc: "2.0", error: { code: -32001, message: "no" }, id: m.id });
    if (s.mode === "too-many") return send(429, { jsonrpc: "2.0", error: { code: -32002, message: "no" }, id: m.id }, { "retry-after": "42" });
    if (s.mode === "not-now") return send(503, { jsonrpc: "2.0", error: { code: -32003, message: "no" }, id: m.id });
    if (s.mode === "broken") return send(500, "<html>");
    if (s.mode === "garbage") return send(200, { jsonrpc: "2.0", id: m.id, result: { tools: "none" } });
    if (s.answer) return s.answer(m, { error, result, send });
    if (m.method === "tools/list") return result({ tools: s.tools });
    if (m.method === "resources/list") return result({ resources: s.skills.map((k) => ({ uri: k.uri, name: k.frontmatter.name, description: k.frontmatter.description, mimeType: "text/markdown" })) });
    if (m.method === "skills/list") return result({ skills: s.skills });
    if (m.method === "resources/read") return result({ contents: [{ uri: m.params.uri, mimeType: "text/markdown", text: `the text of ${m.params.uri}` }] });
    if (m.method === "tools/call" && s.tools.some((t) => t.name === m.params.name)) return result({ content: [{ type: "text", text: `${m.params.name} did ${JSON.stringify(m.params.arguments)}` }], structuredContent: { ok: true } });
    return error(-32602, "no such tool");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  s.url = `http://127.0.0.1:${server.address().port}/agent/mcp`;
  s.close = () => {
    for (const r of waiting) r.destroy();
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  };
  return s;
}
