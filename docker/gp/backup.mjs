// backup.mjs: the agent packed for a backup, and a backup unpacked (gp backup).
//
//   gp backup status                       on, off or held back by a restore, the last backup and the failures since, the recipient's fingerprint, and what the last backup left out and why
//   gp backup list                         what a pack would hold, and what it leaves out and why (reads no file's bytes but those of git's own files and a *.key's first four)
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
// Code's transcripts and .claude.json (which can hold an MCP server's key, and the API key of a Console sign-in). Inside the workspace, a name that says it holds a
// secret, a file in which git keeps a password or a token (both: packrules.mjs), a cache folder, a link and anything but a
// plain file or folder are left out too. Each one is named, with the reason: in `list`, and in the state of the run that made
// the backup, which `status` shows.
//
// A pack is read while the agent runs: nothing is stopped, and a turn is never cut. tar runs at the lowest priority. A file
// that changed while tar read it is kept as tar read it, and the pack says so (GP_BACKUP_CHANGED=1).
//
// The pack is encrypted before it is written (age.mjs): the file on disk is an age file, and its other half is never on a
// machine. A plain tar never touches the disk.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AgeError, decryptStream, encryptStream, parseRecipient } from "./age.mjs";
import { backupLines, heldLines } from "./backupstate.mjs";
import { readJson } from "./files.mjs";
import { DATA, L } from "./layout.mjs";
import { GpError } from "./out.mjs";
import { gitHolds, gitKind, gitLimit, gitNames, isZip, judgeName, nameJudge } from "./packrules.mjs";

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
  // And the last good copy of them, so that a broken entry still has its last good value after a restore.
  ".gp/owner.last.json",
  // Which rules files of ~/.claude/rules GHOST Protocol wrote (rules.mjs): restored with them, so they stay its own and are updated as before, not taken for the owner's.
  ".gp/rules.json",
  // The owner's signed instructions and the time they were signed (instructions.mjs): without it a restored agent would take an older signed text again. The restore keeps the newer of this one and the box's own.
  ".gp/instructions.json",
  // Whom the owner let speak to their agent (allow.mjs), each with the owner's signed message: without it a restored agent would hear only the owner and the order service's senders. No secret:
  // public keys and signed messages. The order service's own senders in it are as old as the backup, and the restore puts today's back.
  ".gp/allowlist.json",
  // The owner's newest signed /allow, and what of their messages was read (guard.mjs). Both or none: with the second, a restored agent reads the owner's messages since the backup again, so
  // that a later /allow none still counts. No secret either.
  ".gp/guard.json",
  ".gp/guard-state.json",
];

// Folders that are made again, and never packed.
export const DENY_DIR = [/^node_modules$/, /^\.cache$/, /^__pycache__$/, /^\.venv$/, /^\.pnpm-store$/, /^\.turbo$/, /^\.next$/];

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

const WHY = {
  name: "its name says it holds a secret",
  folder: "its folder's name says it holds secrets, and it is no source code",
  git: "it holds a password or a token that git keeps",
  doubt: "git can keep a password or a token in it, and it could not be checked (too large, or not text)",
  unread: "it could not be read",
};

// A small file whole, or null when it is larger than `most`.
const readSmall = (abs, size, most) => (size > most ? null : readFileSync(abs));
function firstBytes(abs) {
  const fd = openSync(abs, "r");
  try {
    const b = Buffer.alloc(4);
    return b.subarray(0, readSync(fd, b, 0, 4, 0));
  } finally { closeSync(fd); }
}

