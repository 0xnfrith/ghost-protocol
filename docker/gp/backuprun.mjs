// backuprun.mjs: one backup of a hosted agent, end to end (gp backup run).
//
//   0. May it? No backup while a restore on this machine is open or has failed, not even with --force (GP_BACKUP=held), and never two runs at once (GP_BACKUP=running):
//      both are in backupstate.mjs, with the lock, the failures in a row and what the status says of them. What a killed run left behind is removed.
//   1. Due? At most one a day (UTC), when something on the named list changed since the last good one (a fingerprint of each file's path, size and time), or
//      when the last one is REFRESH_DAYS old, unless --force. Not due: GP_BACKUP=current, and nothing is sent. The very first one is made with no work to wait for (hosted.mjs
//      `pulse`), so it does not count as its day's: the agent's first work is backed up the same day.
//   2. A short-lived key: POST /v1/machine/backup-key of the order service, signed with the agent's own key (NIP-98). The key reaches the agent's own bucket,
//      its own daily/<agent>/ and weekly/<agent>/ alone, writes and reads but never deletes, and ends within the hour. It is held in memory and never written or printed.
//      An agent the order service has no place for yet (409, no_place) has nothing to back up to: GP_BACKUP=not-yet. That is no failure, and it is asked again after a wait.
//   3. The pack (backup.mjs): the named list, encrypted on the machine to the backup recipient the order service gave with the key, into a file of .gp (never on the
//      list). Never to one kept from before: a recipient replaced on the order service is the one the next backup is made to, and an answer with none makes no backup.
//   4. The upload: daily/<agent>/<date>.age, and weekly/<agent>/<ISO week>.age when the week has none yet, in the agent's own folders as the key names them; in parts of PART_BYTES for a pack larger than one part.
//   5. The read-back: each object is read back from the bucket and its SHA-256 must be the pack's. Only then is it a backup, and it is kept in the state with what the pack left out.
//   6. The report: POST /v1/machine/backup-done with the objects, their size and SHA-256, so that the order service knows the last good backup. It copies the pack before it
//      answers, which takes minutes for a large one, so the run waits REPORT_WAIT_MS. A report with no answer is sent again on a later round, and only the report.
// A step that fails leaves the last good backup as it was, removes the local pack, and says which step (GP_ERROR=backup-<step>). It is counted, the next run waits
// (backupstate.mjs `backingOff`), and the order service is told: POST /v1/machine/backup-failed with the step and how many in a row. The agent keeps running.
import { createHash, createHmac } from "node:crypto";
import { createReadStream, mkdirSync, openSync, readSync, closeSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { collect, leftOutReport, pack, setting } from "./backup.mjs";
import { OUT_DIR, REPORT_STEP, backingOff, backupHold, clearLeftovers, endDeadRun, lockWorks, notYet, noteFailure, owesReport, releaseLock, stepWord, takeLock } from "./backupstate.mjs";
import { parseRecipient } from "./age.mjs";
import { readJson, writeJson } from "./files.mjs";
import { booted, nip98, reportStatus, request } from "./hosted.mjs";
import { agentSigner, hasAgent } from "./signer.mjs";
import { DATA, L } from "./layout.mjs";
import { GpError } from "./out.mjs";

export const PART_BYTES = 64 * 1024 * 1024;
export const REFRESH_DAYS = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
// How long a run waits for the order service to take its report. Node's own fetch waits five minutes for an answer to begin, so more would change nothing.
export const REPORT_WAIT_MS = 5 * 60 * 1000;
// The most the order service takes as a count of failures.
const MAX_COUNT = 1_000_000;
const fail = (step, message) => new GpError(`backup-${step}`, message, 1);

// --- AWS Signature Version 4, for one S3 request with a session token ---
const sha256hex = (b) => createHash("sha256").update(b).digest("hex");
const hmac = (k, s) => createHmac("sha256", k).update(s).digest();
const enc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// The headers to send: host, x-amz-date, x-amz-content-sha256, x-amz-security-token (with a token), the given ones, and Authorization over all of them.
export function signS3({ method, url, headers = {}, payloadHash, creds, region = "auto", now = new Date() }) {
  const u = new URL(url);
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const h = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host: u.host, "x-amz-date": amzDate, "x-amz-content-sha256": payloadHash };
  if (creds.sessionToken) h["x-amz-security-token"] = creds.sessionToken;
  const names = Object.keys(h).sort();
  const path = u.pathname.split("/").map((seg) => enc3986(decodeURIComponent(seg))).join("/");
  const query = [...u.searchParams.entries()].map(([k, v]) => [enc3986(k), enc3986(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  const canonical = [method, path, query, names.map((n) => `${n}:${h[n]}\n`).join(""), names.join(";"), payloadHash].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonical)].join("\n");
  let k = hmac(`AWS4${creds.secretAccessKey}`, day);
  for (const part of [region, "s3", "aws4_request"]) k = hmac(k, part);
  const signature = createHmac("sha256", k).update(toSign).digest("hex");
  return { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

async function s3(fetchImpl, creds, method, url, { body, headers = {} } = {}) {
  const payload = body === undefined ? Buffer.alloc(0) : body;
  const signed = signS3({ method, url, headers, payloadHash: sha256hex(payload), creds });
  delete signed.host;
  const res = await fetchImpl(url, { method, headers: signed, body: body === undefined ? undefined : payload, redirect: "manual" });
  return res;
}

const objectUrl = (endpoint, bucket, key, query = "") => `${endpoint}/${bucket}/${key.split("/").map(enc3986).join("/")}${query}`;

function readPart(fd, size) {
  const buf = Buffer.alloc(size);
  let n = 0;
  while (n < size) {
    const got = readSync(fd, buf, n, size - n, null);
    if (got === 0) break;
    n += got;
  }
  return buf.subarray(0, n);
}

// One object up: a single PUT for a pack of one part, else a multipart upload (aborted if a part fails).
export async function upload(fetchImpl, creds, endpoint, bucket, key, file, { partBytes = PART_BYTES } = {}) {
  const size = statSync(file).size;
  const fd = openSync(file, "r");
  try {
    if (size <= partBytes) {
      const res = await s3(fetchImpl, creds, "PUT", objectUrl(endpoint, bucket, key), { body: readPart(fd, size) });
      if (res.status !== 200) throw fail("upload", `the upload was refused (${res.status})`);
      return;
    }
    const start = await s3(fetchImpl, creds, "POST", objectUrl(endpoint, bucket, key, "?uploads="));
    const id = /<UploadId>([^<]+)<\/UploadId>/.exec(await start.text())?.[1];
    if (start.status !== 200 || !id) throw fail("upload", `the multipart upload could not start (${start.status})`);
    const parts = [];
    try {
      for (let n = 1; n * partBytes - partBytes < size; n++) {
        const res = await s3(fetchImpl, creds, "PUT", objectUrl(endpoint, bucket, key, `?partNumber=${n}&uploadId=${enc3986(id)}`), { body: readPart(fd, partBytes) });
        const etag = res.headers.get("etag");
        if (res.status !== 200 || !etag) throw fail("upload", `part ${n} was refused (${res.status})`);
        parts.push(`<Part><PartNumber>${n}</PartNumber><ETag>${etag.replace(/[<>&]/g, "")}</ETag></Part>`);
      }
      const done = await s3(fetchImpl, creds, "POST", objectUrl(endpoint, bucket, key, `?uploadId=${enc3986(id)}`), { body: Buffer.from(`<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`) });
      if (done.status !== 200 || /<Error>/.test(await done.text())) throw fail("upload", `the multipart upload could not complete (${done.status})`);
    } catch (e) {
      await s3(fetchImpl, creds, "DELETE", objectUrl(endpoint, bucket, key, `?uploadId=${enc3986(id)}`)).catch(() => {});
      throw e;
    }
  } finally {
    closeSync(fd);
  }
}

// The SHA-256 of an object as the bucket gives it back.
export async function readBack(fetchImpl, creds, endpoint, bucket, key) {
  const res = await s3(fetchImpl, creds, "GET", objectUrl(endpoint, bucket, key));
  if (res.status !== 200 || !res.body) throw fail("readback", `the object could not be read back (${res.status})`);
  const h = createHash("sha256");
  let size = 0;
  for await (const chunk of res.body) {
    h.update(chunk);
    size += chunk.length;
  }
  return { sha256: h.digest("hex"), size };
}

// What changed: the named list's paths, sizes and times, hashed.
export function fingerprint(data = DATA) {
  const { files } = collect(data);
  const h = createHash("sha256");
  for (const f of files) {
    try {
      const st = statSync(join(data, f));
      h.update(`${f}\0${st.size}\0${st.mtimeMs}\n`);
    } catch { /* gone since the walk */ }
  }
  return h.digest("hex");
}

export function isoWeek(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t - Date.UTC(year, 0, 1)) / DAY_MS + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

// One failure told to the order service, which tells the people who run it: the step, and how many in a row. Best effort: an older service has no such route, and one that is
// down hears of the next. A report it did not confirm is told from the REPORT_TOLD_FROM-th in a row on: one or two are an outage that passes, and the backup itself is good.
// Never told is a restore the service runs itself, which it knows of. True when it took it.
export const REPORT_TOLD_FROM = 3;
export async function tellFailure(failure, { fetchImpl = fetch } = {}) {
  if (failure.step === "backup-restore-open" || (failure.step === REPORT_STEP && failure.count < REPORT_TOLD_FROM)) return false;
  try {
    return (await signed(fetchImpl, booted(), "/v1/machine/backup-failed", { step: stepWord(failure.step), count: Math.min(failure.count, MAX_COUNT) })).status === 200;
  } catch {
    return false;
  }
}

// One POST to the order service, signed with the agent's key.
async function signed(fetchImpl, h, path, value, wait) {
  const body = JSON.stringify(value);
  return request(h.order_url, "POST", path, { body, authorization: await nip98(await agentSigner(), h.order_url, "POST", path, body), fetchImpl, wait });
}

export async function runBackup({ fetchImpl = fetch, now = () => new Date(), force = false, partBytes } = {}) {
  try {
    return await round({ fetchImpl, now, force, partBytes });
  } finally {
    // The pulse took the lock for this process before it had looked at anything, so it goes at every end.
    releaseLock();
  }
}

async function round({ fetchImpl, now, force, partBytes }) {
  if (!setting()) return { state: "off" };
  const held = backupHold();
  if (held) return { state: "held", held };
  const h = booted();
  if (!h || !hasAgent()) throw fail("not-booted", "this agent was not made by an order service");
  const at = now();
  const dead = endDeadRun(at.getTime());
  if (dead) await tellFailure(dead, { fetchImpl });
  const waitUntil = force ? null : backingOff(at.getTime());
  if (waitUntil !== null) return { state: "backing-off", until: new Date(waitUntil).toISOString() };
  let r;
  try {
    // Taken before the walk: from here on this is the one run.
    if (!takeLock(process.pid, at.getTime())) return { state: "running" };
    clearLeftovers(at.getTime());
    r = await reportOrBackUp({ fetchImpl, h, at, force, partBytes });
  } catch (err) {
    // Counted from the moment it failed, not from its start: a run that failed after an hour waits as long as any other.
    let failure = { step: err?.code, count: 1 };
    try { failure = noteFailure(now().getTime(), err?.code); } catch { /* a full disk: the run's own error is the one to say */ }
    await tellFailure(failure, { fetchImpl });
    throw err;
  }
  // A good run ends the failures in a row, and so does a report that is taken at last. A good backup whose report was not taken ends every other failure, but not the
  // reports in a row: a service that refuses one backup's report after the other is not heard of by a count that starts again with each.
  const reportsFail = readJson(L.backupFailed, {}).step === REPORT_STEP;
  if (r.reportedAgain || (r.state === "backed-up" && (r.reported || !reportsFail))) rmSync(L.backupFailed, { force: true });
  if (!r.reported) {
    const failure = noteFailure(now().getTime(), REPORT_STEP);
    if (r.refused !== "restore_open") await tellFailure(failure, { fetchImpl });
  } else if (r.state === "not-yet") notYet(now().getTime());
  return r;
}

async function reportOrBackUp({ fetchImpl, h, at, force, partBytes }) {
  const date = at.toISOString().slice(0, 10);
  const week = isoWeek(at);
  let last = readJson(L.backupState, {});
  // A backup the order service has not confirmed (its report refused, or not answered) is reported again, on every round until it is: its objects are up and were
  // read back, so nothing is packed again. Whether that answers or not, the round goes on, so an order service that stays down does not stop new backups.
  let reportedAgain = false;
  let refused = null;
  if (owesReport(last)) {
    lockWorks(at.getTime());
    refused = await report(fetchImpl, h, { objects: last.objects, sha256: last.sha256, size: last.size });
    if (refused === null) {
      last = { ...last, reported: true };
      writeJson(L.backupState, last);
      reportedAgain = true;
    }
  }
  const print = fingerprint();
  // Due: not today already, and something changed or the last one is REFRESH_DAYS old (so a recent copy is always there before daily/'s expiry, and the order
  // service can tell an overdue agent from a quiet one).
  const age = typeof last.date === "string" ? (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${last.date}T00:00:00Z`)) / DAY_MS : Infinity;
  if (!force && ((last.date === date && !last.first) || (last.fingerprint === print && age < REFRESH_DAYS))) return { state: "current", last: last.date ?? null, reported: last.reported !== false, reportedAgain, refused };
  return { refused, ...(await backupOnce({ fetchImpl, h, at, date, week, last, print, partBytes })), reportedAgain };
}

// The report of a good backup: null when the order service took it (200), else why it did not: its own word for it, or that there was no answer.
async function report(fetchImpl, h, done) {
  try {
    const a = await signed(fetchImpl, h, "/v1/machine/backup-done", done, REPORT_WAIT_MS);
    return a.status === 200 ? null : String(a.body?.reason ?? a.body?.error ?? a.status);
  } catch {
    return "no-answer";
  }
}

async function backupOnce({ fetchImpl, h, at, date, week, last, print, partBytes }) {
  // The key.
  let answer;
  try {
    answer = await signed(fetchImpl, h, "/v1/machine/backup-key", {});
  } catch {
    throw fail("key", "the order service did not answer");
  }
  if (answer.status === 409 && answer.body?.reason === "restore_open") throw fail("restore-open", "a restore of this agent is under way, so the order service takes no backup now");
  if (answer.status === 409 && answer.body?.reason === "no_place") return { state: "not-yet", reported: !owesReport(last) };
  // From here on it is work, which keeps the machine awake; asking for a place that is not there yet was none.
  lockWorks(at.getTime());
  // And said at once: the pulse sent `idle` just before it started this run, and its next look is seconds away, in which the order service could stop the machine under the pack.
  // The pulse says `idle` again once the run is over. An answer that does not come changes nothing: the next look says it.
  await reportStatus("busy", { fetchImpl }).catch(() => {});
  if (answer.status !== 200 || !answer.body?.key) throw fail("key", `the order service gave no key (${answer.status})`);
  const { key, bucket, endpoint, prefixes, recipient } = answer.body;
  try {
    parseRecipient(recipient);
  } catch {
    throw fail("key", "the order service named no current backup recipient, so no backup was made");
  }
  // The agent's own two folders, as the order service named them: the key opens these and nothing else.
  const daily = Array.isArray(prefixes) ? prefixes.find((p) => /^daily\/[0-9a-f]{16}\/$/.test(p)) : undefined;
  const weekly = Array.isArray(prefixes) ? prefixes.find((p) => /^weekly\/[0-9a-f]{16}\/$/.test(p)) : undefined;
  if (!daily || !weekly) throw fail("key", "the order service named no folders of this agent");
  const creds = { accessKeyId: key.accessKeyId, secretAccessKey: key.secretAccessKey, sessionToken: key.sessionToken };

  // The pack, in .gp: never on the named list. Gone once it is up, before the wait for the report.
  mkdirSync(OUT_DIR, { recursive: true, mode: 0o700 });
  const file = join(OUT_DIR, `${process.pid}-${Date.now()}.age`);
  const objects = [`${daily}${date}.age`];
  if (last.week !== week) objects.push(`${weekly}${week}.age`);
  let p;
  try {
    p = await pack({ out: file, recipient });
    if (p.state !== "packed") throw fail("pack", "the pack is off");
    for (const object of objects) {
      await storage("upload", () => upload(fetchImpl, creds, endpoint, bucket, object, file, { partBytes }));
      const back = await storage("readback", () => readBack(fetchImpl, creds, endpoint, bucket, object));
      if (back.sha256 !== p.sha256 || back.size !== p.size) throw fail("readback", `${object} read back is not the pack`);
    }
  } finally {
    rmSync(file, { force: true });
  }
  // A good backup from here on, kept as not reported until the order service confirms it (200), so that a run that ends while it waits is not a backup lost.
  const left_out = leftOutReport(p.leftOut);
  const state = { date, week, ...(typeof last.date === "string" ? {} : { first: true }), fingerprint: print, sha256: p.sha256, size: p.size, objects, reported: false, left_out };
  writeJson(L.backupState, state);
  const refused = await report(fetchImpl, h, { objects, sha256: p.sha256, size: p.size });
  const reported = refused === null;
  if (reported) writeJson(L.backupState, { ...state, reported });
  return { state: "backed-up", objects, sha256: p.sha256, size: p.size, files: p.files, reported, refused, left_out };
}

// A request to storage that ended with no answer is a failure of its own step, like one that was refused.
async function storage(step, ask) {
  try {
    return await ask();
  } catch (e) {
    throw e instanceof GpError ? e : fail(step, `it ended with no answer from storage (${e?.cause?.code ?? e?.code ?? e?.name ?? "unknown"})`);
  }
}
