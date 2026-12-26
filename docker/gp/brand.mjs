// gp brand: the brand repository of a hosted agent. A brand lives in one Buzz git repository, in a private channel that every machine of that brand belongs to; /data/work/brand is its working tree.
// The agent's claude asks its owner and decides, and these commands do the Buzz and git work, so that it never holds a git pass and its owner never sees git:
//   - every git command that talks to the relay gets a fresh 60-second pass (NIP-98, the one Buzz's own tools make for git), in git's environment: never in an argument, a file or a log;
//   - a change is committed and pushed whenever there is one; the other machines' changes are merged in only while the agent is not working, because a job reads the brand's files as they were when it began;
//   - a clash keeps both versions: the other machine's in place, this machine's next to it as a copy (`<name>.from-<machine>-<time>.<ext>`), never conflict markers in a file the agent reads;
//   - after a crash or a restart, a stale lock or a half-done merge is cleared before anything else;
//   - a push the relay refuses (another machine pushed first) waits for the next merge: nothing is lost, because every save is a commit on this machine first.
//
//   gp brand status                                     where this machine's brand stands: none, waiting, connecting or connected, and what was last saved
//   gp brand name --organization <name> | --name <repo> a free repository name from the organization's name, or a check of one the owner chose (repository names are unique on a whole relay)
//   gp brand create --name <repo> --organization <name> the first machine of a brand: a private channel with the owner in it as admin, and the repository in it. Only after the owner said yes to the name
//   gp brand wait --other <machine>                     a later machine: wait to be added to the first machine's channel (the agent is told, by a note, when it is in a new channel with a repository)
//   gp brand look [<channel>] [--repo <owner/name>]     without a channel, the channels with a repository this machine is in; with one, whose brand that repository holds
//   gp brand join <channel> [--repo <owner/name>]       use the brand in that channel. Only after the owner said it is the brand of the same organization
//   gp brand media <raw|edited> <file> [key=value ...]  the brand's record of one media file (the file itself stays in the order service's storage)
//   gp brand posted <file> <app> [<link>]               add a post to an edited file's record
//   gp brand sync                                       one round of saving now
//   gp brand watch                                      the entrypoint's: rounds every minute until it is stopped
//
// `create`, `join` and `look <channel>` do what Buzz's `repo` tool does (a repository in a channel, and a push credential for it: the stdio buzz-mcp of a box cannot give either, it answers "Git access needs Buzz
// Desktop"), so they are held to the same word of the owner's and refuse unless the owner has allowed it (`/allow repo`, docs/hosted.md, "Which Buzz tools it may use").
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { adapter, GP_ROOT, shared } from "./paths.mjs";
import { keyFolder, keyForBuzzTools } from "./signer.mjs";

const { ownerWords } = await import(shared("owner-words.mjs"));

const USAGE = "usage: gp brand status | name (--organization <name> | --name <repo>) | create --name <repo> --organization <name> | wait --other <machine> | look [<channel>] [--repo <owner/name>] | join <channel> [--repo <owner/name>] | media <raw|edited> <file> [key=value ...] | posted <file> <app> [<link>] | sync | watch";
const STATUSES = ["none", "waiting", "connecting", "connected"];
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Where this machine's brand stands, as `brand.json` keeps it: { status, mode?, channel?, repoOwner?, repo?, org?, pendingChannel?, waiting?: { other, since, seen, found? }, connectedAt? }. */
export const readState = (file = L.brandState) => {
  const st = readJson(file, null);
  return st && STATUSES.includes(st.status) ? st : { status: "none" };
};
export const writeState = (st, file = L.brandState) => writeJson(file, st);

const tagOf = (event, name) => event.tags.find((t) => t[0] === name)?.[1];

/** Who is in a channel, and as what: the roster the relay keeps (kind 39002), as [{ pubkey, role }]. */
export async function rosterOf(query, channel) {
  const [list] = await query([{ kinds: [39002], "#d": [channel], limit: 1 }]);
  return (list?.tags ?? []).filter((t) => t[0] === "p" && t[1]).map((t) => ({ pubkey: t[1], role: t[3] || "member" }));
}
/**
 * The owner an agent's event names with its NIP-OA tag, or undefined: the event's one `auth` tag, signed by that owner for the event's author, with no condition but the event's own kind. (A tag whose
 * conditions this does not read is not taken as naming an owner.)
 */
export async function attestedOwner(event) {
  const tags = event.tags.filter((t) => t[0] === "auth");
  if (tags.length !== 1) return undefined;
  const [tag] = tags;
  if (!(tag[2] ?? "").split("&").filter(Boolean).every((c) => c === `kind=${event.kind}`)) return undefined;
  const { verifyAuthTag } = await import("./nipoa.mjs");
  return verifyAuthTag(tag, event.pubkey) ? tag[1] : undefined;
}
/** Whether `author`, or the `owner` it acts for, is an owner or an admin of the channel whose roster this is. */
export const leads = (roster, author, owner) => roster.some((m) => (m.role === "owner" || m.role === "admin") && (m.pubkey === author || m.pubkey === owner));
/**
 * The repositories bound to `channel` by its owners and admins or their agents. A repository's channel is its first `buzz-channel` tag, which anyone may set, so only the announcements of those the channel
 * trusts count. `strong` reads from the relay's writer, never a replica that may lag a write it just took.
 */
export async function repositoriesOf(query, channel, strong = false) {
  const events = await query([{ kinds: [30617], "#buzz-channel": [channel], limit: 100, ...(strong ? { consistency: "strong" } : {}) }]);
  const bound = events.filter((e) => tagOf(e, "buzz-channel") === channel);
  if (!bound.length) return [];
  const roster = await rosterOf(query, channel);
  const trusted = await Promise.all(bound.map(async (e) => leads(roster, e.pubkey, await attestedOwner(e))));
  return bound.filter((_, i) => trusted[i]);
}

/** The channels this machine is in that hold a repository (kind 30617 bound to the channel). `query` takes relay filters and gives events. */
export async function brandChannels(query, pubkey) {
  const rosters = await query([{ kinds: [39002], "#p": [pubkey], limit: 500 }]);
  const ids = [...new Set(rosters.map((e) => tagOf(e, "d")).filter(Boolean))];
  if (!ids.length) return [];
  const repos = await query([{ kinds: [30617], "#buzz-channel": ids, limit: 500 }]);
  return [...new Set(repos.map((e) => tagOf(e, "buzz-channel")).filter((c) => c && ids.includes(c)))];
}