// What a pack holds: { files, dirs, leftOut: [{path, why, kind?}], bytes }. Paths are relative to the data folder. `kind` is "cache" or "link", and none for what
// may be somebody's work. Nothing is passed over in silence, but a file that is gone again by the time it is looked at.
export function collect(data = DATA) {
  const files = new Map(), dirs = new Set(), leftOut = [];
  const gitFolders = new Set();
  const judge = nameJudge((p) => gitFolders.has(p));
  const named = []; // the files that git's configs name: [{path, include}]
  const out = (path, why, kind) => { leftOut.push({ path, why, ...(kind ? { kind } : {}) }); };
  const type = (abs) => { try { return lstatSync(abs); } catch { return null; } };
  const readable = (abs) => { try { accessSync(abs, constants.R_OK); return true; } catch { return false; } };
  const folder = (abs) => { try { return lstatSync(abs).isDirectory() && Array.isArray(readdirSync(abs)); } catch { return false; } };

  // Whether git keeps a password or a token in this file: the reason, or null. What a config names is noted, whether it goes in itself or not.
  const gitReason = (abs, size, kind) => {
    let bytes = null;
    try { if (kind !== "never") bytes = readSmall(abs, size, gitLimit(kind)); } catch { return WHY.unread; }
    if (kind === "config" || kind === "maybe") {
      const n = gitNames(bytes, abs, data);
      named.push(...n.includes.map((path) => ({ path, include: true })), ...n.keeps.map((path) => ({ path, include: false })));
    }
    const holds = gitHolds(kind, bytes);
    return holds ? WHY.git : holds === null ? WHY.doubt : null;
  };

  // `git` is the git folder this is in (or null): what git keeps is looked for there, also in one too broken to be known as one.
  const visit = (rel, git) => {
    const abs = join(data, rel);
    const name = rel.split("/").pop();
    let st;
    try { st = lstatSync(abs); } catch (e) {
      if (e.code !== "ENOENT") out(rel, WHY.unread);
      else if (name.includes("\ufffd")) out(rel, "its name is not UTF-8");
      return;
    }
    if (st.isSymbolicLink()) return out(rel, "a link", "link");
    if (!st.isFile() && !st.isDirectory()) return out(rel, "not a plain file or folder", "link");
    const inside = git === null ? null : rel.slice(git.length + 1);
    const gitsNames = inside !== null && /^(refs|logs)(\/|$)/.test(inside); // branches and tags, whose names are git's
    const verdict = judge(rel, st.isDirectory());
    if (verdict === "out") return out(rel, judgeName(name, st.isDirectory()) === "out" ? WHY.name : WHY.folder);
    if (st.isDirectory()) {
      if (DENY_DIR.some((r) => r.test(name)) && !gitsNames) return out(rel, "a cache, made again", "cache");
      let names;
      try { names = readdirSync(abs).sort(); } catch { return out(rel, WHY.unread); }
      dirs.add(rel);
      const has = (n) => names.includes(n);
      // By its content, from what goes in the pack: unpack knows a git folder by the same three.
      if (has("HEAD") && has("objects") && has("refs") && type(join(abs, "HEAD"))?.isFile() && readable(join(abs, "HEAD")) && folder(join(abs, "objects")) && folder(join(abs, "refs"))) gitFolders.add(rel);
      const inGit = gitFolders.has(rel) || name === ".git" || (!gitsNames && has("HEAD") && ["config", "commondir", "objects", "refs", "logs"].some(has)) ? rel : git; // logs/ has a HEAD and a refs/ too
      for (const n of names) visit(`${rel}/${n}`, inGit);
      return;
    }
    if (!readable(abs)) return out(rel, WHY.unread);
    if (verdict === "look") {
      let first = null;
      try { first = firstBytes(abs); } catch { return out(rel, WHY.unread); }
      if (!isZip(first)) return out(rel, WHY.name);
    }
    const kind = gitKind(name, inside);
    const why = kind === null ? null : gitReason(abs, st.size, kind);
    if (why) return out(rel, why);
    files.set(rel, st.size);
  };

  // A name on the way to one of the list's: a link there would be packed as a link, which no unpack takes.
  const linked = new Set();
  const plainAbove = (rel) => {
    const parts = rel.split("/");
    for (let n = 1; n < parts.length; n++) {
      const p = parts.slice(0, n).join("/");
      if (!type(join(data, p))?.isSymbolicLink()) continue;
      if (!linked.has(p)) out(p, "a link", "link");
      linked.add(p);
      return false;
    }
    return true;
  };
  for (const pat of INCLUDE) {
    if (!plainAbove(pat)) continue;
    if (!pat.includes("*")) { visit(pat, null); continue; }
    // One * part: expand it from the folder above.
    const [before, after] = pat.split("/*/");
    let names = [];
    try { names = readdirSync(join(data, before)).sort(); } catch (e) {
      if (e.code !== "ENOENT") out(before, WHY.unread);
      continue;
    }
    for (const n of names) {
      const st = type(join(data, before, n));
      if (st?.isSymbolicLink()) { out(`${before}/${n}`, "a link", "link"); continue; }
      if (!st?.isDirectory()) continue;
      if (judge(`${before}/${n}`, true) === "out") { out(`${before}/${n}`, WHY.name); continue; }
      dirs.add(before);
      dirs.add(`${before}/${n}`);
      visit(`${before}/${n}/${after}`, null);
    }
  }

  // The files that git's configs name, wherever they are in the pack: a config that another one includes is judged as one, and a file git keeps a secret in stays out.
  // The home's own configs are never packed, and can name one too.
  for (const own of [".gitconfig", ".config/git/config"]) {
    try { gitReason(join(data, own), statSync(join(data, own)).size, "config"); } catch { /* there is none */ }
  }
  const root = (() => { try { return realpathSync(data); } catch { return data; } })();
  const looked = new Set();
  for (let i = 0; i < named.length; i++) {
    let rel;
    try { rel = relative(root, realpathSync(named[i].path)).split(sep).join("/"); } catch { continue; }
    const id = `${named[i].include} ${rel}`;
    if (looked.has(id) || !files.has(rel)) continue;
    looked.add(id);
    const why = named[i].include ? gitReason(join(data, rel), files.get(rel), "config") : WHY.git;
    if (!why) continue;
    files.delete(rel);
    out(rel, why);
  }

  // A folder above an included one is packed as a folder, so tar makes it; ".claude" and ".gp" themselves.
  let bytes = 0;
  for (const p of [...files.keys(), ...dirs]) {
    const parts = p.split("/");
    for (let n = 1; n < parts.length; n++) dirs.add(parts.slice(0, n).join("/"));
  }
  for (const size of files.values()) bytes += size;
  return { files: [...files.keys()], dirs: [...dirs].sort(), leftOut, bytes };
}

