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
const { LEFT_OUT_NAMED, collect, inList, leftOutReport, pack, unpack, backup } = await import("../backup.mjs");
const { gitHolds, gitKind, judgeName, nameJudge } = await import("../packrules.mjs");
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
  put(".claude/projects/-data-work-fix-token-refresh/memory/notes.md", "a project's memory\n");
  put("work/résumé.md", "accented\n");
  put("work/back\\slash.md", "a backslash\n");
  put("work/new\nline.md", "a newline in its name\n");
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
    for (const [rel, text] of [["work/linked/one.md", "the same file, two names\n"], ["work/linked/two.md", "the same file, two names\n"], ["work/résumé.md", "accented\n"], ["work/back\\slash.md", "a backslash\n"], ["work/new\nline.md", "a newline in its name\n"], [".claude/projects/-data-work-fix-token-refresh/memory/notes.md", "a project's memory\n"]]) {
      assert.equal(readFileSync(join(into, rel), "utf8"), text, rel);
    }
  } finally {
    if (lang !== undefined) process.env.LANG = lang;
    if (lcAll !== undefined) process.env.LC_ALL = lcAll;
    rmSync(join(data, "work/linked"), { recursive: true, force: true });
    rmSync(join(data, ".claude/projects/-data-work-fix-token-refresh"), { recursive: true, force: true });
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

// A data folder of its own, with a pack of it opened: { names, bytes, into, leftOut }.
let rooms = 0;
async function packed(build) {
  const root = join(scratch, `room-${rooms++}`);
  mkdirSync(join(root, "work"), { recursive: true });
  const write = (rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
  write("work/kept.md", "kept\n");
  await build(write, root);
  const file = `${root}.age`;
  const r = await pack({ out: file, data: root });
  const bytes = await open(file);
  writeFileSync(`${root}.tar`, bytes);
  const into = `${root}-restored`;
  await unpack({ in: file, into, identity: ID });
  return { root, into, bytes, names: tarList(`${root}.tar`), leftOut: r.leftOut, why: Object.fromEntries(r.leftOut.map((l) => [l.path, l.why])) };
}
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.com", "-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main", "-c", "advice.detachedHead=false", ...args], {
  cwd, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(scratch, "git-global") },
}).toString();