export const relayHttp = (relayUrl) => relayUrl.replace(/^ws/, "http").replace(/\/+$/, "");
export const repoUrl = (relayUrl, owner, repo) => `${relayHttp(relayUrl)}/git/${owner}/${repo}.git`;
/** A repository name: lowercase letters, digits and dashes (the relay takes more; a brand needs no more). */
export const REPO_NAME = /^[a-z0-9][a-z0-9-]{2,47}$/;
/** A repository's name as Buzz takes it (it is a part of a URL and of a path): 1 to 64 letters, digits, `.`, `_` and `-`, not starting with `.` and with no `..`. */
export const REPO_TAG = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
/** A pass must never reach a log or the agent's claude: scrub anything that could carry one. */
export const scrub = (s) => String(s).replace(/Nostr\s+[A-Za-z0-9+/=]{20,}/g, "Nostr <pass>").replace(/extraHeader='[^']*'/g, "extraHeader=<pass>").slice(0, 300);
export const machineShort = (pubkey) => pubkey.slice(0, 8);

/** The git settings for one command, as environment variables (GIT_CONFIG_COUNT and its pairs). */
export function gitConfigEnv(entries) {
  const env = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

/** The setting that carries a fresh relay pass for `url`: kind 27235, the URL, GET, and the owner's NIP-OA tag when there is one. `id` is { signer, authTag }. */
export async function gitPass(id, url) {
  const tags = [["u", url], ["method", "GET"]];
  if (id.authTag?.length) tags.push([...id.authTag]);
  const event = await id.signer.sign({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: "", tags });
  return [[`http.${url}.extraHeader`, `Authorization: Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`]];
}

/** Runs git with a clean environment: no inherited git settings or tracing (a trace would print the pass). Resolves { code, out, err, buf }. */
export function runGit(cwd, args, extra = {}, timeoutMs = 90_000, spawnImpl = spawn) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^GIT_/.test(k)) env[k] = v;
  Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C" }, extra);
  return new Promise((resolve) => {
    const p = spawnImpl("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let size = 0;
    p.stdout.on("data", (d) => {
      if ((size += d.length) < 8 << 20) out.push(d);
    });
    p.stderr.on("data", (d) => {
      if (err.length < 64) err.push(d);
    });
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", () => {
      clearTimeout(timer);
      resolve({ code: 127, out: "", err: "git not found", buf: Buffer.alloc(0) });
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(out);
      resolve({ code: code ?? 1, out: buf.toString("utf8"), err: Buffer.concat(err).toString("utf8"), buf });
    });
  });
}

export const GITIGNORE = [
  "# Kept out of the brand repository: video and sound live in the order service's storage, keys never leave a machine.",
  "*.mp4", "*.mov", "*.m4v", "*.webm", "*.mkv", "*.avi", "*.mp3", "*.wav", "*.m4a", "*.aac", "*.flac",
  "*.zip", "*.tar", "*.tgz", ".env", "*.env", "*.key", "*.pem", "",
].join("\n");

export const readme = (org) => [
  `# ${org || "Brand"}: brand`,
  "",
  `The brand of ${org || "this organization"}, shared by its machines. Each machine saves its changes here by itself.`,
  "",
  "- `profile.md`, `config.json`, `style-brief.md`, `voice.md`: the brand profile and its settings.",
  "- `setup/`: each machine's setup answers, one file per machine.",
  "- `notes/`: the owner's notes and rules, one file each.",
  "- `media/<machine>/`: one record per file in that machine's media folder. The videos and pictures themselves stay in the order service's storage.",
  "- A file named `<name>.from-<machine>-<time>.<ext>` is a machine's version of a file another machine changed at the same moment: both are kept, nothing is lost.",
  "",
].join("\n");

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-");
/** The copy name for this machine's side of a clash: profile.md -> profile.from-ab12cd34-20261203-030102.md */
export const clashCopy = (path, machine, at = stamp()) => {
  const ext = extname(path);
  const base = ext ? path.slice(0, -ext.length) : path;
  return `${base}.from-${machine}-${at}${ext}`;
};

