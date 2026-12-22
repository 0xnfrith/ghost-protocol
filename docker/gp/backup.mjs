// backup.mjs: the agent packed for a backup, and a backup unpacked (gp backup).
//
//   gp backup status                       on or off, and the recipient's fingerprint
//   gp backup list                         what a pack would hold, and what it leaves out and why (reads no file's bytes but a .git/config's)
//   gp backup run [--force]                one backup, end to end: a key from the order service, the pack, the upload, the read-back and the report (backuprun.mjs)
//   gp backup pack --out <file>            one pack: a tar of the named list, encrypted on this machine to the backup recipient
//   gp backup unpack --in <file> --into <folder> [--plain]
//                                          a pack opened into a folder: the age identity on stdin (one line), or --plain for a tar
//                                          that was opened elsewhere. Every entry is checked before anything is written.
//
// The switch: an agent packs only when its order service's config names a backup recipient (`backup.recipient`, an age
// X25519 public key), which hosted.mjs keeps in .gp/backup.json. An order service names one for the kinds of agent that get
// backups (personal agents and Ripper) and none for the rest (builders, reviewers, leads): with no recipient, `pack` packs
// nothing and says GP_BACKUP=off.
//
// What goes in is a named list (INCLUDE), never "everything but": a file that a new version starts to keep under .gp/ or
// ~/.claude/ is left out until it is named here. In it is what a new box can't make again: the workspace, Claude Code's
// memory, settings, rules, skills, agents, commands and workflows, and a few of GHOST Protocol's own records. Out of it,
// always: the agent's key, the Claude sign-in, the browser profile with its logins, every stored token and key, Claude
// Code's transcripts and .claude.json (which can hold an MCP server's key). Inside the workspace, a file whose name says it
// is a secret (DENY_NAME), a cache folder, a link and anything but a plain file or folder are left out too, and a .git/config
// with a password or a token in a URL. Each is named in `list`.
//
// A pack is read while the agent runs: nothing is stopped, and a turn is never cut. tar runs at the lowest priority. A file
// that changed while tar read it is kept as tar read it, and the pack says so (GP_BACKUP_CHANGED=1).
//
// The pack is encrypted before it is written (age.mjs): the file on disk is an age file, and its other half is never on a
// machine. A plain tar never touches the disk.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AgeError, decryptStream, encryptStream, parseRecipient } from "./age.mjs";
import { readJson } from "./files.mjs";
import { DATA, L } from "./layout.mjs";
import { GpError } from "./out.mjs";

const USAGE = "usage: gp backup status | list | run [--force] | pack --out <file> | unpack --in <file> --into <folder> [--plain]";

// The named list, relative to the data folder. A folder is taken whole, less what DENY leaves out; * is one path part.
export const INCLUDE = [
  "work",
  ".claude/CLAUDE.md",
  ".claude/settings.json",
  ".claude/rules",
  ".claude/skills",
  ".claude/agents",
  ".claude/commands",
  ".claude/workflows",
  ".claude/projects/*/memory",
  ".gp/onboarding-state.json",
  ".gp/name-said.json",
  ".gp/brand.json",
  ".gp/profile.json",
  ".gp/claude-defaults.json",
  ".gp/claude-md.json",
  ".gp/managed/90-client.json",
  // What the owner decided about their agent (gp owner, owner.mjs): a restored agent keeps its owner's settings.
  ".gp/owner.json",
  // Which rules files of ~/.claude/rules GHOST Protocol wrote (rules.mjs): restored with them, so they stay its own and are updated as before, not taken for the owner's.
  ".gp/rules.json",
];

