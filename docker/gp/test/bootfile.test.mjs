// The boot file (bootfile.mjs, and `gp hosted start` with GP_BOOT_FILE) against a fake order service: the two values read from a file in place of the environment, the file wiped
// once the service has answered, and kept where nothing answered. A refusal never says what a line held, because one line is the token.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeOrder } from "./fake-order.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-bootfile-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { hosted } = await import("../hosted.mjs");
const { readBootFile, wipeBootFile } = await import("../bootfile.mjs");
const { GpError, makeOut } = await import("../out.mjs");
const { writeFileAtomic } = await import("../files.mjs");
const dir = mkdtempSync(join(tmpdir(), "gp-bootfile-in-"));
test.after(() => (rmSync(data, { recursive: true, force: true }), rmSync(dir, { recursive: true, force: true })));

const reset = () => readdirSync(data).forEach((f) => rmSync(join(data, f), { recursive: true, force: true }));
const publicHost = async () => [{ address: "93.184.216.34" }];
const fileOf = (s, name = "boot.env") => {
  const p = join(dir, name);
  writeFileSync(p, `GP_BOOT_TOKEN=${s.token}\nGP_ORDER_URL=${s.origin}\n`);
  return p;
};
async function gp(argv, env) {
  const [so, se] = [[], []];
  const out = makeOut({ write: (t) => so.push(t) }, { write: (t) => se.push(t) });
  let code = 0;
  try {
    code = await hosted(argv, out, { env, lookup: publicHost });
  } catch (err) {
    if (!(err instanceof GpError)) throw err;
    out.error(err.code, err.message);
    code = err.exitCode;
  }
  const all = so.join("") + se.join("");
  return { code, stdout: so.join(""), all, error: /^GP_ERROR=(.*)$/m.exec(so.join(""))?.[1] };
}
const refusal = (fn) => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail("it was not refused");
};

test("the file's two values are read, in either order, with a blank line allowed", () => {
  const p = join(dir, "a.env");
  writeFileSync(p, `GP_ORDER_URL=https://orders.test\n\nGP_BOOT_TOKEN=${"ab".repeat(16)}\n`);
  assert.deepEqual(readBootFile(p), { GP_BOOT_TOKEN: "ab".repeat(16), GP_ORDER_URL: "https://orders.test" });
  assert.equal(readBootFile(join(dir, "none.env")), null);
  writeFileSync(p, "GP_ORDER_URL=https://orders.test\n");
  assert.deepEqual(readBootFile(p), { GP_BOOT_TOKEN: "", GP_ORDER_URL: "https://orders.test" });
});

test("a file that is not a plain file of the two lines is refused, and the refusal does not say what a line held", () => {
  const secret = "c3".repeat(16);
  const p = join(dir, "b.env");
  const refused = (text) => {
    writeFileSync(p, text);
    const err = refusal(() => readBootFile(p));
    assert.equal(err.code, "bad-boot-file");
    assert.ok(!err.message.includes(secret), err.message);
    return err.message;
  };
  assert.match(refused(`GP_BOOT_TOKEN=${secret}\nGP_EXTRA=1\n`), /line 2 is not a new/);
  assert.match(refused(`GP_BOOT_TOKEN=${secret}\nGP_BOOT_TOKEN=${secret}\n`), /line 2 is not a new/);
  assert.match(refused(`export GP_BOOT_TOKEN=${secret}\n`), /line 1 is not a new/);
  // A file that holds neither value is not a boot file yet: an empty one, or one of blank lines.
  assert.match(refused(""), /holds neither value/);
  assert.match(refused("\n\n"), /holds neither value/);
  assert.match(refused(`GP_BOOT_TOKEN=${secret} x\n`), /line 1 is not a new/);
  assert.match(refused(`GP_BOOT_TOKEN=${secret}\n` + "# a comment line\n".repeat(300)), /larger than 4 KiB/);
  // A link at the name is never followed, and a folder is not a file.
  const target = join(dir, "target.env");
  writeFileSync(target, `GP_BOOT_TOKEN=${secret}\n`);
  symlinkSync(target, join(dir, "link.env"));
  const viaLink = refusal(() => readBootFile(join(dir, "link.env")));
  assert.deepEqual([viaLink.code, /plain file/.test(viaLink.message)], ["bad-boot-file", true]);
  mkdirSync(join(dir, "folder.env"));
  assert.match(refusal(() => readBootFile(join(dir, "folder.env"))).message, /not a plain file/);
});

