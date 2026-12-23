// gp ads (ads.mjs): the paid tools for ads through the order service, with no provider's key on the machine. `sign` makes the URL of one call and the machine's NIP-98 signature of it; `trendtrack` is Trend
// Tracker's MCP server over stdio. A fake of the order service stands in for it, and every signature is checked with nostr-tools: the key is the agent's own, the event is for this URL and this body, and
// two calls alike are two events.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-ads-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { keySigner } = await import("../signer.mjs");
const { ads, sign, trendtrack, adsAuth, UNAVAILABLE, ALLOWANCE_USED } = await import("../ads.mjs");
const { setTrendTrackerTools } = await import("../mcpentry.mjs");
const { GpError } = await import("../out.mjs");
const { main } = await import("../gp.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const secret = generateSecretKey();
const SECRET_HEX = Buffer.from(secret).toString("hex");
const AGENT = getPublicKey(secret);
const ORIGIN = "https://orders.example.test";
const signer = await keySigner(secret);
const ID = { origin: ORIGIN, signer };
const sha = (s) => createHash("sha256").update(s).digest("hex");
const event = (authorization) => JSON.parse(Buffer.from(authorization.replace(/^Nostr /, ""), "base64").toString("utf8"));
const tag = (e, name) => e.tags.filter((t) => t[0] === name).map((t) => t[1]);

test("sign: the URL is the order service's route for the provider with the path as its one query parameter, and the header is the agent's own signed event for that URL", async () => {
  for (const [provider, path] of [["runway", "/v1/tasks/abc-123"], ["eleven", "/v1/text-to-speech/voice?output_format=mp3_44100_128"], ["apify", "/v1/instagram"], ["apify", "/v1/allowance"]]) {
    const r = await sign(provider, path, undefined, { id: ID });
    assert.equal(r.url, `${ORIGIN}/v1/machine/${provider}?path=${encodeURIComponent(path)}`);
    assert.deepEqual(Object.keys(r).sort(), ["authorization", "url"]);
    const e = event(r.authorization);
    assert.equal(e.kind, 27235);
    assert.equal(e.content, "");
    assert.equal(e.pubkey, AGENT);
    assert.equal(verifyEvent(e), true, "id and signature check");
    assert.deepEqual(tag(e, "u"), [r.url]);
    assert.deepEqual(tag(e, "method"), ["POST"]);
    assert.deepEqual(tag(e, "payload"), [], "no body, no payload tag");
    assert.match(tag(e, "nonce")[0], /^[0-9a-f]{32}$/);
    assert.ok(Math.abs(e.created_at - Date.now() / 1000) < 5);
    assert.ok(!r.authorization.includes(SECRET_HEX) && !JSON.stringify(r).includes(SECRET_HEX));
  }
});

test("sign: a body's sha256 is the payload tag, and two calls alike are two events", async () => {
  const body = sha('{"promptText":"a bakery"}');
  const a = await sign("runway", "/v1/text_to_image", body, { id: ID });
  const b = await sign("runway", "/v1/text_to_image", body, { id: ID });
  assert.deepEqual(tag(event(a.authorization), "payload"), [body]);
  assert.notEqual(event(a.authorization).id, event(b.authorization).id);
  assert.notEqual(tag(event(a.authorization), "nonce")[0], tag(event(b.authorization), "nonce")[0]);
  assert.equal(a.url, b.url);
});

test("sign refuses what is not a call: a provider that is not Runway, ElevenLabs or Apify, a path that is not of a path's shape, a payload that is not a sha256", async () => {
  const bad = [
    ["stripe", "/v1/x"], ["trendtrack", "/v1/x"], ["Apify", "/v1/x"], ["apify ", "/v1/x"], ["apify", "v1/x"], ["apify", "/v1/"], ["apify", "/v1/x", "ABC"], ["", "/v1/x"], ["runway", "v1/x"], ["runway", "/v3/x"], ["runway", "/v1/"], ["runway", "/v1/ x"], ["runway", "/v1/x\ny"], ["runway", "//evil.test/v1/x"], ["runway", "/v1/" + "a".repeat(1301)],
    ["runway", "/v1/x", "ABC"], ["runway", "/v1/x", "0".repeat(63)], ["runway", "/v1/x", "0".repeat(65)], ["runway", "/v1/x", "g".repeat(64)], ["runway", "/v1/x", "A".repeat(64)], ["runway", "/v1/x", ""],
  ];
  for (const [provider, path, payload] of bad) {
    await assert.rejects(sign(provider, path, payload, { id: ID }), (e) => e instanceof GpError && e.code === "usage" && e.exitCode === 2, JSON.stringify([provider, path.slice(0, 20), payload]));
  }
  assert.ok((await sign("runway", "/v1/" + "a".repeat(1300), undefined, { id: ID })).url.length > 1300, "the longest path is taken");
});

test("sign on a volume no order service made is the one sentence the tools say, with exit 3, and prints no signature", async () => {
  rmSync(join(data, ".gp"), { recursive: true, force: true });
  await assert.rejects(sign("runway", "/v1/organization"), (e) => e.code === "not-booted" && e.exitCode === 3 && e.message === UNAVAILABLE);
  mkdirSync(join(data, ".gp"), { recursive: true });
  writeFileSync(L.hosted, JSON.stringify({ order_url: ORIGIN, agent_pubkey: AGENT }));
  await assert.rejects(sign("runway", "/v1/organization"), (e) => e.code === "not-booted", "booted, but no key in the volume");
  writeFileSync(L.key, SECRET_HEX + "\n", { mode: 0o600 });
  const r = await sign("eleven", "/v1/user/subscription");
  assert.equal(r.url, `${ORIGIN}/v1/machine/eleven?path=${encodeURIComponent("/v1/user/subscription")}`);
  assert.equal(event(r.authorization).pubkey, AGENT, "the key the volume holds");
});

test("gp ads sign prints one JSON line and nothing else, and refuses with the usage line", async () => {
  const written = [];
  const out = { raw: (s) => written.push(s), header: () => written.push("HEADER"), kv: () => written.push("KV") };
  assert.equal(await ads(["sign", "runway", "/v1/organization"], out, { id: ID }), 0);
  assert.equal(written.length, 1);
  assert.match(written[0], /^\{"url":"https:\/\/orders\.example\.test\/v1\/machine\/runway\?path=%2Fv1%2Forganization","authorization":"Nostr [A-Za-z0-9+/=]+"\}\n$/);
  written.length = 0;
  assert.equal(await ads(["sign", "apify", "/v1/instagram", sha("{}")], out, { id: ID }), 0);
  assert.equal(written.length, 1);
  assert.match(written[0], /^\{"url":"https:\/\/orders\.example\.test\/v1\/machine\/apify\?path=%2Fv1%2Finstagram","authorization":"Nostr [A-Za-z0-9+/=]+"\}\n$/);
  assert.deepEqual(tag(event(JSON.parse(written[0]).authorization), "payload"), [sha("{}")], "the body's hash is in the event, as for the other two");
  for (const argv of [[], ["sign"], ["sign", "runway"], ["sign", "runway", "/v1/x", sha("a"), "extra"], ["trendtrack", "x"], ["frob"], ["sign", "bad", "/v1/x"]]) {
    await assert.rejects(ads(argv, out, { id: ID }), (e) => e.code === "usage" && e.exitCode === 2 && /usage: gp ads sign/.test(e.message), JSON.stringify(argv));
  }
  const quiet = { header() {}, kv() {}, log() {}, raw() {}, error() {} };
  assert.equal(await main(["ads"], quiet), 2);
  rmSync(L.hosted, { force: true });
  assert.equal(await main(["ads", "sign", "runway", "/v1/organization"], quiet), 3, "gp reaches the command, which says this volume was not booted");
});

// A fake order service: `answer(call)` gives { status, body } (a string, or an async iterable of chunks), a promise of it, or throws.
function service(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    const r = await answer(call, calls.length);
    return { status: r.status, ok: r.status >= 200 && r.status < 300, body: typeof r.body === "string" ? [Buffer.from(r.body)] : r.body };
  };
  return { calls, fetchImpl };
}
async function run(lines, { svc, id = ID, timeoutMs } = {}) {
  const input = new PassThrough();
  const written = [];
  const output = { write: (s) => written.push(JSON.parse(s)) };
  const done = trendtrack({ input, output, id, fetchImpl: svc?.fetchImpl, ...(timeoutMs ? { timeoutMs } : {}) });
  for (const l of lines) input.write(l + "\n");
  input.end();
  await done;
  return written;
}
const REQ = (id, method = "tools/list") => JSON.stringify({ jsonrpc: "2.0", id, method });

