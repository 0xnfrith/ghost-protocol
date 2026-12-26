import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-watch-"));
process.env.GP_DATA = data;
process.env.GP_IMAGE_VERSION = "1.0.0";
const { L } = await import("../layout.mjs");
const { readJson, writeJson } = await import("../files.mjs");
const { cmp, newest, registryOf, listTags, manifestDigest, check, nextNote, nudge, watch, NOTE_EVERY_MS, typeIntoClaude, NUDGE_TEXT, NUDGE_AGAIN_MS, NUDGES, HELPER_GRACE_MS } = await import("../watch.mjs");
const { writeFileSync } = await import("node:fs");
const { createHash } = await import("node:crypto");
mkdirSync(join(data, ".gp"), { recursive: true });
writeJson(L.owner, { schema: 1, updates: "ask" }); // this owner wants to be asked before an update (autoupdate.test.mjs has the default)
test.after(() => rmSync(data, { recursive: true, force: true }));

test("versions: plain x.y.z only, the newest newer one", () => {
  assert.ok(cmp("1.10.0", "1.9.9") > 0);
  assert.ok(cmp("1.0.0-rc.1", "1.0.0") < 0);
  assert.equal(newest(["0.9.0", "1.0.0", "1.2.0", "1.10.0", "2.0.0-rc.1", "latest", "sha-abc"], "1.0.0"), "1.10.0");
  assert.equal(newest(["1.0.0", "0.1.0"], "1.0.0"), null);
  assert.equal(newest(["1.0.0"], "1.0.0-rc.2"), "1.0.0");
});

test("registries: a host of its own, or Docker Hub", () => {
  assert.deepEqual(registryOf("ghcr.io/o/ghost-protocol"), { host: "ghcr.io", path: "o/ghost-protocol" });
  assert.deepEqual(registryOf("localhost:5000/ghost-protocol"), { host: "localhost:5000", path: "ghost-protocol" });
  assert.deepEqual(registryOf("o/ghost-protocol"), { host: "registry-1.docker.io", path: "o/ghost-protocol" });
});

