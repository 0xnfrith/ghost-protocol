// The installers' copies of the folder rule (docker/get.sh and docker/get.ps1) against the shared vectors (docker/folders/vectors.json),
// and get.sh's folder steps on a real disk: links and .. resolved before the rule, the warning's yes, and the mount arguments.
// And the Docker socket get.sh gives the update helper (gp_helper_socket): a rootless Docker's, which DOCKER_HOST names, else the usual one.
// get.sh runs under dash and bash when they are here; get.ps1 under pwsh when it is here (its rule only: Windows' own resolving of a
// path is proven on a Windows machine).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const GET_SH = join(REPO, "docker", "get.sh");
const GET_PS1 = join(REPO, "docker", "get.ps1");
const V = JSON.parse(spawnSync("cat", [join(REPO, "docker", "folders", "vectors.json")], { encoding: "utf8" }).stdout);
const have = (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
const shells = ["dash", "bash"].filter(have);
const made = [];
test.after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const expected = (c) => (c.ok ? `ok ${c.warn ?? "-"} ${c.mirror}` : `refuse ${c.reason}`);

for (const shell of shells) {
  test(`get.sh (${shell}): every mac and linux case`, () => {
    const cases = V.cases.filter((c) => c.os !== "win");
    // One shell for all cases: each case's three fields go in NUL-separated on stdin would lose NUL; pass them as files instead.
    const dir = mkdtempSync(join(tmpdir(), "get-sh-"));
    made.push(dir);
    cases.forEach((c, i) => {
      writeFileSync(join(dir, `${i}.os`), c.os);
      writeFileSync(join(dir, `${i}.home`), c.home);
      writeFileSync(join(dir, `${i}.path`), c.path);
    });
    const script = `GP_GET_SOURCE=1; . "$1"; i=0; while [ -f "$2/$i.os" ]; do gp_rule "$(cat "$2/$i.os")" "$(cat "$2/$i.home")" "$(cat "$2/$i.path"; printf x)"; i=$((i+1)); done`;
    const r = spawnSync(shell, ["-c", script.replace('"$(cat "$2/$i.path"; printf x)"', '"$(p=$(cat "$2/$i.path"; printf x); printf %s "\${p%x}")"'), "get", GET_SH, dir], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir } });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trimEnd().split("\n");
    assert.equal(lines.length, cases.length, r.stdout);
    cases.forEach((c, i) => assert.equal(lines[i], expected(c), `${shell} ${JSON.stringify(c.path)}`));
  });
}

function disk() {
  const top = mkdtempSync(join(tmpdir(), "get-sh-disk-"));
  made.push(top);
  const home = join(top, "Users", "ann");
  for (const d of ["Documents/Client Work", "Desktop", ".ssh", "Library/Keychains"]) mkdirSync(join(home, d), { recursive: true });
  symlinkSync(join(home, ".ssh"), join(home, "Documents", "keys"));
  return { top, home };
}

/** get.sh's folder steps alone (gp_choose), with --folder paths, --yes or not, and no terminal. Prints the mount arguments. */
function choose(shell, home, folders, { yes = false } = {}) {
  const script = `GP_GET_SOURCE=1; . "$1"; shift; yes=${yes ? 1 : 0}; no_folders=0; folders_given=""; for f in "$@"; do folders_given="$folders_given$f$nl"; done; gp_choose; printf '%s\\n' "$FOLDER_ARGS" | sed '/^$/d'; printf 'JSON=%s\\n' "$FOLDER_JSON"`;
  return spawnSync(shell, ["-c", script, "get", GET_SH, ...folders], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, GP_GET_NO_TTY: "1" } });
}