// What a run keeps of what its pack left out, for its state file (.gp/backup-state.json, `left_out`): { count, items: [{path, why}], more, caches, links }. `items`
// names the first LEFT_OUT_NAMED files and folders of real work, `more` counts the rest of them, and `count` is both. Caches are made again and links hold
// nothing of their own (a socket and a pipe neither), so each of these two is a count alone.
export const LEFT_OUT_NAMED = 50;
export function leftOutReport(leftOut) {
  const work = leftOut.filter((l) => l.kind === undefined);
  const items = work.slice(0, LEFT_OUT_NAMED).map(({ path, why }) => ({ path, why }));
  const of = (kind) => leftOut.filter((l) => l.kind === kind).length;
  return { count: work.length, items, more: work.length - items.length, caches: of("cache"), links: of("link") };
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
  // Its messages in English, whatever the machine's language: onlyGone reads them. The names stay in the machine's own character set.
  const p = spawnImpl("nice", args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, LANGUAGE: "", LC_MESSAGES: "C" } });
  p.stdin.end(names.map((n) => n + "\0").join(""));
  let err = "";
  p.stderr.on("data", (d) => { err += d; });
  const exit = new Promise((res) => p.on("close", (code) => res({ code, err })));
  return { stdout: p.stdout, exit };
}

