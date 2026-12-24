// packrules.mjs: what a backup never packs (backup.mjs): a name that says it holds a secret, and a file in which git keeps a password or a token.
//
// 1. Names. One rule, for the pack that is made and for the pack that is opened (nameJudge). It only ever got narrower, so a pack an older version made still opens.
//
//    | What                                                        | Stays out when                                                       |
//    |-------------------------------------------------------------|----------------------------------------------------------------------|
//    | .env and .env.*, .netrc, .git-credentials, .npmrc, .pypirc, | always, as a file or as a folder                                     |
//    | .docker, .ssh, .gnupg, .aws, .kube                          |                                                                      |
//    | a private key, a keystore, an encrypted file, a browser's   | always, as a file                                                    |
//    | cookies and logins (KEY_FILE)                               |                                                                      |
//    | *.key, a file                                               | its first bytes are not a zip's, which a Keynote file's are ("look") |
//    | a folder                                                    | its whole name is such a word: secrets, .credentials, old-tokens     |
//    | what is in a folder named token or tokens, however deep     | always, but for source code and the like (the last row), which is    |
//    |                                                             | judged by its own name: src/token/lexer.rs goes in                   |
//    | data, an ending that is not known, no ending                | such a word is anywhere in it: token.txt, github_token, .token       |
//    | a document, a shell script, SQL                             | its last word is one: api-token.md (password-reset.md goes in)       |
//    | source code, a page, a style, a picture, sound, video, font | its whole name is one: secrets.py (client_secret.go goes in, and so  |
//    |                                                             | do token.ts and tokens.css)                                          |
//
//    Such a word: token, secret, credential, password, passwd, and their plurals. tokenizer, tokenize, tokenomics and secretary are other words. In doubt a name stays out.
//
//    Some names are not somebody's words for a file, and are not judged: in a git folder a branch's and a tag's (all below refs/ and logs/), a submodule's (the
//    folders of modules/) and a worktree's (the folders of worktrees/), and the folders of .claude/projects, which Claude Code names after a path. A git folder is
//    known by what is in it (a file HEAD, the folders objects and refs), whatever it is called: .git, a bare repository, a submodule's.
//
// 2. What git keeps (gitHolds): a file git reads its settings from, wherever it is, and in a git folder the files a URL can be left in: FETCH_HEAD, the reflogs
//    (`git pull https://user:token@host/x` is kept there word for word), a merge's message, the old remotes/ and branches/. A password or a token in it is a URL
//    with a password, an http(s) URL with a user name (a token can be the user name; `git` is none), a token or a password in a URL's query, an extraHeader, a key whose name says it, a helper or another
//    command with it written out, or a string of a known kind of token. An ssh address with a user name (ssh://git@host/x) is none, so that repository keeps its
//    remotes. A file of these that can't be judged (too large, or not text) stays out. A git config can also name a file git keeps a secret in (a credential
//    store, a cookie file, a private key) and other git configs it includes: gitNames gives both.
import { dirname, isAbsolute, join, resolve } from "node:path";

// --- 1. Names ---

const ALWAYS = [/^\.env(\..+)?$/i, /^\.(netrc|git-credentials|npmrc|pypirc|docker|ssh|gnupg|aws|kube)$/];
const KEY_FILE = [/\.(pem|p12|pfx|jks|kdbx|keystore|age|gpg|asc)$/i, /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/, /^cookies(-journal)?$/i, /^login data/i];
const DOCUMENT = new Set("md mdx markdown rst adoc tex org pdf doc docx odt rtf ppt pptx odp pages epub ipynb sql sh bash zsh fish ps1".split(" "));
const SOURCE = new Set([
  "js mjs cjs jsx ts mts cts tsx py pyi rb go rs java kt kts scala swift c h cc cpp hpp m mm cs php pl lua r dart ex exs erl hs clj sol vue svelte astro tf proto graphql wasm map snap",
  "html htm hbs ejs liquid njk css scss sass less styl",
  "png jpg jpeg gif webp avif svg ico bmp tif tiff heic psd ai fig sketch mp4 mov webm mkv avi mp3 wav m4a ogg flac ttf otf woff woff2",
].join(" ").split(" "));
const EXACT_WORD = /^(tokens?|secrets?|credentials?|passwords?|passwd)$/;
// What a copy's name adds, or "my": "old-secrets" is as much a secrets folder as "secrets".
const BESIDE = /^(my|our|old|copy|backup|bak)$/;