test("git's own tokens stay out wherever git keeps them: a submodule, a nested one, a bare repository, an extra header, a worktree's own config, and the reflog of a pull by URL", async () => {
  // Real repositories, made by git: the URL with the token in it is read from a folder on this machine (insteadOf), so nothing is sent anywhere.
  const source = join(scratch, "source");
  mkdirSync(source);
  git(source, "init", "-q");
  git(source, "commit", "-q", "--allow-empty", "-m", "one");
  const TOKEN = marker(501);
  const url = `https://someone:${TOKEN}@example.com/kit.git`;
  writeFileSync(join(scratch, "git-global"), `[url "file://${source}"]\n\tinsteadOf = ${url}\n`);
  const p = await packed((write, root) => {
    const repos = join(root, "work/repos");
    mkdirSync(repos, { recursive: true });
    git(repos, "clone", "-q", source, "app");
    const app = join(repos, "app");
    git(app, "submodule", "add", "-q", "--name", "libs/token-kit", url, "kit");
    git(app, "submodule", "add", "-q", "--name", "tokens", source, "colours");
    git(app, "commit", "-q", "-m", "kit");
    git(app, "branch", "fix-token-refresh");
    git(app, "worktree", "add", "-q", join(root, "work/worktrees/secret-santa"), "-b", "secrets");
    git(app, "worktree", "add", "-q", join(root, "work/worktrees/credentials"), "-b", "rotate");
    git(app, "config", "extensions.worktreeConfig", "true");
    git(join(root, "work/worktrees/secret-santa"), "config", "--worktree", "http.https://example.com/.extraHeader", `Authorization: Basic ${marker(502)}`);
    git(repos, "clone", "-q", "--bare", url, "mirror");
    git(repos, "clone", "-q", source, "header");
    git(join(repos, "header"), "config", "http.extraHeader", `X-Key: ${marker(503)}`);
    git(repos, "clone", "-q", source, "ssh");
    git(join(repos, "ssh"), "remote", "set-url", "origin", "ssh://git@example.com/app.git");
    git(repos, "clone", "-q", source, "pulled");
    git(source, "commit", "-q", "--allow-empty", "-m", "two");
    git(join(repos, "pulled"), "pull", "-q", url, "main");
    // The pull did leave the token in the reflog: this is what git does, not what this test wrote.
    assert.ok(readFileSync(join(repos, "pulled/.git/logs/HEAD"), "utf8").includes(TOKEN));
    write("work/repos/app/.git/modules/libs/token-kit/modules/deep/config", `[remote "o"]\n\turl = https://${marker(504)}@example.com/deep.git\n`);
  });
  assert.ok(!p.bytes.includes("PLANTED-SECRET"), "the pack holds a token");
  for (const rel of [
    // git copies a submodule's address into the repository's own config too.
    "work/repos/app/.gitmodules", "work/repos/app/.git/config", "work/repos/app/.git/modules/libs/token-kit/config", "work/repos/app/.git/modules/libs/token-kit/modules/deep/config", "work/repos/app/.git/worktrees/secret-santa/config.worktree",
    "work/repos/mirror/config", "work/repos/header/.git/config", "work/repos/pulled/.git/logs/HEAD", "work/repos/pulled/.git/logs/refs/heads/main",
  ]) assert.match(p.why[rel] ?? "", /password or a token/, `${rel} is named with its reason`);
  // What is somebody's work is there: a branch and a worktree with such a name, a submodule's files, and the config with an ssh address.
  for (const rel of [
    "work/repos/ssh/.git/config", "work/repos/ssh/.git/logs/HEAD", "work/repos/app/.git/refs/heads/fix-token-refresh", "work/repos/app/.git/refs/heads/secrets", "work/repos/app/.git/logs/refs/heads/secrets", "work/repos/app/.git/worktrees/secret-santa/HEAD",
    "work/repos/app/.git/worktrees/credentials/HEAD", "work/repos/app/.git/modules/tokens/config", "work/repos/app/.git/modules/tokens/refs/heads/main",
    "work/worktrees/secret-santa/.git", "work/repos/app/.git/modules/libs/token-kit/HEAD", "work/repos/mirror/HEAD", "work/repos/pulled/.git/config",
  ]) assert.ok(p.names.includes(rel), `the pack does not hold ${rel}`);
  assert.equal(git(join(p.into, "work/repos/ssh"), "remote", "get-url", "origin").trim(), "ssh://git@example.com/app.git", "the repository comes back with its remote");
  assert.match(git(join(p.into, "work/repos/app"), "branch", "--list"), /fix-token-refresh/);
});