// Whether all that tar had to say is that files changed, or were gone, by the time it came to them: the agent's programs go on while the pack is read, and a build or git may delete
// a file that was listed a moment before. tar packs every other file and ends with 2 for it. One line that says anything else (a disk that can't be read, no rights) is a failure.
const GONE = /^tar: .*: (Cannot (stat|open): No such file or directory|File removed before we read it|file changed as we read it|File shrank by \d+ bytes; padding with zeros)$/;
const LAST = "tar: Exiting with failure status due to previous errors";
export function onlyGone(err) {
  const lines = String(err).split("\n").filter((l) => l !== "");
  return lines.length > 0 && lines.every((l) => l === LAST || GONE.test(l)) && lines.some((l) => GONE.test(l));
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
  // GNU tar: 1 is "a file changed as it was read", kept as read, and 2 with nothing but files that were gone is a good pack of all the others; anything else is a failure.
  if (code !== 0 && code !== 1 && !(code === 2 && onlyGone(err))) {
    rmSync(tmp, { force: true });
    throw new GpError("pack-failed", `tar ended ${code}: ${String(err).split("\n")[0].slice(0, 200)}`, 1);
  }
  renameSync(tmp, file);
  return { state: "packed", file, sha256: hash.digest("hex"), size, files: files.length, bytes, leftOut, changed: code !== 0, recipient: fingerprint(s.recipient) };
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
    out.push({ type, path });
  }
  // The names, by the rule the pack was made by (packrules.mjs), each folder on the way too. A git folder is known by the listing. A *.key goes in when its bytes say it is no private key,
  // which a listing can't, so it is taken here.
  const files = new Set(), dirs = new Set();
  for (const { type, path } of out) {
    (type === "d" ? dirs : files).add(path);
    for (let cut = path.indexOf("/"); cut > 0; cut = path.indexOf("/", cut + 1)) dirs.add(path.slice(0, cut));
  }
  const judge = nameJudge((p) => files.has(`${p}/HEAD`) && dirs.has(`${p}/objects`) && dirs.has(`${p}/refs`));
  if ([...dirs].some((p) => judge(p, true) === "out") || [...files].some((p) => judge(p, false) === "out")) throw new GpError("unpack-refused", "the pack holds a name that says it holds a secret", 1);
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

// A path as one line: a name can hold a newline, which would read as a line of its own.
const shown = (p) => p.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

// What was left out, by name and reason, from a leftOutReport or a state file's (`status`, `run`); a state an older version wrote has none, and nothing is said.
function nameLeftOut(out, r) {
  const n = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  if (!r || !Array.isArray(r.items)) return;
  out.kv("BACKUP_LEFT_OUT_CACHES", n(r.caches));
  out.kv("BACKUP_LEFT_OUT_LINKS", n(r.links));
  for (const l of r.items) if (typeof l?.path === "string" && typeof l.why === "string") out.log(`left out ${shown(l.path)}: ${l.why}`);
  if (n(r.more) > 0) out.log(`left out ${n(r.more)} more: gp backup list names each`);
}
// All of it, for a pack that is looked at here (`list`, `pack`): each cache and link by name too.
function nameAllLeftOut(out, leftOut) {
  const r = leftOutReport(leftOut);
  out.kv("BACKUP_LEFT_OUT", r.count);
  nameLeftOut(out, { ...r, items: leftOut, more: 0 });
}

export async function backup(argv, out, { stdin = process.stdin } = {}) {
  const [sub, ...rest] = argv;
  out.header();
  if (sub === "status" && rest.length === 0) {
    const s = setting();
    // On, or held back by a restore; the last good backup, and the failures since (backupstate.mjs).
    for (const [k, v] of s ? backupLines() : [["BACKUP", "off"]]) out.kv(k, v);
    if (s) out.kv("BACKUP_RECIPIENT", fingerprint(s.recipient));
    if (s) nameLeftOut(out, readJson(L.backupState, {}).left_out);
    return 0;
  }
  if (sub === "list" && rest.length === 0) {
    const c = collect();
    out.kv("BACKUP", setting() ? "on" : "off");
    out.kv("BACKUP_FILES", c.files.length);
    out.kv("BACKUP_BYTES", c.bytes);
    for (const f of c.files) out.log(`in ${shown(f)}`);
    nameAllLeftOut(out, c.leftOut);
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
      if (r.left_out) out.kv("BACKUP_LEFT_OUT", r.left_out.count);
      nameLeftOut(out, r.left_out);
    }
    if (r.state === "held") for (const [k, v] of heldLines(r.held)) out.kv(k, v);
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
    out.kv("BACKUP_CHANGED", r.changed ? 1 : 0);
    out.kv("BACKUP_RECIPIENT", r.recipient);
    nameAllLeftOut(out, r.leftOut);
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
