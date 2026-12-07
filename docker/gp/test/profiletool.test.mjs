// profile_update (profiletool.mjs): reads the profile the relay has, keeps what it does not change, signs one kind-0 with the agent's key
// and nothing else; a picture is checked as the attach hook checks a file. The relay is a fake fetch; keys are made at run time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-profiletool-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { writeJson, readJson } = await import("../files.mjs");
const { updateProfile, readPicture, imageType, TOOL, BRIDGED } = await import("../profiletool.mjs");
const { publishOnce } = await import("../profile.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const secret = generateSecretKey();
const PK = getPublicKey(secret);
const work = join(data, "work");
const media = join(work, "media");
const host = join(data, "hostfs", "Documents");
mkdirSync(media, { recursive: true });
mkdirSync(host, { recursive: true });
mkdirSync(join(L.key, ".."), { recursive: true });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

function setUp() {
  writeFileSync(L.key, Buffer.from(secret).toString("hex") + "\n", { mode: 0o600 });
  writeJson(L.config, { name: "Ada", slug: "ada", relay_url: "wss://relay.invalid", owner: "ab".repeat(32) });
  rmSync(L.profile, { force: true });
}

/** A fake relay over HTTP: /query answers with the given profile event, /events and /upload take what comes. */
function relay(current) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    seen.push({ path, init });
    if (path === "/query") return new Response(JSON.stringify(current ? [current] : []), { status: 200 });
    if (path === "/events") return new Response(JSON.stringify({ accepted: true }), { status: 200 });
    if (path === "/upload") return new Response(JSON.stringify({ url: "https://relay.invalid/media/abc.png" }), { status: 200 });
    return new Response("no", { status: 404 });
  };
  return { seen, fetchImpl, events: () => seen.filter((s) => s.path === "/events").map((s) => JSON.parse(s.init.body)) };
}
const opts = (r) => ({ fetchImpl: r.fetchImpl, pictureOpts: { root: work, mounts: new Set([host]) } });

test("the tool takes about and picture_path only: no kind, tags or name", async () => {
  assert.deepEqual(Object.keys(TOOL.inputSchema.properties).sort(), ["about", "picture_path"]);
  assert.equal(TOOL.inputSchema.additionalProperties, false);
  setUp();
  for (const bad of [{ kind: 1, about: "x" }, { tags: [], about: "x" }, { name: "Eve" }, {}]) await assert.rejects(updateProfile(bad, opts(relay())));
});

test("about: the current profile's other fields stay, and one kind-0 by the agent's key goes out", async () => {
  setUp();
  const current = finalizeEvent({ kind: 0, created_at: 1000, tags: [], content: JSON.stringify({ name: "Ada", display_name: "Ada", picture: "https://x/p.png", website: "https://w" }) }, secret);
  const r = relay(current);
  const content = await updateProfile({ about: "I help with reports." }, opts(r));
  assert.deepEqual(content, { name: "Ada", display_name: "Ada", picture: "https://x/p.png", website: "https://w", about: "I help with reports." });
  const [ev] = r.events();
  assert.equal(ev.kind, 0);
  assert.equal(ev.pubkey, PK);
  assert.ok(verifyEvent(ev));
  assert.ok(ev.created_at > 1000);
  assert.deepEqual(JSON.parse(ev.content), content);
  assert.deepEqual(readJson(L.profile).content, content);
});

test("a profile on the relay signed by another key is not merged", async () => {
  setUp();
  const other = finalizeEvent({ kind: 0, created_at: 1000, tags: [], content: JSON.stringify({ about: "forged" }) }, generateSecretKey());
  const content = await updateProfile({ picture_path: writePng(join(media, "me.png")) }, opts(relay(other)));
  assert.equal(content.about, undefined);
  assert.equal(content.picture, "https://relay.invalid/media/abc.png");
});

test("the start's publish keeps about and picture the tool set", async () => {
  setUp();
  await updateProfile({ about: "kept" }, opts(relay()));
  writeJson(L.config, { ...readJson(L.config), name: "Ada Two" });
  let sent;
  await publishOnce({ check: async ({ event }) => ((sent = event), { relay: "connected", sent: true }) });
  assert.deepEqual(JSON.parse(sent.content), { name: "Ada Two", display_name: "Ada Two", about: "kept" });
});

function writePng(p) {
  writeFileSync(p, PNG);
  return p;
}

test("picture: from the workspace or a shared folder; a link to the key, a hard link, a non-image and a path outside are refused", () => {
  const o = { root: work, mounts: new Set([host]) };
  assert.equal(readPicture(writePng(join(media, "a.png")), o).type, "image/png");
  assert.equal(readPicture(writePng(join(host, "b.png")), o).type, "image/png");
  symlinkSync(L.key, join(media, "k.png"));
  assert.throws(() => readPicture(join(media, "k.png"), o), /outside the folders/);
  linkSync(join(media, "a.png"), join(media, "a2.png"));
  assert.throws(() => readPicture(join(media, "a2.png"), o), /hard link/);
  writeFileSync(join(media, "t.png"), "not an image");
  assert.throws(() => readPicture(join(media, "t.png"), o), /not a PNG/);
  assert.throws(() => readPicture(L.config, o), /outside the folders/);
  assert.throws(() => readPicture("media/a.png", o), /full path/);
});

test("imageType", () => {
  assert.equal(imageType(PNG), "image/png");
  assert.equal(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(imageType(Buffer.from("GIF89a....")), "image/gif");
  assert.equal(imageType(Buffer.from("RIFF0000WEBPVP8 ")), "image/webp");
  assert.equal(imageType(Buffer.from("<svg")), null);
});

test("when Buzz Desktop holds the key, nothing is sent and the reason says so", async () => {
  setUp();
  rmSync(L.key);
  const r = relay();
  await assert.rejects(updateProfile({ about: "x" }, opts(r)), (e) => e.message === BRIDGED);
  assert.equal(r.seen.length, 0);
});
