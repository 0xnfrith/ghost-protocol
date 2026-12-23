// backuprun.mjs: one backup of a hosted agent, end to end (gp backup run).
//
//   1. Due? At most one a day (UTC), when something on the named list changed since the last good one (a fingerprint of each file's path, size and time), or
//      when the last one is REFRESH_DAYS old, unless --force. Not due: GP_BACKUP=current, and nothing is sent.
//   2. A short-lived key: POST /v1/machine/backup-key of the order service, signed with the agent's own key (NIP-98). The key reaches the agent's own bucket,
//      its own daily/<agent>/ and weekly/<agent>/ alone, writes and reads but never deletes, and ends within the hour. It is held in memory and never written or printed.
//   3. The pack (backup.mjs): the named list, encrypted on the machine to the backup recipient the order service gave with the key, into a file of .gp (never on the
//      list). Never to one kept from before: a recipient replaced on the order service is the one the next backup is made to, and an answer with none makes no backup.
//   4. The upload: daily/<agent>/<date>.age, and weekly/<agent>/<ISO week>.age when the week has none yet, in the agent's own folders as the key names them; in parts of PART_BYTES for a pack larger than one part.
//   5. The read-back: each object is read back from the bucket and its SHA-256 must be the pack's. Only then is it a backup.
//   6. The report: POST /v1/machine/backup-done with the objects, their size and SHA-256, so that the order service knows the last good backup.
// A step that fails leaves the last good backup as it was, removes the local pack, and says which step (GP_ERROR=backup-<step>). The agent keeps running.
import { createHash, createHmac } from "node:crypto";
import { createReadStream, mkdirSync, openSync, readSync, closeSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { collect, pack, setting } from "./backup.mjs";
import { parseRecipient } from "./age.mjs";
import { readJson, writeJson } from "./files.mjs";
import { booted, nip98, request } from "./hosted.mjs";
import { agentSigner, hasAgent } from "./signer.mjs";
import { DATA, GPDIR, L } from "./layout.mjs";
import { GpError } from "./out.mjs";

export const PART_BYTES = 64 * 1024 * 1024;
export const REFRESH_DAYS = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
// After a failed run the next waits BACKOFF_FIRST_MS, doubled after each failure in a row, at most BACKOFF_MAX_MS; a good run clears it.
export const BACKOFF_FIRST_MS = 30 * 60 * 1000;
export const BACKOFF_MAX_MS = DAY_MS;

// The time before which no run starts after failures, or null. A forced run (gp backup run --force) does not wait.
export function backingOff(nowMs) {
  const f = readJson(L.backupFailed, null);
  if (!f || !Number.isFinite(f.at) || !Number.isInteger(f.count) || f.count < 1) return null;
  const until = f.at + Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.min(f.count - 1, 16));
  return nowMs < until ? until : null;
}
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

const STATE = join(GPDIR, "backup-state.json");

export async function runBackup({ fetchImpl = fetch, now = () => new Date(), force = false, partBytes } = {}) {
  if (!setting()) return { state: "off" };
  const h = booted();
  if (!h || !hasAgent()) throw fail("not-booted", "this agent was not made by an order service");
  const at = now();
  const waitUntil = force ? null : backingOff(at.getTime());
  if (waitUntil !== null) return { state: "backing-off", until: new Date(waitUntil).toISOString() };
  const date = at.toISOString().slice(0, 10);
  const week = isoWeek(at);
  let last = readJson(STATE, {});
  // A backup the order service has not confirmed (its report refused, or not answered) is reported again, on every round until it is: its objects are up and were
  // read back, so nothing is packed again. Whether that answers or not, the round goes on, so an order service that stays down does not stop new backups.
  let reportedAgain = false;
  if (last.reported === false && Array.isArray(last.objects) && typeof last.sha256 === "string" && Number.isFinite(last.size)) {
    if (await report(fetchImpl, h, { objects: last.objects, sha256: last.sha256, size: last.size })) {
      last = { ...last, reported: true };
      writeJson(STATE, last);
      reportedAgain = true;
    }
  }
  const print = fingerprint();
  // Due: not today already, and something changed or the last one is REFRESH_DAYS old (so a recent copy is always there before daily/'s expiry, and the order
  // service can tell an overdue agent from a quiet one).
  const age = typeof last.date === "string" ? (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${last.date}T00:00:00Z`)) / DAY_MS : Infinity;
  if (!force && (last.date === date || (last.fingerprint === print && age < REFRESH_DAYS))) return { state: "current", last: last.date ?? null, reported: last.reported !== false, reportedAgain };

  // The lock: the pulse counts the agent busy while this process holds it (pulse.mjs `backup`). Removed at the end, whatever happened.
  writeJson(L.backupLock, { pid: process.pid, at: at.getTime() });
  try {
    const done = await backupOnce({ fetchImpl, h, date, week, last, print, partBytes });
    rmSync(L.backupFailed, { force: true });
    return done;
  } catch (err) {
    const f = readJson(L.backupFailed, null);
    writeJson(L.backupFailed, { at: at.getTime(), count: (Number.isInteger(f?.count) ? f.count : 0) + 1, step: err?.code ?? "unknown" });
    throw err;
  } finally {
    rmSync(L.backupLock, { force: true });
  }
}

// POST /v1/machine/backup-done, signed with the agent's key: true only when the order service answered 200.
async function report(fetchImpl, h, done) {
  const body = JSON.stringify(done);
  const authorization = await nip98(await agentSigner(), h.order_url, "POST", "/v1/machine/backup-done", body);
  try {
    return (await request(h.order_url, "POST", "/v1/machine/backup-done", { body, authorization, fetchImpl })).status === 200;
  } catch {
    return false;
  }
}

async function backupOnce({ fetchImpl, h, date, week, last, print, partBytes }) {
  // The key.
  const keyBody = "{}";
  const keyAuth = await nip98(await agentSigner(), h.order_url, "POST", "/v1/machine/backup-key", keyBody);
  let answer;
  try {
    answer = await request(h.order_url, "POST", "/v1/machine/backup-key", { body: keyBody, authorization: keyAuth, fetchImpl });
  } catch {
    throw fail("key", "the order service did not answer");
  }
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

  // The pack, in .gp: never on the named list.
  const dir = join(GPDIR, "backup-out");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${process.pid}-${Date.now()}.age`);
  try {
    const p = await pack({ out: file, recipient });
    if (p.state !== "packed") throw fail("pack", "the pack is off");
    const objects = [`${daily}${date}.age`];
    if (last.week !== week) objects.push(`${weekly}${week}.age`);
    for (const object of objects) {
      await upload(fetchImpl, creds, endpoint, bucket, object, file, { partBytes });
      const back = await readBack(fetchImpl, creds, endpoint, bucket, object);
      if (back.sha256 !== p.sha256 || back.size !== p.size) throw fail("readback", `${object} read back is not the pack`);
    }
    // The report: kept as not reported until the order service confirms it (200), so that the next round reports it again.
    const reported = await report(fetchImpl, h, { objects, sha256: p.sha256, size: p.size });
    writeJson(STATE, { date, week: objects.some((o) => o.startsWith(weekly)) ? week : last.week ?? null, fingerprint: print, sha256: p.sha256, size: p.size, objects, reported });
    return { state: "backed-up", objects, sha256: p.sha256, size: p.size, files: p.files, reported };
  } finally {
    rmSync(file, { force: true });
  }
}
