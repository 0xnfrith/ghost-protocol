// The script that picks which test workflows a change calls (.github/tests-to-run.sh), run in made-up git repositories with the real
// list of rows. The `changes` job of tests.yml runs this test before it runs the script. Run by hand: node --test .github/tests-to-run.test.mjs
// ROWS below is the list of rows the script must print, in its order: a row added to the script is added here too.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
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
const run = (dir, EVENT, BASE, HEAD, extra = {}) => {
  const out = join(dir, "..", `${dir.split("/").pop()}.output`);
  writeFileSync(out, "");
  const result = spawnSync("bash", [script], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, EVENT, BASE, HEAD, GITHUB_OUTPUT: out, ...extra } });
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

test("an empty change still calls the gates, and nothing else; a push to main also calls the evals", () => {
  assert.deepEqual(pullRequest({}), ["gates"]);
  const repo = repository();
  try {
    const before = repo.commit(base);
    const after = repo.commit();
    assert.deepEqual(running(run(repo.dir, "push", before, after)), ["evals", "gates"]);
    assert.deepEqual(running(run(repo.dir, "merge_group", before, after)), ["gates"]);
  } finally {
    repo.done();
  }
});

test("a change to one part calls only the tests that read it, and the gates", () => {
  assert.deepEqual(pullRequest({ "tools/blackout/blackout.py": "changed\n" }), ["install-test", "blackout-test", "tool-tests", "evals", "gates"]);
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
  assert.deepEqual(pullRequest({ "docker/test": "x\n" }), ["tool-tests", "gates"], "the image's test is not in the image");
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
  assert.deepEqual(pullRequest({ "adapters/buzz/src/client.mjs": "changed\n" }), ["install-test", "adapter-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/turn-state": "changed\n" }), ["install-test", "rollout-check-test", "evals", "gates"]);
});

test("the evals run for what the agent runs, and for the evals themselves; not for the docs, the backlog or the other tools", () => {
  assert.deepEqual(pullRequest({ "evals/run": "x\n" }), ["evals", "gates"]);
  assert.deepEqual(pullRequest({ "evals/ci/run": "x\n" }), ["evals", "gates"]);
  assert.deepEqual(pullRequest({ ".mcp.json": "{}\n" }), ["install-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "adapters/buzz/hooks/reply-guard": "x\n" }), ["install-test", "adapter-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/time-stamp": "changed\n" }), ["install-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "docs/layout.md": "changed\n" }), ["gates"]);
  assert.deepEqual(pullRequest({ "backlog/schema/validate.mjs": "x\n" }), ["backlog-test", "gates"]);
  assert.deepEqual(pullRequest({ "tools/blackout/blackout.py": "x\n" }), ["install-test", "blackout-test", "tool-tests", "evals", "gates"], "the installer installs it for the agent");
  assert.deepEqual(pullRequest({ "tools/ruleset/ruleset": "x\n" }), ["install-test", "tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ ".claude-plugin/marketplace.json": "{}\n" }), ["install-test", "evals", "gates"], "the image's plugin is a directory marketplace");
});

test("the backlog's tests run for the backlog, and for the manifest that declares its settings", () => {
  assert.deepEqual(pullRequest({ "backlog/schema/validate.mjs": "x\n" }), ["backlog-test", "gates"]);
  assert.deepEqual(pullRequest({ "backlog/test/fixtures/profile.json": "{}\n" }), ["backlog-test", "gates"]);
  assert.deepEqual(pullRequest({ ".claude-plugin/marketplace.json": "{}\n" }), ["install-test", "evals", "gates"], "the marketplace file does not call them");
});

test("the rollout check's tests run for the tool, and for the hooks they run", () => {
  assert.deepEqual(pullRequest({ "tools/rollout-check/lib.mjs": "x\n" }), ["install-test", "rollout-check-test", "tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/session-id": "changed\n" }), ["install-test", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/turn-state": "changed\n" }), ["install-test", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/load-proof": "new\n" }), ["install-test", "adapter-tests", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "hooks/lib/own-claude.sh": "new\n" }), ["install-test", "adapter-tests", "rollout-check-test", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "install/test/fixtures/manifests/good-v1.toml": "new\n" }), ["install-test", "adapter-tests", "rollout-check-test", "gates"]);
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
  assert.deepEqual(pullRequest({ "docs/blackout.py": "blackout\n" }, ["tools/blackout/blackout.py"]), ["install-test", "blackout-test", "tool-tests", "evals", "gates"]);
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

