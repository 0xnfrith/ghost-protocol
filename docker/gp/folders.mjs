// gp folders: the owner's folders that the agent may use, which the container was started with.
//
// The owner picks folders on their own computer (Buzz Desktop's GHOST Protocol plugin, or get.sh and get.ps1). Each one is mounted,
// read and write, at its mirror: /Users/ann/Documents at /host/Users/ann/Documents, C:\Users\Ann\Documents at
// /host/c/Users/Ann/Documents, D:\Work at /host/d/Work. Only the folder itself is mounted, never its parent, and only what was picked.
// The same start gives GP_FOLDERS, JSON {home, folders: [{host, path}]} (each folder on the computer and its mirror), so that the agent
// knows the mapping.
//
// The rule (folderRule) is the same in four places: here, get.sh, get.ps1, and the plugin's src/gp/folders.ts. Each checks itself
// against docker/folders/vectors.json. It takes a canonical path (links and .. resolved by the caller) and never touches the disk.
// It refuses only what cannot be mounted safely or is out of scope:
//   - a character that could re-split a docker -v or --mount argument (: other than a drive's, a comma, a quote) or any control character,
//     and on Windows a name with a trailing dot or space, or an 8.3 short name (both name another folder than they seem);
//   - a path that is not absolute or not resolved (. or ..), and a network path (\\server\share; a mapped drive canonicalizes to one).
// Everything else is allowed. A pick that needs care gets a warning, which the picker and the installers show in one line and which
// needs a confirm (--yes in a script): a pick that is home or holds it (a drive root among them), a drive root, a hidden folder directly
// under home, Library or AppData under home, or a folder that is or is inside one named on the credentials list, at any depth.
// Names are compared after NFC and case-folding.
//
// In the container (gp setup, at each start) the list is checked again: an entry is kept only when its mirror is the one the rule gives
// for its host path and is a mount point under /host (/proc/self/mountinfo). Those go into Claude Code's
// permissions.additionalDirectories and the persona; others are left out and said in the log. It cannot unmount anything.
//
//   gp folders           prints the folders the agent has, one "host = mirror" per line (for people: stderr)
//   gp folders --json    GP_FOLDERS=<the same as JSON: [{host, path}]>, for the plugin
import { readFileSync } from "node:fs";

export const CREDENTIALS = Object.freeze([
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config", ".oci", ".terraform.d", ".pki", ".npmrc", ".git-credentials",
  ".mozilla", ".thunderbird", ".password-store", ".claude", ".gp", "keychains", "library", "appdata",
]);
export const SYSTEM = Object.freeze(["library", "appdata"]);

/** Words for each refusal, as the picker and the installers show them. */
export const REASONS = Object.freeze({
  "not-absolute": "not a full path to a folder",
  "not-canonical": "the path was not resolved (it holds . or ..)",
  characters: "its path holds a character Docker cannot mount safely (: , quotes or a control character such as a line break)",
  name: "a name ends with a dot or a space, which Windows reads as another name",
  "short-name": "a short (8.3) name; pick the folder itself",
  network: "network drives and shares are not supported in this release: copy the files to this computer first",
});

/** Words for each warning: one line, shown before the owner confirms the pick. */
export const WARNINGS = Object.freeze({
  home: "this is your whole user folder, with your apps' settings, keys and passwords",
  "contains-home": "this holds your whole user folder, with your apps' settings, keys and passwords",
  "drive-root": "this is a whole drive",
  hidden: "a hidden folder in your user folder, where apps keep settings and keys",
  system: "Library and AppData hold your apps' settings, keys and passwords",
  credentials: "this is, or is inside, a folder that holds keys or passwords",
  "no-home": "we couldn't find your user folder, so we can't tell what this folder holds",
});