const wordsOf = (text) => text.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").toLowerCase().split(/\P{L}+/u).filter((w) => w && !BESIDE.test(w));
// Such a word, or one glued to another ("mytoken", "clientsecret"), and not one of the other words that begin the same.
const hasWord = (text) => /token|secret|credential|password|passwd/.test(text.toLowerCase().replace(/token((iz|is)(e[rds]?|ing|ations?)|omics)/g, " ").replace(/secretar(y|ies|iat|ial)/g, " "));
// The words of a name that is such words and nothing else, or null. A name with a bracket or a sign in it ("[token]", a web route's folder) is none.
function onlyWords(text) {
  const words = /^[\p{L}\p{N}_ .-]+$/u.test(text) ? wordsOf(text) : [];
  return words.length > 0 && words.every((w) => EXACT_WORD.test(w)) ? words : null;
}

// A folder of a compiler's tokens, a coin's or a design's is called this as often as one of real ones, so it is not out as a whole: what is in it is judged (nameJudge).
const TOKEN_FOLDER = /^tokens?$/i;
const endingOf = (name) => (name.lastIndexOf(".") > 0 ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");

/** One name by itself: "out", "look" (its first bytes decide, isZip), or null (it goes in). */
export function judgeName(name, dir = false) {
  if (ALWAYS.some((r) => r.test(name))) return "out";
  if (dir) return onlyWords(name) && !TOKEN_FOLDER.test(name) ? "out" : null;
  if (KEY_FILE.some((r) => r.test(name))) return "out";
  const dot = name.lastIndexOf(".");
  const ending = endingOf(name);
  if (ending === "key") return "look";
  const parts = (dot > 0 ? name.slice(0, dot) : name).split(".").filter(Boolean);
  if (SOURCE.has(ending)) return onlyWords(parts[0] ?? "")?.some((w) => !/^tokens?$/.test(w)) ? "out" : null;
  if (DOCUMENT.has(ending)) return parts.some((p) => hasWord(wordsOf(p).at(-1) ?? "")) ? "out" : null;
  return hasWord(name) ? "out" : null;
}

/** Whether a file's first bytes are a zip's: a Keynote file's are, and no private key's. */
export const isZip = (first) => first.length >= 4 && first.readUInt32BE(0) === 0x504b0304;

/**
 * The rule for paths: judge(path, dir) is judgeName of the path's last part, null where that name is git's or Claude Code's own, and "out" for all but source code in a
 * folder named token or tokens (a hidden folder in it too: a repository's .git holds every file of it once more). `isGit(path)` says whether a
 * folder is a git folder: by what is in it when a pack is made, by the pack's own listing when one is opened, so that both give the same answer.
 */
export function nameJudge(isGit) {
  const INSIDE = { refs: "names", logs: "names", modules: "modules", worktrees: "trees" };
  const seen = new Map([["", "plain"]]);
  const place = (folder) => {
    if (seen.has(folder)) return seen.get(folder);
    const cut = folder.lastIndexOf("/");
    const above = place(cut < 0 ? "" : folder.slice(0, cut));
    let at = "plain";
    if (above === "names" || above === "tokens") at = above;
    else if ((above === "plain" || above === "git") && TOKEN_FOLDER.test(folder.slice(cut + 1))) at = "tokens";
    else if (above === "trees" || isGit(folder)) at = "git"; // a worktree's own folder has refs/ and logs/ of its own
    else if (above === "git") at = INSIDE[folder.slice(cut + 1)] ?? "plain";
    else if (above === "modules") at = "modules"; // a submodule's name can have slashes in it
    else if (folder === ".claude/projects") at = "projects";
    seen.set(folder, at);
    return at;
  };
  return (path, dir) => {
    const cut = path.lastIndexOf("/");
    const at = place(cut < 0 ? "" : path.slice(0, cut));
    if (at === "names" || (dir && ["modules", "trees", "projects"].includes(at))) return null;
    const name = path.slice(cut + 1);
    if (at === "tokens" && (dir ? name.startsWith(".") : !SOURCE.has(endingOf(name)))) return "out";
    return judgeName(name, dir);
  };
}

// --- 2. What git keeps ---

// The names of the files git reads its settings from. A file named `config` outside a git folder can be another program's ("maybe").
const GIT_CONFIG = /^(\.?gitconfig([._-].*)?|.+\.gitconfig|\.gitmodules|\.lfsconfig)$/i;
const MAYBE_CONFIG = /^config(\.worktree)?$/i;

/**
 * How a file is judged for what git keeps in it: "config", "maybe", "text", "never" (git keeps a key there, so nothing is read), or null (it is not judged). `inside`
 * is its path in the git folder it is in, or null when it is in none.
 */
export function gitKind(name, inside) {
  if (inside !== null) {
    if (/^(git-crypt|annex\/creds)\//.test(inside)) return "never"; // git-crypt's key, git-annex's stored sign-ins
    if (/^config[^/]*$/i.test(inside)) return "config"; // and what an editor or a broken write left beside it: config.lock, config~
    if (/^(FETCH_HEAD|[A-Z]+_MSG|(logs|remotes|branches)\/.+|objects\/info\/(http-)?alternates)$/.test(inside)) return "text";
  }
  if (GIT_CONFIG.test(name)) return "config";
  return MAYBE_CONFIG.test(name) ? "maybe" : null;
}
/** The most bytes of a file of that kind that are judged: a larger one can't be. */
export const gitLimit = (kind) => (kind === "text" ? 16 : 1) * 1024 * 1024;

// Every pattern below reads files that anybody can have written, up to gitLimit. So none may look at the same text again from each place it could begin at: a part that
// repeats is bounded, or begins at one place only, or is told where it ends (the tests hold them all to a time).
const USER_URL = /([a-z][a-z0-9+.-]{0,30}):\/\/([^\s/]{1,4096})@/gi; // up to the last @ before a slash
const USER_COLON = /:\/\/(?=([^\s/:@]{1,256}):(?!\d{1,5}[/?#]))/g; // a user name and a colon that is not a port's
const KNOWN_TOKEN = /\b(gh[opusr]_[A-Za-z0-9]{16}|github_pat_\w{16}|gl(pat|ptt|dt|rt|oas|cbt|soat|ft|agent)-[\w-]{16}|sk-[\w-]{20}|xox[a-z]-[\w-]{10}|AKIA[0-9A-Z]{16}|AT(BB|ATT)[\w-]{20}|(npm|hf)_\w{20}|AGE-SECRET-KEY-1|nsec1[a-z0-9]{50})|-----BEGIN [A-Z ]*PRIVATE KEY/;
const QUERY = /[?&]([\w.-]{1,64})=(?=[^\s&#"'\\$`])/g; // a name in a URL's query, and a value that is written out
const SECRET_KEY = /token|passw(or)?d|passphrase|secret|(?<!ask)pass$|(api|access|private)[-_]?key$/;
// A command with the secret written out: `echo password=abc`, `--token abc`, `Authorization: Basic abc`. One that takes it from elsewhere (`password=$TOKEN`,
// `$(cat file)`) holds none.
const LITERAL = "[\"'\\\\]*[^\\s\"'\\\\$`]";
const WRITTEN_OUT = [
  `(^|[^\\w-])(password|passwd|pass|token|secret)\\s*=\\s*${LITERAL}`,
  `--?(password|passwd|pass|token|secret)[\\s=]\\s*${LITERAL}`,
  `authorization\\s*[:=]\\s*["'\\\\]*(basic|bearer|token)\\s+${LITERAL}`,
  `\\bsshpass\\s+-p\\s*${LITERAL}`,
].map((r) => new RegExp(r, "i"));

function textHolds(text) {
  for (const [, scheme, raw] of text.matchAll(USER_URL)) {
    const user = raw.replace(/%3a/gi, ":");
    const colon = user.indexOf(":");
    if (colon >= 0 && user.length > colon + 1) return true;
    // No password, or an empty one (https://TOKEN:@host): on http(s) the user name itself can be the token.
    const name = colon >= 0 ? user.slice(0, colon) : user;
    if (/https?$/i.test(scheme) && name !== "" && name !== "git") return true;
  }
  for (const [, name] of text.matchAll(QUERY)) if (SECRET_KEY.test(name.toLowerCase())) return true;
  return slashPassword(text) || KNOWN_TOKEN.test(text);
}

// A URL with a password that has a bare slash in it: a user name, a colon, and then an @ with no space before it. Where the next space or @ is, is looked up once for all
// the URLs before it.
function slashPassword(text) {
  const next = /[\s@]/g;
  let end = -1;
  for (const m of text.matchAll(USER_COLON)) {
    const from = m.index + m[0].length + m[1].length + 1;
    if (end < from) {
      next.lastIndex = from;
      end = next.exec(text)?.index ?? text.length;
    }
    if (text[end] === "@" && end > from && end - from <= 4096) return true;
  }
  return false;
}

// A value as git reads it: its quotes gone and its escapes read. A comment behind it stays, which can only keep more out.
const unquote = (v) => v.replace(/\\(.)|"/g, (_, c) => (c === undefined ? "" : c === "n" ? "\n" : c === "t" ? "\t" : c)).trim();
// The settings of a git config, { section, key, value }: a line that goes on in the next is joined, a key can stand on its section's own line, and one in a comment
// counts too (a token that is commented out is still a token). A section's own second name ([url "x"]) comes as a value with no key.
const SECTION = /^[\s#;]*\[\s*(?!\s)([\w.-]*)(?:\s*"((?:[^"\\]|\\.)*)")?\s*\]/;
function settings(text) {
  const out = [];
  let section = "";
  for (let line of text.replace(/\\\r?\n/g, "").split(/\r?\n/)) {
    for (let m; (m = SECTION.exec(line)); line = line.slice(m[0].length)) {
      section = m[1].toLowerCase().split(".")[0];
      if (m[2]) out.push({ section, key: "", value: unquote(m[2]) });
    }
    const kv = /^[\s#;]*([A-Za-z][\w.-]*)\s*=(.*)$/.exec(line);
    if (kv) out.push({ section, key: kv[1].toLowerCase(), value: unquote(kv[2]) });
  }
  return out;
}

function settingHolds({ key, value }) {
  if (key === "") return textHolds(value); // [url "https://user:token@host/"]
  if (value === "" || /^[#;]/.test(value)) return false;
  if (key === "extraheader") return true;
  if (key === "proxy" && value.includes("@")) return true; // user:password@host, with no scheme
  if (SECRET_KEY.test(key) && !/^(true|false|yes|no|on|off|0|1|\$\{?\w+\}?)$/i.test(value)) return true;
  // A quoted URL can have a space in its password.
  return textHolds(/^[\w+.-]+:\/\//.test(value) ? value.replace(/\s/g, "%20") : value) || WRITTEN_OUT.some((r) => r.test(value));
}

/** Whether a file of that kind holds a password or a token: true, false, or null when it can't be judged. `bytes` is the file, or null when it is over gitLimit. */
export function gitHolds(kind, bytes) {
  if (kind === "never") return true;
  // Git's own files are text. UTF-16 is not (it is full of zero bytes), and would hide what it holds. Another program's `config` can be anything.
  if (bytes === null || bytes.includes(0)) return kind === "maybe" ? false : null;
  const text = bytes.toString("latin1"); // each byte a character, so that a name in another encoding hides nothing
  return textHolds(text) || (kind !== "text" && settings(text).some(settingHolds));
}

// One word of a command, as a shell reads it: quotes can be around all of it or around a part ("$HOME"/x).
const WORD = `((?:"[^"]*"|'[^']*'|[^\\s"'])+|\\S+)`;
const STORE_FILE = new RegExp(`--file[\\s=]+${WORD}`);
const SSH_KEY = new RegExp(`\\s-i\\s*${WORD}`, "g");
const unquoteWord = (w) => w.replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b);

/**
 * The files a git config names, as absolute paths: `includes`, git configs of their own, and `keeps`, where git keeps a secret (`credential.helper = store --file x`,
 * a cookie file, a private key). `file` is the config's own path, and `home` is what ~ and $HOME stand for.
 */
export function gitNames(bytes, file, home) {
  const includes = [], keeps = [];
  if (bytes === null || bytes.includes(0)) return { includes, keeps };
  const here = dirname(file);
  // A relative path of a helper or a key starts where git runs, mostly the folder above the config's: that one and the config's own are both taken.
  const add = (list, value, froms = [here, dirname(here)]) => {
    const path = Buffer.from(value.replace(/^["']|["']$/g, "").replace(/^\$(HOME|\{HOME\})(?=\/)/, "~"), "latin1").toString("utf8");
    if (path.startsWith("~/")) list.push(join(home, path.slice(2)));
    else if (isAbsolute(path)) list.push(resolve(path));
    else if (path !== "") for (const from of froms) list.push(resolve(from, path));
  };
  for (const { section, key, value } of settings(bytes.toString("latin1"))) {
    if (/^include(if)?$/.test(section) && key === "path") add(includes, value, [here]);
    if (section === "credential" && key === "helper") {
      const store = value.search(/\bstore\b/);
      const m = store < 0 ? null : STORE_FILE.exec(value.slice(store));
      if (m) add(keeps, unquoteWord(m[1]));
    }
    if (["cookiefile", "sslkey", "proxysslkey"].includes(key)) add(keeps, value);
    if (key === "sshcommand") for (const m of value.matchAll(SSH_KEY)) if (!/\.pub["']?$/.test(m[1])) add(keeps, unquoteWord(m[1]));
    if (key === "signingkey" && /^[~/.]/.test(value) && !value.endsWith(".pub")) add(keeps, value);
  }
  return { includes, keeps };
}