// Names a file or folder is never packed under, wherever it is.
export const DENY_NAME = [
  /^\.env(\..+)?$/i, /\.(key|pem|p12|pfx|jks|kdbx|keystore|age|gpg|asc)$/i, /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/,
  /credential/i, /secret/i, /token/i, /password/i, /passwd/i, /^\.netrc$/, /^\.git-credentials$/, /^\.npmrc$/, /^\.pypirc$/,
  /^\.docker$/, /^\.ssh$/, /^\.gnupg$/, /^\.aws$/, /^\.kube$/, /^cookies(-journal)?$/i, /^login data/i,
];
// Folders that are made again, and never packed.
export const DENY_DIR = [/^node_modules$/, /^\.cache$/, /^__pycache__$/, /^\.venv$/, /^\.pnpm-store$/, /^\.turbo$/, /^\.next$/];
// A URL with a user and a password, or a token, in it.
const CRED_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/i;

const glob = (pat) => new RegExp("^" + pat.split("/").map((p) => (p === "*" ? "[^/]+" : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/") + "$");
const INCLUDE_RE = INCLUDE.map(glob);
// An entry is in the list when it is one of the list's names, inside one, or a folder above one.
export function inList(rel) {
  return INCLUDE.some((pat, i) => {
    if (INCLUDE_RE[i].test(rel)) return true;
    const parts = rel.split("/");
    for (let n = 1; n < parts.length; n++) if (INCLUDE_RE[i].test(parts.slice(0, n).join("/"))) return true;
    const pp = pat.split("/");
    return parts.length < pp.length && glob(pp.slice(0, parts.length).join("/")).test(rel);
  });
}

// What a pack holds: { files, dirs, leftOut: [{path, why}], bytes }. Paths are relative to the data folder.
export function collect(data = DATA) {
  const files = [], dirs = [], leftOut = [];
  let bytes = 0;
  const visit = (rel) => {
    const abs = join(data, rel);
    let st;
    try { st = lstatSync(abs); } catch { return; }
    const name = rel.split("/").pop();
    if (st.isSymbolicLink()) return leftOut.push({ path: rel, why: "a link" });
    if (!st.isFile() && !st.isDirectory()) return leftOut.push({ path: rel, why: "not a plain file or folder" });
    if (DENY_NAME.some((r) => r.test(name))) return leftOut.push({ path: rel, why: "its name says it holds a secret" });
    if (st.isDirectory()) {
      if (DENY_DIR.some((r) => r.test(name))) return leftOut.push({ path: rel, why: "a cache, made again" });
      dirs.push(rel);
      let names;
      try { names = readdirSync(abs).sort(); } catch { return leftOut.push({ path: rel, why: "it could not be read" }); }
      for (const n of names) visit(`${rel}/${n}`);
      return;
    }
    if (name === "config" && rel.split("/").slice(-2, -1)[0] === ".git") {
      let text = "";
      try { text = readFileSync(abs, "utf8"); } catch { return leftOut.push({ path: rel, why: "it could not be read" }); }
      if (CRED_URL.test(text)) return leftOut.push({ path: rel, why: "a remote's URL holds a password or a token" });
    }
    files.push(rel);
    bytes += st.size;
  };
  for (const pat of INCLUDE) {
    if (!pat.includes("*")) { visit(pat); continue; }
    // One * part: expand it from the folder above.
    const [before, after] = pat.split("/*/");
    let names = [];
    try { names = readdirSync(join(data, before)).sort(); } catch { continue; }
    for (const n of names) {
      // The same name rule as every other part of a path, and as unpack's: a folder whose name says it holds a secret is left out, never packed and then refused.
      if (DENY_NAME.some((r) => r.test(n))) { leftOut.push({ path: `${before}/${n}`, why: "its name says it holds a secret" }); continue; }
      let st;
      try { st = lstatSync(join(data, before, n)); } catch { continue; }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (!dirs.includes(before)) dirs.push(before);
        dirs.push(`${before}/${n}`);
        visit(`${before}/${n}/${after}`);
      }
    }
  }
  // A folder above an included one is packed as a folder, so tar makes it; ".claude" and ".gp" themselves.
  const above = new Set();
  for (const p of [...files, ...dirs]) {
    const parts = p.split("/");
    for (let n = 1; n < parts.length; n++) above.add(parts.slice(0, n).join("/"));
  }
  for (const a of above) if (!dirs.includes(a)) dirs.push(a);
  dirs.sort();
  return { files, dirs, leftOut, bytes };
}

export function setting() {
  const b = readJson(L.backup, null);
  if (!b || typeof b.recipient !== "string") return null;
  try { parseRecipient(b.recipient); } catch { return null; }
  return { recipient: b.recipient };
}

const fingerprint = (r) => createHash("sha256").update(r).digest("hex").slice(0, 16);

function flags(argv, known) {
  const f = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!known.includes(k)) throw new GpError("usage", USAGE, 2);
    if (k === "--plain") f.plain = true;
    else if (i + 1 < argv.length) f[k.slice(2)] = argv[++i];
    else throw new GpError("usage", USAGE, 2);
  }
  return f;
}