// What the evals read (evals/ci/run): they build the image from the commit's files (docker/Dockerfile) on a VM, sign with the commit's own
// gp, and talk to the agent the image runs. Derived from the tree and not from a list kept beside it, starting from the entry points:
//   - evals/, the suite itself;
//   - the image: docker/Dockerfile, .dockerignore and every source its COPY lines name (COPY . is the whole tree, and what of it the
//     image runs is found by the references below);
//   - the plugin, as Claude Code loads it from the image's directory marketplace: .claude-plugin/plugin.json and marketplace.json,
//     .mcp.json, hooks/hooks.json, and the folders it reads by convention (agents/, commands/, skills/, output-styles/).
// Then every file those read, and every file those read in turn: a path of the tree written after a variable or a command
// substitution ($ROOT/x, ${GP_ROOT}/x, "$EVALS"/x, $(dirname "$0")/../x, ${CLAUDE_PLUGIN_ROOT}/x) or after /opt/ghost-protocol/ (where
// the image keeps the tree), from the repository's root or from the reading file's folder; a quoted relative path ("./x.mjs",
// "../lib/x"); and a join(...) of quoted names, after GP_ROOT from the root, after anything else from the reading file's folder or
// its parent. A folder named on its own (not a longer path through it) is read whole.
// A test is never what the evals read, and is never followed: a file under a test/, t/ or fixtures/ folder, or named *.test.*, outside
// evals/. A .md file is read (the persona, the agent's prompts) but not followed: what it names is for a person. A file under .github/
// is left out: a change to one calls every row.
// WHAT IT CANNOT SEE, because it reads text: a path built in steps (D=evals/ci; cat "$ROOT/$D/run"), a path written with no
// variable before it (cat hooks/lib/hook.sh, run from the root), and a name put together in code ("hooks/" + name). A brace set
// ($ROOT/hooks/{a,b}) is seen as its whole folder. A read written one of those ways is added to the evals row by hand, and the test of the unseen spellings below
// holds this comment true. It sees too much rather than too little: a path in a comment counts as read.
const NOT_FOLLOWED = /\.md$/;
const isTestFile = (file) => !file.startsWith("evals/") && /(^|\/)(test|t|fixtures)(\/|$)|\.test\./.test(file);
const PLUGIN_ENTRIES = [".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", ".mcp.json", "hooks/hooks.json"];
const PLUGIN_FOLDERS = ["agents/", "commands/", "skills/", "output-styles/"];
const deriveEvalsReads = (tree, read) => {
  const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const files = new Set(tree);
  const folders = new Set(tree.flatMap((file) => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
  const reads = new Set();
  const queue = [];
  const add = (path) => {
    for (const file of files.has(path) ? [path] : tree.filter((f) => f.startsWith(`${path}/`))) {
      if (reads.has(file) || isTestFile(file) || file.startsWith(".github/")) continue;
      reads.add(file);
      queue.push(file);
    }
  };
  for (const file of tree) {
    if (file.startsWith("evals/") || ["docker/Dockerfile", ".dockerignore", ...PLUGIN_ENTRIES].includes(file) || PLUGIN_FOLDERS.some((d) => file.startsWith(d))) add(file);
  }
  const anchor = String.raw`(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?"?/|\)"?/|/opt/ghost-protocol/)`;
  const end = (path) => (folders.has(path) ? String.raw`/?(?![A-Za-z0-9_./-])` : String.raw`(?![A-Za-z0-9_-]|\.[A-Za-z0-9])`);
  while (queue.length > 0) {
    const file = queue.shift();
    const text = read(file);
    if (text === null || text.includes("\0") || NOT_FOLLOWED.test(file)) continue;
    const here = posix.dirname(file);
    if (file === "docker/Dockerfile") {
      for (const line of text.matchAll(/^COPY\s+(?!--from)(.+)$/gm)) {
        for (const source of line[1].trim().split(/\s+/).slice(0, -1)) if (source !== ".") add(posix.normalize(source));
      }
    }
    for (const call of text.matchAll(/join\(\s*([A-Za-z_.$]+)\s*((?:,\s*["'][^"'\n]+["']\s*)+)\)/g)) {
      const names = [...call[2].matchAll(/["']([^"'\n]+)["']/g)].map((m) => m[1]);
      const at = call[1] === "GP_ROOT" ? [posix.join(...names)] : [posix.join(here, ...names), posix.join(here, "..", ...names)];
      for (const path of at) if (files.has(path) || folders.has(path)) add(path);
    }
    for (const path of [...files, ...folders]) {
      if (reads.has(path)) continue;
      const fromHere = posix.relative(here, path);
      const spellings = [`${anchor}${escaped(path)}`, `${anchor}${escaped(fromHere)}`, `["'\`]${escaped(fromHere.startsWith("..") ? fromHere : `./${fromHere}`)}`];
      if (new RegExp(`(?:${spellings.join("|")})${end(path)}`).test(text)) add(path);
    }
  }
  return [...reads].sort();
};

const root = join(dirname(script), "..");
const trackedFiles = () => {
  const result = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split("\0").filter(Boolean);
};
const evalsReads = (tree = trackedFiles()) =>
  deriveEvalsReads(tree, (file) => {
    try {
      return readFileSync(join(root, file), "utf8");
    } catch {
      return null;
    }
  });

// The evals are never public: tools/publish/export leaves evals/ out of every export, whatever the allowlist says, and in the public
// repository evals.yml finds no evals/ci/run and passes with a notice. So a tree without the evals (an export) has no evals row to hold,
// and the test of the row is skipped there, saying why. The internal tree is told from an export by tools/publish/internal/, which no
// export holds either: a tree that holds it must hold the evals, so the test is never skipped there.
const hasEvals = (tree) => tree.includes("evals/ci/run");
const isExport = (tree) => !tree.some((file) => file.startsWith("tools/publish/internal/"));
const NO_EVALS = "this tree has no evals/ci/run, as in an export (the evals are never public), so there is no evals row to hold";
const evalsSkip = (tree = trackedFiles()) => (hasEvals(tree) ? false : NO_EVALS);
const notSkipped = new Set();
const EVALS_ROW_TEST = "the evals row names exactly what the evals read: a change to one of those files calls the evals, and a change to any other file does not";

test("the derivation of what the evals read follows every spelling it names, and its comment names the spellings it cannot see", () => {
  const tree = [".github/w.yml", "evals/run", "hooks/hooks.json", "hooks/a", "hooks/lib/x.sh", "hooks/lib/y.sh", "persona/p.md", "persona/q.md", "src/m.mjs", "src/n.mjs", "src/test/m.test.mjs", "src/o.test.mjs", "docs/d.md", "tools/t/run", "tools/u", "docker/Dockerfile", "docker/gp/g.mjs", "docker/gp/test/g.test.mjs", "README.md"];
  const derive = (texts) => deriveEvalsReads(tree, (file) => texts[file] ?? "");
  const only = ["docker/Dockerfile", "evals/run", "hooks/hooks.json"];
  const plus = (...files) => [...only, ...files].sort();
  assert.deepEqual(derive({}), only, "the entry points alone");
  for (const spelling of ['"$ROOT/hooks/a"', '"${ROOT}/hooks/a"', '"$ROOT"/hooks/a', "$REPO/hooks/a", "${CLAUDE_PLUGIN_ROOT}/hooks/a", "/opt/ghost-protocol/hooks/a", '"$(dirname "$0")/../hooks/a"', '"$EVALS/../hooks/a"']) {
    assert.deepEqual(derive({ "evals/run": spelling }), plus("hooks/a"), spelling);
  }
  assert.deepEqual(derive({ "hooks/hooks.json": '{"command": "${CLAUDE_PLUGIN_ROOT}/hooks/a"}', "hooks/a": '. "$(dirname "$0")/lib/x.sh"' }), plus("hooks/a", "hooks/lib/x.sh"), "followed in turn, from the reading file's folder");
  assert.deepEqual(derive({ "evals/run": "$ROOT/src/m.mjs", "src/m.mjs": 'import { n } from "./n.mjs";' }), plus("src/m.mjs", "src/n.mjs"), "a relative import");
  assert.deepEqual(derive({ "evals/run": "$ROOT/src/m.mjs", "src/m.mjs": 'readFileSync(join(GP_ROOT, "persona", "p.md"))' }), plus("src/m.mjs", "persona/p.md"), "a join after GP_ROOT");
  assert.deepEqual(derive({ "evals/run": "$ROOT/src/m.mjs", "src/m.mjs": 'readFileSync(join(here, "..", "persona", "q.md"))' }), plus("src/m.mjs", "persona/q.md"), "a join from the file's folder");
  assert.deepEqual(derive({ "evals/run": "$ROOT/src/m.mjs", "src/m.mjs": 'readFileSync(join(dir, "p.md"))' }), plus("src/m.mjs"), "a join after another folder, of a name that is not beside the file, is not read");
  assert.deepEqual(derive({ "evals/run": '"$ROOT/hooks/a" "$ROOT/.github/w.yml"' }), plus("hooks/a"), "nothing under .github/");
  assert.deepEqual(derive({ "evals/run": '"$ROOT/hooks/lib"' }), plus("hooks/lib/x.sh", "hooks/lib/y.sh"), "a folder named on its own is read whole");
  assert.deepEqual(derive({ "evals/run": '"$ROOT/hooks/lib/"' }), plus("hooks/lib/x.sh", "hooks/lib/y.sh"), "and with its /");
  assert.deepEqual(derive({ "evals/run": '"$ROOT/src"' }), plus("src/m.mjs", "src/n.mjs"), "a test in a folder read whole is not read");
  assert.deepEqual(derive({ "evals/run": '"$ROOT/src/o.test.mjs" "$ROOT/tools/t/run"' }), only, "nor a test named by its path");
  assert.deepEqual(derive({ "docker/Dockerfile": "COPY docker/gp /opt/gp\nCOPY . /opt/ghost-protocol\nCOPY --from=build /out/ /opt/x/" }), plus("docker/gp/g.mjs"), "a COPY source; COPY . alone adds nothing");
  assert.deepEqual(derive({ "evals/run": "$ROOT/persona/p.md", "persona/p.md": "see $ROOT/docs/d.md" }), plus("persona/p.md"), "a .md file is read, not followed");
  assert.deepEqual(derive({ "evals/run": '"$ROOT/hooks/a.bak" "$ROOT/tools/uv"' }), only, "a name that only starts a longer one is not read");
  // What it cannot see, as its comment says: a path built in steps, a path with no variable before it, a name put together in code.
  assert.deepEqual(derive({ "evals/run": 'cat "$ROOT"/hooks/lib/{x,y}.sh' }), plus("hooks/lib/x.sh", "hooks/lib/y.sh"), "a brace set reads its whole folder");
  for (const unseen of ['D=hooks/lib; cat "$ROOT/$D/x.sh"', "cat hooks/a", 'readFileSync("hooks/" + name)']) {
    assert.deepEqual(derive({ "evals/run": unseen }), only, `${unseen}: written down as unseen, so the row is kept by hand for it`);
  }
});

test(EVALS_ROW_TEST, { skip: evalsSkip() }, () => {
  notSkipped.add("evals row");
  const tree = trackedFiles();
  const reads = evalsReads(tree);
  // The derivation must not come back short: these are files the evals read today, through each kind of reference.
  for (const known of ["evals/ci/run", "evals/scenarios/hello-attested.sh", "docker/Dockerfile", "docker/entrypoint.sh", "docker/gp/gp.mjs", "docker/gp/attest.mjs", ".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", ".mcp.json", "adapters/buzz/src/launch.mjs", "adapters/buzz/package-lock.json", "hooks/hooks.json", "hooks/buzz-rules", "hooks/lib/hook.sh", "persona/agent.md", "persona/buzz-rules.md", "agents/blackout.md", "install/service/start", "install/lib/common.sh", "install/pins.env"]) {
    assert.ok(reads.includes(known), `${known} is not among the files the evals read, as derived: ${reads.length} files`);
  }
  assert.ok(reads.length >= 150, `only ${reads.length} files derived`);
  for (const file of reads) assert.ok(!isTestFile(file) && !file.startsWith(".github/"), `${file} is a test or under .github/`);
  const others = tree.filter((file) => !reads.includes(file) && !file.startsWith(".github/"));
  const repo = repository();
  try {
    let before = repo.commit(Object.fromEntries(tree.filter((file) => !file.startsWith(".github/")).map((file) => [file, "x\n"])));
    // Every other file at once: the row calls the evals for none of them (a change that calls a row for one file calls it for all).
    const after = repo.commit(Object.fromEntries(others.map((file) => [file, "changed\n"])));
    const result = run(repo.dir, "pull_request", before, after);
    assert.equal(result.status, 0, result.log);
    assert.equal(result.outputs.evals, "false", `the evals row names a file the evals do not read: ${result.log.match(/^evals: .*$/m)?.[0]}`);
    before = after;
    // One commit for each file the evals read, so that a file the row misses is not hidden by another that it names.
    const missed = [];
    for (const [n, file] of reads.entries()) {
      const next = repo.commit({ [file]: `changed ${n}\n` });
      const one = run(repo.dir, "pull_request", before, next);
      if (one.status !== 0 || one.outputs.evals !== "true") missed.push(file);
      before = next;
    }
    assert.deepEqual(missed, [], `the evals read ${missed.length} file(s) that a change does not call them for: add each path to the evals row of .github/tests-to-run.sh`);
  } finally {
    repo.done();
  }
});

test("this test passes in the public export of the tree, as the publish makes it, with the evals row's test skipped there", { skip: !hasEvals(trackedFiles()) && "this tree has no evals: it is an export already" }, () => {
  notSkipped.add("export");
  const work = mkdtempSync(join(tmpdir(), "tests-to-run-export-"));
  try {
    // The working tree as a commit (a scratch index, so the real one is untouched), and its export by tools/publish/export.
    const git = (args, env = {}) => {
      const result = spawnSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: join(work, "index"), ...env } });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git(["read-tree", "HEAD"]);
    git(["add", "-A", "--", "."]);
    const who = { GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };
    const commit = git(["commit-tree", git(["write-tree"]), "-m", "the working tree"], who);
    const dir = join(work, "export");
    mkdirSync(dir);
    const exported = spawnSync(join(root, "tools/publish/export"), ["--dir", commit, dir], { cwd: root, encoding: "utf8" });
    assert.equal(exported.status, 0, exported.stderr);
    assert.ok(!readdirSync(dir).includes("evals"), "the export holds evals/");
    const repo = (args) => {
      const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    repo(["init", "-q", "--initial-branch=main"]);
    repo(["add", "-A"]);
    repo(["commit", "-q", "-m", "export"]);
    // node --test tells a child run by NODE_TEST_CONTEXT: without it, this is a run of its own, as CI makes it in the public repository.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ".github/tests-to-run.test.mjs"], { cwd: dir, encoding: "utf8", env, timeout: 300_000 });
    const tap = result.stdout + result.stderr;
    assert.equal(result.status, 0, `this test fails in the export:\n${tap.split("\n").filter((line) => /^\s*(not ok|error:)/.test(line)).join("\n")}`);
    const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(tap, new RegExp(`^ok \\d+ - ${escaped(EVALS_ROW_TEST)} # SKIP ${escaped(NO_EVALS)}$`, "m"), "the evals row's test is not skipped in the export");
    assert.match(tap, /^# fail 0$/m);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("the evals row's test and the export test are skipped only in a tree with no evals, and the internal tree has them", () => {
  assert.equal(evalsSkip(["evals/ci/run", "docker/Dockerfile"]), false);
  assert.equal(evalsSkip(["evals/test", "docker/Dockerfile"]), NO_EVALS, "evals/ci/run is what the evals job runs");
  assert.equal(evalsSkip(["docker/Dockerfile"]), NO_EVALS);
  const tree = trackedFiles();
  assert.equal(evalsSkip(tree), isExport(tree) ? NO_EVALS : false, isExport(tree) ? "an export holds the evals" : "the internal tree has no evals/ci/run");
  // And neither test above was skipped where the evals are (this test runs after them: run the whole file, as the changes job does).
  if (hasEvals(tree)) assert.deepEqual([...notSkipped].sort(), ["evals row", "export"], "a test of the evals row or of the export was skipped in a tree with the evals");
});

test("a change to tests alone does not call the evals", () => {
  assert.deepEqual(pullRequest({ "adapters/buzz/test/reply.test.mjs": "x\n" }), ["install-test", "adapter-tests", "gates"]);
  assert.deepEqual(pullRequest({ "install/test/install.test.sh": "x\n" }), ["install-test", "gates"]);
  assert.deepEqual(pullRequest({ "docker/gp/test/gp.test.mjs": "x\n" }), ["tool-tests", "gates"]);
  assert.deepEqual(pullRequest({ "docker/gp/skills/profile_update.md": "x\n" }), ["adapter-tests", "tool-tests", "evals", "gates"], "the Tools manifest test reads buzz-megatech's skills");
  assert.deepEqual(pullRequest({ "tools/release/t/quickstart.sh": "x\n" }), ["install-test", "tool-tests", "gates"]);
  // The tests of the evals themselves are part of the suite: evals/ci/run runs evals/test first.
  assert.deepEqual(pullRequest({ "evals/test": "x\n" }), ["evals", "gates"]);
});

test("a path that starts with ! takes a file or a folder back out of its row, and only of its row", () => {
  // adapters/buzz/ is in the evals row with !adapters/buzz/test/ taken out; the adapter's own row still names it.
  assert.deepEqual(pullRequest({ "adapters/buzz/src/x.mjs": "x\n" }), ["install-test", "adapter-tests", "evals", "gates"]);
  assert.deepEqual(pullRequest({ "adapters/buzz/test/x.mjs": "x\n" }), ["install-test", "adapter-tests", "gates"]);
  assert.deepEqual(pullRequest({ "adapters/buzz/testing/x.mjs": "x\n" }), ["install-test", "adapter-tests", "evals", "gates"], "a folder is taken out by its own name, not as a prefix");
  assert.deepEqual(pullRequest({ "docker/test": "x\n", "docker/folders/get-scripts.test.mjs": "x\n" }), ["tool-tests", "gates"], "a file taken out");
  assert.deepEqual(pullRequest({ "docker/tests.md": "x\n" }), ["tool-tests", "evals", "gates"], "a file is taken out as itself, not as a prefix of another name");
  assert.deepEqual(pullRequest({ "docker/test": "x\n", "docker/entrypoint.sh": "x\n" }), ["tool-tests", "evals", "gates"]);
  // A file that only a ! path names is named by no row.
  const repo = repository();
  try {
    const before = repo.commit(base);
    const after = repo.commit({ "install/test/x.sh": "x\n" });
    const rows = run(repo.dir, "pull_request", before, after);
    assert.equal(rows.status, 0, "install-test still names install/");
  } finally {
    repo.done();
  }
});

test("a push to main calls the evals whatever it changed, and says why; a pull request and a merge group call them only for what they read", () => {
  const repo = repository();
  try {
    const before = repo.commit(base);
    const docs = repo.commit({ "docs/layout.md": "changed\n" });
    const pushed = run(repo.dir, "push", before, docs);
    assert.deepEqual(running(pushed), ["evals", "gates"]);
    assert.match(pushed.log, /^evals: true \(a push to main runs it whatever changed\)$/m);
    assert.deepEqual(running(run(repo.dir, "pull_request", before, docs)), ["gates"]);
    assert.deepEqual(running(run(repo.dir, "merge_group", before, docs)), ["gates"]);
    const adapter = repo.commit({ "adapters/buzz/index.ts": "changed again\n" });
    const named = run(repo.dir, "push", docs, adapter);
    assert.deepEqual(running(named), ["install-test", "adapter-tests", "evals", "gates"]);
    assert.match(named.log, /^evals: true \(adapters\/buzz\/index\.ts\)$/m, "a push that changes what the evals read names that file");
    assert.match(pushed.log, /^install-test: false$/m, "only the evals run on every push");
  } finally {
    repo.done();
  }
});

// A push to main whose tree the evals of its pull request's last run already passed on (EVALS_BORROWED, from .github/tree-skip.sh, which
// names that run): the evals alone are left out of the push, whatever it changed, and the table says which run stands. For any other event
// the variable changes nothing, and for any other row too.
test("a push whose tree already passed the evals does not call them, whatever it changed, and no other row changes", () => {
  const repo = repository();
  try {
    const before = repo.commit(base);
    const docs = repo.commit({ "docs/layout.md": "changed\n" });
    const adapter = repo.commit({ "adapters/buzz/index.ts": "changed again\n" });
    const workflow = repo.commit({ ".github/workflows/tests.yml": "changed\n", "docker/gp/gp.mjs": "changed\n" });
    const why = "run 900 (https://github.com/o/r/actions/runs/900), pull request #7 at aaaaaaaaaaaa, tree 777777777777";
    for (const [from, to] of [[before, docs], [docs, adapter], [adapter, workflow]]) {
      const plain = run(repo.dir, "push", from, to);
      const borrowed = run(repo.dir, "push", from, to, { EVALS_BORROWED: why });
      assert.equal(borrowed.status, 0, borrowed.log);
      assert.match(plain.log, /^evals: true/m, "without it, a push calls the evals");
      assert.match(borrowed.log, new RegExp(`^evals: false \\(its tree already passed the evals: ${why.replace(/[().#]/g, "\\$&")}\\)$`, "m"));
      assert.deepEqual(running(borrowed), running(plain).filter((name) => name !== "evals"), "every row but the evals is as it was");
      assert.equal(borrowed.outputs.evals, "false");
    }
    // Several lines in the text stay one line of the table.
    const lines = run(repo.dir, "push", before, docs, { EVALS_BORROWED: "run 1\nrun 2" });
    assert.match(lines.log, /^evals: false \(its tree already passed the evals: run 1 run 2\)$/m);
    // An empty value, or none, is no borrowing.
    for (const value of ["", undefined]) {
      const none = run(repo.dir, "push", before, docs, value === undefined ? {} : { EVALS_BORROWED: value });
      assert.match(none.log, /^evals: true \(a push to main runs it whatever changed\)$/m);
    }
  } finally {
    repo.done();
  }
});

test("a pull request, a merge group and a run by hand ignore a borrowed verdict: the evals are called as for any change", () => {
  const repo = repository();
  try {
    const before = repo.commit(base);
    const docker = repo.commit({ "docker/gp/gp.mjs": "changed\n" });
    const docs = repo.commit({ "docs/layout.md": "changed\n" });
    const why = "run 900, pull request #7";
    for (const event of ["pull_request", "merge_group"]) {
      assert.deepEqual(running(run(repo.dir, event, before, docker, { EVALS_BORROWED: why })), running(run(repo.dir, event, before, docker)), event);
      assert.ok(running(run(repo.dir, event, before, docker, { EVALS_BORROWED: why })).includes("evals"), `${event}: a change the evals read still calls them`);
      assert.deepEqual(running(run(repo.dir, event, docker, docs, { EVALS_BORROWED: why })), running(run(repo.dir, event, docker, docs)), event);
    }
    const byHand = run(repo.dir, "workflow_dispatch", before, docs, { EVALS_BORROWED: why });
    assert.ok(running(byHand).includes("evals"), "a run by hand calls everything, the evals included");
    assert.deepEqual(running(byHand), running(run(repo.dir, "workflow_dispatch", before, docs)));
  } finally {
    repo.done();
  }
});

// The script of `all-tests` in tests.yml, run as the job runs it, with the `needs` it would get. A skipped evals job passes only
// when `changes` said the evals do not apply; merge-by-policy reads only all-tests (.github/required-checks), so this is its rule too.
const allTests = (needs) => {
  const text = readFileSync(join(root, ".github/workflows/tests.yml"), "utf8");
  const job = text.slice(text.indexOf("\n  all-tests:\n"));
  const block = job.slice(job.indexOf("        run: |\n") + "        run: |\n".length).split("\n");
  const lines = [];
  for (const line of block) {
    if (line !== "" && !line.startsWith("          ")) break;
    lines.push(line.slice(10));
  }
  assert.ok(lines.length > 10, "the script of all-tests was not found in tests.yml");
  const summary = join(mkdtempSync(join(tmpdir(), "all-tests-")), "summary");
  const result = spawnSync("bash", ["-c", lines.join("\n")], { encoding: "utf8", env: { PATH: process.env.PATH, NEEDS: JSON.stringify(needs), GITHUB_STEP_SUMMARY: summary } });
  rmSync(dirname(summary), { recursive: true, force: true });
  return { status: result.status, log: result.stdout + result.stderr };
};
const needs = (called, results) => ({
  changes: { result: "success", outputs: { rows: ROWS.join(" "), ...Object.fromEntries(ROWS.map((name) => [name, called[name] ?? "false"])) } },
  ...Object.fromEntries(ROWS.map((name) => [name, { result: results[name] ?? ((called[name] ?? "false") === "true" ? "success" : "skipped") }])),
});

test("all-tests passes a skipped evals job only when the change did not call the evals", () => {
  const passed = allTests(needs({ gates: "true" }, {}));
  assert.equal(passed.status, 0, passed.log);
  assert.match(passed.log, /^evals: called false, skipped$/m);
  const ran = allTests(needs({ gates: "true", evals: "true" }, {}));
  assert.equal(ran.status, 0, ran.log);
  for (const [evals, result, error] of [
    ["true", "skipped", "evals: called true, skipped"],
    ["true", "failure", "evals: called true, failure"],
    ["true", "cancelled", "evals: called true, cancelled"],
    ["false", "success", "evals: called false, success"],
    ["false", "failure", "evals: called false, failure"],
  ]) {
    const failed = allTests(needs({ gates: "true", evals }, { evals: result }));
    assert.equal(failed.status, 1, `${evals}, ${result}: ${failed.log}`);
    assert.match(failed.log, new RegExp(`^::error::${error}$`, "m"));
  }
  const noChanges = needs({ gates: "true" }, {});
  noChanges.changes.result = "failure";
  const unknown = allTests(noChanges);
  assert.equal(unknown.status, 1, "a skipped evals job never passes when the selection itself failed");
  assert.match(unknown.log, /Working out which tests apply failed/);
  const required = readFileSync(join(root, ".github/required-checks"), "utf8").split("\n").filter((line) => line && !line.startsWith("#"));
  assert.deepEqual(required, ["15368 all-tests"], "merge-by-policy and the ruleset read all-tests alone");
});

// An edit of the title or the description that copies the head's earlier verdict (CARRY=1, set from .github/carry-verdict.sh): the gates
// alone are called, whatever the change touches, and the table says why; without CARRY the same change calls what it reads.
test("an edit that copies the head's verdict calls the gates alone, and any other pull request calls what it reads", () => {
  const repo = repository();
  try {
    const first = repo.commit(base);
    const head = repo.commit({ "docker/gp/gp.mjs": "changed\n", ".github/workflows/tests.yml": "changed\n" });
    const copied = run(repo.dir, "pull_request", first, head, { CARRY: "1" });
    assert.deepEqual(running(copied), ["gates"], copied.log);
    assert.match(copied.log, /an edit at the head's green result/);
    const normal = run(repo.dir, "pull_request", first, head);
    assert.ok(running(normal).length > 1, "without CARRY a change under .github/ calls everything");
    for (const value of ["", "0", "true", "yes"]) {
      const other = run(repo.dir, "pull_request", first, head, { CARRY: value });
      assert.deepEqual(running(other), running(normal), `CARRY=${value} is not CARRY=1`);
    }
  } finally {
    repo.done();
  }
});

test("an edit that copies a verdict: all-tests passes it when the copied verdict is a success, and never otherwise", () => {
  const copy = (carried, over = {}) => {
    const n = needs({ gates: "true" }, over);
    n.changes.outputs.edit = "true";
    n.changes.outputs.carried = carried;
    return allTests(n);
  };
  const passed = copy("success");
  assert.equal(passed.status, 0, passed.log);
  assert.match(passed.log, /Every test that applies passed/);
  for (const carried of ["failed: the head's newest all-tests ended failure", "cancelled: x", "pending: x", "missing: x", "not from tests.yml: x", ""]) {
    const failed = copy(carried);
    assert.equal(failed.status, 1, `${carried}: ${failed.log}`);
    assert.match(failed.log, /^::error::an edit of the title or description copies the earlier verdict of the head, and it is not a pass/m);
  }
  const heavy = copy("success", { evals: "success" }); // an edit's run that ran a test it should have skipped
  assert.equal(heavy.status, 1, "a test that ran when the row said false is still a problem");
  const gatesRed = copy("success", { gates: "failure" });
  assert.equal(gatesRed.status, 1, "the gates still have to pass on an edit");
  // Not an edit: the two outputs change nothing, in either value they have.
  const plain = needs({ gates: "true" }, {});
  plain.changes.outputs.edit = "false";
  plain.changes.outputs.carried = "";
  assert.equal(allTests(plain).status, 0);
});