test("what a git config holds: every way a password or a token is written in one, and what is none", () => {
  const T = marker(510);
  const holds = {
    "a password in a URL": `[remote "o"]\n\turl = https://a:${T}@example.com/x`,
    "a user name alone on https": `[remote "o"]\nurl=https://${T}@example.com/x`,
    "a user name on https with an empty password": `[remote "o"]\nurl=https://${T}:@example.com/x`,
    "the same with an encoded colon": `[remote "o"]\nurl=https://${T}%3A@example.com/x`,
    "an encoded colon": `[remote "o"]\n url = ssh://a%3A${T}@example.com/x`,
    "a password on ssh": `[remote "o"]\n url = ssh://a:${T}@example.com/x`,
    "a bare slash in the password": `[remote "o"]\n url = https://a:ab/${T}@example.com/x`,
    "a quoted value": `[remote "o"]\n url = "https://a:${T}@example.com/x"`,
    "quotes in the middle": `[remote "o"]\n url = https"://a:"${T}@example.com/x`,
    "a space in the password": `[remote "o"]\n url = "https://a:my ${T}@example.com/x"`,
    "a line that goes on in the next": `[remote "o"]\n url = https://a:abc\\\n${T}@example.com/x`,
    "Windows line ends": `[remote "o"]\r\n\turl = https://a:abc\\\r\n${T}@example.com/x\r\n`,
    "insteadOf's own URL": `[url "https://a:${T}@example.com/"]\n insteadOf = https://example.com/`,
    "an extra header": `[http]\n extraHeader = X: ${T}`,
    "an extra header for one address, in capitals": `[HTTP "https://example.com/"]\n\tEXTRAHEADER = AUTHORIZATION: basic ${T}`,
    "an extra header on its section's line": `[http] extraheader = X: ${T}`,
    "a token's key": `[github]\n token = ${T}`,
    "a password's key": `[sendemail]\n smtpPass = ${T}`,
    "a key with a dash": `[hub]\n oauth-token = ${T}`,
    "one that is commented out": `# token = ${T}`,
    "a proxy with no scheme": `[http]\n proxy = a:${T}@example.com:8080`,
    "a helper that writes it out": `[credential]\n helper = "!f() { echo username=a; echo password=${T}; }; f"`,
    "a helper's argument": `[credential]\n helper = other --token ${T}`,
    "a token in a URL's query": `[remote "o"]\n url = https://example.com/x.git?private_token=${T}`,
    "a token further on in a URL's query": `[remote "o"]\n url = "https://example.com/x.git?a=1&access_token="${T}`,
    "a header in a command": `[alias]\n x = "!curl -H \\"Authorization: Bearer ${T}\\" https://example.com"`,
    "a known kind of token anywhere": `[credential]\n username = ${["gh", "p_"].join("")}${"a1".repeat(18)}`,
  };
  for (const [what, text] of Object.entries(holds)) assert.equal(gitHolds("config", Buffer.from(text + "\n")), true, what);
  const none = {
    "an ssh address with a user name": "[remote \"o\"]\n url = ssh://git@example.com/x\n pushurl = git@example.com:x/y.git",
    "an https address": "[remote \"o\"]\n url = https://example.com:8443/@team/x.git",
    "git as the user name": "[remote \"o\"]\n url = https://git@example.com/x",
    "git as the user name, with an empty password": "[remote \"o\"]\n url = https://git:@example.com/x",
    "a branch, a filter and a path with such a name": "[branch \"fix-token-refresh\"]\n remote = origin\n merge = refs/heads/fix-token-refresh\n[filter \"secret\"]\n clean = clean-secrets\n[core]\n worktree = ../../../token-kit\n askPass = /usr/bin/ask",
    "a yes or no": "[http]\n sslCertPasswordProtected = true\n[transfer]\n credentialsInUrl = die",
    "a helper that takes it from elsewhere": "[credential \"https://example.com\"]\n helper = \n helper = \"!f() { echo username=a; echo \\\"password=$TOKEN\\\"; }; f\"\n helper = \"!f() { echo password=$(cat /run/x); }; f\"\n helper = /usr/local/bin/helper",
    "a query with none, or one taken from elsewhere": "[remote \"o\"]\n url = https://example.com/x?service=a&page=2\n[alias]\n x = \"!curl https://example.com/x?token=$TOKEN\"\n y = \"!curl 'https://example.com/x?token='\"",
    "a key with no value": "[github]\n token =\n[http]\n extraHeader =",
  };
  for (const [what, text] of Object.entries(none)) assert.equal(gitHolds("config", Buffer.from(text + "\n")), false, what);
  assert.equal(gitHolds("config", Buffer.concat([Buffer.from("[user]\n name = Andr"), Buffer.from([0xe9]), Buffer.from("\n")])), false, "a name that is not UTF-8 is read all the same");
  assert.equal(gitHolds("config", Buffer.concat([Buffer.from([0xe9]), Buffer.from(` = 1\n[http]\nextraheader = ${T}`)])), true);
  assert.equal(gitHolds("config", Buffer.from(`[http]\n extraheader = ${T}`, "utf16le")), null, "UTF-16 can't be judged");
  assert.equal(gitHolds("config", null), null, "too large can't be judged");
  assert.equal(gitKind("config", null), "maybe");
});