// tar, at the lowest priority, reading NUL-separated names on stdin.
function tarCreate(data, names, { spawnImpl = spawn } = {}) {
  // --hard-dereference: a file with two names is packed as two plain files, never as a hard link, which unpack refuses.
  const args = ["-n", "19", "tar", "--create", "--format=pax", "--hard-dereference", "--numeric-owner", "--owner=0", "--group=0", "-C", data, "--null", "--no-recursion", "--files-from=-"];
  const p = spawnImpl("nice", args, { stdio: ["pipe", "pipe", "pipe"] });
  p.stdin.end(names.map((n) => n + "\0").join(""));
  let err = "";
  p.stderr.on("data", (d) => { err += d; });
  const exit = new Promise((res) => p.on("close", (code) => res({ code, err })));
  return { stdout: p.stdout, exit };
}

// `recipient`, when given, is the one this pack is encrypted to (a backup run passes the order service's current one, given with its key); else the kept setting's.
export async function pack({ out: file, data = DATA, spawnImpl, recipient } = {}) {
  const kept = setting();
  if (!kept) return { state: "off" };
  const s = recipient === undefined ? kept : { recipient };
  try { parseRecipient(s.recipient); } catch { throw new GpError("bad-recipient", "the backup recipient is not an age recipient", 1); }
  if (typeof file !== "string" || file === "" || existsSync(file)) throw new GpError("bad-out", "give --out a file that is not there yet", 2);
  const { files, dirs, leftOut, bytes } = collect(data);
  if (files.length === 0) throw new GpError("nothing-to-pack", "the named list holds no file", 1);
  const names = [...dirs, ...files].sort();
  const tmp = `${file}.tmp-${process.pid}`;
  const hash = createHash("sha256");
  let size = 0;
  const count = new Transform({ transform(c, _e, cb) { hash.update(c); size += c.length; cb(null, c); } });
  const t = tarCreate(data, names, { spawnImpl });
  const fd = openSync(tmp, "wx", 0o600);
  try {
    await pipeline(t.stdout, encryptStream(s.recipient), count, createWriteStream(tmp, { fd }));
  } catch (e) {
    rmSync(tmp, { force: true });
    throw new GpError("pack-failed", "the pack could not be written", 1);
  }
  const { code, err } = await t.exit;
  // GNU tar: 1 is "a file changed as it was read", kept as read; anything else is a failure.
  if (code !== 0 && code !== 1) {
    rmSync(tmp, { force: true });
    throw new GpError("pack-failed", `tar ended ${code}: ${String(err).split("\n")[0].slice(0, 200)}`, 1);
  }
  renameSync(tmp, file);
  return { state: "packed", file, sha256: hash.digest("hex"), size, files: files.length, bytes, leftOut, changed: code === 1, recipient: fingerprint(s.recipient) };
}