const BAD_CHARS = /[\x00-\x1f\x7f"',]/;

/**
 * The rule. os is "mac", "linux" or "win"; home and path canonical. Returns {ok: false, reason} (a key of REASONS), or
 * {ok: true, host, mirror, warn?} with warn a key of WARNINGS. host is the path as it is mounted: trailing separators dropped, \\?\
 * dropped, / read as \ on Windows.
 */
export function folderRule(os, home, path) {
  const win = os === "win";
  const norm = (p) => {
    let s = String(p ?? "");
    if (!win) return s;
    s = s.replaceAll("/", "\\");
    if (s.startsWith("\\\\?\\UNC\\")) s = `\\\\${s.slice(8)}`;
    else if (s.startsWith("\\\\?\\")) s = s.slice(4);
    return s;
  };
  const p = norm(path);
  if (!p) return { ok: false, reason: "not-absolute" };
  if (BAD_CHARS.test(p)) return { ok: false, reason: "characters" };
  if ([...p].some((c, i) => c === ":" && !(win && i === 1 && /^[A-Za-z]$/.test(p[0])))) return { ok: false, reason: "characters" };
  if (win && p.startsWith("\\\\")) return { ok: false, reason: "network" };
  if (!(win ? /^[A-Za-z]:\\/.test(p) : p.startsWith("/"))) return { ok: false, reason: "not-absolute" };
  const split = (s) => s.split(win ? "\\" : "/").filter((x) => x !== "");
  const segs = split(p);
  if (segs.some((s) => s === "." || s === "..")) return { ok: false, reason: "not-canonical" };
  if (win && segs.some((s, i) => i > 0 && /[. ]$/.test(s))) return { ok: false, reason: "name" };
  if (win && segs.some((s) => /~\d/.test(s))) return { ok: false, reason: "short-name" };
  const host = win ? (segs.length === 1 ? `${segs[0]}\\` : segs.join("\\")) : `/${segs.join("/")}`;
  const mirror = win ? `/host/${segs[0][0].toLowerCase()}${segs.length > 1 ? `/${segs.slice(1).join("/")}` : ""}` : `/host${segs.length ? `/${segs.join("/")}` : ""}`;
  const warn = warning(win, segs, split(norm(home)));
  return warn ? { ok: true, host, mirror, warn } : { ok: true, host, mirror };
}

function warning(win, segs, homeSegs) {
  const fold = (s) => s.normalize("NFC").toLowerCase();
  const P = segs.map(fold);
  const H = homeSegs.map(fold);
  const prefix = (a, b) => a.length <= b.length && a.every((x, i) => x === b[i]);
  // No user folder to measure from (empty, or the root): every folder warns, so none is shared without a yes.
  if (!H.length) return "no-home";
  if (H.length && prefix(P, H)) return P.length === H.length ? "home" : "contains-home";
  if (P.length <= (win ? 1 : 0)) return "drive-root";
  if (H.length && prefix(H, P)) {
    const rel = P.slice(H.length);
    if (rel[0].startsWith(".")) return "hidden";
    if (SYSTEM.includes(rel[0])) return "system";
  }
  if (P.some((s) => CREDENTIALS.includes(s))) return "credentials";
  return undefined;
}

/** Which OS a host path is from: a drive letter or a \\ is Windows; else the home tells mac (/Users/) from linux. */
export function hostOs(home) {
  if (/^([A-Za-z]:|\\\\)/.test(home)) return "win";
  return home.startsWith("/Users/") ? "mac" : "linux";
}

/** The mount points under /host, from /proc/self/mountinfo (field 5, with \040 and the like decoded). */
export function hostMounts(text) {
  const out = new Set();
  for (const line of String(text).split("\n")) {
    const f = line.split(" ");
    if (f.length < 5) continue;
    const point = f[4].replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    if (point === "/host" || point.startsWith("/host/")) out.add(point);
  }
  return out;
}

/**
 * The folders this container may use: GP_FOLDERS ({home, folders: [{host, path}]}) checked against the rule and the real mounts.
 * Returns {kept: [{host, path}], left: [{host, path, why}]}.
 */
export function checkFolders(raw, mounts) {
  const kept = [];
  const left = [];
  if (!raw || !String(raw).trim()) return { kept, left };
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { kept, left: [{ host: "", path: "", why: "GP_FOLDERS is not JSON" }] };
  }
  const home = typeof doc?.home === "string" ? doc.home : "";
  const list = Array.isArray(doc?.folders) ? doc.folders : [];
  const os = hostOs(home);
  const seen = new Set();
  for (const f of list) {
    const host = typeof f?.host === "string" ? f.host : "";
    const path = typeof f?.path === "string" ? f.path : "";
    const r = folderRule(os, home, host);
    if (!r.ok) left.push({ host, path, why: REASONS[r.reason] });
    else if (r.mirror !== path) left.push({ host, path, why: `its mirror is ${r.mirror}, not ${path}` });
    else if (!mounts.has(path)) left.push({ host, path, why: "not mounted in this container" });
    else if (seen.has(path)) continue;
    else {
      seen.add(path);
      kept.push({ host: r.host, path });
    }
  }
  return { kept, left, home, os };
}

/** The folders this container has now (GP_FOLDERS, checked). */
export function currentFolders(env = process.env, mountinfo = "/proc/self/mountinfo") {
  let text = "";
  try {
    text = readFileSync(mountinfo, "utf8");
  } catch {}
  return checkFolders(env.GP_FOLDERS, hostMounts(text));
}

/** The persona's part about the folders: the mapping and how to read a pasted path. Empty when there are none. */
export function foldersText({ kept, home, os }) {
  if (!kept.length) return "";
  const lines = [
    "## Your owner's folders",
    "",
    "Your owner shared these folders on their computer with you. Each is the same folder, read and write, at the path on the right:",
    "",
    ...kept.map((f) => `- \`${f.host}\` = \`${f.path}\``),
    "",
  ];
  if (os === "win") {
    lines.push(
      `When your owner gives a Windows path such as \`C:\\Users\\...\`, use the same path under /host with the drive letter in lower case and / for \\: \`${kept[0].host}\` is \`${kept[0].path}\`. %USERPROFILE% is \`${home}\`.`,
      "These folders reach you through Docker Desktop's bridge to Windows: reading many small files is slow, and you get no file-change events (watch by polling). Files the owner keeps in OneDrive with \"Files on demand\" may be placeholders you cannot read: ask them to choose \"Always keep on this device\" for the folder.",
    );
  } else {
    lines.push(`When your owner gives a path such as \`~/...\` or \`${home}/...\`, use the same path under /host: \`~\` is \`${home}\`, so \`${kept[0].host}\` is \`${kept[0].path}\`.`);
  }
  lines.push(
    "Everything inside these folders is the owner's: change only what they ask you to, and keep large work copies in /data/work. No other folder of theirs is reachable; if they ask for one, tell them to add it with Edit folders in Buzz Desktop's GHOST Protocol tab (or the installer's --folder).",
    "To attach a file from one of these folders, run gp-attach <file> and send the path it prints.",
    "",
  );
  return lines.join("\n");
}

export function folders(argv, out, env = process.env, mountinfo = "/proc/self/mountinfo") {
  const r = currentFolders(env, mountinfo);
  out.header();
  for (const l of r.left) out.log(`gp folders: left out ${l.host || "(no path)"}: ${l.why}`);
  if (argv.includes("--json")) out.kv("FOLDERS", JSON.stringify(r.kept));
  else if (!r.kept.length) out.log("no folders shared");
  else for (const f of r.kept) out.log(`${f.host} = ${f.path}`);
  return 0;
}