test("wiping says wiped, none or kept", () => {
  const p = join(dir, "w.env");
  writeFileSync(p, "GP_BOOT_TOKEN=x\n");
  assert.deepEqual([wipeBootFile(p), existsSync(p), wipeBootFile(p)], ["wiped", false, "none"]);
  mkdirSync(join(dir, "w-folder"));
  assert.equal(wipeBootFile(join(dir, "w-folder")), "kept");
});

test("a volume boots from the boot file alone, and the file is wiped once the token is spent", async () => {
  reset();
  const s = await fakeOrder();
  const file = fileOf(s);
  const r = await gp(["start"], { GP_BOOT_FILE: file });
  assert.equal(r.code, 0, r.all);
  assert.match(r.stdout, /^GP_HOSTED=booted$/m);
  assert.match(r.stdout, /^GP_BOOTFILE=wiped$/m);
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(L.key, "utf8"), `${s.agentSecretKey}\n`);
  assert.equal(s.calls.filter((c) => c[1] === "/v1/machine/boot").length, 1);
  assert.ok(!r.all.includes(s.token) && !r.all.includes(s.agentSecretKey), "neither is printed");
  await s.close();
});

test("a token the service refuses ends the file too, and a file left on a booted volume is wiped", async () => {
  reset();
  const s = await fakeOrder();
  s.spent = true;
  const file = fileOf(s);
  const refused = await gp(["start"], { GP_BOOT_FILE: file });
  assert.deepEqual([refused.code, refused.error, existsSync(file)], [1, "boot-refused", false]);
  assert.match(refused.stdout, /^GP_BOOTFILE=wiped$/m);
  assert.ok(!refused.all.includes(s.token));
  s.spent = false;
  const fresh = await fakeOrder();
  reset();
  await gp(["start"], { GP_BOOT_FILE: fileOf(fresh) });
  const left = fileOf(fresh, "left.env");
  const again = await gp(["start"], { GP_BOOT_FILE: left });
  assert.match(again.stdout, /^GP_HOSTED=ready$/m);
  assert.match(again.stdout, /^GP_BOOTFILE=wiped$/m);
  assert.equal(existsSync(left), false);
  assert.equal(fresh.calls.filter((c) => c[1] === "/v1/machine/boot").length, 1, "the token was not sent again");
  // A leftover that is not even a boot file does not stop a volume that has booted from starting: it is only removed.
  const junk = join(dir, "junk.env");
  writeFileSync(junk, "this is not a boot file\n");
  const starts = await gp(["start"], { GP_BOOT_FILE: junk });
  assert.deepEqual([starts.code, /^GP_HOSTED=ready$/m.test(starts.stdout), /^GP_BOOTFILE=wiped$/m.test(starts.stdout), existsSync(junk)], [0, true, true, false]);
  await s.close();
  await fresh.close();
});

test("a start that comes before the network keeps the file, so it can ask again", async () => {
  reset();
  const s = await fakeOrder();
  const file = join(dir, "early.env");
  writeFileSync(file, `GP_BOOT_TOKEN=${s.token}\nGP_ORDER_URL=http://127.0.0.1:9\n`);
  const early = await gp(["start"], { GP_BOOT_FILE: file });
  assert.deepEqual([early.code, early.error, existsSync(file), existsSync(L.key)], [1, "order-unreachable", true, false]);
  // The same for a file that was never sent: a token or an address that is not one is a file a person must look at.
  writeFileSync(file, `GP_BOOT_TOKEN=${s.token}\nGP_ORDER_URL=http://example.test\n`);
  const badUrl = await gp(["start"], { GP_BOOT_FILE: file });
  assert.deepEqual([badUrl.error, existsSync(file)], ["bad-order-url", true]);
  writeFileSync(file, `GP_BOOT_TOKEN=short\nGP_ORDER_URL=${s.origin}\n`);
  const badToken = await gp(["start"], { GP_BOOT_FILE: file });
  assert.deepEqual([badToken.error, existsSync(file)], ["bad-boot-token", true]);
  assert.equal(s.calls.length, 0);
  writeFileSync(file, `GP_BOOT_TOKEN=${s.token}\nGP_ORDER_URL=${s.origin}\n`);
  const later = await gp(["start"], { GP_BOOT_FILE: file });
  assert.deepEqual([later.code, existsSync(file)], [0, false]);
  await s.close();
});

