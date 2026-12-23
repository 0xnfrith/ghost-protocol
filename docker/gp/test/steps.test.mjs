// The parts' times of a start's step (steps.mjs), and the two programs that give them to the entrypoint: gp hosted start (GP_STEPS) and setup.mjs (GP_SETUP_STEPS=1).
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stepTimes } from "../steps.mjs";

test("each part is the time since the one before it, the first since the process began, in whole milliseconds", () => {
  const at = [120.4, 150.6, 150.7];
  const t = stepTimes(() => at.shift());
  for (const n of ["load", "pull", "apply"]) t.mark(n);
  assert.equal(t.text(), "load=120 pull=30 apply=0");
});

test("setup says its parts only when asked, on a line of its own before the result", () => {
  const run = (env) => {
    const data = mkdtempSync(join(tmpdir(), "gp-steps-"));
    return spawnSync(process.execPath, [new URL("../setup.mjs", import.meta.url).pathname], {
      encoding: "utf8",
      env: { ...process.env, HOME: data, GP_DATA: data, ...env },
    }).stdout;
  };
  // An empty volume has no relay and no owner: the result is an error either way.
  assert.match(run({}), /^error not set up[^\n]*\n$/);
  assert.match(run({ GP_SETUP_STEPS: "1" }), /^steps load=\d+[^\n]*\nerror not set up[^\n]*\n$/);
});
