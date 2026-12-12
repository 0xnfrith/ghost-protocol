// Small things the commands share: reading stdin, and restarting the agent's
// claude so that a new tag or sign-in reaches it.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { L, NAME } from "./layout.mjs";

/** The first line of s (the commands that read stdin read one line). */
export const firstLine = (s) => String(s).split(/\r?\n/)[0];

export function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

/** The agent's phase, the first word of its state file (running, needs-claude, ...), or "" when there is none. */
export function agentPhase() {
  try {
    return readFileSync(L.agentState, "utf8").split(/\s+/)[0];
  } catch {
    return "";
  }
}

/** Ends the agent's tmux session; the entrypoint then starts start again, which reads the volume anew. False when the agent is not running, or when its session is not up yet. */
export function restartAgent() {
  if (agentPhase() !== "running") return false;
  try {
    execFileSync("tmux", ["-L", NAME, "kill-server"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