for (const shell of shells) {
  test(`get.sh (${shell}): a folder is mounted at its resolved path's mirror; a link to .ssh, .. and home need a yes`, () => {
    const { home } = disk();
    const r = choose(shell, home, [join(home, "Documents", "Client Work"), join(home, "Documents", "keys"), join(home, "Documents", ".."), join(home, "Desktop", "..", ".ssh"), "/no/such/folder"]);
    assert.equal(r.status, 0, r.stderr);
    const args = r.stdout.split("\n").filter((l) => l && !l.startsWith("JSON="));
    assert.deepEqual(args, ["-v", `${home}/Documents/Client Work:/host${home}/Documents/Client Work`]);
    assert.match(r.stderr, new RegExp(`${home}/.ssh is not shared \\(a hidden folder`));
    assert.match(r.stderr, new RegExp(`${home} is not shared \\(this is your whole user folder`));
    assert.match(r.stderr, /\/no\/such\/folder is not a folder on this computer/);
    assert.match(r.stdout, /^JSON=\{"host":".*Client Work","path":"\/host.*Client Work"\}$/m);
  });

  test(`get.sh (${shell}): --yes shares what needs a yes, each once`, () => {
    const { home } = disk();
    const r = choose(shell, home, [join(home, "Documents", "keys"), join(home, ".ssh"), join(home, "Library")], { yes: true });
    const args = r.stdout.split("\n").filter((l) => l && !l.startsWith("JSON="));
    assert.deepEqual(args, ["-v", `${home}/.ssh:/host${home}/.ssh`, "-v", `${home}/Library:/host${home}/Library`]);
  });

  test(`get.sh (${shell}): nothing chosen, nothing mounted`, () => {
    const { home } = disk();
    const r = choose(shell, home, []);
    assert.equal(r.stdout, "JSON=\n");
  });
}

const pwsh = have("pwsh");
test("get.ps1 (pwsh): every case", { skip: !pwsh && "pwsh is not here" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "get-ps1-"));
  made.push(dir);
  writeFileSync(join(dir, "cases.json"), JSON.stringify(V.cases));
  const script = `$env:GP_GET_SOURCE='1'; . '${GET_PS1}'; $cases = Get-Content -Raw '${join(dir, "cases.json")}' | ConvertFrom-Json; foreach ($c in $cases) { $r = Test-GpFolder -Os $c.os -HomePath $c.home -Path $c.path; if ($r.ok) { 'ok ' + $(if ($r.warn) { $r.warn } else { '-' }) + ' ' + $r.mirror } else { 'refuse ' + $r.reason } }`;
  const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, V.cases.length, r.stdout);
  V.cases.forEach((c, i) => assert.equal(lines[i], expected(c), `pwsh ${c.os} ${JSON.stringify(c.path)}`));
});

