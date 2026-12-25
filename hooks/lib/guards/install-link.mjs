// Buzz's link that installs a plugin, plugin-install?id=<plugin id>&url=<https address>&sha256=<64 hex digits>. It is let through when it is complete:
// those three parts, each once, and nothing beside them, so the owner is offered exactly the file whose sha256 the link names.
//
// The rules of each part are Buzz's own, so a link that passes here is one that Buzz takes. Two are stricter. A part that Buzz would ignore is refused. So is
// the form that names a Git repository, not one file.
//
// Buzz's message view has a say too. Markdown reads the text of a bare link first, and an address or an emphasis mark inside it cuts the link in pieces that
// open nothing. So a bare link has its address percent-encoded. Between angle brackets the link is one piece, whatever is in it.
//
// A hook that runs out of time may let a message through, so the work here does not grow with the message: the link is cut to a fixed length first, and its
// end is trimmed with a loop, never with a pattern.

import { PASS, refuse } from "./types.mjs";

const HOST = "plugin-install";
/** The longest link that is looked at. A complete one is shorter: an address of 2,048 characters takes at most 6,144 in it, each written as %XX. */
const MAX_LINK = 8192;
const MAX_ADDRESS = 2048;
const PARTS = ["id", "url", "sha256"];

// Where a link in a message ends, as Buzz cuts it: at a space, an angle bracket, a quote, a backtick, or a full-width stop, comma, bracket or quote.
const LINK_END = /[\s<>"`，。、．！？；：＂＇（）［］｛｝「」『』《》【】〈〉〔〕〖〗〝〞〟｡｢｣､“”‘’…～〜]/;
const CLOSERS = { ")": "(", "]": "[", "}": "{" };

// What stands right after the host when the link is an install link: its parts, or the end of a bare one. A host that only begins the same
// (plugin-installer, plugin-install.example) is another link. An empty port is none to a URL, so "plugin-install:?" is one too.
const HOST_ENDS = /^(?:[/?#]|:[\d/?#]|[.,;:!)\]}]?(?:[\s<>"`]|$))/;

// What a bare link may hold after its "?": what encodeURIComponent leaves as it is, but for * and ~, which Markdown pairs up.
const ENCODED = /^[\w.\-!'()%&=]*$/;
// Two of those still cut a bare link: an underscore that is not inside a word may open or close italics, and "www." after a mark starts a web link.
const CUTS = /(?<![a-z\d_])_|_(?![a-z\d_])|(?<![a-z\d])www\./i;

/**
 * The link that starts at `start`, without the marks that follow it in a sentence, and whether it stands between angle brackets: { link, bracketed }.
 * The link is null when it is longer than any complete one.
 */
function linkAt(text, start) {
  const piece = text.slice(start, start + MAX_LINK + 1);
  const stop = piece.search(LINK_END);
  if (stop < 0 && piece.length > MAX_LINK) return { link: null, bracketed: false };
  const link = stop < 0 ? piece : piece.slice(0, stop);
  // Between angle brackets all of it is the link. After a backslash the bracket is only a character.
  if (text[start - 1] === "<" && text[start - 2] !== "\\" && piece[stop] === ">") return { link, bracketed: true };
  // A closing bracket is the sentence's when the link opened none. A bold or italic mark is, when the line has the same mark before the link.
  const extra = {};
  for (const [close, open] of Object.entries(CLOSERS)) extra[close] = link.split(close).length - link.split(open).length;
  const before = text.slice(Math.max(0, start - 500), start).split("\n").pop();
  let end = link.length;
  for (; end > 0; end--) {
    const c = link[end - 1];
    if (".,;:!?".includes(c) || ("*_~".includes(c) && before.includes(c))) continue;
    if (!(extra[c] > 0)) break;
    extra[c]--;
  }
  return { link: link.slice(0, end), bracketed: false };
}

/**
 * Judges every install link in a text, each on its own, whatever stands around it: { verdict, rest }. The verdict is the first refusal, or a pass.
 * `rest` is the text without the links that passed, for the check of the other links: a good install link must not hide the link right behind it.
 */
export function installLinks(text, scheme) {
  // An empty login ("@" or ":@" before the host) is none to a URL either.
  const starts = new RegExp(`${scheme}(?::?@)?${HOST}`, "g");
  let rest = "";
  let from = 0;
  for (const { 0: start, index: at } of text.matchAll(starts)) {
    const after = at + start.length;
    if (at < from || !HOST_ENDS.test(text.slice(after, after + 2))) continue;
    const { link, bracketed } = linkAt(text, at);
    const verdict = installLink(link, bracketed);
    if (!verdict.ok) return { verdict, rest: text };
    rest += `${text.slice(from, at)} `;
    from = at + link.length;
  }
  return { verdict: PASS, rest: rest + text.slice(from) };
}

// A plugin's id as Buzz's plugin manager takes it: a letter first, and no empty part between its dots and hyphens.
const goodId = (id) => id.length <= 80 && /^[a-z][a-z0-9.-]*$/.test(id) && !id.split(/[.-]/).includes("");

/** What is wrong with the plugin's address, or null. */
function wrongAddress(address) {
  if (address.length > MAX_ADDRESS) return "is longer than 2,048 characters";
  if (!/^[\x21-\x7e]+$/.test(address) || address.includes("\\")) return "has a character that is not plain";
  if (!/^https:\/\//i.test(address)) return "is not an https address";
  if (/[?#]/.test(address)) return "has a ? or a # in it";
  if (address.slice("https://".length).split("/")[0].includes("@")) return "has a login in it";
  let url;
  try {
    url = new URL(address);
  } catch {
    return "can't be read";
  }
  // "https:///x" is read as the host x: the host has to stand where it belongs.
  if (address["https://".length] === "/" || url.hostname.startsWith("-") || !/[^/]/.test(url.pathname)) return "names no file on a host";
  return null;
}

/** The verdict on one install link, as linkAt gives it. */
function installLink(link, bracketed) {
  const wrong = (what, instead) => refuse(`A plugin install link here ${what}.`, instead);
  const again = "Paste the whole link again: it has one id, one url and one sha256, and nothing else.";
  if (link === null) return wrong("is longer than any complete one", again);
  let url;
  try {
    url = new URL(link);
  } catch {
    return wrong("can't be read", again);
  }
  // The path is read as it is written: URL turns /extra/.. into /.
  if (link.includes("#") || !/^[a-z]+:\/\/plugin-install\/?(?:\?|$)/.test(link)) return wrong("has something in it beside its id, url and sha256", again);
  const has = (key) => url.searchParams.getAll(key);
  if (!url.search) return wrong("names no plugin", "Paste the whole link, with its id, url and sha256, or put it in code marks when it is only an example.");
  if (has("repository").length) return wrong("names a Git repository, not one file", "Use the link that names the plugin's file, with its id, url and sha256.");
  for (const key of PARTS) {
    if (!has(key).length) return wrong(`has no ${key}`, again);
    if (has(key).length > 1) return wrong(`has more than one ${key}`, again);
  }
  if ([...url.searchParams.keys()].length > PARTS.length) return wrong("has something in it beside its id, url and sha256", again);
  const [id, address, sha256] = PARTS.map((key) => has(key)[0]);
  if (!goodId(id)) return wrong("has an id that no plugin can have", "Take the id from the plugin's manifest: at most 80 small letters, digits, dots and hyphens, a letter first.");
  const bad = wrongAddress(address);
  if (bad) return wrong(`has a url that ${bad}`, "Give the plugin file's own https address, percent-encoded, with no login and no ? or # in it.");
  if (!/^[0-9a-f]{64}$/i.test(sha256)) return wrong("has a sha256 that is cut short or mistyped", "Paste the file's whole sha256: it is 64 characters, 0-9 and a-f.");
  const query = link.slice(link.indexOf("?") + 1);
  if (!bracketed && (!ENCODED.test(query) || CUTS.test(query))) return wrong("is written in a way that Buzz won't open", "Percent-encode all of its url, or put the whole link between < and >.");
  return PASS;
}
