// gp hosted gifs (wakinggifs.mjs): the two waking gifs shipped in the image, put once on the agent's own relay with its own key. Only those
// two files, by their pinned sha256, never a path or address from the config or the relay; and nothing of it ever stops the agent's start.
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-wakinggifs-"));
process.env.GP_DATA = data;
// The image keeps GHOST Protocol's checkout, and its install/pins.env, at GP_ROOT (/opt/ghost-protocol). In a checkout, these tests run
// from docker/gp/test, three folders under it, and that checkout is used; in the image, from /opt/gp/test, and the image's own (GP_ROOT) is.
const checkout = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
if (existsSync(join(checkout, "install", "pins.env"))) process.env.GP_ROOT = checkout;
const { L } = await import("../layout.mjs");
const { keySigner } = await import("../signer.mjs");
const { readJson } = await import("../files.mjs");
const { GIF_DIR, GIF_PINS, gifPins, uploadWakingGifs } = await import("../wakinggifs.mjs");
const GIFS = gifPins();
const { hosted } = await import("../hosted.mjs");
const { makeOut } = await import("../out.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const here = dirname(fileURLToPath(import.meta.url));
const secret = generateSecretKey();
const PK = getPublicKey(secret);
const BASE = "https://relay.invalid";
const TAG = JSON.stringify(["auth", "ab".repeat(32), "", "cd".repeat(64)]);
const identity = async () => ({ base: BASE, signer: await keySigner(secret), pubkey: PK, tagText: TAG });
const sha = (b) => createHash("sha256").update(b).digest("hex");
const fresh = () => rmSync(L.wakingGifs, { force: true });

/** A fake relay: HEAD /media/<sha>.gif is 200 for what it holds, PUT /upload takes a gif and holds it. */
function relay({ holds = [], refuse = false, down = false } = {}) {
  const held = new Set(holds);
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init.method, init });
    if (down) throw new Error("connect ECONNREFUSED");
    const path = new URL(url).pathname;
    if (init.method === "HEAD" && path.startsWith("/media/")) return new Response(null, { status: held.has(path.slice(7, 71)) ? 200 : 404 });
    if (init.method === "PUT" && path === "/upload") {
      if (refuse) return new Response("no", { status: 403 });
      held.add(sha(init.body));
      return new Response(JSON.stringify({ url: `${BASE}/media/${sha(init.body)}.gif` }), { status: 200 });
    }
    return new Response("no", { status: 404 });
  };
  return { seen, fetchImpl, held };
}

test("the shipped gifs are the ones install/pins.env pins, and a pins file without both pins gives none", () => {
  for (const [name, pinned] of Object.entries(GIFS)) assert.equal(sha(readFileSync(join(GIF_DIR, name))), pinned, name);
  assert.deepEqual(Object.keys(GIFS).sort(), ["coming-online.gif", "online.gif"]);
  assert.deepEqual(Object.values(GIF_PINS).sort(), ["WAKING_GIF_SHA256_COMING_ONLINE", "WAKING_GIF_SHA256_ONLINE"]);
  const partial = join(data, "pins.env");
  writeFileSync(partial, `WAKING_GIF_SHA256_ONLINE="${GIFS["online.gif"]}"\nWAKING_GIF_SHA256_COMING_ONLINE="XYZ"\n`);
  assert.throws(() => gifPins(partial), /no pin WAKING_GIF_SHA256_COMING_ONLINE/);
});

test("an empty relay gets both, each the pinned bytes, uploaded with the agent's key and the owner's tag, and a later start asks nothing", async () => {
  fresh();
  const r = relay();
  assert.deepEqual(await uploadWakingGifs({ fetchImpl: r.fetchImpl, identity }), { result: "done", gifs: 2 });
  const puts = r.seen.filter((s) => s.method === "PUT");
  assert.equal(puts.length, 2);
  for (const put of puts) {
    assert.equal(put.url, `${BASE}/upload`);
    const hash = sha(put.init.body);
    assert.ok(Object.values(GIFS).includes(hash), "only a pinned file's bytes");
    assert.equal(put.init.headers["x-sha-256"], hash);
    assert.equal(put.init.headers["content-type"], "image/gif");
    assert.equal(put.init.headers["x-auth-tag"], TAG);
    const auth = JSON.parse(Buffer.from(put.init.headers.authorization.replace(/^Nostr /, ""), "base64url").toString());
    assert.ok(verifyEvent(auth));
    assert.deepEqual([auth.kind, auth.pubkey, auth.tags.find((t) => t[0] === "x")?.[1]], [24242, PK, hash]);
  }
  assert.deepEqual(r.seen.map((s) => `${s.method} ${s.url}`).sort(), [...Object.values(GIFS).map((h) => `HEAD ${BASE}/media/${h}.gif`), `PUT ${BASE}/upload`, `PUT ${BASE}/upload`].sort(), "the relay's two addresses and its upload, and nothing else");
  assert.deepEqual(readJson(L.wakingGifs), { relay: BASE, there: Object.values(GIFS) });
  const again = relay();
  assert.deepEqual(await uploadWakingGifs({ fetchImpl: again.fetchImpl, identity }), { result: "skipped" });
  assert.equal(again.seen.length, 0);
});

