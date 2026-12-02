// gp order call (order.mjs) against a fake order service: a call signed with the agent's own key, to the media and usage routes and no others, with the answer printed for the skill
// that asked. The key is never printed, and a call that is not for one of the two routes never leaves the machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeOrder } from "./fake-order.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-order-"));
process.env.GP_DATA = data;
const { hosted } = await import("../hosted.mjs");
const { order } = await import("../order.mjs");
const { GpError, makeOut } = await import("../out.mjs");
const dir = mkdtempSync(join(tmpdir(), "gp-order-in-"));
test.after(() => (rmSync(data, { recursive: true, force: true }), rmSync(dir, { recursive: true, force: true })));

const reset = () => readdirSync(data).forEach((f) => rmSync(join(data, f), { recursive: true, force: true }));
const publicHost = async () => [{ address: "93.184.216.34" }];
async function booted() {
  reset();
  const s = await fakeOrder();
  await hosted(["start"], makeOut({ write() {} }, { write() {} }), { env: { GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin }, lookup: publicHost });
  return s;
}
async function call(argv) {
  const [so, se] = [[], []];
  const out = makeOut({ write: (t) => so.push(t) }, { write: (t) => se.push(t) });
  let code;
  try {
    code = await order(argv, out);
  } catch (err) {
    if (!(err instanceof GpError)) throw err;
    out.error(err.code, err.message);
    code = err.exitCode;
  }
  const stdout = so.join("");
  return { code, stdout, all: stdout + se.join(""), error: /^GP_ERROR=(.*)$/m.exec(stdout)?.[1] };
}
const body = JSON.stringify({ op: "get", key: "machines/x/raw/clip.mp4" });

test("a call to the media route is signed by the agent's key, and its answer is printed", async () => {
  const s = await booted();
  const r = await call(["call", "POST", "/v1/machine/media", "--body", body]);
  assert.equal(r.code, 0, r.all);
  assert.match(r.stdout, /^GP_STATUS=200$/m);
  assert.deepEqual(JSON.parse(/^GP_BODY=(.*)$/m.exec(r.stdout)[1]), { ok: true, url: "https://media.test/signed" });
  assert.deepEqual(s.posted, [["/v1/machine/media", body]], "the service took the body as it was sent, from the agent's own event");
  assert.ok(!r.all.includes(s.agentSecretKey), "the key is not printed");
  await s.close();
});

test("the usage route and a body from a file take the same way, and --json prints the answer alone", async () => {
  const s = await booted();
  const file = join(dir, "usage.json");
  writeFileSync(file, JSON.stringify({ name: "reel.mp4" }));
  const r = await call(["call", "POST", "/v1/machine/usage", "--body-file", file, "--json"]);
  assert.deepEqual([r.code, r.stdout], [0, `${JSON.stringify({ ok: true, url: "https://media.test/signed" })}\n`]);
  assert.deepEqual(s.posted, [["/v1/machine/usage", JSON.stringify({ name: "reel.mp4" })]]);
  await s.close();
});

test("an answer that is not a success is an error with its status, and --json still prints it", async () => {
  const s = await booted();
  s.postStatus = 403;
  s.postAnswer = { ok: false, error: "forbidden" };
  const r = await call(["call", "POST", "/v1/machine/media", "--body", body]);
  assert.deepEqual([r.code, r.error, /^GP_STATUS=403$/m.test(r.stdout)], [1, "order-refused", true]);
  assert.match(r.stdout, /^GP_BODY=\{"ok":false,"error":"forbidden"\}$/m);
  const j = await call(["call", "POST", "/v1/machine/media", "--body", body, "--json"]);
  assert.deepEqual([j.code, j.stdout], [1, '{"ok":false,"error":"forbidden"}\n']);
  s.postStatus = undefined;
  s.postRedirect = true;
  const moved = await call(["call", "POST", "/v1/machine/media", "--body", body]);
  assert.deepEqual([moved.code, moved.error], [1, "order-unreachable"], "a redirect is not followed");
  await s.close();
});

test("only the two routes can be called, and a call for any other never reaches the service", async () => {
  const s = await booted();
  const before = s.calls.length;
  for (const [method, path] of [["GET", "/v1/machine/config"], ["POST", "/v1/machine/boot"], ["POST", "/v1/machine/status"], ["POST", "/v1/machine/pack"], ["POST", "/v1/machine/media?x=1"], ["POST", "/v1/machine/media/../boot"], ["POST", "/v1/machine/media/"], ["POST", "/v1/machines/abc/uploads"], ["POST", "https://elsewhere.test/v1/machine/media"], ["DELETE", "/v1/machine/media"]]) {
    const r = await call(["call", method, path, "--body", body]);
    assert.deepEqual([r.code, r.error], [2, "route-refused"], `${method} ${path}`);
  }
  assert.equal(s.calls.length, before, "nothing was sent");
  await s.close();
});

test("a body that is not a JSON object, a file that can not be read, and a call that is not shaped as it should be are refused before anything is sent", async () => {
  const s = await booted();
  const before = s.calls.length;
  const bad = async (argv, error, message) => {
    const r = await call(argv);
    assert.equal(r.error, error, argv.join(" "));
    if (message) assert.match(/^GP_ERROR_MESSAGE=(.*)$/m.exec(r.stdout)?.[1] ?? "", message, argv.join(" "));
  };
  const tooBig = /larger than 64 KiB/;
  await bad(["call", "POST", "/v1/machine/media", "--body", "not json"], "bad-body", /not a JSON object/);
  await bad(["call", "POST", "/v1/machine/media", "--body", "[1]"], "bad-body");
  await bad(["call", "POST", "/v1/machine/media", "--body", "null"], "bad-body");
  await bad(["call", "POST", "/v1/machine/media", "--body", JSON.stringify({ pad: "x".repeat(70_000) })], "bad-body", tooBig);
  // The limit is 64 KiB of bytes: a body of 40,000 two-byte characters is over it, and under it as a count of characters.
  await bad(["call", "POST", "/v1/machine/media", "--body", JSON.stringify({ pad: "\u00e9".repeat(40_000) })], "bad-body", tooBig);
  await bad(["call", "POST", "/v1/machine/media", "--body-file", join(dir, "missing.json")], "bad-body", /can not be read/);
  const big = join(dir, "big.json");
  writeFileSync(big, JSON.stringify({ pad: "x".repeat(70_000) }));
  await bad(["call", "POST", "/v1/machine/media", "--body-file", big], "bad-body", tooBig);
  // A device that never ends is refused at the limit, not read.
  await bad(["call", "POST", "/v1/machine/media", "--body-file", "/dev/zero"], "bad-body", tooBig);
  await bad(["call", "POST", "/v1/machine/media", "--body-file", dir], "bad-body", /can not be read/);
  await bad(["call", "POST", "/v1/machine/media"], "usage");
  await bad(["call", "POST", "/v1/machine/media", "--body", body, "--body", body], "usage");
  await bad(["call", "POST", "/v1/machine/media", "--body"], "usage");
  await bad(["call", "POST", "/v1/machine/media", "--body", body, "--other"], "usage");
  await bad(["send", "POST", "/v1/machine/media", "--body", body], "usage");
  assert.equal(s.calls.length, before);
  await s.close();
});

test("a volume that was not booted has no one to call as", async () => {
  reset();
  const r = await call(["call", "POST", "/v1/machine/media", "--body", body]);
  assert.deepEqual([r.code, r.error], [1, "not-booted"]);
});