test("git's files that can't be judged stay out, and those a config names: an included one, a credential store, a cookie file, a private key", async () => {
  const T = marker(520);
  const p = await packed((write, root) => {
    write("work/repos/wide/.git/config", Buffer.from(`[http]\n extraheader = ${T}`, "utf16le"));
    write("work/repos/large/.git/config", `# ${"x".repeat(1024 * 1024)}\n`);
    write("work/repos/app/.git/config", "[include]\n\tpath = ../../../shared/git.inc\n[credential]\n\thelper = store --file ~/work/desk/signins\n[http]\n\tcookieFile = /nowhere/else\n[core]\n\tsshCommand = ssh -i " + join(root, "work/desk/deploy") + "\n");
    write("work/repos/home/.git/config", "[credential]\n\thelper = \"!git credential-store --file $HOME/work/desk/kept1\"\n\thelper = \"!git credential-store --file \\\"${HOME}/work/desk/kept2\\\"\"\n\thelper = \"!git credential-store --file=\\\"$HOME\\\"/work/desk/kept3\"\n[core]\n\tsshCommand = ssh -i $HOME/work/desk/kept4\n");
    for (const n of [1, 2, 3, 4]) write(`work/desk/kept${n}`, `${T}\n`);
    write("work/shared/git.inc", "[include]\n\tpath = more.inc\n");
    write("work/shared/more.inc", `[http]\n\textraHeader = X: ${T}\n`);
    write("work/shared/plain.inc", "[alias]\n\tst = status\n");
    write("work/desk/signins", `https://a:${T}@example.com\n`);
    write("work/desk/deploy", `${T}\n`);
    write(".gitconfig", "[include]\n\tpath = ~/work/shared/home.inc\n");
    write("work/shared/home.inc", `[github]\n\ttoken = ${T}\n`);
    write("work/dotfiles/.gitconfig-work", `[github]\n\ttoken = ${T}\n`);
    write("work/dotfiles/gitconfig", "[user]\n\tname = Ada\n");
    write("work/other/config", Buffer.from([0, 1, 2, 3])); // another program's
    write("work/repos/old/.git/remotes/origin", `URL: https://a:${T}@example.com/x\n`);
    write("work/repos/old/.git/git-crypt/keys/default", `${T}\n`);
  });
  assert.ok(!p.bytes.includes("PLANTED-SECRET"));
  assert.ok(!p.bytes.includes(Buffer.from("PLANTED", "utf16le")));
  for (const rel of ["work/repos/wide/.git/config", "work/repos/large/.git/config"]) assert.match(p.why[rel], /could not be checked/);
  for (const rel of ["work/shared/more.inc", "work/desk/signins", "work/desk/deploy", "work/desk/kept1", "work/desk/kept2", "work/desk/kept3", "work/desk/kept4", "work/shared/home.inc", "work/dotfiles/.gitconfig-work", "work/repos/old/.git/remotes/origin", "work/repos/old/.git/git-crypt/keys/default"]) assert.match(p.why[rel] ?? "", /password or a token/, rel);
  for (const rel of ["work/repos/app/.git/config", "work/repos/home/.git/config", "work/shared/git.inc", "work/shared/plain.inc", "work/dotfiles/gitconfig", "work/other/config"]) assert.ok(p.names.includes(rel), rel);
});

