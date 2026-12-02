// The boot file of a hosted agent (docs/hosted.md): where an order service that makes a machine can put the two boot values as a file instead of the container's
// environment, because an environment value stays in the container's inspect output for as long as the container lives. The file is named by GP_BOOT_FILE, holds
// `GP_BOOT_TOKEN=<token>` and `GP_ORDER_URL=<address>` one to a line, and is wiped once the token has been asked for. Nothing here prints a line of the file: a refusal says which
// line number, never what it held, because one of them is the token.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { GpError } from "./out.mjs";

const KEYS = ["GP_BOOT_TOKEN", "GP_ORDER_URL"];
const MAX_BYTES = 4096;
const bad = (m) => new GpError("bad-boot-file", `GP_BOOT_FILE is refused: ${m}`);

/** The two values the file holds, or null when there is no file. A file that is not a plain file of at most 4 KiB, or has any line but those two, is refused. */
export function readBootFile(path) {
  let fd;
  try {
    // O_NOFOLLOW: a link at this name is never read, so the file is the one that was put there and not whatever a link points at.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw bad("it can not be opened as a plain file");
  }
  let text;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw bad("it is not a plain file");
    if (st.size > MAX_BYTES) throw bad("it is larger than 4 KiB");
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const values = {};
  text.split("\n").forEach((line, i) => {
    if (line === "") return;
    const m = /^(GP_BOOT_TOKEN|GP_ORDER_URL)=(\S*)$/.exec(line);
    if (!m || m[1] in values) throw bad(`line ${i + 1} is not a new GP_BOOT_TOKEN= or GP_ORDER_URL= line`);
    values[m[1]] = m[2];
  });
  if (Object.keys(values).length === 0) throw bad("it holds neither value");
  for (const k of KEYS) values[k] ??= "";
  return values;
}

/** Removes the file. `wiped`, or `kept` when it could not be removed (the host side then has to), or `none` when it was not there. */
export function wipeBootFile(path) {
  try {
    lstatSync(path);
  } catch {
    return "none";
  }
  try {
    unlinkSync(path);
    return "wiped";
  } catch {
    return "kept";
  }
}
