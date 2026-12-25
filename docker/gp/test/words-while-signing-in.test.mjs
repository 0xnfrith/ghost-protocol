// What the owner writes to their agent while it waits for their Claude sign-in: `gp claude signin-buzz` with its real wait and the real state of the agent's channel, on a virtual clock. Only the relay's
// tools and Claude's own sign-in are stand-ins.
//
// What the customer sees when this is wrong: their new agent has sent them the sign-in link, and they write to it already, a sentence with a link or a file name in it. The agent answers "The Claude
// sign-in did not work: the code may be wrong", though they pasted no code. The code they then get from the link is refused as one "from an older sign-in link". And once the agent runs it never answers what they wrote.
//
// The promise: the sign-in reads the owner's messages "for a code and for that request, and for nothing else" and "What the owner wrote while the agent waited stays on the relay, and the agent reads it when it
// starts" (docs/hosted.md:126-127); the owner is told so too: "Anything you wrote while you waited is next in line for me" (docker/gp/signin.mjs:154).
//
// The sequence: any 20 letters, digits, `_`, `-`, `#`, `.` or `~` in a row are taken for a code (docker/gp/signin.mjs:50, :76-79). They go to the current link's sign-in, which fails, and the link is dropped
// (:242-249); with a `#` among them they are answered as an older link's code (:250-252). Either way the message is counted as the sign-in's (:240) and marked as delivered (:277-281), so the agent's channel passes it over
// (adapters/buzz/src/relay.mjs:1271).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-words-while-signing-in-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { signinBuzz, WELCOME } = await import("../signin.mjs");
const { writeJson, writeFileAtomic } = await import("../files.mjs");
const { adapter } = await import("../paths.mjs");
const { State, stateFileFor } = await import(adapter("src/state.mjs"));
test.after(() => rmSync(data, { recursive: true, force: true }));

const OWNER = "a1".repeat(32);
const AGENT = "ab".repeat(32);
const RELAY = "wss://relay.example.com";
const MINUTE = 60_000;
const code = (n) => `GOODCODE${"0123456789".repeat(2)}#ST${n}`;

/** The wait for the sign-in: the owner writes `words` a minute after the link came, and pastes the link's code four minutes later. Returns what the agent said and whether its channel will read the words. */
async function writes(words) {
  for (const f of [L.signin, L.buzz]) rmSync(f, { recursive: true, force: true });
  writeFileAtomic(L.key, `${"07".repeat(32)}\n`);
  const start = Date.now();
  let t = start;
  let signed = false;
  const [inbox, posts, logins] = [[], [], []];
  const say = (content) => inbox.push({ id: String(inbox.length + 1).padStart(64, "0"), pubkey: OWNER, kind: 9, content, created_at: Math.floor(t / 1000) });
  const newest = () => say(`Here it is: ${code(logins.length)}.`);
  const plan = [
    [1 * MINUTE, () => say(words)],
    [5 * MINUTE, newest],
    // Only when that code didn't do it: the owner asks for another link and pastes its code.
    [8 * MINUTE, () => say("sign in to Claude")],
    [9 * MINUTE, newest],
  ];
  const startLogin = () => {
    const n = logins.push([]);
    let end;
    const done = new Promise((resolve, reject) => (end = { resolve, reject }));
    done.catch(() => {});
    const submit = (given) => {
      logins[n - 1].push(given);
      if (given === code(n)) end.resolve((signed = true));
      else end.reject(new Error("claude-login-failed"));
    };
    return { url: Promise.resolve(`https://claude.ai/oauth/authorize?code=true&state=ST${n}`), done, submit, cancel() {} };
  };
  const sleep = async (ms) => {
    t += ms;
    assert.ok(t < start + 15 * MINUTE, "the owner could not sign in at all");
    while (plan.length && t >= start + plan[0][0]) plan.shift()[1]();
  };
  await signinBuzz(
    { header() {}, kv() {}, log() {} },
    {
      settings: async () => ({ owner: OWNER, relay: RELAY, secret: Buffer.alloc(32, 7), agent: AGENT, authTag: null }),
      tools: { channel: async () => "dm", post: async (_dm, text) => posts.push(text), since: async (_dm, from) => inbox.filter((m) => m.created_at >= from) },
      startLogin,
      signedIn: () => signed,
      timing: { now: () => t, sleep },
    },
  );
  const channel = new State(stateFileFor(L.buzz, RELAY, AGENT), { slack: 120, now: () => Math.floor(start / 1000) }).load();
  return { posts, logins, read: !channel.has(inbox[0].id) && channel.since(24 * 3600) <= inbox[0].created_at, codeRead: !channel.has(inbox[1].id) };
}

test("plain words leave the link as it is and are kept for the agent, and the link's code, in a sentence, signs it in", async () => {
  const { posts, logins, read, codeRead } = await writes("Good morning! Are you there?");
  assert.deepEqual(logins, [[code(1)]]);
  assert.equal(posts.length, 2, posts.join("\n---\n"));
  assert.equal(posts[1], WELCOME);
  assert.deepEqual([read, codeRead], [true, false], "the agent reads the words, and not the spent code");
});

for (const [what, words] of [
  ["a file name", "The numbers are in 2026-12-quarterly-report-final.pdf, please sum them up"],
  ["a link", "Please read https://docs.example.com/d/1a2B3c4D5e6F7g8H9i0JkLmNoP/edit and tell me what you think"],
  ["a link to a part of a page", "The steps are at https://docs.example.com/setup#connect-your-calendar-account"],
]) {
  test(`words with ${what} in them leave the link as it is and are kept for the agent`, async () => {
    const { posts, logins, read } = await writes(words);
    const refused = posts.filter((p) => /did not work|older sign-in link/.test(p)).map((p) => p.split("\n")[0]);
    assert.ok(
      refused.length === 0 && read,
      `the owner wrote "${words}" while the agent waited for the sign-in: ${refused.length ? `it told them ${refused.map((p) => `"${p}"`).join(", then ")}` : "it said nothing wrong"}, ` +
        `and once it runs it ${read ? "reads" : "never reads"} what they wrote`,
    );
    assert.deepEqual(logins, [[code(1)]], "the one link, and the one code");
  });
}