// A name as GNU tar's escape quoting writes it (in the C locale, so every byte that is not printable ASCII is an octal escape): `\\` a backslash, `\n`, `\t` and the
// other C escapes, and `\ooo` a byte. Answers the name's own text (UTF-8), or null when it is not one.
const ESCAPES = { "\\": 0x5c, a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, " ": 0x20 };
export function unescapeTarName(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c !== "\\") {
      const code = c.charCodeAt(0);
      if (code > 0x7e) return null;
      bytes.push(code);
      continue;
    }
    const next = text[i + 1];
    if (next !== undefined && /[0-7]/.test(next)) {
      const m = /^[0-7]{1,3}/.exec(text.slice(i + 1));
      bytes.push(parseInt(m[0], 8) & 0xff);
      i += m[0].length;
    } else if (next !== undefined && Object.hasOwn(ESCAPES, next)) {
      bytes.push(ESCAPES[next]);
      i += 1;
    } else return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

// Each entry of a tar listing (GNU tar -tv --quoting-style=escape --numeric-owner, in the C locale): its type and its path, unescaped.
function checkEntries(listing) {
  const out = [];
  for (const line of listing.split("\n")) {
    if (line === "") continue;
    const type = line[0];
    // "-rw-r--r-- 0/0 12 2026-12-22 06:00 work/a.txt"
    const m = /^\S+ \S+ +\d+ \d{4}-\d\d-\d\d \d\d:\d\d (.*)$/.exec(line);
    if (!m) throw new GpError("unpack-refused", "a tar entry could not be read", 1);
    const path = unescapeTarName(m[1].replace(/\/$/, ""));
    if (path === null) throw new GpError("unpack-refused", "a tar entry's name could not be read", 1);
    if (type !== "-" && type !== "d") throw new GpError("unpack-refused", "the pack holds an entry that is not a plain file or folder", 1);
    // Every byte of a name is its own (a backslash, a newline): what is refused is a path that is absolute, climbs, or has an empty part.
    if (path.startsWith("/") || path.split("/").some((p) => p === ".." || p === "." || p === "")) throw new GpError("unpack-refused", "the pack holds a path that is absolute, climbs, or is not plain", 1);
    if (!inList(path)) throw new GpError("unpack-refused", "the pack holds a path that is not on the named list", 1);
    if (path.split("/").some((p) => DENY_NAME.some((r) => r.test(p)))) throw new GpError("unpack-refused", "the pack holds a name that says it holds a secret", 1);
    out.push({ type, path });
  }
  return out;
}

function run(cmd, args, input, env) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], ...(env ? { env: { ...process.env, ...env } } : {}) });
    let o = "", e = "";
    p.stdout.on("data", (d) => { o += d; });
    p.stderr.on("data", (d) => { e += d; });
    p.on("error", rej);
    p.on("close", (code) => res({ code, out: o, err: e }));
    if (input) pipeline(input, p.stdin).catch(() => {});
    else p.stdin.end();
  });
}

// A folder that is not there, or is empty, with no link on the way to it.
function freshFolder(into) {
  if (typeof into !== "string" || into === "") throw new GpError("bad-into", "give --into a folder", 2);
  if (existsSync(into)) {
    const st = lstatSync(into);
    if (!st.isDirectory() || st.isSymbolicLink() || readdirSync(into).length > 0) throw new GpError("bad-into", "--into must be an empty folder or not there yet", 2);
  } else mkdirSync(into, { recursive: true, mode: 0o700 });
}

export async function unpack({ in: file, into, plain = false, identity = null } = {}) {
  if (typeof file !== "string" || !existsSync(file)) throw new GpError("bad-in", "give --in a pack that is there", 2);
  if (!plain && !identity) throw new GpError("no-identity", "give the age identity on stdin, or --plain for a tar", 2);
  freshFolder(into);
  const scratch = `${into}${sep}.unpack-${process.pid}.tar`;
  // Open it once, into a tar beside the folder's contents, so it is checked before anything is written.
  try {
    const source = createReadStream(file);
    await pipeline(plain ? source : source.pipe(decryptStream(identity)), createWriteStream(scratch, { mode: 0o600, flags: "wx" }));
  } catch (e) {
    rmSync(scratch, { force: true });
    throw new GpError("unpack-refused", e instanceof AgeError ? `the pack could not be opened: ${e.message}` : "the pack could not be opened", 1);
  }
  try {
    const list = await run("tar", ["-tvf", scratch, "--numeric-owner", "--quoting-style=escape"], undefined, { LC_ALL: "C" });
    if (list.code !== 0) throw new GpError("unpack-refused", "it is not a tar", 1);
    const entries = checkEntries(list.out);
    const x = await run("tar", ["-xf", scratch, "-C", into, "--no-same-owner", "--no-same-permissions", "--no-overwrite-dir", "--delay-directory-restore"]);
    if (x.code !== 0) throw new GpError("unpack-failed", "tar could not unpack it", 1);
    return { state: "unpacked", into, files: entries.filter((e) => e.type === "-").length };
  } finally {
    rmSync(scratch, { force: true });
  }
}