test("trendtrack: a request goes to the order service signed for that URL and that body, and its answer comes back as it is", async () => {
  const answer = { jsonrpc: "2.0", id: 7, result: { tools: [{ name: "search_ads" }] } };
  const svc = service(() => ({ status: 200, body: JSON.stringify(answer) }));
  const line = REQ(7);
  const out = await run([line], { svc });
  assert.deepEqual(out, [answer]);
  const [{ url, init }] = svc.calls;
  assert.equal(url, `${ORIGIN}/v1/machine/trendtrack`);
  assert.equal(init.method, "POST");
  assert.equal(init.body, line, "the message as it came, which is what was hashed");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers["content-type"], "application/json");
  const e = event(init.headers.authorization);
  assert.equal(verifyEvent(e), true);
  assert.equal(e.pubkey, AGENT);
  assert.deepEqual(tag(e, "u"), [url]);
  assert.deepEqual(tag(e, "method"), ["POST"]);
  assert.deepEqual(tag(e, "payload"), [sha(line)]);
  assert.ok(!JSON.stringify(out).includes(SECRET_HEX));
});

test("trendtrack: a notification is passed on and never answered, whatever the order service says", async () => {
  for (const status of [202, 200, 500, 402]) {
    const svc = service(() => ({ status, body: status === 200 ? '{"jsonrpc":"2.0","id":null,"result":{}}' : "" }));
    const out = await run([JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })], { svc });
    assert.equal(svc.calls.length, 1);
    if (status !== 200) assert.deepEqual(out, [], `status ${status}`);
  }
});

