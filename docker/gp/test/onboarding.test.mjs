// gp onboarding (onboarding.mjs): the questions the order service's config carries, the answers the agent takes from its owner, and the note that tells the agent to ask. A volume is made new for each
// test. The questions are held to the shape the service holds them to, and an onboarding that was begun goes on with the questions it began with.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeOrder } from "./fake-order.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-onboarding-"));
process.env.GP_DATA = data;
// These tests are of an image with no browser tools: an image that has them (Ripper's, which names the script in its environment) would add the `chrome` entry to Claude's file.
delete process.env.GP_CHROME_MCP_JS;
const { L } = await import("../layout.mjs");
const { hosted } = await import("../hosted.mjs");
const { onboarding, onboardingFrom, onboardingNote, ANSWERS_FILE } = await import("../onboarding.mjs");
const { nextNote } = await import("../watch.mjs");
const { GpError, makeOut } = await import("../out.mjs");
const { readJson, writeJson } = await import("../files.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const reset = () => readdirSync(data).forEach((f) => rmSync(join(data, f), { recursive: true, force: true }));
const publicHost = async () => [{ address: "93.184.216.34" }];
const QS = { version: "v1", intro: "Welcome. A few questions first.", questions: [{ id: "name", text: "What should I call you?" }, { id: "goal", text: "What do you want your videos to do?\nBe as specific as you like." }], done: "Thank you. I have what I need." };

async function gp(argv, stdin = "") {
  const [so, se] = [[], []];
  const out = makeOut({ write: (t) => so.push(t) }, { write: (t) => se.push(t) });
  let code = 0;
  try {
    code = await onboarding(argv, out, { stdin: () => stdin });
  } catch (err) {
    if (!(err instanceof GpError)) throw err;
    out.error(err.code, err.message);
    code = err.exitCode;
  }
  const stdout = so.join("");
  return { code, stdout, error: /^GP_ERROR=(.*)$/m.exec(stdout)?.[1], kv: (k) => new RegExp(`^GP_${k}=(.*)$`, "m").exec(stdout)?.[1], json: () => JSON.parse(stdout) };
}
const keep = (q = QS) => writeJson(L.onboarding, q, 0o600);

test("the questions are held to the shape: four fields, 1 to 20 questions, plain ids, texts of 1 to 2000 characters, no control character but a line break", () => {
  assert.deepEqual(onboardingFrom({ ...QS, extra: "x", questions: [{ id: "a", text: " Q? ", other: 1 }] }), { version: "v1", intro: QS.intro, questions: [{ id: "a", text: "Q?" }], done: QS.done });
  assert.deepEqual(onboardingFrom(QS).questions[1].text, "What do you want your videos to do?\nBe as specific as you like.");
  const bad = [
    null, [], "x", {}, { ...QS, version: "" }, { ...QS, version: "v".repeat(65) }, { ...QS, intro: " " }, { ...QS, done: undefined }, { ...QS, intro: "x".repeat(2001) },
    { ...QS, questions: [] }, { ...QS, questions: Array.from({ length: 21 }, (_, i) => ({ id: `q${i}`, text: "Q" })) },
    { ...QS, questions: [{ id: "a b", text: "Q" }] }, { ...QS, questions: [{ id: "", text: "Q" }] }, { ...QS, questions: [{ id: "a", text: "" }] },
    { ...QS, questions: [{ id: "a", text: "Q" }, { id: "a", text: "R" }] }, { ...QS, questions: [{ id: "a", text: "Q\u0000" }] }, { ...QS, questions: [{ id: "a", text: "Q\u001b[0m" }] },
    { ...QS, questions: [{ id: "a", text: "\ud800" }] }, { ...QS, questions: "x" }, { ...QS, questions: [null] },
  ];
  for (const b of bad) assert.equal(onboardingFrom(b), null, JSON.stringify(b)?.slice(0, 80));
  assert.equal(onboardingFrom({ ...QS, questions: Array.from({ length: 20 }, (_, i) => ({ id: `q${i}`, text: "Q" })) }).questions.length, 20);
});

test("the config's questions are kept for the onboarding, and questions that are not of the shape are none and stop nothing", async () => {
  reset();
  const s = await fakeOrder();
  s.onboarding = QS;
  const out = makeOut({ write() {} }, { write() {} });
  assert.equal(await hosted(["start"], out, { env: { GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin }, lookup: publicHost }), 0);
  assert.deepEqual(readJson(L.onboarding), QS);
  assert.equal(statSync(L.onboarding).mode & 0o777, 0o600);
  s.onboarding = { version: "v2", questions: "none" };
  assert.equal(await hosted(["sync"], out, { env: {}, lookup: publicHost }), 0, "a config with questions that are not questions is a config with none");
  assert.deepEqual(readJson(L.onboarding), QS, "and the questions that were kept stay");
  s.onboarding = null;
  assert.equal(await hosted(["sync"], out, { env: {}, lookup: publicHost }), 0);
  assert.deepEqual(readJson(L.onboarding), QS);
  s.onboarding = { ...QS, version: "v2", intro: "A new intro." };
  await hosted(["sync"], out, { env: {}, lookup: publicHost });
  assert.equal(readJson(L.onboarding).version, "v2", "new questions are kept for an onboarding that has not been begun");
  await s.close();
});

test("with no questions there is no onboarding, and nothing to ask", async () => {
  reset();
  assert.equal((await gp(["status"])).kv("ONBOARDING"), "none");
  const n = await gp(["next"]);
  assert.deepEqual([n.code, n.kv("ONBOARDING")], [0, "none"]);
  assert.deepEqual((await gp(["next", "--json"])).json(), { state: "none" });
  assert.equal((await gp(["answer", "name"], "Ana")).error, "no-onboarding");
  assert.equal(onboardingNote({ since: "t1", hosted: true }), null);
});

test("the questions come one at a time, the intro with the first, and the answers are kept as the owner's words", async () => {
  reset();
  keep();
  const status0 = await gp(["status"]);
  assert.deepEqual([status0.kv("ONBOARDING"), status0.kv("ONBOARDING_ANSWERED"), status0.kv("ONBOARDING_TOTAL"), status0.kv("ONBOARDING_VERSION")], ["pending", "0", "2", "v1"]);
  const first = (await gp(["next", "--json"])).json();
  assert.deepEqual(first, { state: "pending", index: 1, total: 2, id: "name", text: "What should I call you?", intro: QS.intro });
  const a1 = await gp(["answer", "name"], "  Ana\r\n");
  assert.deepEqual([a1.code, a1.kv("ONBOARDING_ANSWERED"), a1.kv("ONBOARDING_REMAINING")], [0, "1", "1"]);
  const second = (await gp(["next", "--json"])).json();
  assert.deepEqual(second, { state: "pending", index: 2, total: 2, id: "goal", text: QS.questions[1].text }, "no intro again, and the text keeps its line break in json");
  const plain = await gp(["next"]);
  assert.equal(plain.kv("ONBOARDING_ID"), "goal");
  assert.equal(plain.kv("ONBOARDING_TEXT"), "What do you want your videos to do? Be as specific as you like.", "the plain form is one line");
  assert.equal((await gp(["status"])).kv("ONBOARDING"), "pending");
  await gp(["answer", "goal"], "Get me clients.\nShort ones.");
  const end = (await gp(["next", "--json"])).json();
  assert.deepEqual(end, { state: "done", closing: QS.done, answers: ANSWERS_FILE() });
  const file = readFileSync(ANSWERS_FILE(), "utf8");
  assert.match(file, /^# What your owner said when they were onboarded/);
  assert.match(file, /## What should I call you\?\n\nAna\n\n## What do you want your videos to do\? Be as specific as you like\.\n\nGet me clients\.\nShort ones\.\n$/);
  assert.equal(statSync(ANSWERS_FILE()).mode & 0o777, 0o600);
  const st = (await gp(["status"]));
  assert.deepEqual([st.kv("ONBOARDING"), st.kv("ONBOARDING_ANSWERED")], ["done", "2"]);
  assert.equal((await gp(["next"])).kv("ONBOARDING"), "done");
});

test("an answer that is not one is refused, and an answer can be given again", async () => {
  reset();
  keep();
  for (const [argv, stdin, error] of [
    [["answer", "nope"], "x", "unknown-question"], [["answer", "name"], "  \n", "empty-answer"], [["answer", "name"], "x".repeat(4001), "answer-too-long"],
    [["answer"], "x", "usage"], [["answer", "a b"], "x", "usage"], [["answer", "name", "extra"], "x", "usage"], [["next", "extra"], "", "usage"], [["status", "x"], "", "usage"], [["other"], "", "usage"], [[], "", "usage"],
  ]) assert.equal((await gp(argv, stdin)).error, error, argv.join(" "));
  assert.equal(existsSync(L.onboardingState) ? Object.keys(readJson(L.onboardingState).answers).length : 0, 0, "nothing was kept for any of them");
  await gp(["answer", "name"], "Ana");
  await gp(["answer", "name"], "Anna");
  assert.equal(readJson(L.onboardingState).answers.name.text, "Anna");
  assert.equal((await gp(["answer", "name"], "x".repeat(4000))).code, 0, "4000 characters are allowed");
});

test("an onboarding that was begun goes on after a restart, with the questions it began with", async () => {
  reset();
  keep();
  await gp(["answer", "name"], "Ana");
  keep({ ...QS, version: "v2", intro: "Another intro.", questions: [{ id: "x", text: "A new question?" }] });
  const n = (await gp(["next", "--json"])).json();
  assert.deepEqual([n.id, n.version], ["goal", undefined], "the next question is the begun onboarding's own");
  assert.equal(n.intro, undefined);
  await gp(["answer", "goal"], "clients");
  assert.equal((await gp(["next", "--json"])).json().state, "done");
  keep({ ...QS, version: "v3" });
  assert.equal((await gp(["status"])).kv("ONBOARDING"), "done", "an onboarding that is done stays done");
});

test("the agent is told to ask once at each start until the onboarding is done, only a hosted agent with questions, and after a handoff note but before an update's", () => {
  reset();
  keep();
  assert.equal(onboardingNote({ since: "t1", hosted: false }), null, "an agent no order service made is not onboarded");
  mkdirSync(join(data, ".gp"), { recursive: true });
  writeJson(L.config, { owner: "ab".repeat(32) });
  const n = onboardingNote({ since: "t1", hosted: true });
  assert.equal(n.key, "onboarding v1 t1");
  assert.match(n.text, /^\[GHOST Protocol\] You are to onboard your operator \(their Buzz key is (ab){32}; your Buzz tool `dm` with that key opens/);
  assert.match(n.text, /You have not started: begin with `gp onboarding next`/);
  assert.match(n.text, /`gp onboarding answer <id>` with their words on stdin/);
  writeJson(L.config, {});
  assert.equal(onboardingNote({ since: "t1", hosted: true }), null, "settings that name no owner: nobody to ask");
  writeJson(L.config, { owner: "ab".repeat(32) });
  n.mark();
  assert.equal(onboardingNote({ since: "t1", hosted: true }), null, "not again in the same start");
  assert.equal(onboardingNote({ since: "t2", hosted: true }).key, "onboarding v1 t2", "again after a restart");
  const st = readJson(L.onboardingState);
  writeJson(L.onboardingState, { ...st, answers: { name: { text: "Ana", at: "t" } } }, 0o600);
  assert.match(onboardingNote({ since: "t2", hosted: true }).text, /You have asked 1 of 2 and they answered them: go on with `gp onboarding next`/);
  writeJson(L.onboardingState, { ...readJson(L.onboardingState), done_at: "2026-12-02T00:00:00Z" }, 0o600);
  assert.equal(onboardingNote({ since: "t3", hosted: true }), null, "never once it is done");
});

test("the watch gives the onboarding note first, then the update's, and the agent-state's own time is the start it is given at", () => {
  reset();
  writeJson(L.hosted, { order_url: "https://orders.test", agent_pubkey: "cd".repeat(32), booted_at: "t" });
  writeJson(L.config, { owner: "ab".repeat(32) });
  writeFileSync(L.agentState, "running 2026-12-02T05:00:00Z\n");
  writeJson(L.updateAvailable, { version: "9.9.9" }, 0o644);
  writeJson(L.owner, { schema: 1, updates: "ask" }); // this owner wants to be asked before an update (autoupdate.test.mjs has the default)
  assert.match(nextNote({ current: "1.0.0", helper: true }).text, /Version 9\.9\.9 of GHOST Protocol is out/, "no questions: the update's note");
  keep();
  const n = nextNote({ current: "1.0.0", helper: true });
  assert.equal(n.key, "onboarding v1 2026-12-02T05:00:00Z");
  n.mark();
  assert.match(nextNote({ current: "1.0.0", helper: true }).text, /Version 9\.9\.9/, "told once, the update's note follows");
  writeFileSync(L.agentState, "running 2026-12-02T06:00:00Z\n");
  assert.equal(nextNote({ current: "1.0.0", helper: true }).key, "onboarding v1 2026-12-02T06:00:00Z", "a restart tells it again");
});

test("the machine's own Zernio key is kept for the skill that posts, readable by the agent's user alone, never printed, and gone when the service says none", async () => {
  reset();
  const s = await fakeOrder();
  s.zernioKey = "zk-test-" + "ab".repeat(12);
  const so = [];
  const out = makeOut({ write: (t) => so.push(t) }, { write: (t) => so.push(t) });
  assert.equal(await hosted(["start"], out, { env: { GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin }, lookup: publicHost }), 0);
  assert.equal(readFileSync(L.zernioKey, "utf8"), `${s.zernioKey}\n`);
  assert.equal(statSync(L.zernioKey).mode & 0o777, 0o600);
  assert.ok(!so.join("").includes(s.zernioKey), "the key is not printed");
  s.zernioKey = "zk-test-" + "cd".repeat(12);
  await hosted(["sync"], out, { env: {}, lookup: publicHost });
  assert.equal(readFileSync(L.zernioKey, "utf8"), `zk-test-${"cd".repeat(12)}\n`, "a new key replaces it");
  for (const bad of ["short", "has space in it 0123456789", 12, "x".repeat(401)]) {
    s.zernioKey = bad;
    await assert.rejects(hosted(["sync"], out, { env: {}, lookup: publicHost }), (e) => e.code === "bad-config" && !String(e.message).includes(String(bad)));
  }
  assert.equal(readFileSync(L.zernioKey, "utf8"), `zk-test-${"cd".repeat(12)}\n`, "a key that is not one changes nothing");
  s.zernioKey = null;
  await hosted(["sync"], out, { env: {}, lookup: publicHost });
  assert.equal(existsSync(L.zernioKey), false);
  await s.close();
});

test("Zernio's tools are an entry of the user-level MCP servers, with the key as the bearer, and nothing else of the file changes", async () => {
  reset();
  const { setZernioTools, ZERNIO_MCP_URL } = await import("../zernio.mjs");
  const file = join(data, "claude-test.json");
  assert.equal(setZernioTools(null, { file }), false, "no file and no key: nothing is made");
  assert.equal(existsSync(file), false);
  const key = "zk-test-" + "ab".repeat(12);
  assert.equal(setZernioTools(key, { file }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { mcpServers: { zernio: { type: "http", url: ZERNIO_MCP_URL, headers: { Authorization: `Bearer ${key}` } } } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(ZERNIO_MCP_URL, "https://mcp.zernio.com/mcp");
  assert.equal(setZernioTools(key, { file }), false, "the same key writes nothing");
  writeFileSync(file, JSON.stringify({ numStartups: 7, projects: { "/data": { a: 1 } }, mcpServers: { other: { type: "stdio", command: "x" }, zernio: { type: "http", url: "https://old.test", headers: {} } } }));
  assert.equal(setZernioTools(key, { file }), true, "an entry that is not the one is replaced");
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([after.numStartups, after.projects, after.mcpServers.other], [7, { "/data": { a: 1 } }, { type: "stdio", command: "x" }]);
  assert.equal(after.mcpServers.zernio.headers.Authorization, `Bearer ${key}`);
  assert.equal(setZernioTools(null, { file }), true);
  const gone = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([gone.mcpServers, gone.numStartups], [{ other: { type: "stdio", command: "x" } }, 7], "the key goes, and the others stay");
  writeFileSync(file, JSON.stringify({ mcpServers: { zernio: { type: "http", url: ZERNIO_MCP_URL, headers: { Authorization: `Bearer ${key}` } } } }));
  setZernioTools(null, { file });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {}, "no servers left: no empty list");
  for (const bad of ["not json", "[1]", "null"]) {
    writeFileSync(file, bad);
    assert.equal(setZernioTools(key, { file }), false, `a file that is ${bad} is left alone`);
    assert.equal(readFileSync(file, "utf8"), bad);
  }
});

test("a boot with a Zernio key puts the tools in Claude's file, and a sync with none takes them out", async () => {
  reset();
  const s = await fakeOrder();
  s.zernioKey = "zk-test-" + "ab".repeat(12);
  const out = makeOut({ write() {} }, { write() {} });
  await hosted(["start"], out, { env: { GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin }, lookup: publicHost });
  assert.equal(JSON.parse(readFileSync(L.claudeJson, "utf8")).mcpServers.zernio.headers.Authorization, `Bearer ${s.zernioKey}`);
  s.zernioKey = null;
  await hosted(["sync"], out, { env: {}, lookup: publicHost });
  // Trend Tracker's tools (the order service's, no key of the machine's) stay: only Zernio's entry goes with its key.
  assert.deepEqual(JSON.parse(readFileSync(L.claudeJson, "utf8")).mcpServers, { trendtrack: { type: "stdio", command: "gp", args: ["ads", "trendtrack"] } });
  await s.close();
});
