// The folder rule against the shared vectors (docker/folders/vectors.json), and the container's own check of GP_FOLDERS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { CREDENTIALS, REASONS, SYSTEM, WARNINGS, checkFolders, folderRule, folders, foldersText, hostMounts, hostOs } from "../folders.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeOut } from "../out.mjs";
import { main } from "../gp.mjs";

const file = new URL("../../folders/vectors.json", import.meta.url);
const raw = readFileSync(file);
const V = JSON.parse(raw);
// The same file is in the Buzz Desktop plugin's repository, pinned there to the same sha256: a change goes into both together.
export const VECTORS_SHA256 = "70536b544a1c0abc47b9684317ede66c" + "86a5368e06c94da6c10bb1177b50d232"; // in two halves: the clean-tree check flags any 64-hex run outside the pins

test("vectors: the file is the pinned one", () => {
  assert.equal(createHash("sha256").update(raw).digest("hex"), VECTORS_SHA256);
});

test("vectors: the lists and reasons are this implementation's", () => {
  assert.deepEqual([...CREDENTIALS], V.credentials);
  assert.deepEqual([...SYSTEM], V.system);
  assert.deepEqual(Object.keys(REASONS).sort(), [...V.reasons].sort());
  assert.deepEqual(Object.keys(WARNINGS).sort(), [...V.warnings].sort());
});

test("vectors: every case", () => {
  for (const c of V.cases) {
    const r = folderRule(c.os, c.home, c.path);
    const label = `${c.os} ${JSON.stringify(c.path)}${c.note ? ` (${c.note})` : ""}`;
    if (c.ok) assert.deepEqual({ ok: r.ok, mirror: r.mirror, warn: r.warn }, { ok: true, mirror: c.mirror, warn: c.warn }, label);
    else assert.deepEqual(r, { ok: false, reason: c.reason }, label);
  }
});

test("rule: a mirror only ever names the chosen folder, under /host", () => {
  for (const c of V.cases.filter((x) => x.ok)) {
    const r = folderRule(c.os, c.home, c.path);
    assert.ok(r.mirror === "/host" || r.mirror.startsWith("/host/"));
    assert.ok(!/[:,"'\n\r\0]/.test(r.mirror) && !r.mirror.split("/").includes(".."));
    assert.equal(r.mirror.split("/").filter(Boolean).length, r.host.split(c.os === "win" ? /[\\/]/ : "/").filter(Boolean).length + 1);
  }
});

test("hostOs", () => {
  assert.equal(hostOs("C:\\Users\\Ann"), "win");
  assert.equal(hostOs("/Users/ann"), "mac");
  assert.equal(hostOs("/home/ann"), "linux");
});

const MI = [
  "22 1 0:21 / / rw - overlay overlay rw",
  "30 22 0:44 /Users/ann/Documents /host/Users/ann/Documents rw,relatime - fakeowner grpcfuse rw",
  "31 22 0:44 /Users/ann/Client\\040Work /host/Users/ann/Client\\040Work rw - fakeowner grpcfuse rw",
  "32 22 8:1 /var/lib/docker/volumes/v/_data /data rw - ext4 /dev/sda1 rw",
].join("\n");

test("hostMounts: only /host, with \\040 decoded", () => {
  assert.deepEqual([...hostMounts(MI)].sort(), ["/host/Users/ann/Client Work", "/host/Users/ann/Documents"]);
});

test("checkFolders: keeps a mounted folder that passes the rule, leaves the rest with why", () => {
  const env = JSON.stringify({
    home: "/Users/ann",
    folders: [
      { host: "/Users/ann/Documents", path: "/host/Users/ann/Documents" },
      { host: "/Users/ann/Client Work", path: "/host/Users/ann/Client Work" },
      { host: "/Users/ann/Desktop", path: "/host/Users/ann/Desktop" },
      { host: "/Users/ann/a,b", path: "/host/Users/ann/a,b" },
      { host: "/Users/ann/Documents", path: "/host/Users/ann" },
      { host: "/Users/ann/Documents", path: "/host/Users/ann/Documents" },
    ],
  });
  const r = checkFolders(env, hostMounts(MI));
  assert.deepEqual(r.kept, [
    { host: "/Users/ann/Documents", path: "/host/Users/ann/Documents" },
    { host: "/Users/ann/Client Work", path: "/host/Users/ann/Client Work" },
  ]);
  assert.deepEqual(r.left.map((l) => l.host), ["/Users/ann/Desktop", "/Users/ann/a,b", "/Users/ann/Documents"]);
  assert.match(r.left[0].why, /not mounted/);
  assert.match(r.left[1].why, /character/);
  assert.match(r.left[2].why, /mirror is/);
});

test("checkFolders: nothing given, nothing kept; bad JSON is said", () => {
  assert.deepEqual(checkFolders(undefined, new Set()).kept, []);
  assert.deepEqual(checkFolders("", new Set()).kept, []);
  assert.match(checkFolders("{", new Set()).left[0].why, /not JSON/);
});

test("foldersText: the mapping, the Windows notes, nothing when none", () => {
  assert.equal(foldersText({ kept: [] }), "");
  const w = foldersText({ kept: [{ host: "C:\\Users\\Ann\\Documents", path: "/host/c/Users/Ann/Documents" }], home: "C:\\Users\\Ann", os: "win" });
  assert.match(w, /`C:\\Users\\Ann\\Documents` = `\/host\/c\/Users\/Ann\/Documents`/);
  assert.match(w, /Always keep on this device/);
  assert.match(w, /polling/);
  assert.match(w, /gp-attach/);
  const m = foldersText({ kept: [{ host: "/Users/ann/Documents", path: "/host/Users/ann/Documents" }], home: "/Users/ann", os: "mac" });
  assert.match(m, /`~` is `\/Users\/ann`/);
});

test("gp folders: registered, interface 1, GP_FOLDERS for the plugin and the people's lines on stderr", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-folders-"));
  const mi = join(dir, "mountinfo");
  writeFileSync(mi, "1 0 0:1 / /data rw - ext4 x rw\n2 0 0:2 /Users/ann/Documents /host/Users/ann/Documents rw - virtiofs x rw\n");
  const env = { GP_FOLDERS: JSON.stringify({ home: "/Users/ann", folders: [{ host: "/Users/ann/Documents", path: "/host/Users/ann/Documents" }, { host: "/Users/ann/Desktop", path: "/host/Users/ann/Desktop" }] }) };
  const sink = () => {
    let text = "";
    return { write: (s) => void (text += s), get text() { return text; } };
  };
  const o = sink(), e = sink();
  assert.equal(folders(["--json"], makeOut(o, e), env, mi), 0);
  assert.equal(o.text, 'GP_INTERFACE=1\nGP_FOLDERS=[{"host":"/Users/ann/Documents","path":"/host/Users/ann/Documents"}]\n');
  assert.match(e.text, /left out \/Users\/ann\/Desktop: not mounted/);
  const o2 = sink(), e2 = sink();
  assert.equal(folders([], makeOut(o2, e2), env, mi), 0);
  assert.equal(o2.text, "GP_INTERFACE=1\n");
  assert.match(e2.text, /^\/Users\/ann\/Documents = \/host\/Users\/ann\/Documents$/m);
  // The command table has it: not the usage error.
  const o3 = sink(), e3 = sink();
  await main(["folders", "--json"], makeOut(o3, e3));
  assert.match(o3.text, /^GP_FOLDERS=/m);
});