const REAL_WORK = [
  "work/tokenizer/vocab.json", "work/tokenizer/tokenizer.json", "work/site/token-refresh.ts", "work/site/password-reset.tsx", "work/site/design-tokens.css", "work/site/token.ts", "work/site/tokens.css",
  "work/site/app/[token]/page.tsx", "work/site/client_secret.go", "work/site/forgot-password.html", "work/site/cookies/index.ts", "work/notes/password-reset.md", "work/notes/secretary.csv", "work/worktrees/fix-token-refresh/package.json",
  "work/lang/src/token/lexer.rs", "work/lang/crates/token/src/deep/lib.rs", "work/app/Tokens/Colors.swift", "work/coin/tokens/Token.sol", "work/coin/MyToken.sol", "work/coin/tokenomics.xlsx", "work/coin/tokenomics/plan.csv",
  ".claude/projects/-data-work-secrets/memory/MEMORY.md", ".claude/projects/tokens/memory/notes.json", ".claude/projects/-secrets/memory/MEMORY.md", ".claude/skills/rotate-secrets/SKILL.md",
];
const STAYS_OUT = [
  "work/a/.env", "work/a/.env.production", "work/a/token.txt", "work/a/github_token", "work/a/.token", "work/a/client_secret_123.json", "work/a/clientSecret.json", "work/a/mytoken.txt", "work/a/credentials.json", "work/a/credentials.json.old",
  "work/a/secrets.yaml", "work/a/my-passwords.csv", "work/a/secrets.py", "work/a/.secrets.js", "work/a/api-token.md", "work/a/Passwords 2.docx", "work/a/server.pem", "work/a/server.key", "work/a/id_ed25519", "work/a/.htpasswd",
  "work/secrets/plain.txt", "work/a/credentials/plain.txt", "work/tokens/plain.txt", "work/a/.passwords/plain.txt", "work/old-secrets/plain.txt",
  "work/a/token/github", "work/a/token/deep/plain.json", "work/a/Tokens/notes.md", "work/a/tokens/secrets.py", "work/a/tokens/.env", "work/a/tokens/.old/copy.ts", "work/a/tokens/secrets/code.ts", "work/a/old-tokens/code.ts", "work/a/tokenomics-token.xlsx",
  // A repository of that name, and a bare one: its objects hold every file of it.
  "work/repos/token/.git/HEAD", "work/repos/token/.git/objects/ab/cd", "work/repos/token/.git/refs/heads/main.ts", "work/repos/tokens/HEAD", "work/repos/tokens/objects/ab/cd", "work/repos/tokens/refs/heads/main",
];
test("the name rule: real work goes in, and a name that says it holds a secret stays out and is named", async () => {
  const p = await packed((write, root) => {
    for (const rel of REAL_WORK) write(rel, "work\n");
    STAYS_OUT.forEach((rel) => write(rel, `${marker(530)}\n`));
    write("work/talk.key", Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from("a Keynote file")]));
    write("work/folder-talk.key/Index.zip", "a Keynote folder\n");
    write("work/short.key", "PK");
    // A folder that only looks like git's: a name below its refs is judged as any other.
    write("work/refs/heads/secrets/plain.txt", `${marker(531)}\n`);
  });
  assert.ok(!p.bytes.includes("PLANTED-SECRET"));
  for (const rel of [...REAL_WORK, "work/talk.key", "work/folder-talk.key/Index.zip"]) assert.ok(existsSync(join(p.into, rel)), `${rel} came back`);
  for (const rel of [...STAYS_OUT, "work/short.key", "work/refs/heads/secrets/plain.txt"]) assert.ok(Object.keys(p.why).some((l) => (l === rel || rel.startsWith(`${l}/`)) && /secret/.test(p.why[l])), `${rel} is named`);
  assert.match(p.why["work/tokens/plain.txt"], /its folder's name/);
  assert.match(p.why["work/a/tokens/secrets.py"], /^its name/);
});

test("a pack an older version made still opens: no name is refused that the first rule took", () => {
  const FIRST = [
    /^\.env(\..+)?$/i, /\.(key|pem|p12|pfx|jks|kdbx|keystore|age|gpg|asc)$/i, /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/, /credential/i, /secret/i, /token/i, /password/i, /passwd/i, /^\.netrc$/, /^\.git-credentials$/,
    /^\.npmrc$/, /^\.pypirc$/, /^\.docker$/, /^\.ssh$/, /^\.gnupg$/, /^\.aws$/, /^\.kube$/, /^cookies(-journal)?$/i, /^login data/i,
  ];
  const parts = ["", ".", "my", "old", "token", "Tokens", "SECRET", "credential", "passwd", "password", "tokenizer", "plan", "id_rsa", "cookies", "login data", "env", "ssh", "netrc", "aws", "docker"];
  const ends = ["", ".md", ".json", ".ts", ".css", ".key", ".pem", ".age", ".sh", ".xyz", ".env", ".SSH"];
  let judged = 0;
  for (const a of parts) for (const j of ["", "-", "_", ".", " "]) for (const b of parts) for (const e of ends) for (const dir of [true, false]) {
    const name = `${a}${j}${b}${e}`;
    if (name === "") continue;
    judged++;
    if (judgeName(name, dir) === "out") assert.ok(FIRST.some((r) => r.test(name)), `${name} is refused now and was not before`);
  }
  assert.ok(judged > 40000);
  // In a folder named token or tokens more is refused than its name says, and the first rule took nothing below such a folder.
  const judge = nameJudge((p) => p.endsWith("/tokens/bare"));
  for (const path of ["work/token/a", "work/a/Tokens/b/c.json", "work/tokens/.git", "work/tokens/bare/objects/ab"]) for (const dir of [true, false]) if (judge(path, dir) === "out") assert.ok(path.split("/").some((n) => FIRST.some((r) => r.test(n))), path);
  assert.equal(nameJudge((p) => p.endsWith("/.git"))("work/a/.git/tokens/plain", false), "out", "a folder of that name in a git folder is one like any other");
  for (const path of ["work/a/b.json", "work/a/.git", "work/repos/app/.git/modules/tokens/config", ".claude/projects/tokens/memory/a.json"]) assert.equal(nameJudge((p) => /\/\.git(\/modules\/tokens)?$/.test(p))(path, false), null, path);
});

