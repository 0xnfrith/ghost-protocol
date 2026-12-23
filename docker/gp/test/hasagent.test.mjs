// gp has-agent: whether an agent was made in this volume, as the signer says it. The entrypoint asks it while it waits for its boot file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const GP = fileURLToPath(new URL("../gp.mjs", import.meta.url));

test("gp has-agent exits 0 when the volume holds an agent and 1 when it does not, whether or not the key can be used, and never shows it", () => {
  const data = mkdtempSync(join(tmpdir(), "gp-has-agent-"));
  try {
    const ask = () => {
      const r = spawnSync(process.execPath, [GP, "has-agent"], { env: { PATH: process.env.PATH, HOME: data, GP_DATA: data }, encoding: "utf8" });
      return [r.status, r.stdout, r.stderr];
    };
    assert.deepEqual(ask(), [1, "GP_INTERFACE=1\nGP_HAS_AGENT=no\n", ""]);
    mkdirSync(join(data, ".gp"));
    writeFileSync(join(data, ".gp", "agent.key"), "zebra");
    chmodSync(join(data, ".gp", "agent.key"), 0o000);
    assert.deepEqual(ask(), [0, "GP_INTERFACE=1\nGP_HAS_AGENT=yes\n", ""]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});
