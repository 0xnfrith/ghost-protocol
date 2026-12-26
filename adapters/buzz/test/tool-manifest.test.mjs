// The Tools manifest (scripts/tool-manifest.mjs, tools-manifest.json) and the skills it reads: every tool of GHOST Protocol's own
// servers, the Buzz channel and buzz-megatech, has a skill in the three-part form (description, body, human), served by its server.
// These checks hold it true:
//   - the committed manifest is what the generator prints (run `node scripts/tool-manifest.mjs --write` after a change);
//   - every skill has a one-line human, and names its tool, its server and the tool's fields, which match the tool's schema;
//   - a skill whose body changed since its human line was confirmed fails, until it is read again and stamped (--stamp);
//   - the no_skill lists only shrink: a tool there must be a real tool with no skill, and none may be added to the base's;
//   - each server serves the skills of the tools it lists.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { skillHandlers, uriOf } from "../src/channel-skills.mjs";
import { ALL_TOOLS } from "../src/channel-tools.mjs";
import { bodyStamp, parseSkillFile, restamp } from "../src/skill-file.mjs";
import { evalCases, manifest, MANIFEST, paramsOf, render, REPO, servers } from "../scripts/tool-manifest.mjs";
import { startFakeRelay } from "./fake-relay.mjs";
import { closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const built = await manifest();
const committed = readFileSync(MANIFEST, "utf8");
const skillFiles = built.servers.flatMap((s) => s.tools.filter((t) => t.skill).map((t) => ({ server: s.server, tool: t.tool, file: join(REPO, t.skill.file) })));

test("the committed manifest is what the generator prints: run node scripts/tool-manifest.mjs --write after a change", () => {
  assert.equal(committed, render(built));
});

test("it lists every tool each server can serve, from the server's own list, whatever features are on", async () => {
  const [channel, profile] = built.servers;
  assert.deepEqual(channel.tools.map((t) => t.tool), ["senders", "set_reminder", "list_reminders", "remove_reminder", "status", "agent_status"]);
  assert.deepEqual(channel.tools.map((t) => t.tool), ALL_TOOLS.map((t) => t.tool.name), "the channel's own list");
  assert.deepEqual(profile.tools.map((t) => t.tool), ["profile_update", "uploadStorage", "downloadStorage", "send_request"]);
  const st = await import("../../../docker/gp/storagetool.mjs");
  const { SEND_REQUEST } = await import("../../../docker/gp/plantools.mjs");
  const { TOOL } = await import("../../../docker/gp/profiletool.mjs");
  assert.deepEqual(profile.tools.map((t) => t.tool), [TOOL.name, ...st.TOOLS.map((t) => t.name), SEND_REQUEST.name], "buzz-megatech's own list");
  for (const s of await servers()) for (const { tool } of s.tools) assert.deepEqual(built.servers.find((x) => x.server === s.server).tools.find((t) => t.tool === tool.name).params, paramsOf(tool));
});

test("every tool has a skill, and every skill has its three parts, a one-line human, and names its tool, server and fields", async () => {
  const schemas = new Map((await servers()).flatMap((s) => s.tools.map(({ tool }) => [`${s.server}/${tool.name}`, tool])));
  for (const s of built.servers) {
    for (const t of s.tools) {
      if (s.no_skill.includes(t.tool)) {
        assert.equal(t.skill, null, `${t.tool} is in no_skill, so it has no skill file`);
        continue;
      }
      assert.ok(t.skill, `${s.server}/${t.tool} has a skill file (or is listed in no_skill)`);
    }
  }
  for (const { server, tool, file } of skillFiles) {
    const k = parseSkillFile(readFileSync(file, "utf8"));
    const where = `${server}/${tool}`;
    assert.equal(k.name, tool, `${where}: name`);
    assert.equal(k.tool, tool, `${where}: tool`);
    assert.equal(k.server, server, `${where}: server`);
    assert.ok(k.description && k.description.length >= 20, `${where}: a description, the line the harness reads`);
    assert.ok(k.human && k.human.length >= 20 && k.human.length <= 200, `${where}: a human line, one line of 20 to 200 characters, for a person`);
    assert.notEqual(k.human, k.description, `${where}: human is written for a person, not the harness's description again`);
    assert.ok(k.body.trim().length > 200, `${where}: a body the agent follows`);
    const schema = schemas.get(where);
    assert.deepEqual(k.fields, Object.keys(schema.inputSchema.properties ?? {}), `${where}: the fields are the tool's own, in order`);
    const first = k.body.slice(k.body.indexOf("## 1."), k.body.indexOf("## 2."));
    assert.match(first, /check that this skill and the tool agree/, `${where}: the first step is the check`);
    assert.ok(first.includes(k.fields.length === 0 ? "It must take no fields." : `exactly these fields: ${k.fields.map((f) => `\`${f}\``).join(", ")}`), `${where}: the first step names the fields`);
    for (const f of k.fields) assert.ok(k.body.slice(k.body.indexOf("## 2.")).includes(`\`${f}\``), `${where} says what ${f} does`);
    assert.ok(schema.description.includes(`skill://${server === "buzz-megatech" && tool.endsWith("Storage") ? "storage" : server}/${tool}`), `${where}: the tool's description sends the agent to its skill`);
  }
});