test("every way out of a pack is named: a file and a folder that can't be read, a link, a pipe, a cache, a name that is not UTF-8, and a link on the way to the list", { skip: process.getuid?.() === 0 ? "root reads everything" : false }, async () => {
  let locked;
  const p = await packed((write, root) => {
    write("work/locked.md", "x\n");
    chmodSync(join(root, "work/locked.md"), 0);
    write("work/shut/a.md", "x\n");
    locked = join(root, "work/shut");
    chmodSync(locked, 0);
    // A git folder that can't be read whole is not known as one, by the pack and by its listing alike.
    write("work/bare/HEAD", "ref: refs/heads/main\n");
    mkdirSync(join(root, "work/bare/objects"));
    write("work/bare/logs/refs/heads/tokens/x", "x\n");
    mkdirSync(join(root, "work/bare/refs"));
    chmodSync(join(root, "work/bare/refs"), 0);
    execFileSync("mkfifo", [join(root, "work/pipe")]);
    writeFileSync(Buffer.concat([Buffer.from(join(root, "work/odd-")), Buffer.from([0xe9])]), "x\n");
    write("work/node_modules/x/index.js", "x\n");
    write("elsewhere/rules/house.md", "x\n");
    mkdirSync(join(root, ".claude"));
    symlinkSync(join(root, "elsewhere/rules"), join(root, ".claude/rules"));
    mkdirSync(join(root, ".claude/projects"));
    symlinkSync(join(root, "elsewhere"), join(root, ".claude/projects/-x"));
  }).finally(() => chmodSync(locked, 0o700));
  chmodSync(join(p.root, "work/bare/refs"), 0o700);
  assert.match(p.why["work/locked.md"], /could not be read/);
  assert.match(p.why["work/shut"], /could not be read/);
  assert.match(p.why["work/bare/refs"], /could not be read/);
  assert.match(p.why["work/pipe"], /not a plain file/);
  assert.match(p.why["work/odd-\ufffd"], /not UTF-8/);
  assert.match(p.why["work/node_modules"], /cache/);
  assert.match(p.why[".claude/rules"], /link/);
  assert.match(p.why[".claude/projects/-x"], /link/);
  assert.deepEqual(leftOutReport(p.leftOut), { count: 5, items: p.leftOut.filter((l) => !l.kind).map(({ path, why }) => ({ path, why })), more: 0, caches: 1, links: 3 });
  // The whole .claude behind a link: named, and the rest still packs into something that unpacks.
  const q = await packed((write, root) => {
    write("elsewhere/CLAUDE.md", "x\n");
    symlinkSync(join(root, "elsewhere"), join(root, ".claude"));
  });
  assert.match(q.why[".claude"], /link/);
  assert.ok(q.names.includes("work/kept.md") && !q.names.includes(".claude"));
});

