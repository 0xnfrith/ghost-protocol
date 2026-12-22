// The secret scan (.github/secret-scan.sh), on throwaway repositories, with the pinned gitleaks of gates.yml (GITLEAKS: its path) and
// with stand-ins of it for the ways a scan can read nothing. The value it must find is made here at run time, of the shape gitleaks'
// default rules catch, so that no line of this file looks like a key. gates.yml runs this test before it runs the scan.
// Run by hand: GITLEAKS=<path of gitleaks 8.30.1> node --test .github/secret-scan.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "secret-scan.sh");
const GITLEAKS = process.env.GITLEAKS;
const TMP = [];
test.after(() => { for (const d of TMP) rmSync(d, { recursive: true, force: true }); });

// The value to find: one that gitleaks' generic-api-key rule always catches (letters, upper and lower, and digits), the same in
// every run, so that the test never passes or fails by chance. A random one was missed now and then: the rule skips a value with no
// digit, among others. It is put together here from short parts, so that no line of this file looks like a key.
const value = () => ["Zq8", "Kx2Lm", "7Np4R", "tW9yB", "3cHv6", "Jd5s"].join("");
const leak = () => `const creds = { accessKeyId: "madeupkeyid0001", secretAccessKey: "${value()}" };\n`;

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "secret-scan-"));
  TMP.push(dir);
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, ".github"));
  cpSync(join(here, "gitleaks.toml"), join(dir, ".github", "gitleaks.toml"));
  const put = (name, text) => { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); };
  const commit = (msg) => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", msg); };
  put("a.txt", "clean\n");
  commit("one");
  return { dir, git, put, commit };
}
const scan = (dir, gitleaks = GITLEAKS) => spawnSync("bash", [script, gitleaks, dir], { encoding: "utf8" });

const real = { skip: GITLEAKS ? false : "GITLEAKS is not set: the pinned gitleaks runs these" };

test("a value only in another branch is not this commit's history, and passes", real, () => {
  const r = repo();
  r.git("switch", "-qc", "other");
  r.put("leak.js", leak());
  r.commit("leak");
  r.git("switch", "-q", "main");
  const out = scan(r.dir);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /secret-scan: [1-9][0-9]* commits of [0-9a-f]{40} read/);
});

test("a value an earlier commit added and a later one removed is still refused", real, () => {
  const r = repo();
  r.put("leak.js", leak());
  r.commit("add");
  r.git("rm", "-q", "leak.js");
  r.commit("remove");
  assert.equal(scan(r.dir).status, 1);
});

test("a merge commit, as a pull request's checkout is: a value its pull request side added and removed is refused", real, () => {
  const r = repo();
  r.git("switch", "-qc", "pr");
  r.put("leak.js", leak());
  r.commit("add");
  r.git("rm", "-q", "leak.js");
  r.commit("remove");
  r.git("switch", "-q", "main");
  r.put("b.txt", "more\n");
  r.commit("main two");
  r.git("merge", "-q", "--no-ff", "pr", "-m", "merge");
  assert.equal(scan(r.dir).status, 1);
});

for (const kind of ["file", "folder"]) {
  test(`a ${kind} named HEAD can not stand in for the commit: the history is read, and its value refused`, real, () => {
    const r = repo();
    r.put("leak.js", leak());
    r.commit("add");
    r.git("rm", "-q", "leak.js");
    r.commit("remove");
    r.put(kind === "file" ? "HEAD" : "HEAD/x.txt", "a path that reads like the revision\n");
    r.commit("a path named HEAD");
    const out = scan(r.dir);
    assert.equal(out.status, 1, out.stdout + out.stderr);
    assert.doesNotMatch(out.stdout, / 0 commits scanned/);
  });

  test(`a clean history with a ${kind} named HEAD passes, having read its commits`, real, () => {
    const r = repo();
    r.put(kind === "file" ? "HEAD" : "HEAD/x.txt", "a path that reads like the revision\n");
    r.commit("a path named HEAD");
    const out = scan(r.dir);
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, /secret-scan: 2 commits of [0-9a-f]{40} read/);
  });
}

// Stand-ins for gitleaks: each says what a scan that read nothing says, and exits 0, as gitleaks did.
function standIn(text) {
  const dir = mkdtempSync(join(tmpdir(), "secret-scan-gl-"));
  TMP.push(dir);
  const bin = join(dir, "gitleaks");
  writeFileSync(bin, `#!/usr/bin/env bash\nprintf '%s\\n' ${JSON.stringify(text)}\nexit 0\n`);
  chmodSync(bin, 0o755);
  return bin;
}

test("a scan that read no commit fails, whatever gitleaks' own exit", () => {
  const r = repo();
  const out = scan(r.dir, standIn("2:58PM INF 0 commits scanned.\n2:58PM INF no leaks found"));
  assert.equal(out.status, 1);
  assert.match(out.stdout, /::error title=secret-scan::gitleaks read 0 commits/);
});

test("a scan that says no count fails", () => {
  const r = repo();
  const out = scan(r.dir, standIn("2:58PM INF no leaks found"));
  assert.equal(out.status, 1);
  assert.match(out.stdout, /gitleaks read no commits/);
});

test("a scan that logged an error fails, even with a count", () => {
  const r = repo();
  const out = scan(r.dir, standIn("2:58PM ERR [git] fatal: ambiguous argument\n2:58PM INF 3 commits scanned.\n2:58PM INF no leaks found"));
  assert.equal(out.status, 1);
  assert.match(out.stdout, /gitleaks logged an error/);
});

test("the commit is named by its full sha with the revisions ended by --, and the settings are .github's alone", () => {
  const r = repo();
  r.put(".gitleaksignore", "anything\n");
  r.commit("an ignore file at the root");
  const dir = mkdtempSync(join(tmpdir(), "secret-scan-gl-"));
  TMP.push(dir);
  const bin = join(dir, "gitleaks");
  writeFileSync(bin, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${join(dir, "args")}"\n[ -e .gitleaksignore ] && echo "2:58PM ERR the ignore file is still there"\necho "2:58PM INF 2 commits scanned."\nexit 0\n`);
  chmodSync(bin, 0o755);
  const out = scan(r.dir, bin);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const args = spawnSync("cat", [join(dir, "args")], { encoding: "utf8" }).stdout.trim().split("\n");
  const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: r.dir, encoding: "utf8" }).stdout.trim();
  assert.ok(args.includes(`--log-opts=--full-history ${sha} --`), args.join(" "));
  for (const a of ["--config", ".github/gitleaks.toml", "--gitleaks-ignore-path", ".github", "--ignore-gitleaks-allow", "--exit-code", "1", "--redact"]) assert.ok(args.includes(a), a);
});
