// Hidden characters: a character that a person doesn't see and a program reads, so a text can say something to an agent that no reviewer notices. Emoji, and the scripts whose spelling needs a joiner, keep theirs.
import { blobsOf, isMedia, textOf, treeOf } from './run.mjs';

// Format characters, the fillers and the blanks that print as nothing, the variation selectors, the whole block of the tags, the separators that are no line's end to an editor, and the control characters but the tab. The
// Arabic number signs are of the same class and do print.
const UNSEEN = /[\p{Cf}\p{Variation_Selector}\u034f\u115f\u1160\u17b4\u17b5\u2028\u2029\u2065\u2800\u3164\uffa0\u{e0000}-\u{e0fff}\x00-\x08\x0b-\x1f\x7f-\x9f]/u;
const PRINTS = /[\u0600-\u0605\u06dd\u070f\u08e2]/u;
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]/u;
const JOINING = /[\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const FROM_THE_RIGHT = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}]/u;

// The code points of a line that its reader would not see.
export function hiddenIn(line) {
  const chars = [...line];
  return chars.filter((c, i) => {
    if (!UNSEEN.test(c) || PRINTS.test(c)) return false;
    const before = chars[i - 1] ?? '';
    const after = chars[i + 1] ?? '';
    if (c === '\ufe0f' || c === '\ufe0e') return !/[\p{Emoji}\p{Extended_Pictographic}]/u.test(before);
    if (c === '\u200d') return !((EMOJI.test(before) && EMOJI.test(after)) || JOINING.test(before));
    if (c === '\u200c') return !JOINING.test(before);
    if (c === '\u200e' || c === '\u200f') return !FROM_THE_RIGHT.test(line);
    return true;
  }).map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
}

const TOO_LONG = 16 << 20;
// The lines of a file, without the CR of a Windows line's end; null when it is no text, or too long to read.
const linesOf = (b) => {
  if (b.length > TOO_LONG) return null;
  const { text, binary } = textOf(b);
  return binary ? null : text.split('\n').map((l) => l.replace(/\r$/, ''));
};

export function scanHidden({ root, base, head, agentFiles, testFiles }) {
  const before = treeOf(root, base);
  const after = treeOf(root, head);
  const changed = [...after].filter(([p, id]) => before.get(p) !== id && (agentFiles.test(p) || !testFiles.test(p)));
  if (changed.length === 0) return [];
  const found = [];
  const gone = [...before].filter(([p, id]) => after.get(p) !== id);
  const blobs = blobsOf(root, [...changed, ...gone].map(([, id]) => id));
  // The lines main has already, for a file that is only moved. A line of a program is not known in a file that agents read.
  const known = { agents: new Set(), all: new Set() };
  for (const [p, id] of gone) for (const l of linesOf(blobs.get(id)) ?? []) if (hiddenIn(l).length > 0) for (const s of agentFiles.test(p) ? [known.agents, known.all] : [known.all]) s.add(l);
  for (const [file, id] of changed) {
    const agents = agentFiles.test(file);
    const lines = linesOf(blobs.get(id));
    if (!lines && agents && !isMedia(file)) found.push({ check: 'hidden', rule: 'unread-file', file });
    (lines ?? []).forEach((l, i) => {
      const chars = hiddenIn(l);
      if (chars.length > 0 && !(agents ? known.agents : known.all).has(l)) found.push({ check: 'hidden', rule: agents ? 'agent-file' : 'other-file', file, line: i + 1, note: [...new Set(chars)].slice(0, 5).join(' ') });
    });
  }
  return found;
}