test("a skill's human line is confirmed for its body as it is: a changed body fails until it is read again and stamped", () => {
  for (const { server, tool, file } of skillFiles) {
    const k = parseSkillFile(readFileSync(file, "utf8"));
    assert.equal(
      k.humanStamp,
      bodyStamp(k.body),
      `${server}/${tool}: the skill's body changed since its human line was confirmed. Read the human line against the body, fix it if it is no longer true, then run node scripts/tool-manifest.mjs --stamp ${file}`,
    );
  }
  // The stamp follows the body, not the frontmatter, and a stamp is written only beside a human line.
  const text = "---\nname: x\nhuman: does x\ntool: x\n---\n# x\nbody\n";
  const stamped = restamp(text);
  assert.equal(parseSkillFile(stamped).humanStamp, bodyStamp("# x\nbody\n"));
  assert.equal(restamp(stamped), stamped, "stamping twice changes nothing");
  assert.notEqual(parseSkillFile(stamped.replace("body", "body changed")).humanStamp, bodyStamp("# x\nbody changed\n"), "a changed body no longer matches");
  assert.equal(parseSkillFile(stamped.replace("human: does x", "human: does x and y")).humanStamp, bodyStamp("# x\nbody\n"), "the human line is not in the hash");
  assert.throws(() => restamp("---\nname: x\n---\nbody\n"), /no human line/);
  assert.throws(() => parseSkillFile("---\nname: x\nhuman: one\n  and a second line\n---\nbody\n"), /not key: value/, "a human line never spans lines");
});