test("the tag list, with the registry's anonymous token", async () => {
  const seen = [];
  const res = (status, body, headers = {}) => ({ status, json: async () => body, headers: { get: (k) => headers[k.toLowerCase()] } });
  const fetchFn = async (url, opts = {}) => {
    seen.push([url, opts.headers?.Authorization ?? ""]);
    if (url.startsWith("https://ghcr.io/token")) return res(200, { token: "anon" });
    if (opts.headers?.Authorization === "Bearer anon") return res(200, { tags: ["1.0.0", "1.1.0"] });
    return res(401, {}, { "www-authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:o/ghost-protocol:pull"' });
  };
  assert.deepEqual(await listTags("ghcr.io/o/ghost-protocol", { fetchFn }), ["1.0.0", "1.1.0"]);
  assert.equal(seen[1][0], "https://ghcr.io/token?service=ghcr.io&scope=repository%3Ao%2Fghost-protocol%3Apull");
  assert.equal(await check({ repo: "", list: async () => ["9.0.0"] }), null, "no repository: no check");
});

test("the release manifest's digest: the sha256 of the bytes served, checked against the registry's own", async () => {
  const body = Buffer.from('{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[]}');
  const digest = "sha256:" + createHash("sha256").update(body).digest("hex");
  const seen = [];
  const mk = (said) => async (url, opts = {}) => {
    seen.push([url, opts.headers?.Accept ?? "", opts.headers?.Authorization ?? ""]);
    if (url.startsWith("https://ghcr.io/token")) return { status: 200, json: async () => ({ token: "anon" }), headers: { get: () => null } };
    if (opts.headers?.Authorization !== "Bearer anon") return { status: 401, headers: { get: (k) => (k === "www-authenticate" ? 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:o/ghost-protocol:pull"' : null) } };
    return { status: 200, arrayBuffer: async () => body, headers: { get: (k) => (k === "docker-content-digest" ? said : null) } };
  };
  assert.equal(await manifestDigest("ghcr.io/o/ghost-protocol", "1.1.0", { fetchFn: mk(digest) }), digest);
  assert.equal(seen[0][0], "https://ghcr.io/v2/o/ghost-protocol/manifests/1.1.0");
  assert.match(seen[0][1], /^application\/vnd\.oci\.image\.index\.v1\+json, application\/vnd\.docker\.distribution\.manifest\.list\.v2\+json/, "the index first");
  assert.equal(seen[2][2], "Bearer anon");
  assert.equal(await manifestDigest("ghcr.io/o/ghost-protocol", "1.1.0", { fetchFn: mk(null) }), digest, "no digest header: the computed one");
  await assert.rejects(manifestDigest("ghcr.io/o/ghost-protocol", "1.1.0", { fetchFn: mk("sha256:" + "0".repeat(64)) }), /does not match/);
});

test("a check puts the newest release on offer pinned by its digest, never as a bare tag", async () => {
  const repo = "ghcr.io/0xnfrith/ghost-protocol";
  const d = "sha256:" + "c0".repeat(32);
  assert.equal(await check({ repo: "", list: async () => ["9.0.0"] }), null, "no repository: no check");
  assert.equal(await check({ repo, list: async () => ["1.0.0"], digestOf: async () => d }), null, "nothing newer");
  await assert.rejects(check({ repo, list: async () => ["1.0.0", "1.1.0"], digestOf: async () => { throw new Error("the registry answered 404"); } }), /404/);
  await assert.rejects(check({ repo, list: async () => ["1.1.0"], digestOf: async () => "latest" }), /no digest/);
  await assert.rejects(check({ repo: "ghcr.io/o/other", list: async () => ["1.1.0"], digestOf: async () => d }), /not a release repository/);
  assert.ok(!readJson(L.updateAvailable, null), "no digest, no offer");
  const want = { version: "1.1.0", image: `${repo}:1.1.0@${d}`, digest: d };
  assert.deepEqual(await check({ repo, list: async () => ["1.0.0", "1.1.0"], digestOf: async () => d }), want);
  assert.deepEqual(readJson(L.updateAvailable), want);
  assert.deepEqual(readJson(L.releaseImages)["1.1.0"], { image: want.image, digest: d }, "remembered for a way back");
});

test("only the two release repositories, exactly: ghcr.io/0xnfrith/ghost-protocol and its -staging copy", async () => {
  const { isPinned, isReleaseRepo } = await import("../releases.mjs");
  const d = "sha256:" + "c1".repeat(32);
  const pin = (repo, v = "1.2.0") => `${repo}:${v}@${d}`;
  for (const repo of ["ghcr.io/0xnfrith/ghost-protocol", "ghcr.io/0xnfrith/ghost-protocol-staging"]) {
    assert.equal(isReleaseRepo(repo), true, repo);
    assert.equal(isPinned(pin(repo), "1.2.0"), true, repo);
    assert.equal(isPinned(pin(repo), "1.2.1"), false, `${repo}: another version`);
    assert.equal(isPinned(`${repo}:1.2.0`, "1.2.0"), false, `${repo}: a bare tag`);
    assert.equal(isPinned(`${repo}:1.2.0@sha256:${"c1".repeat(31)}`, "1.2.0"), false, `${repo}: a short digest`);
    assert.equal(isPinned(`${repo}:1.2.0@${d}x`, "1.2.0"), false, `${repo}: a digest with more after it`);
  }
  const refused = [
    ["ghcr.io/someone-else/ghost-protocol", "another owner"],
    ["ghcr.io/someone-else/ghost-protocol-staging", "another owner, staging name"],
    ["ghcr.io/0xnfrith/ghost-protocol-staging2", "an extra suffix"],
    ["ghcr.io/0xnfrith/ghost-protocol-evil", "an extra suffix"],
    ["ghcr.io/0xnfrith/ghost-protocolx", "an extra suffix"],
    ["ghcr.io/0xnfrith/x/ghost-protocol", "a path before the name"],
    ["ghcr.io/0xnfrith/x/ghost-protocol-staging", "a path before the staging name"],
    ["ghcr.io/0xnfrith/ghost-protocol/extra", "a path after the name"],
    ["ghcr.io/0xnfrith/ghost-protocol-staging/extra", "a path after the staging name"],
    ["xghcr.io/0xnfrith/ghost-protocol", "a prefix on the host"],
    ["ghcr.io:443/0xnfrith/ghost-protocol", "a port on the host"],
    ["docker.io/0xnfrith/ghost-protocol", "another registry"],
    ["localhost:5000/0xnfrith/ghost-protocol", "another registry"],
    ["evil.example/ghcr.io/0xnfrith/ghost-protocol", "another registry, the name as a path"],
    ["0xnfrith/ghost-protocol", "no registry host"],
    ["localhost:5000/ghost-protocol", "another registry, the bare name"],
    ["GHCR.IO/0xnfrith/ghost-protocol", "case: host"],
    ["ghcr.io/0xNfrith/ghost-protocol", "case: owner"],
    ["ghcr.io/0xnfrith/Ghost-Protocol", "case: name"],
    ["ghcr.io/0xnfrith/ghost-protocol-STAGING", "case: staging name"],
    [" ghcr.io/0xnfrith/ghost-protocol", "a leading space"],
    ["ghcr.io/0xnfrith/ghost-protocol ", "a trailing space"],
    ["", "nothing"],
  ];
  for (const [repo, why] of refused) {
    assert.equal(isReleaseRepo(repo), false, `${why}: ${repo}`);
    assert.equal(isPinned(pin(repo), "1.2.0"), false, `${why}: ${repo}`);
  }
  assert.equal(isPinned(`ghcr.io/0xnfrith/ghost-protocol:1.2.0@${d}\n`, "1.2.0"), false, "a trailing newline");
  assert.equal(isPinned(`ghcr.io/0xnfrith/ghost-protocol:1.2.0@${d}`, ""), false, "no version");
  assert.equal(isPinned(null, "1.2.0"), false);

  for (const repo of ["ghcr.io/0xnfrith/ghost-protocol", "ghcr.io/0xnfrith/ghost-protocol-staging"]) {
    const want = { version: "1.2.0", image: pin(repo), digest: d };
    assert.deepEqual(await check({ repo, current: "1.1.0", list: async () => ["1.1.0", "1.2.0", "pre-1.3.0"], digestOf: async () => d }), want, repo);
    assert.deepEqual(readJson(L.updateAvailable), want);
  }
  let asked = 0;
  const list = async () => (asked++, ["1.2.0"]);
  const digestOf = async () => (asked++, d);
  for (const [repo, why] of refused.filter(([r]) => r)) {
    await assert.rejects(check({ repo, current: "1.1.0", list, digestOf }), /is not a release repository \(only ghcr\.io\/0xnfrith\/ghost-protocol or ghcr\.io\/0xnfrith\/ghost-protocol-staging\)/, `${why}: ${repo}`);
  }
  assert.equal(asked, 0, "another repository is refused before its registry is asked anything");
  assert.equal(readJson(L.updateAvailable).image, pin("ghcr.io/0xnfrith/ghost-protocol-staging"), "a refused check leaves the offer as it was");
  writeJson(L.updateAvailable, { version: "1.1.0", image: `ghcr.io/0xnfrith/ghost-protocol:1.1.0@${"sha256:" + "c0".repeat(32)}`, digest: "sha256:" + "c0".repeat(32) });
});

test("the ask: once per version, with the helper or without it", () => {
  writeJson(L.config, { name: "GHOST", owner: "52".repeat(32) });
  let n = nextNote({ helper: true });
  assert.match(n.text, /^\[GHOST Protocol\] Version 1\.1\.0 .* run `gp update request`/);
  n.mark();
  assert.equal(nextNote({ helper: true }), null, "asked once");
  writeJson(L.updateAvailable, { version: "1.2.0" });
  n = nextNote({ helper: false });
  assert.match(n.text, /no update helper, so they update by hand/);
  n.mark();
  assert.deepEqual(readJson(L.updateAsked).versions, ["1.1.0", "1.2.0"]);
});

test("the confirm after an update, a way back and a failed one, given once", () => {
  writeJson(L.handoff, { action: "update", from: "0.9.0", to: "1.0.0", result: "done", told: false });
  assert.match(nextNote().text, /updated from version 0\.9\.0 to 1\.0\.0.*in the thread where they said yes/);
  writeJson(L.handoff, { action: "rollback", from: "1.1.0", to: "1.0.0", result: "done", told: false });
  assert.match(nextNote().text, /moved back from version 1\.1\.0 to 1\.0\.0/);
  writeJson(L.handoff, { action: "update", from: "1.0.0", to: "1.1.0", result: "failed", reason: "1.1.0 did not start", told: false });
  const n = nextNote();
  assert.match(n.text, /update to version 1\.1\.0 did not work \(1\.1\.0 did not start\); you still run 1\.0\.0/);
  assert.equal(readJson(L.handoff).told, false, "not told until it is marked");
  n.mark();
  assert.equal(readJson(L.handoff).told, true);
  assert.equal(nextNote({ helper: true, holdAsk: true }), null, "given once, and the ask can be held back");
});

test("the ask can be held back, and the other notes are not", () => {
  writeJson(L.updateAsked, { versions: [] });
  writeJson(L.updateAvailable, { version: "4.0.0" });
  assert.match(nextNote({ helper: true }).text, /Version 4\.0\.0 /);
  assert.equal(nextNote({ helper: true, holdAsk: true }), null);
  writeJson(L.handoff, { action: "update", from: "3.0.0", to: "3.9.0", result: "done", told: false });
  assert.match(nextNote({ helper: true, holdAsk: true }).text, /updated from version 3\.0\.0 to 3\.9\.0/, "the confirm is not held");
  writeJson(L.handoff, null);
  writeJson(L.updateAvailable, null);
});

test("a check against a registry over HTTP: the digest Docker-Content-Digest gives, on offer and in gp status --json", async () => {
  const { fakeRegistry, digestOf } = await import("./fake-registry.mjs");
  const { server, port } = await fakeRegistry(["0.9.0", "1.0.0", "1.1.0", "1.2.0", "latest"]);
  try {
    // The registry is a fake one on 127.0.0.1; the repository checked is the public one.
    const fake = `127.0.0.1:${port}/ghost-protocol`;
    const repo = "ghcr.io/0xnfrith/ghost-protocol";
    const got = await check({ repo, current: "1.0.0", list: () => listTags(fake), digestOf: (_, v) => manifestDigest(fake, v) });
    assert.deepEqual(got, { version: "1.2.0", image: `${repo}:1.2.0@${digestOf("1.2.0")}`, digest: digestOf("1.2.0") });
    const { updateField } = await import("../releases.mjs");
    assert.deepEqual(updateField("1.0.0"), { available: true, ...got });
    assert.deepEqual(updateField("1.2.0"), { available: false, version: null }, "the running version is never on offer");
  } finally {
    server.close();
  }
});

test("after an upgrade from a release that lost an ask: the check never offers that older version, and asks about the next", async () => {
  writeJson(L.handoff, null);
  writeJson(L.updateAsked, { versions: ["1.0.5"] }); // lost by the old release: marked as asked, never shown
  writeJson(L.updateAvailable, null);
  const repo = "ghcr.io/0xnfrith/ghost-protocol-staging";
  const digestOf = async () => "sha256:" + "ab".repeat(32);
  assert.equal(await check({ repo, current: "1.1.0", list: async () => ["1.0.4", "1.0.5", "1.1.0"], digestOf }), null, "nothing newer than 1.1.0");
  assert.equal(nextNote({ current: "1.1.0", helper: true }), null);
  assert.equal((await check({ repo, current: "1.1.0", list: async () => ["1.0.5", "1.1.0", "1.2.0"], digestOf })).version, "1.2.0");
  assert.match(nextNote({ current: "1.1.0", helper: true }).text, /Version 1\.2\.0 /, "the next release: asked about");
});

test("the ask names the operator by their key (the owner in config.json): a first prompt knows nobody else", () => {
  const owner = "52".repeat(32);
  writeJson(L.handoff, null);
  writeJson(L.updateAsked, { versions: [] });
  writeJson(L.updateAvailable, { version: "3.1.0" });
  writeJson(L.config, { name: "GHOST", owner });
  const k = `your operator (their Buzz key is ${owner}; your Buzz tool \`dm\` with that key opens your DM with them, also when there is none yet)`;
  assert.ok(nextNote({ helper: true }).text.includes(`Ask ${k} once, in your DM with them on Buzz and in no other room, whether`), nextNote({ helper: true }).text);
  assert.ok(nextNote({ helper: false }).text.includes(`Tell ${k} once, in your DM with them on Buzz and in no other room. This`));
  writeJson(L.config, { name: "GHOST", owner: "5A" + "52".repeat(31) });
  assert.ok(nextNote({ helper: true }).text.includes(`their Buzz key is 5a${"52".repeat(31)};`), "an upper-case key: named, in lower case");
  writeJson(L.config, { name: "GHOST", owner: "not-a-key" });
  const nobody = "Your settings name no owner, so there is nobody to tell: write nothing about this on Buzz, in no DM and in no room.";
  for (const [config, helper] of [[{ name: "GHOST", owner: "not-a-key" }, true], [{}, false]]) {
    writeJson(L.config, config);
    const { text } = nextNote({ helper });
    assert.ok(text.endsWith(nobody), text);
    assert.doesNotMatch(text, /Buzz key|Ask |Tell |[0-9a-f]{64}/, "no key, and no message asked for");
  }
});

// The nudge: an idle agent has no prompt coming, so while a note is due it is typed one fixed line, and the notes hook carries the note with it.
const due = (text = "to 3.9.0") => writeJson(L.handoff, { action: "update", from: "3.0.0", to: "3.9.0", result: "done", told: false });
const nudged = () => {
  const sent = [];
  return { sent, type: (t) => (sent.push(t), true) };
};
const running = () => writeFileSync(L.agentState, "running 2026-01-01T00:00:00Z\n");
const T0 = 1_000_000_000_000;
const idle = () => ({ idle: true });
const busy = () => ({ idle: false, why: "the turn marker says busy" });
const calm = () => {
  writeJson(L.handoff, null);
  writeJson(L.updateAvailable, null);
  writeJson(L.noteNudge, null);
  running();
};

test("the nudge: a note due and an idle agent get one fixed line, and the note is not in it", () => {
  calm();
  due();
  const n = nudged();
  assert.equal(nudge({ idle, type: n.type, now: T0, helper: true }), "typed");
  assert.deepEqual(n.sent, [NUDGE_TEXT]);
  assert.match(NUDGE_TEXT, /^\[GHOST Protocol\] A note for you is with this message\.$/);
  assert.ok(!NUDGE_TEXT.includes("3.9.0") && !/Confirm it/.test(NUDGE_TEXT), "the note's words are in the typed line");
  assert.equal(readJson(L.handoff).told, false, "typing marks nothing: the hook does, once it has printed the note");
  assert.deepEqual(readJson(L.noteNudge), { keys: "handoff update 3.0.0 3.9.0 done", at: T0, tries: 1 });
});

test("the nudge: never into a turn in progress, never for an agent that is not running, never with nothing due", () => {
  calm();
  due();
  const n = nudged();
  assert.equal(nudge({ idle: busy, type: n.type, now: T0, helper: true }), false);
  assert.equal(readJson(L.noteNudge, null), null, "a busy agent is not counted as nudged");
  writeFileSync(L.agentState, "needs-claude 2026-01-01T00:00:00Z\n");
  assert.equal(nudge({ idle, type: n.type, now: T0, helper: true }), false);
  rmSync(L.agentState, { force: true });
  assert.equal(nudge({ idle, type: n.type, now: T0, helper: true }), false);
  running();
  writeJson(L.handoff, null);
  assert.equal(nudge({ idle, type: n.type, now: T0, helper: true }), false);
  assert.deepEqual(n.sent, [], "something was typed");
});

test("the nudge: not again for the same notes within the wait, again after it, and never more than NUDGES times", () => {
  calm();
  due();
  const n = nudged();
  const at = (ms) => nudge({ idle, type: n.type, now: T0 + ms, helper: true });
  assert.equal(at(0), "typed");
  assert.equal(at(NUDGE_AGAIN_MS - 1), false, "again before the wait is over");
  assert.equal(at(NUDGE_AGAIN_MS), "typed");
  assert.equal(readJson(L.noteNudge).tries, 2);
  assert.equal(at(2 * NUDGE_AGAIN_MS), "typed");
  assert.equal(at(3 * NUDGE_AGAIN_MS), "typed");
  assert.equal(readJson(L.noteNudge).tries, NUDGES);
  assert.equal(at(4 * NUDGE_AGAIN_MS), false, "more than NUDGES times for the same notes");
  assert.equal(at(100 * NUDGE_AGAIN_MS), false);
  assert.equal(n.sent.length, NUDGES);
  // other notes are other notes: a new one is nudged for from its first try
  writeJson(L.updateAvailable, { version: "5.0.0" });
  writeJson(L.updateAsked, { versions: [] });
  assert.equal(at(101 * NUDGE_AGAIN_MS), "typed");
  assert.equal(readJson(L.noteNudge).tries, 1);
});

test("the nudge: once the hook has marked the note given, nothing is typed again and the record is gone", () => {
  calm();
  due();
  const n = nudged();
  assert.equal(nudge({ idle, type: n.type, now: T0, helper: true }), "typed");
  nextNote({ helper: true }).mark();
  assert.equal(nudge({ idle, type: n.type, now: T0 + 10 * NUDGE_AGAIN_MS, helper: true }), false);
  assert.equal(readJson(L.noteNudge, null), null);
  assert.equal(n.sent.length, 1);
  due();
  assert.equal(nudge({ idle, type: n.type, now: T0 + 20 * NUDGE_AGAIN_MS, helper: true }), "typed", "a later note starts again");
});

test("the nudge: a typing that did not happen is no try, and the update's ask waits out the helper's first stretch", () => {
  calm();
  due();
  const lost = { sent: 0, type: () => (lost.sent++, false) };
  assert.equal(nudge({ idle, type: lost.type, now: T0, helper: true }), false);
  assert.equal(lost.sent, 1);
  assert.equal(readJson(L.noteNudge, null), null, "a failed typing was counted");
  const n = nudged();
  assert.equal(nudge({ idle, type: n.type, now: T0 + 1, helper: true }), "typed");
  // the ask, with no helper seen yet, is held for HELPER_GRACE_MS from the watch's start; the confirm is not
  calm();
  writeJson(L.updateAvailable, { version: "6.0.0" });
  writeJson(L.updateAsked, { versions: [] });
  assert.equal(nudge({ idle, type: n.type, now: T0, started: T0 - 1000, helper: false }), false, "the ask was nudged for before the helper had its first poll");
  assert.equal(nudge({ idle, type: n.type, now: T0 + HELPER_GRACE_MS, started: T0 - 1000, helper: false }), "typed", "and after the grace it is");
  assert.equal(n.sent.length, 2);
  calm();
  due();
  assert.equal(nudge({ idle, type: n.type, now: T0, started: T0 - 1000, helper: false }), "typed", "the confirm is not held");
});

test("typeIntoClaude: clears the line, types the words as they are on one line, presses Enter, into the recorded pane", () => {
  const calls = [];
  const exec = (cmd, args) => calls.push([cmd, ...args]);
  mkdirSync(L.startState, { recursive: true });
  writeFileSync(`${L.startState}/pane-id`, "%7\n");
  assert.equal(typeIntoClaude("one\ntwo", { exec }), true);
  assert.deepEqual(calls.map((c) => c.slice(3)), [["send-keys", "-t", "%7", "C-u"], ["send-keys", "-t", "%7", "-l", "one two"], ["send-keys", "-t", "%7", "Enter"]]);
  writeFileSync(`${L.startState}/pane-id`, "not-a-pane\n");
  assert.equal(typeIntoClaude("x", { exec }), false, "a pane id that is not one");
  rmSync(`${L.startState}/pane-id`, { force: true });
  assert.equal(typeIntoClaude("x", { exec }), false, "no pane recorded");
  writeFileSync(`${L.startState}/pane-id`, "%7\n");
  assert.equal(typeIntoClaude("x", { exec: () => { throw new Error("no server"); } }), false);
});

test("the watch's loop: a release check at once and then every hour, a nudge round every NOTE_EVERY_MS, and a round that throws is said and does not end it", async () => {
  const lines = [];
  const rounds = [];
  const sleeps = [];
  const stop = new Error("stop");
  await assert.rejects(
    watch({
      log: (l) => lines.push(l),
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 3) throw stop;
      },
      nudgeNow: ({ log }) => {
        assert.equal(typeof log, "function");
        rounds.push(rounds.length);
        if (rounds.length === 2) throw new Error("tmux is gone");
      },
    }),
    (e) => e === stop,
  );
  assert.deepEqual(sleeps, [NOTE_EVERY_MS, NOTE_EVERY_MS, NOTE_EVERY_MS]);
  assert.equal(rounds.length, 3, "a round that threw ended the loop");
  assert.deepEqual(lines, ["could not nudge the agent: tmux is gone"]);
});