test("get.ps1 (pwsh): the questions and the picker (mocked): what is chosen is mounted at its mirror, a warning needs a yes", { skip: !pwsh && "pwsh is not here" }, () => {
  const { top, home } = disk();
  const answers = join(top, "answers");
  const picks = join(top, "picks");
  // Desktop yes, Documents no, Downloads (not there: not asked); Add a folder: yes (Client Work), yes (the link to .ssh: a warning, then no),
  // yes (an empty pick ends it).
  writeFileSync(answers, ["y", "n", "y", "y", "n", "y"].join("\n") + "\n");
  writeFileSync(picks, [join(home, "Documents", "Client Work"), join(home, "Documents", "keys"), ""].join("\n") + "\n");
  const script = `$env:GP_GET_SOURCE='1'; . '${GET_PS1}'; Select-GpFolders; $script:GpMounts | ForEach-Object { $_.host + '=' + $_.path }; (Get-GpMountArgs) -join '|'; 'JSON=' + $script:GpFoldersJson`;
  const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", env: { ...process.env, HOME: home, GP_GET_ANSWERS: answers, GP_GET_PICKS: picks, GP_GET_NO_TTY: "1" } });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trimEnd().split(/\r?\n/).filter((l) => !l.startsWith("get.ps1:") && !l.startsWith("Folders the agent"));
  assert.deepEqual(lines.slice(0, 2), [`${home}/Desktop=/host${home}/Desktop`, `${home}/Documents/Client Work=/host${home}/Documents/Client Work`]);
  assert.match(lines[2], new RegExp(`^-v\\|${home}/Desktop:/host${home}/Desktop\\|-v\\|${home}/Documents/Client Work:/host${home}/Documents/Client Work\\|-e\\|GP_FOLDERS$`));
  // The JSON goes through the environment, never as an argument (Windows PowerShell 5.1 drops the quotes in one).
  const json = JSON.parse(r.stdout.split(/\r?\n/).find((l) => l.startsWith("JSON="))?.slice(5) ?? "null");
  assert.deepEqual(json.folders.map((f) => f.path), [`/host${home}/Desktop`, `/host${home}/Documents/Client Work`]);
  assert.match(r.stdout, /\.ssh is not shared \(a hidden folder/);
});

for (const shell of shells) {
  test(`get.sh (${shell}): the update helper gets this machine's Docker socket: a rootless Docker's from DOCKER_HOST, else /var/run/docker.sock`, () => {
    const sock = (env) => {
      const r = spawnSync(shell, ["-c", 'GP_GET_SOURCE=1; . "$1"; gp_helper_socket', "get", GET_SH], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    // A rootless Docker: its socket is under the user's runtime folder, and /var/run/docker.sock is not it.
    assert.equal(sock({ DOCKER_HOST: "unix:///run/user/1000/docker.sock" }), "/run/user/1000/docker.sock\n");
    assert.equal(sock({}), "/var/run/docker.sock\n");
    assert.equal(sock({ DOCKER_HOST: "" }), "/var/run/docker.sock\n");
    assert.equal(sock({ DOCKER_HOST: "unix://" }), "/var/run/docker.sock\n");
    // A Docker reached over the network has no socket on this machine to give: the helper gets the usual one.
    assert.equal(sock({ DOCKER_HOST: "tcp://127.0.0.1:2375" }), "/var/run/docker.sock\n");
    assert.equal(sock({ DOCKER_HOST: "ssh://me@box" }), "/var/run/docker.sock\n");
  });
}

test("get.sh starts the update helper with gp_helper_socket's socket, never a fixed /var/run/docker.sock", () => {
  const text = spawnSync("cat", [GET_SH], { encoding: "utf8" }).stdout;
  const runs = text.split("\n").filter((l) => /docker run .*updater --target/.test(l));
  assert.equal(runs.length, 1, runs.join("\n"));
  assert.match(runs[0], /-v "\$\(gp_helper_socket\):\/var\/run\/docker\.sock"/);
  assert.doesNotMatch(text, /-v \/var\/run\/docker\.sock:/);
});

// A whole install with a stand-in docker that notes its arguments: an earlier helper is removed with the nameless volume Docker made for
// it (-v), and the agent's own container without (a nameless volume there may hold the agent's key).
function install(command, args, mount) {
  const dir = mkdtempSync(join(tmpdir(), "get-rm-"));
  made.push(dir);
  const log = join(dir, "log");
  const fake = `#!/bin/sh
printf '%s\\n' "$*" >>'${log}'
case "$*" in
    *"gp slug"*) echo GP_SLUG=a ;;
    *" init "*) echo GP_AGENT_PUBKEY=${"a".repeat(64)} ;;
    "inspect --type container --format {{json"*) ${mount ? `echo '${JSON.stringify([mount])}'` : "exit 1"} ;;
    "inspect --type container"*) ${mount ? `echo '${mount.Type} ${mount.Type === "volume" ? mount.Name : mount.Source}'` : "exit 1"} ;;
esac
`;
  writeFileSync(join(dir, "docker"), fake, { mode: 0o755 });
  const r = spawnSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir, GP_IMAGE: "r/ghost-protocol:1.0.0", GP_NO_PULL: "1", GP_GET_NO_TTY: "1" },
  });
  return { ...r, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}
function removals(command, args, mount) {
  const r = install(command, args, mount);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.calls.filter((l) => l.startsWith("rm "));
}
const REMOVALS = ["rm -f gp-a", "rm -f -v gp-a.updater"];

for (const shell of shells) {
  test(`get.sh (${shell}): an earlier helper is removed with its nameless volume, the agent's own container without`, () => {
    assert.deepEqual(removals(shell, [GET_SH, "--name", "a", "--relay", "ws://127.0.0.1:9", "--owner", "b".repeat(64), "--updater", "yes"]), REMOVALS);
  });
}

test("get.ps1 (pwsh): an earlier helper is removed with its nameless volume, the agent's own container without", { skip: !pwsh && "pwsh is not here" }, () => {
  const args = ["-NoProfile", "-NonInteractive", "-File", GET_PS1, "-Name", "a", "-Relay", "ws://127.0.0.1:9", "-Owner", "b".repeat(64), "-Updater", "yes"];
  assert.deepEqual(removals("pwsh", args), REMOVALS);
});

// A container of that name whose data is somewhere else: nothing is changed, and one sentence says where the data is and what to do.
const vol = (Name) => ({ Type: "volume", Name, Source: `/var/lib/docker/volumes/${Name}/_data`, Destination: "/data" });
const ELSEWHERE = [
  [vol("mine"), "in the volume mine and"],
  [vol("d".repeat(64)), `in the volume ${"d".repeat(64)} and`],
  [{ Type: "bind", Source: "/srv/my agent", Destination: "/data" }, "in the folder /srv/my agent and"],
];
function keepsOther(command, args) {
  for (const [mount, says] of ELSEWHERE) {
    const r = install(command, args, mount);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.deepEqual(r.calls.filter((l) => !/^(version|inspect|run --rm \S+ gp slug) ?/.test(l)), [], "nothing but questions to Docker");
    const said = r.stderr.trim().split("\n");
    assert.equal(said.length, 1, r.stderr);
    assert.match(said[0], /nothing was changed/);
    assert.ok(said[0].includes(says), said[0]);
    assert.match(said[0], /update it by hand with that (volume|folder)/);
    assert.equal(r.stdout, "");
  }
  assert.deepEqual(removals(command, args, vol("gp-a-data")).slice(0, 1), ["rm -f gp-a"], "its own volume: it installs again");
}
for (const shell of shells) {
  test(`get.sh (${shell}): an agent of that name with its data elsewhere is left alone`, () => {
    keepsOther(shell, [GET_SH, "--name", "a", "--relay", "ws://127.0.0.1:9", "--owner", "b".repeat(64), "--updater", "yes"]);
    const edit = install(shell, [GET_SH, "--name", "a", "--edit-folders"], vol("mine"));
    assert.equal(edit.status, 1);
    assert.match(edit.stderr, /nothing was changed.* in the volume mine and/);
  });
}
test("get.ps1 (pwsh): an agent of that name with its data elsewhere is left alone", { skip: !pwsh && "pwsh is not here" }, () => {
  const run = ["-NoProfile", "-NonInteractive", "-File", GET_PS1, "-Name", "a"];
  keepsOther("pwsh", [...run, "-Relay", "ws://127.0.0.1:9", "-Owner", "b".repeat(64), "-Updater", "yes"]);
  const edit = install("pwsh", [...run, "-EditFolders"], vol("mine"));
  assert.equal(edit.status, 1);
  assert.match(edit.stderr, /nothing was changed.* in the volume mine and/);
});

test("proof.sh, the folders proof for a Mac, runs here with no failure (its Docker, picker and install steps skipped)", () => {
  const home = mkdtempSync(join(tmpdir(), "gp-proof-home-"));
  const r = spawnSync("sh", [new URL("./proof.sh", import.meta.url).pathname, "--get", new URL("../get.sh", import.meta.url).pathname, "--no-picker"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, GP_IMAGE: "", DOCKER_HOST: "unix:///nonexistent" },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^pass \d+, fail 0, skip \d+$/m);
  for (const id of ["R1", "R2", "R3", "W1", "W2", "W3", "W4", "W6", "W7", "W8", "S1"]) assert.match(r.stdout, new RegExp(`^PASS  ${id} `, "m"), id);
});

test("proof.ps1, the folders proof for Windows, parses", { skip: !pwsh && "pwsh is not here" }, () => {
  const file = new URL("./proof.ps1", import.meta.url).pathname;
  const script = `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { $_.ToString() }; exit 1 }`;
  const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