test("the environment wins over the file, and a volume with a key of its own ignores the file", async () => {
  reset();
  const s = await fakeOrder();
  const file = join(dir, "other.env");
  writeFileSync(file, `GP_BOOT_TOKEN=${"00".repeat(16)}\nGP_ORDER_URL=${s.origin}\n`);
  const r = await gp(["start"], { GP_BOOT_FILE: file, GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual([existsSync(file), /GP_BOOTFILE/.test(r.stdout)], [true, false]);
  reset();
  writeFileAtomic(L.key, `${"cd".repeat(32)}\n`);
  const own = fileOf(s, "own.env");
  const ignored = await gp(["start"], { GP_BOOT_FILE: own });
  assert.deepEqual([ignored.code, /^GP_HOSTED=none$/m.test(ignored.stdout), existsSync(own)], [0, true, true]);
  // A file that is not one is not even read on such a volume.
  const broken = join(dir, "broken.env");
  writeFileSync(broken, "GP_BOOT_TOKEN=a\nnot a line\n");
  const unread = await gp(["start"], { GP_BOOT_FILE: broken });
  assert.deepEqual([unread.code, /^GP_HOSTED=none$/m.test(unread.stdout), existsSync(broken)], [0, true, true]);
  await s.close();
});

test("a file the service did not spend the token for stays: a 5xx, and a start that comes again boots and removes it", async () => {
  reset();
  const s = await fakeOrder();
  const file = fileOf(s);
  for (const status of [503, 500, 429, 404]) {
    s.bootStatus = status;
    const r = await gp(["start"], { GP_BOOT_FILE: file });
    assert.deepEqual([r.code, r.error, existsSync(file), existsSync(L.key), /GP_BOOTFILE/.test(r.stdout)], [1, "boot-failed", true, false, false], `a ${status} answer`);
  }
  s.bootStatus = undefined;
  const later = await gp(["start"], { GP_BOOT_FILE: file });
  assert.deepEqual([later.code, /^GP_HOSTED=booted$/m.test(later.stdout), /^GP_BOOTFILE=wiped$/m.test(later.stdout), existsSync(file)], [0, true, true, false]);
  await s.close();
});

test("a token the service spent ends the file even when what came with it is refused", async () => {
  reset();
  const s = await fakeOrder();
  s.relayUrl = "wss://10.0.0.1";
  const file = fileOf(s);
  const r = await gp(["start"], { GP_BOOT_FILE: file });
  assert.deepEqual([r.error, existsSync(L.key), existsSync(file), /^GP_BOOTFILE=wiped$/m.test(r.stdout)], ["relay-private", true, false, true]);
  await s.close();
});

test("a file that is empty is refused and stays, so the next start finds the file the service writes in its place", async () => {
  reset();
  const s = await fakeOrder();
  const file = join(dir, "empty.env");
  writeFileSync(file, "");
  const r = await gp(["start"], { GP_BOOT_FILE: file });
  assert.deepEqual([r.code, r.error, existsSync(file), existsSync(L.key), s.calls.length], [1, "bad-boot-file", true, false, 0]);
  assert.match(r.all, /holds neither value/);
  writeFileSync(file, `GP_BOOT_TOKEN=${s.token}\nGP_ORDER_URL=${s.origin}\n`);
  assert.equal((await gp(["start"], { GP_BOOT_FILE: file })).code, 0);
  await s.close();
});

test("with a file named and no file there, nothing is done", async () => {
  reset();
  const none = await gp(["start"], { GP_BOOT_FILE: join(dir, "not-yet.env") });
  assert.deepEqual([none.code, /^GP_HOSTED=none$/m.test(none.stdout), existsSync(L.config)], [0, true, false]);
});