/** Copies a brand folder's files into a new working tree (no .git, nothing too big, no video or sound). */
function copyInto(from, to, max) {
  mkdirSync(to, { recursive: true });
  const skip = /\.(mp4|mov|m4v|webm|mkv|avi|mp3|wav|m4a|aac|flac|zip|tar|tgz|env|key|pem)$/i;
  const walk = (rel) => {
    for (const e of readdirSync(join(from, rel), { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const r = rel ? join(rel, e.name) : e.name;
      if (e.isDirectory()) {
        mkdirSync(join(to, r), { recursive: true });
        walk(r);
      } else if (e.isFile() && !skip.test(e.name) && statSync(join(from, r)).size <= max && !existsSync(join(to, r))) copyFileSync(join(from, r), join(to, r));
    }
  };
  walk("");
}

/**
 * One brand repository's working tree and its saving. Options: `dir` (the working tree), `stateFile`, `machine` ({ short, name, email }: `short` names this machine's files in the repository, name and email sign its
 * commits), `remoteUrl(state)`, `pass(url)` (git settings with a fresh relay pass for `url`, async; none for a test's file:// remote), `log(event, fields)`, `before(dir)` (writes this machine's own files into the tree
 * before each save) and `maxFileBytes` (bigger files stay out of the repository: 2 MiB).
 */
export class BrandRepo {
  running = false;
  /** When a change here was first not yet on the relay (0: everything is saved). */
  unsavedSince = 0;
  lastError = "";
  constructor(o) {
    this.o = o;
  }

  state() {
    return readState(this.o.stateFile);
  }
  setState(st) {
    writeState(st, this.o.stateFile);
  }
  /** How long a change has waited to reach the relay, in ms (0: all saved). */
  unsavedFor(now = Date.now()) {
    return this.unsavedSince ? now - this.unsavedSince : 0;
  }

  async git(args, { url, cwd, timeoutMs } = {}) {
    const m = this.o.machine;
    const entries = [
      ["init.defaultBranch", "main"], ["commit.gpgsign", "false"], ["core.quotepath", "false"], ["core.symlinks", "false"],
      ["user.name", m.name], ["user.email", m.email], ["pull.rebase", "false"], ["merge.renames", "false"],
    ];
    if (url && this.o.pass) entries.push(...(await this.o.pass(url)));
    return runGit(cwd ?? this.o.dir, args, gitConfigEnv(entries), timeoutMs, this.o.spawnImpl);
  }

  /**
   * One round: set up the working tree if a repository was just chosen, save what changed, and bring the relay and this machine level. `integrate`: the agent is not working, so the other machines' changes
   * may be merged into the working tree now. Resolves "none", "waiting", "saved", "pending", "failed" or "running".
   */
  async tick(integrate) {
    if (this.running) return "running";
    this.running = true;
    try {
      let st = this.state();
      if (st.status === "waiting") return "waiting";
      if (st.status === "connecting") {
        if (!integrate) return "pending";
        await this.connect(st);
        st = this.state();
      }
      if (st.status !== "connected") return "none";
      if (!existsSync(join(this.o.dir, ".git"))) {
        // The working tree went missing: set it up again from the relay (what is there is kept as a copy).
        this.setState({ ...st, status: "connecting", mode: "join" });
        this.o.log("brand_tree_missing");
        return "pending";
      }
      const url = this.o.remoteUrl(st);
      await this.recover();
      await this.save();
      const f = await this.git(["fetch", "-q", "origin"], { url });
      if (f.code) throw new Error(`fetch: ${f.err}`);
      let { ahead, behind } = await this.counts();
      if (behind > 0) {
        if (!integrate) return this.after(ahead, "pending");
        await this.merge();
        ({ ahead, behind } = await this.counts());
      }
      if (ahead > 0) {
        const p = await this.git(["push", "-q", "origin", "HEAD:refs/heads/main"], { url });
        if (p.code) {
          // Another machine pushed first: its change is merged in on the next round.
          if (/rejected|non-fast-forward|fetch first|stale info/i.test(p.err)) return this.after(ahead, "pending");
          throw new Error(`push: ${p.err}`);
        }
        await this.git(["fetch", "-q", "origin"], { url }).catch(() => undefined);
      }
      return this.after(0, "saved");
    } catch (e) {
      this.lastError = scrub(e.message);
      this.o.log("brand_sync_failed", { error: this.lastError.slice(0, 160) });
      // The clock runs only while something here is not on the relay (counted from what this machine last fetched): a relay that is down while nothing changed holds no machine awake and tells no one.
      try {
        await this.after((await this.counts()).ahead, "failed");
      } catch {
        if (!this.unsavedSince) this.unsavedSince = Date.now();
      }
      return "failed";
    } finally {
      this.running = false;
    }
  }

  async after(ahead, result) {
    const dirty = (await this.git(["status", "--porcelain"])).out.trim() !== "";
    if (ahead > 0 || dirty) {
      if (!this.unsavedSince) this.unsavedSince = Date.now();
    } else this.unsavedSince = 0;
    if (result === "saved" && !this.unsavedSince) this.lastError = "";
    return result;
  }

  async counts() {
    const has = (await this.git(["rev-parse", "-q", "--verify", "refs/remotes/origin/main"])).code === 0;
    const head = (await this.git(["rev-parse", "-q", "--verify", "HEAD"])).code === 0;
    if (!head) return { ahead: 0, behind: has ? 1 : 0 };
    if (!has) return { ahead: Number((await this.git(["rev-list", "--count", "HEAD"])).out.trim() || 0), behind: 0 };
    const [ahead, behind] = (await this.git(["rev-list", "--left-right", "--count", "HEAD...origin/main"])).out.trim().split(/\s+/).map(Number);
    return { ahead: ahead || 0, behind: behind || 0 };
  }

  /** Clears what a crash or a restart can leave: a stale lock, a half-done merge or rebase. */
  async recover() {
    const g = join(this.o.dir, ".git");
    if (!existsSync(g)) return;
    const old = Date.now() - 60_000;
    const locks = (dir, depth) => {
      let found = [];
      let entries = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        /* gone */
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isFile() && e.name.endsWith(".lock")) found.push(p);
        else if (e.isDirectory() && depth > 0 && e.name !== "objects") found = found.concat(locks(p, depth - 1));
      }
      return found;
    };
    for (const lock of locks(g, 4)) {
      try {
        if (statSync(lock).mtimeMs < old) {
          rmSync(lock, { force: true });
          this.o.log("brand_lock_cleared");
        }
      } catch {
        /* gone */
      }
    }
    if (existsSync(join(g, "MERGE_HEAD"))) {
      const a = await this.git(["merge", "--abort"]);
      if (a.code) await this.git(["reset", "-q", "--merge"]);
      this.o.log("brand_merge_cleared");
    }
    if (existsSync(join(g, "rebase-merge")) || existsSync(join(g, "rebase-apply"))) {
      await this.git(["rebase", "--abort"]);
      this.o.log("brand_rebase_cleared");
    }
  }

  /** Commits what changed here (this machine's files first), leaving out files too big for the repository. */
  async save() {
    try {
      this.o.before?.(this.o.dir);
    } catch (e) {
      this.o.log("brand_before_failed", { error: e.name });
    }
    const max = this.o.maxFileBytes ?? 2 << 20;
    const st = await this.git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const big = [];
    for (const entry of st.out.split("\0")) {
      if (!entry.startsWith("?? ")) continue;
      const path = entry.slice(3);
      try {
        if (statSync(join(this.o.dir, path)).size > max) big.push(path);
      } catch {
        /* gone */
      }
    }
    if (big.length) {
      appendFileSync(join(this.o.dir, ".git", "info", "exclude"), `${big.map((p) => `/${p.replace(/([*?[\\])/g, "\\$1")}`).join("\n")}\n`);
      this.o.log("brand_big_files_left_out", { count: big.length });
    }
    await this.git(["add", "-A"]);
    const staged = await this.git(["diff", "--cached", "--quiet"]);
    if (staged.code === 1) {
      const c = await this.git(["commit", "-q", "-m", `${this.o.machine.name}: brand saved`]);
      if (c.code) throw new Error(`commit: ${c.err}`);
      if (!this.unsavedSince) this.unsavedSince = Date.now();
    }
  }

  /** Merges the other machines' changes; a clash keeps both sides (theirs in place, ours as a copy). */
  async merge() {
    const head = (await this.git(["rev-parse", "-q", "--verify", "HEAD"])).code === 0;
    if (!head) {
      // Nothing saved here yet: take the relay's history as it is.
      const r = await this.git(["reset", "-q", "--hard", "origin/main"]);
      if (r.code) throw new Error(`reset: ${r.err}`);
      return;
    }
    const m = await this.git(["merge", "-q", "--no-edit", "origin/main"]);
    if (m.code === 0) return;
    const u = await this.git(["diff", "--name-only", "-z", "--diff-filter=U"]);
    const paths = u.out.split("\0").filter(Boolean);
    if (!paths.length) {
      await this.git(["merge", "--abort"]);
      throw new Error(`merge: ${m.err || m.out}`);
    }
    const at = stamp();
    for (const path of paths) {
      const stages = new Set((await this.git(["ls-files", "-u", "-z", "--", path])).out.split("\0").filter(Boolean).map((line) => line.split(/\s+/)[2]));
      if (stages.has("2")) {
        const ours = await this.git(["show", `:2:${path}`]);
        const copy = join(this.o.dir, clashCopy(path, this.o.machine.short, at));
        mkdirSync(dirname(copy), { recursive: true });
        writeFileSync(copy, ours.buf);
      }
      if (stages.has("3")) await this.git(["checkout", "--theirs", "--", path]);
      else {
        await this.git(["rm", "-q", "--cached", "--", path]);
        rmSync(join(this.o.dir, path), { force: true });
      }
    }
    await this.git(["add", "-A"]);
    const c = await this.git(["commit", "-q", "--no-edit"]);
    if (c.code) {
      await this.git(["merge", "--abort"]);
      throw new Error(`merge commit: ${c.err}`);
    }
    this.o.log("brand_clash_kept_both", { files: paths.length });
  }

  /**
   * Sets up the working tree for the chosen repository: clones it next to the brand folder, adds what this machine has (a new brand) or keeps the shared one (joining), then swaps the folders. This
   * machine's folder from before stays beside it (`brand.before-repo-<time>`), never pushed.
   */
  async connect(st) {
    const url = this.o.remoteUrl(st);
    const dir = this.o.dir;
    const incoming = `${dir}.incoming`;
    const max = this.o.maxFileBytes ?? 2 << 20;
    rmSync(incoming, { recursive: true, force: true });
    mkdirSync(dirname(dir), { recursive: true });
    const c = await this.git(["clone", "-q", url, incoming], { url, cwd: dirname(dir), timeoutMs: 180_000 });
    if (c.code) {
      rmSync(incoming, { recursive: true, force: true });
      throw new Error(`clone: ${c.err}`);
    }
    const empty = (await this.git(["rev-parse", "-q", "--verify", "HEAD"], { cwd: incoming })).code !== 0;
    if (empty) await this.git(["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: incoming });
    if (st.mode === "create" || empty) {
      if (existsSync(dir)) copyInto(dir, incoming, max);
      if (!existsSync(join(incoming, "README.md"))) writeFileSync(join(incoming, "README.md"), readme(st.org ?? ""));
    } else if (existsSync(join(dir, "media", this.o.machine.short))) {
      // Joining: this machine's own media records are its alone, so they go in with it.
      copyInto(join(dir, "media", this.o.machine.short), join(incoming, "media", this.o.machine.short), max);
    }
    if (!existsSync(join(incoming, ".gitignore"))) writeFileSync(join(incoming, ".gitignore"), GITIGNORE);
    if (existsSync(dir)) {
      if (readdirSync(dir).length) renameSync(dir, `${dir}.before-repo-${stamp()}`);
      else rmSync(dir, { recursive: true, force: true });
    }
    renameSync(incoming, dir);
    const { pendingChannel: _made, waiting: _asked, ...kept } = st;
    this.setState({ ...kept, status: "connected", connectedAt: Date.now() });
    this.o.log("brand_connected", { mode: st.mode ?? "join", empty });
    // The first save and push happen in the round that called this.
  }
}

/** This machine's setup answers into the repository (`setup/<short>.md`), refreshed before each save. `answers` is the file the owner's onboarding answers are in. */
export const setupWriter = (answers, machine) => (dir) => {
  if (!existsSync(answers)) return;
  const text = `Machine: ${machine.name} (${machine.short})\n\n${readFileSync(answers, "utf8")}`;
  const path = join(dir, "setup", `${machine.short}.md`);
  try {
    if (readFileSync(path, "utf8") === text) return;
  } catch {
    /* new */
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/**
 * One record per media file (`media/<machine>/<raw|edited>/<file>.json`): the file itself stays in the order service's storage. Each machine writes only its own folder, so two machines never change the same
 * record. `posted` adds to the record's list of posts; anything else replaces that field. Returns the record's path, or null for a name or an area that is not one.
 */
export function mediaRecord(dir, machine, area, file, patch) {
  const safe = file.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
  if (!safe || !/^(raw|edited)$/.test(area)) return null;
  const path = join(dir, "media", machine, area, `${safe}.json`);
  let rec = {};
  try {
    rec = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    /* new */
  }
  const before = JSON.stringify(rec);
  const { posted, ...rest } = patch;
  rec = { file, area, machine, firstSeen: rec.firstSeen ?? new Date().toISOString(), ...rec, ...rest };
  if (posted) rec.posted = [...(Array.isArray(rec.posted) ? rec.posted : []), posted];
  if (JSON.stringify(rec) === before) return path;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(rec, null, 2)}\n`);
  return path;
}

/** Takes the brand lock at `path` (one create or join at a time across conversations); false when it is held. */
export function takeLock(path) {
  try {
    mkdirSync(path);
    return true;
  } catch {
    try {
      if (statSync(path).mtimeMs < Date.now() - 10 * 60_000) {
        rmSync(path, { recursive: true, force: true });
        mkdirSync(path);
        return true;
      }
    } catch {
      /* raced */
    }
    return false;
  }
}
export const dropLock = (path) => rmSync(path, { recursive: true, force: true });

const randomSuffix = () => Array.from({ length: 4 }, () => "abcdefghjkmnpqrstuvwxyz23456789"[Math.floor(Math.random() * 31)]).join("");
/** A repository name from an organization's name: lowercase letters and digits, then a short random part, because a repository name is unique on the whole relay, across every owner. */
export const nameFor = (org) => {
  const base = org.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "").slice(0, 20) || "brand";
  return `${base.length < 3 ? `${base}brand` : base}-${randomSuffix()}`;
};
/** Loads until `done` holds, a few times, and returns the last load: the relay updates a channel's state just after answering. */
async function until(load, done, sleep = pause) {
  let value = await load();
  for (let tries = 1; !done(value) && tries < 5; tries++) {
    await sleep(400);
    value = await load();
  }
  return value;
}
const ago = (ms) => {
  const m = Math.round(ms / 60_000);
  return m < 1 ? "just now" : m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

// ---- the commands ----

/** This machine's own identity, read from the volume: the signer, the relay, the owner, the owner's tag and the agent's name. */
export async function identity() {
  const { settings } = await import("./signin.mjs");
  const s = await settings();
  return { ...s, name: readJson(L.config).name || "agent" };
}

/** Buzz's own tool `name`, as the agent (buzz-mcp over stdio, as the sign-in opens a DM): the text it answers, or an Error with that text when it says it failed. The tool is Block's and takes the key itself: where a key process holds it, the tool runs on that side. */
export async function buzzCall(id, name, args, { env = process.env, mcp } = {}) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const [command, ...cargs] = mcp ?? [process.execPath, join(GP_ROOT, "adapters/buzz/src/launch.mjs"), "buzz-mcp"];
  const folder = keyFolder();
  const transport = new StdioClientTransport({
    command,
    args: cargs,
    stderr: "ignore",
    env: {
      PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: env.HOME ?? "/tmp",
      ...(env.BUZZ_MCP_CACHE ? { BUZZ_MCP_CACHE: env.BUZZ_MCP_CACHE } : {}),
      ...(folder ? { BUZZ_KEY_SOCKET: folder } : {
        BUZZ_PRIVATE_KEY: await keyForBuzzTools(),
      }),
      BUZZ_RELAY_URL: id.relay,
      BUZZ_MCP_ROOT: tmpdir(),
      ...(id.authTag ? { BUZZ_AUTH_TAG: JSON.stringify(id.authTag) } : {}),
    },
  });
  const client = new Client({ name: "gp-brand", version: "1" });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    const text = (r.content ?? []).map((c) => c.text ?? "").join("\n");
    if (r.isError) throw new Error(text);
    return text;
  } finally {
    await client.close().catch(() => {});
  }
}

/** One query of the relay, as the agent, with the adapter's own client. */
export async function relayQuery(id, filters) {
  const { RelayClient } = await import(adapter("src/client.mjs"));
  const client = await new RelayClient({ url: id.relay, signer: id.signer, authTag: id.authTag, timeoutMs: 30_000 }).open();
  try {
    return await client.query(filters);
  } finally {
    client.close();
  }
}

/** One event published to the relay, as the agent, with the adapter's own client (it signs the template). */
export async function relayPublish(id, template) {
  const { RelayClient } = await import(adapter("src/client.mjs"));
  const client = await new RelayClient({ url: id.relay, signer: id.signer, authTag: id.authTag, timeoutMs: 30_000 }).open();
  try {
    return await client.publish(template);
  } finally {
    client.close();
  }
}

/** The BrandRepo of this machine, for the relay's own git URL. */
export function repoFor(id, { log = () => {}, dir = L.brand, stateFile = L.brandState, answers, spawnImpl } = {}) {
  const machine = { short: machineShort(id.agent), name: id.name, email: `${id.agent}@${new URL(relayHttp(id.relay)).host}` };
  return new BrandRepo({
    dir,
    stateFile,
    machine,
    remoteUrl: (st) => repoUrl(id.relay, st.repoOwner ?? "", st.repo ?? ""),
    pass: (url) => gitPass(id, url),
    log,
    before: setupWriter(answers ?? join(L.home, "owner-answers.md"), machine),
    spawnImpl,
  });
}

const flagsOf = (argv, names) => {
  const got = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const name = argv[i].slice(2);
      if (!names.includes(name) || argv[i + 1] === undefined || got[name] !== undefined) throw new GpError("usage", USAGE, 2);
      got[name] = argv[++i];
    } else rest.push(argv[i]);
  }
  return { got, rest };
};
const word = (v) => (typeof v === "string" ? v.trim() : "");

/** Refuses unless the owner allowed Buzz's `repo` tool (their signed `/allow repo`): the commands that do what that tool does make and hand out nothing without it. */
async function repoAllowed(id, deps) {
  const allowed = deps.allowed ?? (async () => (await import(adapter("src/owner-guard.mjs"))).allowedTools(L.guard, id.owner));
  if (!(await allowed()).has("repo"))
    throw new GpError("repo-not-allowed", "your owner has not allowed the `repo` tool: ask them to send you `/allow repo` in their direct message with you, and say what it is for (the brand's repository); then run this again");
  return true;
}

/**
 * The commands. `deps`, for a test: identity(), query(filters), buzz(name, args), git(cwd, args, url), allowed() (a Set of the tools the owner allowed), stateFile, lockDir, syncFile, dir, now, spawnImpl, log.
 * Each prints GP_BRAND=<status> first, then what it did as GP_BRAND_* lines; the sentence for the agent is GP_BRAND_NOTE.
 */
export async function brand(argv, out, deps = {}) {
  const [sub, ...rest] = argv;
  const stateFile = deps.stateFile ?? L.brandState;
  const lockDir = deps.lockDir ?? L.brandLock;
  const syncFile = deps.syncFile ?? L.brandSync;
  const dir = deps.dir ?? L.brand;
  const log = deps.log ?? ((line) => process.stderr.write(`${new Date().toISOString()} gp-brand: ${line}\n`));
  const state = () => readState(stateFile);
  const save = (st) => writeState(st, stateFile);
  const note = (text) => out.kv("BRAND_NOTE", text);
  let ident;
  const me = async () => (ident ??= await (deps.identity ?? identity)());
  const query = async (filters) => (deps.query ? deps.query(filters) : relayQuery(await me(), filters));
  const buzz = async (name, args) => (deps.buzz ? deps.buzz(name, args) : buzzCall(await me(), name, args));
  const publish = async (template) => (deps.publish ? deps.publish(template) : relayPublish(await me(), template));
  const sleep = deps.sleep ?? pause;
  const gitAt = async (cwd, args, url) => {
    const id = await me();
    // A repository other members write to may hold a link to a file of this machine: core.symlinks=false checks a link out as a plain file that holds its target's name, never as a link.
    const extra = gitConfigEnv([["commit.gpgsign", "false"], ["core.symlinks", "false"], ...(await (deps.pass ?? ((u) => gitPass(id, u)))(url))]);
    return deps.git ? deps.git(cwd, args, extra) : runGit(cwd, args, extra, 120_000, deps.spawnImpl);
  };
  const taken = (name) => query([{ kinds: [30617], "#d": [name], limit: 5 }]);
  // The repository of a channel, as Buzz's `repo` tool finds it: the one its owners or admins (or their agents) bound to it, by name `owner/name` when it has several.
  const repoIn = async (channel, name) => {
    const found = await repositoriesOf(query, channel);
    const listed = found.map((e) => `${e.pubkey}/${tagOf(e, "d")}`);
    if (!found.length) throw new GpError("no-repo", "this channel has no repository from its owners or admins");
    const chosen = found.filter((e) => !name || `${e.pubkey}/${tagOf(e, "d")}` === name);
    if (chosen.length !== 1) throw new GpError("choose-repo", `choose one with --repo: ${listed.join(", ")}`);
    const repo = tagOf(chosen[0], "d") ?? "";
    if (!REPO_TAG.test(repo) || repo.includes("..")) throw new GpError("repo-unreadable", "that channel's repository has a name that can not be used");
    return { url: repoUrl((await me()).relay, chosen[0].pubkey, repo), owner: chosen[0].pubkey, repo };
  };
  // What Buzz's `repo` tool does for `create`: once the agent leads the channel and the channel has no repository, announces one, protected, and confirms the relay binds it there.
  const announce = async (id, channel, repo) => {
    const lead = (r) => leads(r, id.agent, id.owner);
    const roster = await until(() => rosterOf(query, channel), lead, sleep);
    if (!lead(roster)) throw new GpError("not-admin", "only a channel's owner or an admin, or their agent, can start its repository");
    if ((await repositoriesOf(query, channel, true)).length) throw new GpError("channel-has-repo", "this channel already has a repository");
    await publish({
      kind: 30617,
      created_at: Math.floor(Date.now() / 1000),
      content: "",
      tags: [["d", repo], ["name", repo], ["buzz-channel", channel], ["buzz-protect", "refs/heads/**", "no-force-push", "no-delete"], ...(id.authTag ? [[...id.authTag]] : [])],
    });
    const [current] = await query([{ kinds: [30617], authors: [id.agent], "#d": [repo], limit: 1, consistency: "strong" }]);
    if (!current || tagOf(current, "buzz-channel") !== channel) throw new GpError("repo-failed", `${repo} was announced, but the relay binds it elsewhere`);
  };
  const tmp = (prefix) => mkdtempSync(join(tmpdir(), prefix));
  const reasonOf = (e) => (e instanceof GpError ? e.message : scrub(e?.message ?? e));
  out.header();

  if (sub === "status" && rest.length === 0) {
    const st = state();
    const sync = readJson(syncFile, null);
    out.kv("BRAND", st.status);
    if (st.repo) out.kv("BRAND_REPO", st.repo);
    if (st.channel) out.kv("BRAND_CHANNEL", st.channel);
    if (st.org) out.kv("BRAND_ORG", st.org);
    if (st.status === "none") note("No brand repository yet. The brand is kept on this machine, in the brand folder, until there is one.");
    else if (st.status === "waiting") note(`Waiting to be added to the brand channel of another machine (${st.waiting?.other ?? "?"}), since ${ago(Date.now() - (st.waiting?.since ?? Date.now()))}. The machine looks every 2 minutes and a note tells you when it is in a new channel.`);
    else if (st.status === "connecting") note(`Repository ${st.repo} (channel ${st.channel}) is chosen; the machine moves the brand into it as soon as you are not working.`);
    else {
      const saved = !sync ? "not saved yet" : sync.unsavedSince ? `changes waiting to save for ${ago(Date.now() - sync.unsavedSince).replace(" ago", "")}` : `everything saved (last check ${ago(Date.now() - sync.at)})`;
      out.kv("BRAND_SAVED", !sync ? "not-yet" : sync.unsavedSince ? "waiting" : "saved");
      note(`Brand repository ${st.repo} in the private channel ${st.channel}${st.org ? `, for ${st.org}` : ""}: ${saved}. Other machines of the same brand are added to that channel with member_add (role admin).`);
    }
    return 0;
  }

  if (sub === "name") {
    const { got, rest: extra } = flagsOf(rest, ["organization", "name"]);
    if (extra.length || (got.organization === undefined) === (got.name === undefined)) throw new GpError("usage", USAGE, 2);
    const chosen = word(got.name).toLowerCase();
    if (got.name !== undefined) {
      if (!REPO_NAME.test(chosen)) throw new GpError("bad-name", `${chosen} can't be used: 3 to 48 lowercase letters, digits and dashes, starting with a letter or digit.`);
      const free = (await taken(chosen)).length === 0;
      out.kv("BRAND_NAME", chosen);
      out.kv("BRAND_NAME_FREE", free ? "yes" : "no");
      note(free ? `${chosen} is free.` : `${chosen} is taken on the relay. Suggest another (gp brand name --organization <name>).`);
      return 0;
    }
    const org = word(got.organization);
    if (!org) throw new GpError("usage", USAGE, 2);
    for (let i = 0; i < 5; i++) {
      const n = (deps.nameFor ?? nameFor)(org);
      if (!(await taken(n)).length) {
        out.kv("BRAND_NAME", n);
        out.kv("BRAND_NAME_FREE", "yes");
        note(`${n} is free. Show it to your owner and wait for their yes before gp brand create.`);
        return 0;
      }
    }
    throw new GpError("no-free-name", "no free name found; try again");
  }

  if (sub === "create") {
    const { got, rest: extra } = flagsOf(rest, ["name", "organization"]);
    const repo = word(got.name).toLowerCase();
    const org = word(got.organization);
    if (extra.length || !repo || !org) throw new GpError("usage", USAGE, 2);
    if (!REPO_NAME.test(repo)) throw new GpError("bad-name", `${repo} can't be used as a repository name; check one with gp brand name --name <repo>`);
    const id = await me();
    await repoAllowed(id, deps);
    if (!takeLock(lockDir)) throw new GpError("brand-busy", "another brand step is running on this machine; try again in a minute");
    try {
      const st = state();
      if (st.status === "connected" || st.status === "connecting") throw new GpError("brand-exists", `this machine already has a brand repository (${st.repo}); gp brand status shows it`);
      const holders = await taken(repo);
      const mine = holders.find((e) => e.pubkey === id.agent);
      if (holders.some((e) => e.pubkey !== id.agent)) throw new GpError("name-taken", `${repo} is taken on the relay; suggest another with gp brand name`);
      // A retry reuses the channel a first try made, so there is never a second brand channel.
      let channel = st.pendingChannel;
      if (mine) {
        const bound = tagOf(mine, "buzz-channel");
        if (!bound || bound !== channel) throw new GpError("name-taken", `this machine already made a repository named ${repo} elsewhere; choose another name with gp brand name`);
      }
      if (!channel) {
        const made = await buzz("channel_create", { name: `${org} brand`, visibility: "private", about: `The brand of ${org}, shared by its machines.` });
        channel = /created ([0-9a-f-]{36})/i.exec(made)?.[1];
        if (!channel) throw new GpError("channel-failed", "the brand channel could not be made");
        save({ ...st, pendingChannel: channel, org });
      }
      try {
        await buzz("member_add", { channel, pubkeys: [id.owner], role: "admin" });
      } catch (e) {
        const members = await buzz("member_list", { channel }).catch(() => "");
        if (!members.includes(id.owner)) throw new GpError("owner-not-added", `your owner could not be added to the brand channel: ${reasonOf(e)}`);
      }
      const url = repoUrl(id.relay, id.agent, repo);
      if (!mine) {
        try {
          await announce(id, channel, repo);
        } catch (e) {
          throw e instanceof GpError ? e : new GpError("repo-failed", `the repository could not be made: ${reasonOf(e)}`);
        }
      }
      // Proof it answers before the machine is told to use it.
      const work = tmp("gp-brand-");
      try {
        let ok = false;
        for (let i = 0; i < 4 && !ok; i++) {
          if (i) await sleep(2000 * i);
          ok = (await gitAt(work, ["ls-remote", url], url)).code === 0;
        }
        if (!ok) throw new GpError("repo-silent", "the repository was made but doesn't answer yet; run gp brand create again in a minute with the same name");
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
      const { pendingChannel: _p, waiting: _w, ...kept } = state();
      save({ ...kept, status: "connecting", mode: "create", channel, repoOwner: id.agent, repo, org });
      out.kv("BRAND", "connecting");
      out.kv("BRAND_REPO", repo);
      out.kv("BRAND_CHANNEL", channel);
      note(`Made: the private channel ${channel} (${org} brand) with your owner as admin, and the repository ${repo} in it. The machine moves the brand into it when you are not working, and saves it by itself from then on.`);
      return 0;
    } finally {
      dropLock(lockDir);
    }
  }

  if (sub === "wait") {
    const { got, rest: extra } = flagsOf(rest, ["other"]);
    const other = word(got.other);
    if (extra.length || !other) throw new GpError("usage", USAGE, 2);
    const st = state();
    if (st.status === "connected" || st.status === "connecting") throw new GpError("brand-exists", `this machine already has a brand repository (${st.repo})`);
    const id = await me();
    const seen = await brandChannels(query, id.agent);
    save({ ...st, status: "waiting", waiting: { other, since: Date.now(), seen } });
    out.kv("BRAND", "waiting");
    note(
      `Waiting for ${other}. ${seen.length ? `This machine is already in ${seen.length} channel(s) with a repository (${seen.join(", ")}); look at them with gp brand look <channel> if one may be it.` : "This machine is in no channel with a brand repository yet."}`,
    );
    return 0;
  }

  if (sub === "look") {
    const { got, rest: extra } = flagsOf(rest, ["repo"]);
    if (extra.length > 1) throw new GpError("usage", USAGE, 2);
    const channel = word(extra[0]);
    const id = await me();
    if (!channel) {
      if (got.repo !== undefined) throw new GpError("usage", USAGE, 2);
      const found = (await brandChannels(query, id.agent)).filter((c) => c !== state().channel);
      out.kv("BRAND_CHANNELS", found.join(","));
      note(found.length ? `Channels with a repository that this machine is in: ${found.join(", ")}` : "This machine is in no other channel with a repository.");
      return 0;
    }
    await repoAllowed(id, deps);
    const { url, repo } = await repoIn(channel, word(got.repo) || undefined);
    const work = tmp("gp-look-");
    try {
      const c = await gitAt(work, ["clone", "-q", "--depth", "1", url, join(work, "r")], url);
      if (c.code) throw new GpError("repo-unreadable", `the repository could not be read: ${scrub(c.err)}`);
      const r = join(work, "r");
      // Only a plain file of the clone is read: a link in a repository that others write to must never lead to a file of this machine (the key, say), whatever git made of it.
      const plain = (p) => {
        try {
          return lstatSync(join(r, p)).isFile();
        } catch {
          return false;
        }
      };
      const read = (p, n) => {
        try {
          return plain(p) ? readFileSync(join(r, p), "utf8").slice(0, n).trim() : "";
        } catch {
          return "";
        }
      };
      const parts = [`Repository ${repo} in channel ${channel}.`];
      if (!readdirSync(r).some((f) => f !== ".git")) parts.push("It is empty: no brand saved in it yet.");
      else {
        const title = read("README.md", 300).split("\n")[0]?.replace(/^#\s*/, "");
        if (title) parts.push(`Title: ${title}`);
        const setup = lstatSync(join(r, "setup"), { throwIfNoEntry: false })?.isDirectory() ? readdirSync(join(r, "setup")).filter((f) => f.endsWith(".md")).slice(0, 4) : [];
        for (const f of setup) parts.push(`Setup answers (${f}):\n${read(join("setup", f), 1200)}`);
        const profile = read("profile.md", 800);
        if (profile) parts.push(`Brand profile (start):\n${profile}`);
      }
      out.kv("BRAND_REPO", repo);
      out.raw(`${parts.join("\n\n")}\n`);
      return 0;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  if (sub === "join") {
    const { got, rest: extra } = flagsOf(rest, ["repo"]);
    const channel = word(extra[0]);
    if (extra.length !== 1 || !channel) throw new GpError("usage", USAGE, 2);
    const id = await me();
    await repoAllowed(id, deps);
    if (!takeLock(lockDir)) throw new GpError("brand-busy", "another brand step is running on this machine; try again in a minute");
    try {
      const st = state();
      if (st.status === "connected" || st.status === "connecting") throw new GpError("brand-exists", `this machine already has a brand repository (${st.repo})`);
      const { url, owner, repo } = await repoIn(channel, word(got.repo) || undefined);
      const work = tmp("gp-brand-");
      try {
        if ((await gitAt(work, ["ls-remote", url], url)).code) throw new GpError("repo-silent", "the repository doesn't answer; try again in a minute");
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
      const { pendingChannel: _p, waiting: _w, ...kept } = st;
      save({ ...kept, status: "connecting", mode: "join", channel, repoOwner: owner, repo });
      out.kv("BRAND", "connecting");
      out.kv("BRAND_REPO", repo);
      note(`Joined ${repo}. The machine brings the shared brand in when you are not working; this machine's own brand folder is kept beside it.`);
      return 0;
    } finally {
      dropLock(lockDir);
    }
  }

  if (sub === "media" || sub === "posted") {
    const id = await me();
    const machine = machineShort(id.agent);
    let area;
    let file;
    let patch = {};
    if (sub === "media") {
      [area, file] = rest;
      if (!file) throw new GpError("usage", USAGE, 2);
      for (const kv of rest.slice(2)) {
        const m = /^([A-Za-z][A-Za-z0-9_]{0,40})=(.{0,500})$/s.exec(kv);
        if (!m || m[1] === "posted" || m[1] === "file" || m[1] === "area" || m[1] === "machine" || m[1] === "firstSeen") throw new GpError("usage", USAGE, 2);
        patch[m[1]] = m[2];
      }
    } else {
      const [name, app, link, ...more] = rest;
      if (!name || !app || more.length) throw new GpError("usage", USAGE, 2);
      area = "edited";
      file = name.replace(/^edited\//, "");
      patch = { posted: { app, ...(link ? { link } : {}), at: new Date().toISOString() } };
    }
    const path = mediaRecord(dir, machine, area, file, patch);
    if (!path) throw new GpError("bad-media", "the area is raw or edited, and the file needs a name");
    out.kv("BRAND_RECORD", path);
    return 0;
  }

  if (sub === "sync" && rest.length === 0) {
    const id = await me();
    const repo = deps.repo ?? repoFor(id, { log, dir, stateFile, spawnImpl: deps.spawnImpl });
    const idle = deps.idle ?? (await idleCheck());
    const result = await round(repo, idle(), { syncFile, now: deps.now });
    out.kv("BRAND_ROUND", result);
    return result === "failed" ? 1 : 0;
  }

  if (sub === "watch" && rest.length === 0) {
    const id = await me();
    const repo = deps.repo ?? repoFor(id, { log, dir, stateFile, spawnImpl: deps.spawnImpl });
    await watch({ repo, id, query, syncFile, log, idle: deps.idle ?? (await idleCheck()), tell: deps.tell ?? (await ownerTell(id)), ...(deps.timing ?? {}) });
    return 0;
  }

  throw new GpError("usage", USAGE, 2);
}

/** Whether the agent is not working: no turn, no job, no sign-in that waits (pulse.mjs's reasons, loaded when needed). Unsaved brand changes are not work here, they are what a round is for. */
export async function idleCheck() {
  const { busyReasons } = await import("./pulse.mjs");
  return () => busyReasons().every((r) => r === "brand");
}

/** What the watch says to the owner: a message in their direct message with the agent, which buzz-mcp's own `dm` tool opens. */
async function ownerTell(id) {
  const { openDm, buzzTools } = await import("./signin.mjs");
  const { RelayClient } = await import(adapter("src/client.mjs"));
  const tools = buzzTools({ url: id.relay, signer: id.signer, authTag: id.authTag, owner: id.owner, Client: RelayClient, dm: (who) => openDm({ owner: who, relay: id.relay, authTag: id.authTag }) });
  return async (text) => tools.post(await tools.channel(id.owner), text);
}

/** One round of the repository, and what it did, kept in brand-sync.json for `gp brand status` and for the pulse (unsaved changes hold the machine awake a few minutes). */
export async function round(repo, integrate, { syncFile = L.brandSync, now = Date.now } = {}) {
  const result = await repo.tick(integrate);
  if (result !== "none" && result !== "running") {
    const sync = { result, at: now(), unsavedSince: repo.unsavedSince, ...(repo.lastError ? { error: repo.lastError } : {}) };
    try {
      writeJson(syncFile, sync);
    } catch {
      /* a status file only */
    }
  }
  return result;
}

export const EVERY_MS = 60_000;
export const SOON_MS = 15_000;
export const LOOK_MS = 2 * 60_000;
export const TELL_MS = 60 * 60_000;
export const POLL_MS = 1000;

/**
 * The watch: a round every minute (every 15 seconds while something is unsaved or a repository is being set up), a look every 2 minutes for a channel this machine was added to while it waits, and one
 * word to the owner when changes could not be saved for an hour. A round's merge happens only while no job runs. `id` is this machine's identity, `query` the relay's, `tell(text)` says something to the owner,
 * `idle()` whether the agent is not working, `until()` ends it (a test's), and the timings are in ms.
 */
export async function watch({ repo, id, query, syncFile = L.brandSync, tell, idle, until = () => false, log = () => {}, every = EVERY_MS, soon = SOON_MS, look = LOOK_MS, tellAfter = TELL_MS, poll = POLL_MS, now = Date.now, sleep = pause, firstWaitMs = 90_000 }) {
  const integrate = idle;
  // The first round first, so that a machine that wakes takes the other machines' changes before its first turn; but never for longer than a minute and a half.
  let rounding = true;
  const first = round(repo, integrate(), { syncFile, now })
    .catch(() => {})
    .finally(() => {
      rounding = false;
    });
  await Promise.race([first, pause(firstWaitMs)]);
  let roundAt = now();
  let lookAt = 0;
  let told = false;
  while (!until()) {
    await sleep(poll);
    const at = now();
    const hurry = repo.unsavedSince > 0 || repo.state().status === "connecting";
    if (!rounding && at - roundAt > (hurry ? soon : every)) {
      roundAt = at;
      rounding = true;
      round(repo, integrate(), { syncFile, now })
        .catch(() => {})
        .finally(() => {
          rounding = false;
        });
    }
    if (at - lookAt > look) {
      lookAt = at;
      await lookForBrand({ repo, id, query, log }).catch((e) => log(`the look for a brand channel failed: ${scrub(e?.message ?? e).slice(0, 120)}`));
    }
    const unsaved = repo.unsavedFor(at);
    if (!unsaved) told = false;
    else if (unsaved > tellAfter && !told && tell) {
      told = true;
      await Promise.resolve(tell("I couldn't save your brand changes yet. Nothing is lost, and I'll keep trying.")).catch((e) => log(`the owner was not told: ${scrub(e?.message ?? e).slice(0, 120)}`));
      log("brand_stuck_told");
    }
  }
}

/** While waiting to join another machine's brand: the channels this machine was added to since, which the next note names (`brandNote`). */
export async function lookForBrand({ repo, id, query, log = () => {} }) {
  const st = repo.state();
  const w = st.status === "waiting" ? st.waiting : undefined;
  if (!w) return [];
  const fresh = (await brandChannels(query, id.agent)).filter((c) => !w.seen.includes(c));
  if (!fresh.length) return [];
  repo.setState({ ...st, waiting: { ...w, seen: [...w.seen, ...fresh], found: [...(w.found ?? []), ...fresh] } });
  log(`brand_channel_found ${fresh.length}`);
  return fresh;
}

/** The note for the agent when this machine, waiting to join a brand, was added to a channel with a repository: { key, text, mark } or null (watch.mjs gives it as it gives any note). */
export function brandNote({ file = L.brandState, tell = ownerWords(null).tell } = {}) {
  const st = readState(file);
  const found = st.status === "waiting" ? (st.waiting?.found ?? []) : [];
  if (!found.length) return null;
  const plural = found.length > 1;
  return {
    key: `brand ${found.join(",")}`,
    text:
      `[GHOST Protocol] This machine was just added to ${plural ? "channels" : "channel"} ${found.join(", ")}, which ${plural ? "hold" : "holds"} a repository. Look at ${plural ? "them" : "it"} with \`gp brand look <channel>\`. ` +
      tell("Ask", ", whether it is the brand of the same organization as this machine (a machine for a different organization is a separate brand). Join it with `gp brand join <channel>` only after their yes."),
    mark: () => {
      const cur = readState(file);
      if (cur.status === "waiting" && cur.waiting) writeState({ ...cur, waiting: { ...cur.waiting, found: (cur.waiting.found ?? []).filter((c) => !found.includes(c)) } }, file);
    },
  };
}
