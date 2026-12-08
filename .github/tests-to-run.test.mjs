// The script that picks which test workflows a change calls (.github/tests-to-run.sh), run in made-up git repositories with the real
// list of rows. The `changes` job of tests.yml runs this test before it runs the script. Run by hand: node --test .github/tests-to-run.test.mjs
// ROWS below is the list of rows the script must print, in its order: a row added to the script is added here too.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "tests-to-run.sh");
const ROWS = ["install-test", "blackout-test", "adapter-tests", "rollout-check-test", "backlog-test", "tool-tests", "evals", "gates"];
const ZERO = "0".repeat(40);

// A throwaway repository. `commit(files, deleted)` writes and deletes files and returns the new commit.
const repository = () => {
  const dir = mkdtempSync(join(tmpdir(), "tests-to-run-"));
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q", "--initial-branch=main");
  const commit = (files = {}, deleted = []) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    for (const name of deleted) git("rm", "-q", "--", name);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "change");
    return git("rev-parse", "HEAD");
  };
  return { dir, git, commit, done: () => rmSync(dir, { recursive: true, force: true }) };
};

// Runs the script in `dir` and returns its exit status, its log, and the outputs it wrote, as an object.
const run = (dir, EVENT, BASE, HEAD) => {
  const out = join(dir, "..", `${dir.split("/").pop()}.output`);
  writeFileSync(out, "");
  const result = spawnSync("bash", [script], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, EVENT, BASE, HEAD, GITHUB_OUTPUT: out } });
  const outputs = Object.fromEntries(readFileSync(out, "utf8").split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  rmSync(out, { force: true });
  return { status: result.status, log: result.stdout + result.stderr, outputs };
};

// The rows that run, from a successful run; also checks every row is there, once, as true or false, and `rows` names them all.
const running = (result) => {
  assert.equal(result.status, 0, result.log);
  assert.deepEqual(Object.keys(result.outputs).sort(), [...ROWS, "rows"].sort(), result.log);
  assert.deepEqual(result.outputs.rows.split(" "), ROWS);
  for (const name of ROWS) assert.match(result.outputs[name], /^(true|false)$/);
  return ROWS.filter((name) => result.outputs[name] === "true");
};

const base = {
  "README.md": "readme\n",
  "VOCABULARY.md": "words\n",
  "docs/layout.md": "layout\n",
  "install/install": "installer\n",
  "hooks/time-stamp": "hook\n",
  "adapters/buzz/index.ts": "adapter\n",
  "tools/blackout/blackout.py": "blackout\n",
  "tools/ruleset/ruleset": "ruleset\n",
  ".github/workflows/tests.yml": "name: Tests\n",
};

// One pull request: a base commit with `base`, then a head commit with `files` and `deleted`. Returns the rows that run (or the result).
const pullRequest = (files, deleted = [], raw = false) => {
  const repo = repository();
  try {
    const before = repo.commit(base);
    const after = repo.commit(files, deleted);
    const result = run(repo.dir, "pull_request", before, after);
    return raw ? result : running(result);
  } finally {
    repo.done();
  }
};

test("a docs-only change calls only the gates (the secret scan and the tree scan)", () => {
  assert.deepEqual(pullRequest({ "docs/layout.md": "changed\n" }), ["gates"]);
  assert.deepEqual(pullRequest({ "docs/new.md": "new\n" }), ["gates"]);
});

test("an empty change still calls the gates, and nothing else", () => {
  assert.deepEqual(pullRequest({}), ["gates"]);
  const repo = repository();
  try {
    const before = repo.commit(base);
    const after = repo.commit();
    assert.deepEqual(running(run(repo.dir, "push", before, after)), ["gates"]);
  } finally {
    repo.done();
  }
});

