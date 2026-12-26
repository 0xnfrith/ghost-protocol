// A fresh word on whom a hosted agent hears, asked for when it matters: the machine pulls its order service's list every five minutes, which is too late for somebody the owner added a moment ago, and for
// somebody they shut out a moment ago. `gp hosted others` (docker/gp/others.mjs) is one light pull of the list alone, into the allowlist file. This runs it, at most one at a time, never more often than asked,
// and holds nobody's message for longer than CAP_MS: a pull that takes longer goes on by itself, and what it brings holds for the next message.
import { execFile } from "node:child_process";

export const CAP_MS = 5_000;
/** How old the list may be for a message of somebody on it, and for the last word on somebody who is not. */
export const STILL_MS = 10_000;
export const NEW_MS = 60_000;
const RUN_MS = 20_000;

/** One `gp` command: { code, out }, `code` null when there is no such program. */
export const runGp = (args, { input, timeoutMs = RUN_MS } = {}) =>
  new Promise((done) => {
    const child = execFile("gp", args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => done({ code: err ? (err.code === "ENOENT" ? null : typeof err.code === "number" ? err.code : 1) : 0, out: String(stdout) }));
    child.stdin?.on("error", () => {}); // a program that is not there, or that ended before it read
    child.stdin?.end(input ?? "");
  });

export class ListRefresh {
  /**
   * @param {object} o
   * @param {() => Promise<{code: number | null, out: string}>} [o.run] one light pull
   * @param {(msg: string) => void} o.log
   */
  constructor({ run = () => runGp(["hosted", "others"]), log, nowMs = Date.now, capMs = CAP_MS }) {
    Object.assign(this, { run, log, nowMs, capMs });
    this.endedAt = -Infinity;
    this.good = true;
    this.running = null;
    this.none = false; // no such command, or no order service behind this agent: the file is all there is
  }

  /**
   * Asks for a list that is at most `maxAgeMs` old. `fresh` is true when a pull began and ended well after this call, or when there is nothing to pull from; else `againMs` says when to ask again. After a pull that
   * failed, the next one waits a minute, so that a service that is down slows nobody.
   */
  async ask(maxAgeMs) {
    if (this.none) return { fresh: true, againMs: 0 };
    const mine = this.running === null;
    if (mine) {
      const wait = this.endedAt + (this.good ? maxAgeMs : Math.max(maxAgeMs, NEW_MS)) - this.nowMs();
      if (wait > 0) return { fresh: false, againMs: wait };
      this.running = this.pull().finally(() => (this.running = null));
    }
    let timer;
    const ended = await Promise.race([this.running, new Promise((done) => (timer = setTimeout(done, this.capMs, "late")))]);
    clearTimeout(timer);
    return mine && ended === "good" ? { fresh: true, againMs: 0 } : { fresh: this.none, againMs: Math.max(maxAgeMs, this.good ? 0 : NEW_MS) };
  }

  async pull() {
    const { code, out } = await this.run().catch(() => ({ code: 1, out: "" }));
    this.endedAt = this.nowMs();
    if (code === null || /^GP_ERROR=not-booted$/m.test(out)) {
      this.none = true;
      return "good";
    }
    const good = code === 0;
    if (good !== this.good) this.log(good ? "the order service gives the list of people again" : "the order service's list of people could not be pulled: the last known one holds");
    this.good = good;
    return good ? "good" : "failed";
  }
}