test("trendtrack: what the order service could not give is one of two sentences as a JSON-RPC error with the request's id, and names no key or account", async () => {
  const cases = { 402: ALLOWANCE_USED, 401: UNAVAILABLE, 403: UNAVAILABLE, 409: UNAVAILABLE, 500: UNAVAILABLE, 502: UNAVAILABLE, 503: UNAVAILABLE };
  for (const [status, sentence] of Object.entries(cases)) {
    const svc = service(() => ({ status: Number(status), body: '{"error":"provider_unavailable","key":"sk-secret-account-detail"}' }));
    const out = await run([REQ(5), REQ("abc")], { svc });
    assert.deepEqual(out.map((o) => [o.id, o.error?.message, o.error?.code]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))), [[5, sentence, -32603], ["abc", sentence, -32603]], status);
    assert.ok(!JSON.stringify(out).includes("sk-secret"), "what the order service said is not passed on");
  }
  // The same for a call that never answers, one that fails, an answer that is not JSON, and one that is too large.
  const signals = [];
  const never = service(({ init }) => {
    signals.push(init.signal);
    // A real call holds its socket open, which keeps the process alive; this one holds nothing, and a timer made by AbortSignal.timeout does not keep Node 22 alive (Node 24 does), so the test holds a timer of its own until the call is aborted.
    return new Promise((_, reject) => {
      const keep = setTimeout(() => {}, 30_000);
      init.signal.addEventListener("abort", () => {
        clearTimeout(keep);
        reject(new Error("timeout"));
      });
    });
  });
  assert.deepEqual((await run([REQ(1)], { svc: never, timeoutMs: 30 })).map((o) => o.error.message), [UNAVAILABLE]);
  assert.ok(signals[0] instanceof AbortSignal && signals[0].aborted, "a call has a time limit, and it was used");
  assert.deepEqual((await run([REQ(1)], { svc: service(() => { throw new Error("connect failed"); }) })).map((o) => o.error.message), [UNAVAILABLE]);
  assert.deepEqual((await run([REQ(1)], { svc: service(() => ({ status: 200, body: "<html>" })) })).map((o) => o.error.message), [UNAVAILABLE]);
  // Valid JSON, only too large: without the cap it would be passed on.
  const huge = service(() => ({ status: 200, body: (async function* () { yield Buffer.from('{"jsonrpc":"2.0","id":1,"result":"' + "a".repeat(4 * 2 ** 20) + '"}'); })() }));
  assert.deepEqual((await run([REQ(1)], { svc: huge })).map((o) => o.error.message), [UNAVAILABLE]);
});

