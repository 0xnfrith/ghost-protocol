// is-program.mjs: whether a file was started as a program (node <file>), not imported by another one.
//
//   import { isProgram } from "./lib/is-program.mjs";
//   if (isProgram(import.meta.url)) main();
//
// import.meta.url is a URL (a space or an accent in the path is %-encoded, a link is resolved) and process.argv[1] is a path as it was
// given, so the two are compared as real paths, never as text.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isProgram(url, started = process.argv[1]) {
  if (!started) return false;
  try {
    return realpathSync(started) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}