test("a gif the relay already holds is not sent again", async () => {
  fresh();
  const r = relay({ holds: [GIFS["online.gif"]] });
  assert.equal((await uploadWakingGifs({ fetchImpl: r.fetchImpl, identity })).result, "done");
  const puts = r.seen.filter((s) => s.method === "PUT");
  assert.deepEqual(puts.map((p) => sha(p.init.body)), [GIFS["coming-online.gif"]]);
});

test("a file that is not the pinned one is never sent: the upload stops there and says so", async () => {
  fresh();
  const dir = join(data, "changed");
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(GIF_DIR, "coming-online.gif"), join(dir, "coming-online.gif"));
  writeFileSync(join(dir, "online.gif"), Buffer.from("GIF89a not the pinned one"));
  const r = relay();
  const got = await uploadWakingGifs({ fetchImpl: r.fetchImpl, identity, dir });
  assert.match(got.result, /^failed: online\.gif is not the pinned file$/);
  assert.ok(r.seen.filter((s) => s.method === "PUT").every((p) => sha(p.init.body) === GIFS["coming-online.gif"]));
});

test("it reads only the two files shipped in the image: no path or address from the config, the relay or the caller reaches it", () => {
  const code = readFileSync(join(here, "..", "wakinggifs.mjs"), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual(code.match(/readFileSync\([^)]*\)\)?/g), ['readFileSync(file, "utf8")', "readFileSync(join(dir, name))"], "two reads: the pins file, and a name from the pins in the gifs' folder");
  assert.match(code, /export const PINS_FILE = join\(GP_ROOT, "install", "pins\.env"\);/, "the pins file is the image's own");
  assert.match(code, /GIFS = gifPins\(\);/, "read from that file and no other");
  assert.match(code, /for \(const \[name, pinned\] of Object\.entries\(GIFS\)\)/);
  assert.match(code, /if \(sha256\(bytes\) !== pinned\) throw/, "and only a file with the pinned hash is sent");
  assert.doesNotMatch(code, /cfg\.|readJson\(L\.config/, "nothing from the config but through the agent's identity (its relay and key)");
  const hostedCode = readFileSync(join(here, "..", "hosted.mjs"), "utf8");
  assert.deepEqual(hostedCode.match(/uploadWakingGifs\([^)]*\)/g), ["uploadWakingGifs({ fetchImpl })"], "gp hosted gifs passes no folder");
});

test("a relay that refuses or does not answer fails it in one line, never with an exception, and keeps what got there", async () => {
  for (const opts of [{ refuse: true }, { down: true }]) {
    fresh();
    const r = relay(opts);
    const got = await uploadWakingGifs({ fetchImpl: r.fetchImpl, identity });
    assert.match(got.result, /^failed: /);
  }
  fresh();
  const partial = relay({ holds: [GIFS["coming-online.gif"]], refuse: true });
  assert.match((await uploadWakingGifs({ fetchImpl: partial.fetchImpl, identity })).result, /^failed: the relay refused online\.gif \(403\)$/);
  assert.deepEqual(readJson(L.wakingGifs), { relay: BASE, there: [GIFS["coming-online.gif"]] });
  const none = await uploadWakingGifs({ fetchImpl: relay().fetchImpl, identity: async () => { throw Object.assign(new Error("bridged"), { code: "bridged" }); } });
  assert.deepEqual(none, { result: "skipped: bridged" });
});

test("gp hosted gifs never fails, and does nothing on an agent that is not hosted", async () => {
  const so = [];
  const out = makeOut({ write: (t) => so.push(t) }, { write: () => {} });
  assert.equal(await hosted(["gifs"], out, { fetchImpl: relay({ down: true }).fetchImpl }), 0);
  assert.match(so.join(""), /^GP_GIFS=skipped: not hosted$/m);
});

test("the entrypoint runs it in the background, after the boot and the pulse, and never on the start's path", () => {
  // The checkout's docker/entrypoint.sh; in the image, the file it was installed as (docker/Dockerfile: /usr/local/bin/gp-entrypoint).
  const source = join(checkout, "docker", "entrypoint.sh");
  const entry = readFileSync(existsSync(source) ? source : "/usr/local/bin/gp-entrypoint", "utf8");
  const lines = entry.split("\n").filter((l) => !/^\s*#/.test(l));
  const at = lines.findIndex((l) => l.includes("gp hosted gifs"));
  assert.ok(at > lines.findIndex((l) => l.includes("gp hosted start")), "after the boot");
  assert.match(lines[at], /^\s*\( after_launch; again gp hosted gifs .*\|\| true \) &$/, "a subshell in the background, whose failure is ignored, started again only when it is killed");
  assert.equal(lines.filter((l) => l.includes("gp hosted gifs")).length, 1);
});
