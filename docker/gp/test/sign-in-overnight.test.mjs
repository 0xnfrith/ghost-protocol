// An owner who goes to bed before signing their new agent in to Claude: `gp claude signin-buzz` with its real wait and its real links' life, on a virtual clock. Only the relay's tools and Claude Code's own
// sign-in program are stand-ins.
//
// What the customer sees when this is wrong: they buy an agent in the evening and leave the sign-in for tomorrow. In the morning there are more than thirty direct messages from it, one every quarter of an hour, each
// with a new sign-in link, and all but the last link are dead.
//
// The promise: plain sense, and what the wait says of itself: "a wait that goes on failing does not fill the log or the DM" (docker/gp/signin.mjs:199). A link that expires is replaced at once on purpose, "so the owner is
// never left with a dead link" (docs/hosted.md:125), and the test keeps that for an owner who comes a little late. How often for one who doesn't come at all, the docs don't say.
//
// The sequence: a link's program is ended after LINK_LIFE_MS, 15 minutes (docker/gp/signin.mjs:41, :374), and the wait sends the next link at its next look (:227-231), with no count and no word of the owner's in
// between. Waiting for the sign-in counts as work (docker/gp/pulse.mjs:136), so the box is kept awake through the night for it, up to 8 hours and then two more (MAX_AWAKE_MS, the order service's doorbell).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-sign-in-overnight-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { signinBuzz, makeLogin, WELCOME } = await import("../signin.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const OWNER = "a1".repeat(32);
const MINUTE = 60_000;
const NIGHT = 8 * 60 * MINUTE;
/** The most messages an owner who says nothing may find in the morning: the first link, a few more, and a word that the agent waits. A choice; today it is 32. */
const ENOUGH = 5;
const code = (n) => `GOODCODE${"0123456789".repeat(2)}#ST${n}`;

/** The wait, with what the owner does and when: `plan` is [milliseconds from the start, what they write (given the number of the newest link)]. Returns the agent's messages, each with its time. */
async function wait(plan) {
  for (const f of [L.signin, L.buzz]) rmSync(f, { recursive: true, force: true });
  const start = Date.now();
  let t = start;
  let links = 0;
  let signed = false;
  const [inbox, posts, running] = [[], [], new Set()];
  // Claude Code's sign-in program as `gp claude login` runs it: it shows a link, takes that link's code, and is ended after the time it is given (docker/gp/claude.mjs:256).
  const login = (out, { stdin, timeoutMs }) =>
    new Promise((resolve, reject) => {
      const n = ++links;
      const program = { until: t + timeoutMs, end: () => (running.delete(program), reject(new Error("claude-login-failed"))) };
      running.add(program);
      stdin.on("data", (d) => (String(d).trim() === code(n) ? (running.delete(program), (signed = true), resolve(0)) : program.end()));
      stdin.on("end", program.end);
      out.kv("CLAUDE_LOGIN_URL", `https://claude.ai/oauth/authorize?code=true&state=ST${n}`);
    });
  const sleep = async (ms) => {
    t += ms;
    assert.ok(t < start + NIGHT + 60 * MINUTE, "the owner could not sign in at all");
    for (const p of running) if (t >= p.until) p.end();
    while (plan.length && t >= start + plan[0][0]) inbox.push({ id: String(inbox.length + 1).padStart(64, "0"), pubkey: OWNER, kind: 9, content: plan.shift()[1](links), created_at: Math.floor(t / 1000) });
    await new Promise((r) => setImmediate(r)); // what was written to a program reaches it
  };
  await signinBuzz(
    { header() {}, kv() {}, log() {} },
    {
      settings: async () => ({ owner: OWNER, relay: "wss://relay.example.com", secret: Buffer.alloc(32, 7), agent: "ab".repeat(32), authTag: null }),
      tools: { channel: async () => "dm", post: async (_dm, text) => posts.push({ at: t - start, text }), since: async (_dm, from) => inbox.filter((m) => m.created_at >= from) },
      startLogin: makeLogin({ login }),
      signedIn: () => signed,
      timing: { now: () => t, sleep },
    },
  );
  return posts;
}

test("an owner who comes a little late finds one fresh link in place of the expired one, and its code signs the agent in", async () => {
  const posts = await wait([[20 * MINUTE, code]]);
  assert.deepEqual(posts.map((p) => /state=(ST\d+)$/.exec(p.text)?.[1] ?? p.text), ["ST1", "ST2", WELCOME]);
});

test("an owner who comes in the morning finds a few messages of the agent's, not one for each quarter of an hour, and can sign it in", async () => {
  const posts = await wait([[NIGHT, () => "Good morning! Please sign in to Claude"], [NIGHT + 5 * MINUTE, code]]);
  assert.equal(posts.at(-1).text, WELCOME, "the owner signs the agent in after the night");
  const night = posts.filter((p) => p.at < NIGHT);
  assert.ok(
    night.length <= ENOUGH,
    `the owner went to bed before signing in and wrote nothing, and in 8 hours the agent sent them ${night.length} direct messages, ${night.filter((p) => /https:\/\//.test(p.text)).length} of them with a sign-in link, ` +
      `one every ${Math.round((night.at(-1).at - night[0].at) / (night.length - 1) / MINUTE)} minutes`,
  );
});