test("a change to one part calls only the tests that read it, and the gates", () => {
  assert.deepEqual(pullRequest({ "tools/blackout/blackout.py": "changed\n" }), ["install-test", "blackout-test", "tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "adapters/buzz/index.ts": "changed\n" }), ["install-test", "adapter-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/load-proof": "changed\n" }), ["install-test", "adapter-tests", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/lib/hook.sh": "changed\n" }), ["install-test", "adapter-tests", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "install/lib/instance.sh": "changed\n" }), ["install-test", "adapter-tests", "rollout-check-test", "tool-tests", "evals", "gates"], "quickstart.sh reads it");
  assert.deepEqual(pullRequest({ "hooks/session-id": "changed\n" }), ["install-test", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "install/install": "changed\n" }), ["install-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "bin/gp-attach": "changed\n" }), ["install-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "tools/ruleset/ruleset": "changed\n" }), ["install-test", "tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "README.md": "changed\n" }), ["install-test", "tool-tests", "gates"]);
  // tools/release/t/quickstart.sh reads the quick start, docs/hosted.md, README.md and AGENTS.md; the other docs stay untested.
  assert.deepEqual(pullRequest({ "docs/quick-start.md": "changed\n" }), ["tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "docs/hosted.md": "changed\n" }), ["tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "AGENTS.md": "new\n" }), ["tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "VOCABULARY.md": "changed\n" }), ["install-test", "gates"]);
  assert.deepEqual(pullRequest({}, ["VOCABULARY.md"]), ["install-test", "gates"]);
  assert.deepEqual(pullRequest({ ".claude-plugin/plugin.json": "{}\n" }), ["install-test", "backlog-test", "evals", "gates"]);
});

test("the tests found by name run for the tools, the image, what the image carries, and the persona", () => {
  assert.deepEqual(pullRequest({ "tools/release/release": "x\n" }), ["install-test", "tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "tools/publish/test": "x\n" }), ["install-test", "tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "docker/Dockerfile": "x\n" }), ["tool-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "docker/test": "x\n" }), ["tool-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ ".dockerignore": "x\n" }), ["tool-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "LICENSE": "x\n" }), ["tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "NOTICE": "x\n" }), ["tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "persona/agent.md": "x\n" }), ["tool-tests", "evals", "gates"]);
});

