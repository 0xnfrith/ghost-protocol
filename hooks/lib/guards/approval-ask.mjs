// Guard 6: the shape of an ask for the owner's approval. A long ask gets a yes without being read, so the shape is short and fixed.
//
//   Approval needed: buy a second backup disk
//   **money:** home server → backups → the new disk        (only when the owner has set `kinds`)
//   **Yes means:** the disk is ordered today
//   **Changes:** backups are kept on two disks
//   **Worst case:** the price of a disk we didn't need
//   **Undo:** send it back within 30 days
//
// Only a message whose first line opens with the marker is checked, so talk about approvals passes. Where chat limits how long a
// thread's first message may be, the ask can be split: the title (and the kind line) alone, then the labelled lines in a reply. This
// guard sees one message at a time, so it can't tell when that reply never comes.

import { PASS, escapeRe, refuse } from "./types.mjs";

// Options: marker (what the title opens with; default "Approval needed:"), labels (the labelled lines, in order), kinds (the kinds of
// decision the owner keeps; when set, the second line must name one), idPrefixes (when set, the title must hold such an id), endings
// ({ label: words } a labelled line must end with), allowSplit (the title alone, with the labelled lines in a reply; default true).

export const DEFAULT_MARKER = "Approval needed:";
export const DEFAULT_LABELS = ["Yes means", "Changes", "Worst case", "Undo"];

const labelOf = (line) => line.match(/^\*\*([^*]+?):\*\*/)?.[1].trim();

export const isApprovalAsk = (text, marker = DEFAULT_MARKER) =>
  new RegExp(`^(?:#{1,6}\\s*)?[*_]*${escapeRe(marker)}`, "i").test((text.split("\n").find((l) => l.trim()) ?? "").trim());

/** What is wrong with the ask's shape; empty when nothing is. */
export function askProblems(text, options = {}) {
  const labels = options.labels?.length ? options.labels : DEFAULT_LABELS;
  const kinds = options.kinds ?? [];
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const problems = [];

  if (options.idPrefixes?.length && !new RegExp(`\\b(?:${options.idPrefixes.map(escapeRe).join("|")})-\\d+\\b`).test(lines[0] ?? "")) {
    problems.push("the title has no id");
  }

  const second = labelOf(lines[1] ?? "");
  const hasKindLine = second !== undefined && !labels.includes(second);
  if (kinds.length) {
    // The kind may be the owner's own words around it: "money", "go (money)", "spending money outside the budget".
    const names = (k) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(k)}(?![\\p{L}\\p{N}])`, "iu").test(second ?? "");
    if (!hasKindLine) problems.push("the second line is not the bold kind of decision");
    else if (!kinds.some(names)) problems.push(`the kind is none of the owner's (${kinds.join(", ")})`);
  }

  const rest = lines.slice(hasKindLine ? 2 : 1);
  if (!rest.length) return options.allowSplit === false ? [...problems, "the labelled lines are missing"] : problems;

  if (rest.length !== labels.length || labels.some((l, n) => labelOf(rest[n]) !== l)) {
    problems.push(`after the title the lines must be exactly ${labels.map((l) => `**${l}:**`).join(", ")}, in that order`);
  }
  if (rest.some((l) => (l.match(/\*\*[^*]+?:\*\*/g) ?? []).length > 1)) problems.push("two labels share a line");
  if (rest.some((l) => /^\*\*[^*]+?:\*\*$/.test(l))) problems.push("a labelled line is empty");
  if (rest.some((l) => /^[*_\s]*yes[*_\s]*(?:\/|·|\||or\b)[*_\s]*no\b/i.test(l))) problems.push("it has a yes / no line");
  for (const [label, words] of Object.entries(options.endings ?? {})) {
    const line = rest.find((l) => labelOf(l) === label);
    if (line && !new RegExp(`${escapeRe(words)}[*_.\\s]*$`, "i").test(line)) problems.push(`"${label}" does not end with "${words}"`);
  }
  return problems;
}

export function approvalAskGuard(text, options = {}) {
  const marker = options.marker || DEFAULT_MARKER;
  if (typeof text !== "string" || !isApprovalAsk(text, marker)) return PASS;
  const problems = askProblems(text, options);
  if (!problems.length) return PASS;
  const labels = options.labels?.length ? options.labels : DEFAULT_LABELS;
  const kind = options.kinds?.length ? ", then the bold kind of decision" : "";
  return refuse(`This ask for approval is out of shape: ${problems.join("; ")}.`, `Write a "${marker}" title${kind}, then ${labels.join(", ")}, one short line each.`);
}
