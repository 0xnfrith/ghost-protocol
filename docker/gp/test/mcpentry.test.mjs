// The user-level MCP entries of Claude's own file (mcpentry.mjs): the profile tool's server name, and the entries this image takes out only when they are exactly the ones it wrote.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-mcpentry-"));
process.env.GP_DATA = data;
const { GP_ROOT } = await import("../paths.mjs");
const { DEFAULT_PROFILE_SERVER, profileServerName, removeMcpEntryIfOurs, retireTrendTrackerTools, setProfileTool, setTrendTrackerTools } = await import("../mcpentry.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const file = join(data, "claude.json");
const read = () => JSON.parse(readFileSync(file, "utf8"));
const PROFILE = { type: "stdio", command: "gp", args: ["profile", "mcp"] };
const TT = { type: "stdio", command: "gp", args: ["ads", "trendtrack"] };

test("the profile tool's server is named by GP_PROFILE_SERVER, and any name that is not one of this image's to give is the default, said once in the log", () => {
  const said = [];
  const note = (l) => said.push(l);
  assert.equal(profileServerName({}, note), "buzz-megatech");
  assert.equal(profileServerName({ GP_PROFILE_SERVER: "" }, note), "buzz-megatech");
  assert.equal(profileServerName({ GP_PROFILE_SERVER: "  " }, note), "buzz-megatech");
  assert.equal(said.length, 0, "no word where none was asked");
  for (const ok of ["ab", "buzz-profile", "a1-b2-c3", "x".repeat(40), " my-profile "]) assert.equal(profileServerName({ GP_PROFILE_SERVER: ok }, note), ok.trim(), ok);
  assert.equal(said.length, 0);
  // A hosted agent's server keeps a name that the checks on its tools read.
  const matcher = new RegExp(JSON.parse(readFileSync(join(GP_ROOT, "hooks", "hooks.json"), "utf8")).hooks.PreToolUse.find((e) => e.hooks[0].command.endsWith('/hosted-guard"')).matcher);
  for (const [want, got] of [["buzz-profile", "buzz-megatech"], [`my-${DEFAULT_PROFILE_SERVER}`, `my-${DEFAULT_PROFILE_SERVER}`], ["", "buzz-megatech"]]) {
    const name = profileServerName({ GP_PROFILE_SERVER: want }, () => {}, true);
    assert.equal(name, got);
    assert.match(`mcp__${name}__delete_note`, matcher);
  }
  const bad = ["a", "Upper", "has space", "under_score", "1abc", "-abc", "abc-", "x".repeat(41), "chrome", "trendtrack", "zernio", "a/b", "a.b", "é-name", "buzz\nprofile"];
  for (const b of bad) assert.equal(profileServerName({ GP_PROFILE_SERVER: b }, note), DEFAULT_PROFILE_SERVER, JSON.stringify(b));
  assert.equal(said.length, bad.length);
  assert.ok(said.every((l) => /GP_PROFILE_SERVER is not a name/.test(l)));
  assert.ok(said.every((l) => !l.includes("Upper") && !l.includes("under_score")), "the log line does not repeat the value");
});

test("the profile tool's entry goes under its server's name, and a volume that moves to another name loses only the entry this image wrote before, under the default or the old name", () => {
  rmSync(file, { force: true });
  assert.equal(setProfileTool(true, { file }), true);
  assert.deepEqual(read(), { mcpServers: { "buzz-megatech": PROFILE } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(setProfileTool(true, { file }), false, "already there");
  // the name of earlier versions goes for the default's, so the agent never has the tool twice
  writeFileSync(file, JSON.stringify({ mcpServers: { "gp-profile": PROFILE } }));
  assert.equal(setProfileTool(true, { file }), true);
  assert.deepEqual(read(), { mcpServers: { "buzz-megatech": PROFILE } });
  // the move: the default's entry goes, the named one comes, everything else stays
  writeFileSync(file, JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" }, "buzz-megatech": PROFILE, "gp-profile": PROFILE } }));
  assert.equal(setProfileTool(true, { name: "buzz-profile", file }), true);
  assert.deepEqual(read(), { theme: "dark", mcpServers: { other: { command: "x" }, "buzz-profile": PROFILE } });
  assert.equal(setProfileTool(true, { name: "buzz-profile", file }), false, "a second start changes nothing");
  // a default entry the owner changed is the owner's
  writeFileSync(file, JSON.stringify({ mcpServers: { "gp-profile": { ...PROFILE, args: ["profile", "mcp", "--mine"] } } }));
  assert.equal(setProfileTool(true, { name: "buzz-profile", file }), true);
  assert.deepEqual(read().mcpServers, { "gp-profile": { ...PROFILE, args: ["profile", "mcp", "--mine"] }, "buzz-profile": PROFILE });
  // and off
  assert.equal(setProfileTool(false, { name: "buzz-profile", file }), true);
  assert.deepEqual(Object.keys(read().mcpServers), ["gp-profile"]);
  // a file that is not JSON is left alone
  writeFileSync(file, "not json");
  assert.equal(setProfileTool(true, { name: "buzz-profile", file }), false);
  assert.equal(readFileSync(file, "utf8"), "not json");
});

test("an entry is taken out only when it is exactly the one this image writes", () => {
  rmSync(file, { force: true });
  assert.equal(removeMcpEntryIfOurs("trendtrack", TT, { file }), false, "no file");
  writeFileSync(file, "not json");
  assert.equal(retireTrendTrackerTools({ file }), false);
  assert.equal(readFileSync(file, "utf8"), "not json");
  writeFileSync(file, "[]");
  assert.equal(retireTrendTrackerTools({ file }), false);
  writeFileSync(file, JSON.stringify({ mcpServers: { trendtrack: { ...TT, args: ["ads", "trendtrack", "--x"] } } }));
  assert.equal(retireTrendTrackerTools({ file }), false, "a changed entry is the owner's");
  writeFileSync(file, JSON.stringify({ mcpServers: { trendtrack: { ...TT, env: { A: "1" } } } }));
  assert.equal(retireTrendTrackerTools({ file }), false, "so is one with a key more");
  assert.deepEqual(Object.keys(read().mcpServers.trendtrack).sort(), ["args", "command", "env", "type"]);
  writeFileSync(file, JSON.stringify({ a: 1, mcpServers: { x: { command: "y" } } }));
  assert.equal(retireTrendTrackerTools({ file }), false, "no entry");
  setTrendTrackerTools(true, { file });
  assert.equal(retireTrendTrackerTools({ file }), true);
  assert.deepEqual(read(), { a: 1, mcpServers: { x: { command: "y" } } });
  rmSync(file);
  setTrendTrackerTools(true, { file });
  assert.equal(retireTrendTrackerTools({ file }), true);
  assert.ok(!("mcpServers" in read()), "no empty list of servers is left");
  assert.ok(existsSync(file));
});