test("the report keeps the first names and counts the rest, and status and list print what was left out", async () => {
  const many = Array.from({ length: LEFT_OUT_NAMED + 7 }, (_, i) => ({ path: `work/${i}/token.txt`, why: "its name says it holds a secret" }));
  const r = leftOutReport([{ path: "work/l", why: "a link", kind: "link" }, ...many, { path: "work/node_modules", why: "a cache, made again", kind: "cache" }]);
  assert.deepEqual([r.count, r.items.length, r.more, r.caches, r.links], [LEFT_OUT_NAMED + 7, LEFT_OUT_NAMED, 7, 1, 1]);
  assert.deepEqual(r.items[0], many[0]);
  const said = async (argv) => {
    const lines = [];
    await backup(argv, { header: () => {}, kv: (k, v) => lines.push(`GP_${k}=${v}`), log: (l) => lines.push(l), raw: () => {}, error: () => {} });
    return lines;
  };
  const state = join(data, ".gp/backup-state.json");
  const none = await said(["status"]);
  assert.ok(none.includes("GP_BACKUP=on") && none.includes("GP_BACKUP_LAST=none") && !none.some((l) => l.startsWith("GP_BACKUP_LEFT_OUT")), "no backup yet: nothing is said to be left out");
  try {
    writeFileSync(state, JSON.stringify({ date: "2026-01-01", left_out: { ...r, items: [{ path: "work/a\nGP_BACKUP=off", why: "it could not be read" }, ...r.items] } }));
    const status = await said(["status"]);
    for (const line of [`GP_BACKUP_LEFT_OUT=${LEFT_OUT_NAMED + 7}`, "GP_BACKUP_LEFT_OUT_CACHES=1", "GP_BACKUP_LEFT_OUT_LINKS=1", "left out work/0/token.txt: its name says it holds a secret", "left out 7 more: gp backup list names each"]) assert.ok(status.includes(line), line);
    assert.ok(status.includes("left out work/a\\u000aGP_BACKUP=off: it could not be read"), "a newline in a name makes no line of its own");
    writeFileSync(state, JSON.stringify({ date: "2026-01-01", left_out: "x" }));
    assert.ok(!(await said(["status"])).some((l) => l.startsWith("left out")), "a state that is not of the shape says nothing");
    // A restore that is open holds the backups, and both commands say so.
    writeFileSync(L.restoreRun, "{}");
    for (const argv of [["status"], ["run"]]) {
      const held = await said(argv).catch((e) => [e.code]);
      assert.ok(held.includes("GP_BACKUP=held") && held.includes("GP_BACKUP_HELD=restore-open"), `${argv}: ${held}`);
    }
  } finally {
    rmSync(state, { force: true });
    rmSync(L.restoreRun, { force: true });
  }
  const list = await said(["list"]);
  assert.ok(list.includes("in work/agent/CLAUDE.md"));
  assert.ok(list.includes("left out work/agent/.env: its name says it holds a secret"));
  assert.ok(list.includes("left out work/agent/key-link: a link"));
});

test("a restored agent still hears whom its owner let speak to it, and what the owner allowed comes with what was read", async () => {
  const p = await packed((write) => {
    for (const n of ["allowlist", "guard", "guard-state", "stop", "signin"]) write(`.gp/${n}.json`, "{}\n");
  });
  for (const n of ["allowlist", "guard", "guard-state"]) assert.ok(p.names.includes(`.gp/${n}.json`), n);
  for (const n of ["stop", "signin"]) assert.ok(!p.names.includes(`.gp/${n}.json`), n);
});

// Each text on its own is judged in a process of its own, which is ended when it takes too long: a pattern that goes slow on 1 MB would otherwise hold the tests for hours.
const JUDGE = `
const { gitHolds, gitNames, judgeName } = await import(process.argv[1]);
const MB = 1024 * 1024;
const units = ["a", "7", ":", "@", "/", " ", "\\t", "-", "\\"", "=", "://a:", "a://b", "x://a:b/", "store ", " -i", "password ", "-----BEGIN ", "?a", "&token", "--file \\"", "--file='"];
const heads = ["", "[", "[a", "[a \\"", "[a]\\nk = ", "[a]\\ntoken", "a://", "a://a:", "[credential]\\nhelper = store ", "[credential]\\nhelper = store --file", "[core]\\nsshcommand = ssh -i", "[a]\\nk = password", "[a]\\nk = authorization:", "[a]\\nk = sshpass", "-----BEGIN "];
for (const head of heads) for (const unit of units) {
  const text = Buffer.from((head + unit.repeat(Math.ceil(MB / unit.length))).slice(0, MB), "latin1");
  process.stdout.write(JSON.stringify([head, unit]));
  const t = performance.now();
  gitHolds("config", text);
  gitNames(text, "/a/repo/.git/config", "/a");
  judgeName(unit.repeat(255).slice(0, 255));
  process.stdout.write(" " + Math.round(performance.now() - t) + "\\n");
}
process.stdout.write("done");
`;
test("no text makes the rules for what git keeps slow: 1 MB of one letter, of digits, of : @ /, of spaces, and of what a pattern could begin at again and again", () => {
  let said;
  try {
    said = execFileSync(process.execPath, ["--input-type=module", "-e", JUDGE, new URL("../packrules.mjs", import.meta.url).href], { timeout: 120_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "inherit"] }).toString();
  } catch (e) {
    assert.fail(`it did not end; the last text: ${String(e.stdout).split("\n").at(-1)}`);
  }
  const lines = said.split("\n");
  assert.equal(lines.pop(), "done");
  // Each takes well under a second; a machine with much else to do is given ten.
  assert.deepEqual(lines.filter((l) => Number(l.slice(l.lastIndexOf(" "))) > 10_000), []);
  assert.equal(lines.length, 15 * 21);
});