// The files tools/release/t/quickstart.sh reads, taken from the script and the tree and not from a list kept beside them: a file of the tree whose path the script
// writes (after a variable such as $ROOT/ or ${ROOT}/, or on its own), and what its globs expand to, with the star inside or after the closing quote:
// "$ROOT"/dir/*, "$ROOT/dir/"*, "${ROOT}"/dir/*.sh. A path that only names a longer name (docker/gp/gp in docker/gp/gp.mjs) is not one.
// WHAT IT CANNOT SEE, because it reads the script's text: a path built from a variable (EV=$ROOT/evals/ci; cat "$EV/run"), a brace set (dir/{a,b}), and a folder read
// whole (find, a loop over ls). A read written one of those ways has to be added to the tool-tests row by hand, and the test of the unseen spellings below holds this comment true.
const deriveInputs = (text, tree) => {
  const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const inputs = new Set();
  for (const file of tree) {
    if (file === "tools/release/t/quickstart.sh") continue;
    if (new RegExp(`(?:^|[^A-Za-z0-9_./-]|\\$\\{?[A-Za-z0-9_]+\\}?"?/)${escaped(file)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`).test(text)) inputs.add(file);
  }
  for (const glob of text.matchAll(/\$(?:ROOT|\{ROOT\})"?\/([A-Za-z0-9_./-]*)"?(\*[A-Za-z0-9_./*-]*)/g)) {
    const pattern = new RegExp(`^${escaped(glob[1] + glob[2]).replace(/\\\*/g, "[^/]*")}$`);
    for (const file of tree) if (pattern.test(file)) inputs.add(file);
  }
  return [...inputs].sort();
};

const quickstartInputs = () => {
  const root = join(dirname(script), "..");
  const text = readFileSync(join(root, "tools/release/t/quickstart.sh"), "utf8");
  const tree = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === ".git" || name === "node_modules") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else tree.push(relative(root, path));
    }
  };
  walk(root);
  return deriveInputs(text, tree);
};

test("the derivation sees a glob and a path however the script spells them, and its comment names the spellings it cannot see", () => {
  const tree = ["hooks/lib/a.sh", "hooks/lib/b.txt", "hooks/other/c.sh", "docs/x.md"];
  const both = ["hooks/lib/a.sh", "hooks/lib/b.txt"];
  for (const spelling of ['for f in "$ROOT"/hooks/lib/*; do', 'for f in "$ROOT/hooks/lib/"*; do', 'for f in "${ROOT}"/hooks/lib/*; do', 'for f in "${ROOT}/hooks/lib/"*; do', "for f in $ROOT/hooks/lib/*; do", "for f in ${ROOT}/hooks/lib/*; do"]) {
    assert.deepEqual(deriveInputs(spelling, tree), both, spelling);
  }
  assert.deepEqual(deriveInputs('ls "$ROOT"/hooks/lib/*.sh', tree), ["hooks/lib/a.sh"], "a glob with a suffix");
  assert.deepEqual(deriveInputs('ls "$ROOT/hooks/lib/"*.sh', tree), ["hooks/lib/a.sh"], "a glob with a suffix, the star after the quote");
  for (const spelling of ['cat "$ROOT/hooks/lib/a.sh"', 'cat "${ROOT}/hooks/lib/a.sh"', 'cat "${ROOT}"/hooks/lib/a.sh', "cat $ROOT/hooks/lib/a.sh", 'cat "$1/hooks/lib/a.sh"']) {
    assert.deepEqual(deriveInputs(spelling, tree), ["hooks/lib/a.sh"], spelling);
  }
  // A name that only starts a longer one is not read: hooks/lib/a.sh is not read by a script that writes hooks/lib/a.sh.bak.
  assert.deepEqual(deriveInputs('cat "$ROOT/hooks/lib/a.sh.bak"', tree), []);
  // What it cannot see, as its comment says: a path built from a variable, a brace set, and a folder read whole.
  for (const unseen of ['EV="$ROOT/hooks/lib"; cat "$EV/a.sh"', 'cat "$ROOT"/hooks/lib/{a.sh,b.txt}', 'find "$ROOT/hooks/lib" -type f']) {
    assert.deepEqual(deriveInputs(unseen, tree), [], `${unseen}: written down as unseen, so the row is kept by hand for it`);
  }
});

test("the tool-tests row names every file tools/release/t/quickstart.sh reads, so a change to one of them calls it", () => {
  const inputs = quickstartInputs();
  // The derivation must not come back empty or short: these are files the script reads today, and so many that a pattern that stopped matching would show.
  for (const known of ["AGENTS.md", "README.md", "docs/quick-start.md", "docs/hosted.md", "hooks/hooks.json", "adapters/buzz/hooks/hosted-guard.mjs", "adapters/buzz/src/owner-guard.mjs", "docker/gp/gp.mjs", "install/pins.env", "install/lib/keyservice.sh", "tools/publish/scan", "persona/agent-workspace.md"]) {
    assert.ok(inputs.includes(known), `${known} is not among the files the script reads, as derived: ${inputs.length} files`);
  }
  assert.ok(inputs.length >= 40, `only ${inputs.length} files derived from the script`);
  // One commit for each file, so that a file the row misses is not hidden by another that it names. A file the row does not name fails the script with its own error: also a miss.
  const repo = repository();
  try {
    let before = repo.commit({ ...base, ...Object.fromEntries(inputs.map((file) => [file, "x\n"])) });
    const missed = [];
    for (const [n, file] of inputs.entries()) {
      const after = repo.commit({ [file]: `changed ${n}\n` });
      const result = run(repo.dir, "pull_request", before, after);
      if (result.status !== 0 || result.outputs["tool-tests"] !== "true") missed.push(file);
      before = after;
    }
    assert.deepEqual(missed, [], `tools/release/t/quickstart.sh reads ${missed.length} file(s) that a change does not call tool-tests for: add each path to the tool-tests row of .github/tests-to-run.sh`);
  } finally {
    repo.done();
  }
});

test("a change to the hosted guard, its wiring or the owner guard calls tool-tests, as the change that made main red should have", () => {
  // That change touched the hook, the wiring and the owner guard, and its tool-tests was skipped.
  assert.deepEqual(
    pullRequest({ "adapters/buzz/hooks/hosted-guard.mjs": "changed\n", "hooks/hooks.json": "{}\n", "adapters/buzz/src/owner-guard.mjs": "changed\n" }),
    ["install-test", "adapter-tests", "tool-tests", "evals", "gates"],
  );
  assert.deepEqual(pullRequest({ "adapters/buzz/hooks/hosted-guard.mjs": "changed\n" }), ["install-test", "adapter-tests", "tool-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/hooks.json": "{}\n" }), ["install-test", "tool-tests", "evals", "gates"]);
  // What the script does not read stays as it was: another adapter file, and another hook.
  assert.deepEqual(pullRequest({ "adapters/buzz/src/task.mjs": "changed\n" }), ["install-test", "adapter-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/turn-state": "changed\n" }), ["install-test", "rollout-check-test", "evals", "gates"]);
});

test("the evals run for what the agent runs, and for the evals themselves; not for the docs, the backlog or the tools", () => {
  assert.deepEqual(pullRequest({ "evals/run": "x\n" }), ["evals", "gates"]);
  assert.deepEqual(pullRequest({ "evals/ci/run": "x\n" }), ["evals", "gates"]);
  assert.deepEqual(pullRequest({ ".mcp.json": "{}\n" }), ["install-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "adapters/buzz/hooks/reply-guard": "x\n" }), ["install-test", "adapter-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/time-stamp": "changed\n" }), ["install-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "docs/layout.md": "changed\n" }), ["gates"]);
  assert.deepEqual(pullRequest({ "backlog/schema/validate.mjs": "x\n" }), ["backlog-test", "gates"]);
  assert.deepEqual(pullRequest({ "tools/blackout/blackout.py": "x\n" }), ["install-test", "blackout-test", "tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ ".claude-plugin/marketplace.json": "{}\n" }), ["install-test", "gates"]);
});

test("the backlog's tests run for the backlog, and for the manifest that declares its settings", () => {
  assert.deepEqual(pullRequest({ "backlog/schema/validate.mjs": "x\n" }), ["backlog-test", "gates"]);
  assert.deepEqual(pullRequest({ "backlog/test/fixtures/profile.json": "{}\n" }), ["backlog-test", "gates"]);
  assert.deepEqual(pullRequest({ ".claude-plugin/marketplace.json": "{}\n" }), ["install-test", "gates"], "the marketplace file does not call them");
});

test("the rollout check's tests run for the tool, and for the hooks they run", () => {
  assert.deepEqual(pullRequest({ "tools/rollout-check/lib.mjs": "x\n" }), ["install-test", "rollout-check-test", "tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/session-id": "changed\n" }), ["install-test", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/turn-state": "changed\n" }), ["install-test", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/load-proof": "new\n" }), ["install-test", "adapter-tests", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/lib/own-claude.sh": "new\n" }), ["install-test", "adapter-tests", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "install/test/fixtures/manifests/good-v1.toml": "new\n" }), ["install-test", "adapter-tests", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/time-stamp": "changed\n" }), ["install-test", "evals", "gates"], "a hook it does not read does not call them");
});

test("a name git would quote (non-ASCII, a quote, a backslash, a newline) still calls its tests", () => {
  assert.deepEqual(pullRequest({ "tools/blackout/café.py": "x\n" }), ["install-test", "blackout-test", "tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ 'adapters/buzz/a "quoted" name.ts': "x\n" }), ["install-test", "adapter-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/back\\slash": "x\n" }), ["install-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "docs/new\nline.md": "x\n" }), ["gates"]);
});

test("a file is matched as a folder or as itself, never as a prefix of another name", () => {
  const result = pullRequest({ "README.md.orig": "x\n", "toolsx/a": "x\n", "LICENSE.txt": "x\n", "evalsx/a": "x\n" }, [], true);
  assert.notEqual(result.status, 0, result.log);
  assert.match(result.log, /::error::LICENSE\.txt changed, but no test workflow reads it/);
  assert.match(result.log, /::error::evalsx\/a changed, but no test workflow reads it/);
  assert.match(result.log, /::error::README\.md\.orig changed, but no test workflow reads it/);
  assert.match(result.log, /::error::toolsx\/a changed, but no test workflow reads it/);
});

test("any change under .github/ calls every test workflow", () => {
  assert.deepEqual(pullRequest({ ".github/tests-to-run.sh": "x\n" }), ROWS);
  assert.deepEqual(pullRequest({ ".github/workflows/tests.yml": "changed\n" }), ROWS);
  assert.deepEqual(pullRequest({}, [".github/workflows/tests.yml"]), ROWS);
});

test("a moved file calls the tests of the place it left (no rename detection)", () => {
  assert.deepEqual(pullRequest({ "docs/blackout.py": "blackout\n" }, ["tools/blackout/blackout.py"]), ["install-test", "blackout-test", "tool-tests", "gates"]);
});

test("a path no row names fails, and says which; a path no test reads on purpose does not", () => {
  const result = pullRequest({ "COPYING": "x\n", "examples/a.sh": "x\n", "hooks/x": "x\n" }, [], true);
  assert.notEqual(result.status, 0, result.log);
  assert.match(result.log, /::error::COPYING changed, but no test workflow reads it/);
  assert.match(result.log, /::error::examples\/a\.sh changed, but no test workflow reads it/);
  assert.doesNotMatch(result.log, /hooks\/x changed/);
  assert.deepEqual(result.outputs, {}, "no output when it fails");
  // Deleting a file that no row names is not a change to test.
  const repo = repository();
  try {
    const before = repo.commit({ ...base, "old/notes.txt": "x\n" });
    const after = repo.commit({}, ["old/notes.txt"]);
    assert.deepEqual(running(run(repo.dir, "pull_request", before, after)), ["gates"]);
  } finally {
    repo.done();
  }
});

test("a pull request is read from its merge base, as GitHub lists its files: a later change to the base is not in it", () => {
  const repo = repository();
  try {
    const start = repo.commit(base);
    repo.git("checkout", "-q", "-b", "topic");
    const head = repo.commit({ "docs/layout.md": "topic\n" });
    repo.git("checkout", "-q", "main");
    const main = repo.commit({ "install/install": "main moved on\n" });
    assert.deepEqual(running(run(repo.dir, "pull_request", main, head)), ["gates"]);
    assert.deepEqual(running(run(repo.dir, "pull_request", start, head)), ["gates"]);
  } finally {
    repo.done();
  }
});

test("a push and a merge group are read from their base to their commit; a base that is not there calls everything", () => {
  const repo = repository();
  try {
    const before = repo.commit(base);
    const after = repo.commit({ "adapters/buzz/index.ts": "changed\n" });
    assert.deepEqual(running(run(repo.dir, "push", before, after)), ["install-test", "adapter-tests", "evals", "gates"]);
    assert.deepEqual(running(run(repo.dir, "merge_group", before, after)), ["install-test", "adapter-tests", "evals", "gates"]);
    assert.deepEqual(running(run(repo.dir, "push", ZERO, after)), ROWS);
    assert.deepEqual(running(run(repo.dir, "push", "1234567890123456789012345678901234567890", after)), ROWS);
    assert.deepEqual(running(run(repo.dir, "pull_request", "1234567890123456789012345678901234567890", after)), ROWS);
  } finally {
    repo.done();
  }
});

test("a run by hand calls every test workflow", () => {
  const repo = repository();
  try {
    repo.commit(base);
    assert.deepEqual(running(run(repo.dir, "workflow_dispatch", "", "")), ROWS);
  } finally {
    repo.done();
  }
});