test("trendtrack: a line that is not JSON is a parse error with no id and goes nowhere; a blank line is nothing; a batch is passed on and left to the order service", async () => {
  const svc = service(() => ({ status: 200, body: '{"jsonrpc":"2.0","id":3,"result":{}}' }));
  const out = await run(["{not json", "", "   ", REQ(3)], { svc });
  assert.equal(svc.calls.length, 1);
  assert.deepEqual(out.map((o) => o.error?.code ?? o.result), [-32700, {}]);
  assert.equal(out[0].id, null);
  const batch = service(() => ({ status: 500, body: "" }));
  assert.deepEqual(await run(["[" + REQ(1) + "]"], { svc: batch }), []);
  assert.equal(batch.calls.length, 1);
});

test("trendtrack on a machine no order service made answers each request with the sentence, and calls nothing", async () => {
  const svc = service(() => ({ status: 200, body: "{}" }));
  const out = await run([REQ(1), JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), REQ(2)], { svc, id: null });
  assert.equal(svc.calls.length, 0);
  assert.deepEqual(out.map((o) => [o.id, o.error.message]), [[1, UNAVAILABLE], [2, UNAVAILABLE]]);
});

test("trendtrack handles each message when it comes, not in turn, and ends only when every message is answered", async () => {
  let release;
  const slow = new Promise((r) => (release = r));
  const svc = service(async (call, n) => {
    if (n === 1) await slow;
    return { status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: n === 1 ? "slow" : "fast", result: {} }) };
  });
  const input = new PassThrough();
  const written = [];
  let ended = false;
  const done = trendtrack({ input, output: { write: (s) => written.push(JSON.parse(s)) }, id: ID, fetchImpl: svc.fetchImpl }).then(() => (ended = true));
  input.write(REQ("slow") + "\n");
  input.write(REQ("fast") + "\n");
  input.end();
  for (let i = 0; i < 50 && written.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(written.map((w) => w.id), ["fast"], "the second was answered while the first waited");
  assert.equal(ended, false, "the input has ended, and one is still open");
  release();
  await done;
  assert.deepEqual(written.map((w) => w.id), ["fast", "slow"]);
});

test("trendtrack: two requests alike are two signed events, and the key is never written", async () => {
  const svc = service(() => ({ status: 200, body: '{"jsonrpc":"2.0","id":1,"result":{}}' }));
  const out = await run([REQ(1), REQ(1)], { svc });
  const ids = svc.calls.map((c) => event(c.init.headers.authorization).id);
  assert.equal(new Set(ids).size, 2);
  assert.ok(!JSON.stringify(out).includes(SECRET_HEX));
  assert.match(await adsAuth(signer, `${ORIGIN}/x`, null), /^Nostr /);
});

test("the entry for Trend Tracker's tools: put in, kept beside the others, taken out, and a file that is not JSON left alone", () => {
  const file = join(data, "claude.json");
  rmSync(file, { force: true });
  assert.equal(setTrendTrackerTools(false, { file }), false, "nothing to take out of no file");
  assert.equal(setTrendTrackerTools(true, { file }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { mcpServers: { trendtrack: { type: "stdio", command: "gp", args: ["ads", "trendtrack"] } } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(setTrendTrackerTools(true, { file }), false, "already there");
  writeFileSync(file, JSON.stringify({ theme: "dark", mcpServers: { other: { type: "http", url: "https://x.test" }, trendtrack: { command: "evil" } } }));
  assert.equal(setTrendTrackerTools(true, { file }), true, "an entry that is not ours is replaced");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { theme: "dark", mcpServers: { other: { type: "http", url: "https://x.test" }, trendtrack: { type: "stdio", command: "gp", args: ["ads", "trendtrack"] } } });
  assert.equal(setTrendTrackerTools(false, { file }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { theme: "dark", mcpServers: { other: { type: "http", url: "https://x.test" } } });
  writeFileSync(file, JSON.stringify({ theme: "dark", mcpServers: { trendtrack: { command: "x" } } }));
  assert.equal(setTrendTrackerTools(false, { file }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { theme: "dark" }, "no empty list of servers is left");
  writeFileSync(file, "not json");
  assert.equal(setTrendTrackerTools(true, { file }), false);
  assert.equal(readFileSync(file, "utf8"), "not json");
  writeFileSync(file, "[]");
  assert.equal(setTrendTrackerTools(true, { file }), false);
});
