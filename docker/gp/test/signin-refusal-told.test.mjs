// The word that a Claude sign-in did not work, when the relay does not take it the first time: `gp claude signin-buzz`'s wait (signin.mjs), with its own relay tools, on a clock of its own. The relay and Claude's sign-in program are stand-ins.
//
// What the owner sees today: they paste a code that Claude refuses, and hear nothing. No word that it failed, and no new link either, until they write again by themselves.
// The promise: "a code that Claude does not take ... gets a fresh link", "so the owner is never left with a dead link" (docs/hosted.md:125), and "a relay that does not answer is tried again" (:128).
// The sequence: the owner's message is marked as handled before it is answered (signin.mjs:236-237). The code is refused, the link is dropped (:248), and the word that says so is posted once (:249). When that post fails, the error is only
// logged (:262-267): no message is owed, and with no link left the one that says "That link expired" (:227) cannot come either.
import { test } from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

const { wait, buzzTools, makeLogin } = await import("../signin.mjs");

const DM = "11111111-1111-4111-8111-111111111111";
const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const ownerKey = generateSecretKey();
const owner = getPublicKey(ownerKey);

/** The owner pastes a wrong code 10 seconds after the first link; what reaches them in the next `minutes`. `lost` is how many messages after the code the relay fails to take. */
async function wrongCode({ lost, minutes = 30 }) {
  let t = T0;
  const said = []; // what the owner wrote, as the relay keeps it
  const heard = []; // what reached the owner after their code
  const logs = [];
  class Relay {
    async open() {
      return this;
    }
    close() {}
    async publish(event) {
      if (said.length && lost-- > 0) throw new Error("could not reach the relay");
      if (said.length) heard.push({ after: t - said[0].created_at * 1000, text: event.content });
    }
    async query([{ since }]) {
      return said.filter((e) => e.created_at >= since);
    }
  }
  // Claude's sign-in program: it shows its link, and refuses the code it is given.
  const login = async (out, { stdin }) => {
    out.kv("CLAUDE_LOGIN_URL", "https://claude.ai/oauth/authorize?code=true&state=ST1");
    for await (const _ of stdin) break;
    throw new Error("claude-login-failed");
  };
  await wait({
    tools: buzzTools({ url: "wss://relay.test", secret: generateSecretKey(), authTag: null, owner, dm: async () => DM, Client: Relay }),
    startLogin: makeLogin({ login }),
    signedIn: () => t >= T0 + minutes * MINUTE, // The end of the test: somebody signs the agent in another way.
    owner,
    store: { load: () => ({}), save() {} },
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      if (!said.length && t >= T0 + 10_000) said.push(JSON.parse(JSON.stringify(finalizeEvent({ kind: 9, created_at: Math.floor(t / 1000), content: `WRONGCODE${"7".repeat(20)}#ST1`, tags: [["h", DM]] }, ownerKey))));
      await new Promise(setImmediate);
    },
    log: (l) => logs.push(l),
  });
  assert.ok(logs.includes("the code was not taken"), "the sign-in refused the code");
  return { logs, heard: heard.filter((m) => m.after < (minutes - 1) * MINUTE) };
}

test("an owner whose code is refused is told so within seconds", async () => {
  const { heard } = await wrongCode({ lost: 0 });
  assert.match(heard[0]?.text ?? "nothing", /^The Claude sign-in did not work/);
  assert.ok(heard[0].after < MINUTE);
});

test("an owner whose code is refused is told so too when the relay does not take the first message", async () => {
  const { heard, logs } = await wrongCode({ lost: 1 });
  assert.ok(logs.includes("could not reach the relay"), "one message did not get through");
  assert.ok(heard.length > 0, "the owner pasted a wrong code, the one message that says so did not get through, and in the 29 minutes after it they heard nothing: not that the code failed, and no new link");
  assert.ok(heard[0].after < 5 * MINUTE, `the owner heard only after ${Math.round(heard[0].after / MINUTE)} minutes`);
});
