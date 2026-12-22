// backup.mjs and age.mjs: the agent packed for a backup holds the named list and no secret, encrypted to the backup
// recipient; a backup unpacks into a new folder, and a pack that holds anything but plain files on the list is refused.
// Made-up values only: every secret planted here is a marker string, and the test reads the whole opened pack for each.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { randomBytes } from "node:crypto";

const data = mkdtempSync(join(tmpdir(), "gp-backup-"));
const scratch = mkdtempSync(join(tmpdir(), "gp-backup-out-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { collect, inList, pack, unpack, backup } = await import("../backup.mjs");
const { decryptStream, encryptStream, newIdentity, recipientOf } = await import("../age.mjs");
test.after(() => { rmSync(data, { recursive: true, force: true }); rmSync(scratch, { recursive: true, force: true }); });

const put = (rel, text) => { mkdirSync(dirname(join(data, rel)), { recursive: true }); writeFileSync(join(data, rel), text); };
const ID = newIdentity();
const RCP = recipientOf(ID);

// What a box keeps that is not a secret, and must come back.
const KEEP = {
  "work/agent/CLAUDE.md": "# Core Memory\n",
  "work/agent/notes/plan.md": "the plan\n",
  "work/media/raw/clip.txt": "a clip\n",
  "work/repos/site/.git/config": "[remote \"origin\"]\n\turl = https://github.com/example/site.git\n",
  "work/repos/site/index.html": "<p>hi</p>\n",
  ".claude/CLAUDE.md": "owner notes\n",
  ".claude/settings.json": "{\"model\":\"x\"}\n",
  ".claude/rules/house.md": "a rule\n",
  ".claude/skills/brand/SKILL.md": "a skill\n",
  ".claude/workflows/weekly.js": "export const meta = {}\n",
  ".claude/projects/-data-work-agent/memory/MEMORY.md": "- a memory\n",
  ".claude/projects/-data-work-agent/memory/user-likes.md": "likes tea\n",
  ".gp/onboarding-state.json": "{}\n",
  ".gp/profile.json": "{\"name\":\"Ada\"}\n",
};
// Every known place a secret lives, and a new file GHOST Protocol has not named yet. Each holds its own marker.
const SECRETS = {
  ".gp/agent.key": 1, ".gp/claude-token": 2, ".gp/zernio-key": 3, ".gp/auth-tag": 4, ".gp/gh-tokens/repo": 5,
  ".gp/chrome-profile/Default/Cookies": 6, ".gp/chrome-profile/Default/Login Data": 7, ".gp/buzz/channel.log": 8,
  ".gp/a-new-file-nobody-named.json": 9, ".claude/.credentials.json": 10, ".claude.json": 11,
  ".claude/projects/-data-work-agent/0f1e.jsonl": 12, ".config/ghost-protocol/agent.json": 13, ".ssh/id_ed25519": 14,
  "work/agent/.env": 15, "work/agent/.env.local": 16, "work/repos/site/deploy.pem": 17, "work/scratch/id_rsa": 18,
  "work/desk/api_token.txt": 19, "work/desk/client_secret.json": 20, "work/desk/.netrc": 21, "work/desk/.git-credentials": 22,
  "work/repos/app/.git/config": 23, "work/repos/app/node_modules/x/index.js": 24, "work/.cache/x": 25,
  ".claude/plugins/p/key.txt": 26, ".gp/backup.json.bak": 27, "work/desk/passwords.csv": 28, "work/agent/.npmrc": 29,
};
const marker = (n) => `PLANTED-SECRET-${String(n).padStart(3, "0")}-${"x".repeat(8)}`;

test.before(() => {
  for (const [rel, text] of Object.entries(KEEP)) put(rel, text);
  for (const [rel, n] of Object.entries(SECRETS)) {
    put(rel, rel.endsWith(".git/config") ? `[remote "origin"]\n\turl = https://x-access-token:${marker(n)}@github.com/example/app.git\n` : `${marker(n)}\n`);
  }
  symlinkSync(join(data, ".gp/agent.key"), join(data, "work/agent/key-link"));
  writeFileSync(L.backup, JSON.stringify({ recipient: RCP }));
});

const open = async (file) => buffer(Readable.from([readFileSync(file)]).pipe(decryptStream(ID)));
const tarList = (tarFile) => execFileSync("tar", ["-tf", tarFile]).toString().split("\n").filter(Boolean).map((p) => p.replace(/\/$/, ""));

test("a pack holds the named list, and no planted secret anywhere in its bytes", async () => {
  const file = join(scratch, "one.age");
  const r = await pack({ out: file });
  assert.equal(r.state, "packed");
  assert.equal(readFileSync(file).subarray(0, 21).toString(), "age-encryption.org/v1");
  const plain = await open(file);
  for (const n of Object.values(SECRETS)) assert.ok(!plain.includes(marker(n)), `the pack holds secret ${n}`);
  writeFileSync(join(scratch, "one.tar"), plain);
  const names = tarList(join(scratch, "one.tar"));
  for (const rel of Object.keys(KEEP)) assert.ok(names.includes(rel), `the pack does not hold ${rel}`);
  for (const rel of Object.keys(SECRETS)) assert.ok(!names.includes(rel), `the pack holds ${rel}`);
  assert.ok(!names.includes("work/agent/key-link"), "the pack holds a link");
  assert.equal(r.files, Object.keys(KEEP).length);
  // The encrypted file holds no plain name either.
  assert.ok(!readFileSync(file).includes("MEMORY.md"));
});

test("list names each left-out file and why, and the git remote with a token in it", () => {
  const c = collect();
  const why = Object.fromEntries(c.leftOut.map((l) => [l.path, l.why]));
  assert.match(why["work/agent/.env"], /secret/);
  assert.match(why["work/repos/app/.git/config"], /password or a token/);
  assert.match(why["work/repos/app/node_modules"], /cache/);
  assert.match(why["work/agent/key-link"], /link/);
  assert.equal(why[".gp/agent.key"], undefined, "a file off the list is not walked at all");
});

test("a pack is off without a recipient, and makes no file", async () => {
  const kept = readFileSync(L.backup);
  rmSync(L.backup);
  try {
    const file = join(scratch, "off.age");
    assert.deepEqual(await pack({ out: file }), { state: "off" });
    assert.ok(!existsSync(file));
  } finally { writeFileSync(L.backup, kept); }
});

test("a pack never writes over a file that is there", async () => {
  const file = join(scratch, "there.age");
  writeFileSync(file, "x");
  await assert.rejects(pack({ out: file }), (e) => e.code === "bad-out");
});

test("a backup unpacks into a new folder, byte for byte", async () => {
  const file = join(scratch, "round.age");
  await pack({ out: file });
  const into = join(scratch, "restored");
  const r = await unpack({ in: file, into, identity: ID });
  assert.equal(r.files, Object.keys(KEEP).length);
  for (const [rel, text] of Object.entries(KEEP)) assert.equal(readFileSync(join(into, rel), "utf8"), text, rel);
  assert.ok(!existsSync(join(into, ".gp/agent.key")));
});

test("a backup for another identity, or a changed one, is refused and writes nothing", async () => {
  const file = join(scratch, "other.age");
  await pack({ out: file });
  const into = join(scratch, "other");
  await assert.rejects(unpack({ in: file, into, identity: newIdentity() }), (e) => e.code === "unpack-refused");
  const b = readFileSync(file);
  b[b.length - 20] ^= 1;
  writeFileSync(join(scratch, "changed.age"), b);
  await assert.rejects(unpack({ in: join(scratch, "changed.age"), into: join(scratch, "changed"), identity: ID }), (e) => e.code === "unpack-refused");
  assert.deepEqual(execFileSync("ls", ["-A", join(scratch, "changed")]).toString(), "");
});

// A tar made by hand, for the refusals.
function handTar(name, build) {
  const dir = mkdtempSync(join(scratch, `${name}-src-`));
  build(dir);
  const t = join(scratch, `${name}.tar`);
  execFileSync("tar", ["-cf", t, "-C", dir, ...execFileSync("ls", ["-A", dir]).toString().split("\n").filter(Boolean)]);
  return t;
}

test("unpack refuses a link, a path off the list, a climbing path and a secret's name", async () => {
  const cases = {
    link: (d) => { mkdirSync(join(d, "work")); symlinkSync("/etc/passwd", join(d, "work/x")); },
    offList: (d) => { mkdirSync(join(d, ".gp")); writeFileSync(join(d, ".gp/agent.key"), "k"); },
    profile: (d) => { mkdirSync(join(d, ".bashrc.d"), { recursive: true }); writeFileSync(join(d, ".bashrc"), "x"); },
    secretName: (d) => { mkdirSync(join(d, "work")); writeFileSync(join(d, "work/.env"), "x"); },
  };
  for (const [name, build] of Object.entries(cases)) {
    const t = handTar(name, build);
    const into = join(scratch, `into-${name}`);
    await assert.rejects(unpack({ in: t, into, plain: true }), (e) => e.code === "unpack-refused", name);
    assert.equal(execFileSync("ls", ["-A", into]).toString(), "", `${name} wrote something`);
  }
  // A climbing path, written with tar's own --transform.
  const d = mkdtempSync(join(scratch, "climb-"));
  mkdirSync(join(d, "work"));
  writeFileSync(join(d, "work/a"), "x");
  const t = join(scratch, "climb.tar");
  execFileSync("tar", ["-cf", t, "-C", d, "--transform", "s,^work/a,work/../../a,", "work/a"]);
  await assert.rejects(unpack({ in: t, into: join(scratch, "into-climb"), plain: true }), (e) => e.code === "unpack-refused");
});

test("unpack never writes into a folder that has something in it", async () => {
  const into = join(scratch, "full");
  mkdirSync(into);
  writeFileSync(join(into, "x"), "x");
  await assert.rejects(unpack({ in: join(scratch, "round.age"), into, identity: ID }), (e) => e.code === "bad-into");
});

test("the named list: the folders above an entry, and nothing beside it", () => {
  for (const p of ["work", "work/a/b", ".claude", ".claude/projects", ".claude/projects/x", ".claude/projects/x/memory/a.md", ".gp", ".gp/profile.json"]) assert.ok(inList(p), p);
  for (const p of [".gp/agent.key", ".claude/.credentials.json", ".claude.json", ".claude/projects/x/a.jsonl", ".bashrc", ".config/x", ".claude/plugins/x"]) assert.ok(!inList(p), p);
});

test("gp backup status and pack print what they did, and never the recipient or a path's bytes", async () => {
  const lines = [];
  const out = { header: () => {}, kv: (k, v) => lines.push(`GP_${k}=${v}`), log: (l) => lines.push(l), raw: () => {}, error: () => {} };
  assert.equal(await backup(["status"], out), 0);
  assert.ok(lines.includes("GP_BACKUP=on"));
  assert.equal(await backup(["pack", "--out", join(scratch, "cli.age")], out), 0);
  assert.ok(lines.includes("GP_BACKUP=packed"));
  assert.ok(!lines.join("\n").includes(RCP) && !lines.join("\n").includes(ID));
  for (const n of Object.values(SECRETS)) assert.ok(!lines.join("\n").includes(marker(n)));
});

test("age: Node's own encryption, at the chunk edges, opens again", async () => {
  for (const n of [0, 1, 65535, 65536, 65537, 200000]) {
    const p = randomBytes(n);
    const enc = await buffer(Readable.from([p]).pipe(encryptStream(RCP)));
    assert.deepEqual(await buffer(Readable.from([enc]).pipe(decryptStream(ID))), p, `${n}`);
  }
});

// With the age tool on the machine, its files and Node's open in each other (go install filippo.io/age/cmd/...@v1.2.1).
const AGE = ["/usr/bin/age", "/usr/local/bin/age", join(process.env.HOME ?? "", "go/bin/age")].find((p) => existsSync(p));
test("age: the age tool opens a pack, and Node opens what the age tool made", { skip: AGE ? false : "no age tool on this machine" }, async () => {
  const idFile = join(scratch, "id.txt");
  writeFileSync(idFile, ID + "\n");
  chmodSync(idFile, 0o600);
  const file = join(scratch, "tool.age");
  await pack({ out: file });
  const plain = execFileSync(AGE, ["-d", "-i", idFile, file], { maxBuffer: 1 << 30 });
  assert.deepEqual(plain, await open(file));
  writeFileSync(join(scratch, "p.bin"), randomBytes(70000));
  execFileSync(AGE, ["-r", RCP, "-o", join(scratch, "p.age"), join(scratch, "p.bin")]);
  assert.deepEqual(await open(join(scratch, "p.age")), readFileSync(join(scratch, "p.bin")));
});

test("a restore keeps the owner's settings, and the rules files GHOST Protocol wrote stay its own: a changed one is updated on the next start", async () => {
  const { readOwner, writeOwner } = await import("../owner.mjs");
  const { syncRules, PREFIX } = await import("../rules.mjs");
  const settings = writeOwner({ keeps: ["the owner's own decision, kept"] });
  const rules = join(data, ".claude", "rules");
  const record = join(data, ".gp", "rules.json");
  assert.equal(syncRules({ dir: rules, state: record, shipped: { "manners.md": "manners, version one\n" }, owner: {} }).state, "changed");
  const file = join(scratch, "owner-rules.age");
  await pack({ out: file });
  const into = join(scratch, "restored-owner-rules");
  await unpack({ in: file, into, identity: ID });
  assert.deepEqual(readOwner({ path: join(into, ".gp", "owner.json") }), settings, "the owner's settings read back the same");
  const restored = { dir: join(into, ".claude", "rules"), state: join(into, ".gp", "rules.json"), shipped: { "manners.md": "manners, version two\n" }, owner: {} };
  const control = join(scratch, "restored-owner-rules-control");
  cpSync(into, control, { recursive: true });
  const next = syncRules(restored);
  assert.deepEqual(next.wrote, [`${PREFIX}manners.md`], "still GHOST Protocol's: updated");
  assert.equal(readFileSync(join(restored.dir, `${PREFIX}manners.md`), "utf8"), "manners, version two\n");
  // Without the record the same file would be taken for the owner's and kept as it is: why the record is on the list.
  rmSync(join(control, ".gp", "rules.json"));
  const without = syncRules({ ...restored, dir: join(control, ".claude", "rules"), state: join(control, ".gp", "rules.json") });
  assert.deepEqual([without.wrote, without.kept], [[], [`${PREFIX}manners.md`]]);
});

test("what packs, unpacks: a hard-linked file, a project folder whose name reads like a secret, a non-ASCII name and a backslash in a name, with no UTF-8 locale", async () => {
  const { linkSync } = await import("node:fs");
  put("work/linked/one.md", "the same file, two names\n");
  linkSync(join(data, "work/linked/one.md"), join(data, "work/linked/two.md"));
  put(".claude/projects/fix-token-refresh/memory/notes.md", "a transcript's memory\n");
  put("work/résumé.md", "accented\n");
  put("work/back\\slash.md", "a backslash\n");
  put("work/new\nline.md", "a newline in its name\n");
  const listed = collect(data);
  assert.ok(listed.leftOut.some((l) => l.path === ".claude/projects/fix-token-refresh" && /secret/.test(l.why)), "the project folder is left out by the one name rule, as unpack would refuse it");
  const lang = process.env.LANG;
  const lcAll = process.env.LC_ALL;
  delete process.env.LANG;
  delete process.env.LC_ALL;
  try {
    const file = join(scratch, "names.age");
    await pack({ out: file });
    const into = join(scratch, "restored-names");
    const r = await unpack({ in: file, into, identity: ID });
    assert.equal(r.state, "unpacked");
    for (const [rel, text] of [["work/linked/one.md", "the same file, two names\n"], ["work/linked/two.md", "the same file, two names\n"], ["work/résumé.md", "accented\n"], ["work/back\\slash.md", "a backslash\n"], ["work/new\nline.md", "a newline in its name\n"]]) {
      assert.equal(readFileSync(join(into, rel), "utf8"), text, rel);
    }
    assert.ok(!existsSync(join(into, ".claude/projects/fix-token-refresh")));
  } finally {
    if (lang !== undefined) process.env.LANG = lang;
    if (lcAll !== undefined) process.env.LC_ALL = lcAll;
    rmSync(join(data, "work/linked"), { recursive: true, force: true });
    rmSync(join(data, ".claude/projects/fix-token-refresh"), { recursive: true, force: true });
    rmSync(join(data, "work/résumé.md"), { force: true });
    rmSync(join(data, "work/back\\slash.md"), { force: true });
    rmSync(join(data, "work/new\nline.md"), { force: true });
  }
});

test("a tar name is read back as tar escaped it, and one that is not UTF-8 or not of tar's escapes is refused", async () => {
  const { unescapeTarName } = await import("../backup.mjs");
  assert.equal(unescapeTarName("work/r\\303\\251sum\\303\\251.md"), "work/résumé.md");
  assert.equal(unescapeTarName("work/back\\\\slash.md"), "work/back\\slash.md");
  assert.equal(unescapeTarName("work/new\\nline"), "work/new\nline");
  assert.equal(unescapeTarName("work/bad\\377"), null, "not UTF-8");
  assert.equal(unescapeTarName("work/odd\\q"), null);
});