async function readIdentity(stdin) {
  const chunks = [];
  for await (const c of stdin) { chunks.push(c); if (Buffer.concat(chunks).length > 4096) break; }
  const line = Buffer.concat(chunks).toString("utf8").split("\n").map((l) => l.trim()).find((l) => l.startsWith("AGE-SECRET-KEY-1"));
  if (!line) throw new GpError("no-identity", "no age identity on stdin", 2);
  return line;
}

export async function backup(argv, out, { stdin = process.stdin } = {}) {
  const [sub, ...rest] = argv;
  out.header();
  if (sub === "status" && rest.length === 0) {
    const s = setting();
    out.kv("BACKUP", s ? "on" : "off");
    if (s) out.kv("BACKUP_RECIPIENT", fingerprint(s.recipient));
    return 0;
  }
  if (sub === "list" && rest.length === 0) {
    const c = collect();
    out.kv("BACKUP", setting() ? "on" : "off");
    out.kv("BACKUP_FILES", c.files.length);
    out.kv("BACKUP_BYTES", c.bytes);
    out.kv("BACKUP_LEFT_OUT", c.leftOut.length);
    for (const f of c.files) out.log(`in   ${f}`);
    for (const l of c.leftOut) out.log(`out  ${l.path}: ${l.why}`);
    return 0;
  }
  if (sub === "run" && (rest.length === 0 || (rest.length === 1 && rest[0] === "--force"))) {
    const { runBackup } = await import("./backuprun.mjs");
    const r = await runBackup({ force: rest[0] === "--force" });
    out.kv("BACKUP", r.state);
    if (r.state === "backed-up") {
      out.kv("BACKUP_OBJECTS", r.objects.join(","));
      out.kv("BACKUP_SHA256", r.sha256);
      out.kv("BACKUP_SIZE", r.size);
      out.kv("BACKUP_REPORTED", r.reported ? 1 : 0);
    }
    return 0;
  }
  if (sub === "pack") {
    const f = flags(rest, ["--out"]);
    const r = await pack({ out: f.out });
    out.kv("BACKUP", r.state);
    if (r.state === "off") return 0;
    out.kv("BACKUP_FILE", r.file);
    out.kv("BACKUP_SHA256", r.sha256);
    out.kv("BACKUP_SIZE", r.size);
    out.kv("BACKUP_FILES", r.files);
    out.kv("BACKUP_LEFT_OUT", r.leftOut.length);
    out.kv("BACKUP_CHANGED", r.changed ? 1 : 0);
    out.kv("BACKUP_RECIPIENT", r.recipient);
    for (const l of r.leftOut) out.log(`left out ${l.path}: ${l.why}`);
    return 0;
  }
  if (sub === "unpack") {
    const f = flags(rest, ["--in", "--into", "--plain"]);
    const identity = f.plain ? null : await readIdentity(stdin);
    const r = await unpack({ in: f.in, into: f.into, plain: !!f.plain, identity });
    out.kv("BACKUP", r.state);
    out.kv("BACKUP_INTO", r.into);
    out.kv("BACKUP_FILES", r.files);
    return 0;
  }
  throw new GpError("usage", USAGE, 2);
}