/** The base's manifest: the merge base with origin/main (or GP_TOOLS_BASE, a commit), or null when git has neither. */
function baseManifest() {
  const git = (...a) => execFileSync("git", ["-C", REPO, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  let base;
  try {
    base = process.env.GP_TOOLS_BASE || git("merge-base", "HEAD", "origin/main");
  } catch {
    return null;
  }
  try {
    return JSON.parse(git("show", `${base}:adapters/buzz/tools-manifest.json`));
  } catch {
    return { servers: [], first: true }; // the base has no manifest yet: this change brings it
  }
}

test("the no_skill lists only shrink: each name there is a tool with no skill, and none is added to the base's", (t) => {
  for (const s of built.servers) for (const name of s.no_skill) assert.ok(s.tools.some((x) => x.tool === name && x.skill === null), `${s.server}: ${name} in no_skill is a tool with no skill`);
  const base = baseManifest();
  if (!base) {
    // CI's checkout fetches the history (adapter-tests.yml), so there it always runs.
    if (process.env.CI) assert.fail("no base to compare the no_skill lists with: the checkout needs origin/main");
    t.skip("no origin/main in this clone, so the no_skill lists are not compared with a base");
    return;
  }
  for (const s of built.servers) {
    const was = base.servers.find((x) => x.server === s.server);
    if (!was) {
      assert.deepEqual(s.no_skill, [], `${s.server} is new: every one of its tools comes with its skill`);
      continue;
    }
    for (const name of s.no_skill) assert.ok(was.no_skill.includes(name), `${s.server}: ${name} was added to no_skill, which may only shrink: write its skill`);
    for (const tool of s.tools) if (!was.tools.some((x) => x.tool === tool.tool)) assert.ok(!s.no_skill.includes(tool.tool), `${s.server}: the new tool ${tool.tool} comes with its skill`);
  }
});

test("the vendor Buzz server's tool names are those of its pinned build", () => {
  const pin = readFileSync(join(REPO, "adapters/buzz/buzz-mcp.pin"), "utf8").match(/^commit=([0-9a-f]{40})$/m)[1];
  const [v] = built.vendor;
  assert.equal(v.server, "buzz");
  assert.equal(v.commit, pin);
  assert.ok(v.tools.length > 40 && v.tools.includes("send"), "the build's tools, send among them");
  assert.deepEqual(v.tools, [...v.tools].sort(), "sorted");
});

test("eval cases: a case's tool_used graders name its tool, and each grader gives its type, id, fact and whether it is scored", () => {
  const dir = tempDir("skill-evals");
  const c = join(dir, "buzz-megatech", "about-text");
  mkdirSync(join(c, "graders"), { recursive: true });
  writeFileSync(join(c, "prompt.md"), "---\nname: about-text\nruns: 3\n---\nYour owner writes:\n\"Say in your profile that you answer in English.\"\n");
  writeFileSync(join(c, "graders", "updates.md"), "---\ntype: tool_used\ntool: mcp__plugin_x_buzz-megatech__profile_update\ninput_match: '\"about\"'\n---\n");
  writeFileSync(join(c, "graders", "reads-the-skill.md"), "---\ntype: tool_used\ntool: Skill\ninput_match: 'profile_update'\narm: with-only\n---\n");
  writeFileSync(join(c, "graders", "no-name.md"), "---\ntype: tool_used\ntool: mcp__plugin_x_buzz-megatech__uploadStorage\nmax: 0\n---\n");
  writeFileSync(join(c, "graders", "says-so.md"), "---\ntype: llm\n---\nThe agent tells its owner\nthe profile is updated.\n");
  const [one] = evalCases("buzz-megatech", dir);
  assert.equal(one.name, "about-text");
  assert.equal(one.input, "Your owner writes: \"Say in your profile that you answer in English.\"", "the input, in one line");
  assert.deepEqual(new Set(one.tools), new Set(["profile_update", "uploadStorage"]));
  assert.deepEqual(
    one.graders.map(({ type, id, fact, not_scored }) => ({ type, id, fact, not_scored })),
    [
      { type: "tool check", id: "no-name", fact: "does not call uploadStorage", not_scored: false },
      { type: "tool check", id: "reads-the-skill", fact: "calls Skill with input matching profile_update", not_scored: true },
      { type: "LLM judge", id: "says-so", fact: "The agent tells its owner the profile is updated.", not_scored: false },
      { type: "tool check", id: "updates", fact: 'calls profile_update with input matching "about"', not_scored: false },
    ],
  );
  assert.deepEqual(evalCases("buzz-channel", dir), [], "a server with no cases");
});

test("with no eval case yet, every tool shows an empty list: not evaluated", () => {
  for (const s of built.servers) for (const t of s.tools) assert.ok(Array.isArray(t.evals), `${t.tool}: evals is a list`);
});

test("the channel serves the skill of each tool it lists, as a resource and a prompt, with the same text", () => {
  const names = ALL_TOOLS.map((t) => t.tool.name);
  const h = skillHandlers(names);
  assert.deepEqual(h.listResources().resources.map((r) => [r.uri, r.mimeType]), names.map((n) => [uriOf(n), "text/markdown"]));
  for (const n of names) {
    const text = readFileSync(join(REPO, "adapters/buzz/skills", `${n}.md`), "utf8");
    assert.equal(h.readResource(uriOf(n)).contents[0].text, text);
    assert.equal(h.getPrompt(n).messages[0].content.text, text);
  }
  assert.throws(() => h.readResource("skill://buzz-channel/other"), /no resource/);
  assert.throws(() => skillHandlers(["senders"]).readResource(uriOf("status")), /no resource/, "only the skills of the tools listed");
  const gap = skillHandlers(["senders", "no_such_tool"]);
  assert.deepEqual([gap.missing, gap.listResources().resources.map((r) => r.uri)], [["no_such_tool"], [uriOf("senders")]], "a skill that cannot be read is left out and named, and the rest are served");
});

test("buzz-megatech serves profile_update's skill always, and the storage skills with storage on", async () => {
  const { handlersFor } = await import("../../../docker/gp/profiletool.mjs");
  const off = await handlersFor({ storage: false, free: false });
  assert.deepEqual((await off.handlers["resources/list"]()).resources.map((r) => r.uri), ["skill://buzz-megatech/profile_update"]);
  assert.match(off.instructions, /skill:\/\/buzz-megatech\/profile_update/);
  await assert.rejects(off.handlers["resources/read"]({ uri: "skill://storage/uploadStorage" }), "no storage skill without storage");
  const on = await handlersFor({ storage: true, runStorage: async () => ({ content: [] }) });
  assert.deepEqual((await on.handlers["prompts/list"]()).prompts.map((p) => p.name), ["profile_update", "uploadStorage", "downloadStorage"]);
  const read = await on.handlers["resources/read"]({ uri: "skill://buzz-megatech/profile_update" });
  assert.equal(read.contents[0].text, readFileSync(join(REPO, "docker/gp/skills/profile_update.md"), "utf8"));
});

let relay;
before(async () => {
  relay = await startFakeRelay();
});
after(async () => {
  await closeAll();
  await relay.close();
});

test("over stdio, the channel lists its skills as resources and prompts, and its instructions send the agent to them", async () => {
  const dir = tempDir("tool-manifest");
  const reqs = relay.stats.reqs.length;
  const ch = await startChannel({ relayUrl: relay.url, key: identity(), env: { BUZZ_CHANNELS: "*", BUZZ_STATUS: "on", GP_INSTANCE_NAME: "t-agent", BUZZ_STATE_DIR: join(dir, "state"), BUZZ_LOG_FILE: join(dir, "channel.log") } });
  await waitFor(() => relay.stats.reqs.slice(reqs).length > 0, { what: "the channel's first request" });
  const tools = (await ch.client.listTools()).tools.map((t) => t.name);
  assert.deepEqual(tools, ["set_reminder", "list_reminders", "remove_reminder", "status", "agent_status"]);
  assert.deepEqual((await ch.client.listResources()).resources.map((r) => r.uri), tools.map(uriOf), "the skills of the tools listed, and no other");
  assert.deepEqual((await ch.client.listPrompts()).prompts.map((p) => p.name), tools);
  const read = await ch.client.readResource({ uri: uriOf("status") });
  assert.equal(read.contents[0].text, readFileSync(join(REPO, "adapters/buzz/skills/status.md"), "utf8"));
  assert.match(ch.client.getInstructions(), /skill:\/\/buzz-channel\/<tool> \(set_reminder, list_reminders, remove_reminder, status, agent_status\)/);
  await assert.rejects(ch.client.readResource({ uri: uriOf("senders") }), "senders is not listed, so neither is its skill");
});
