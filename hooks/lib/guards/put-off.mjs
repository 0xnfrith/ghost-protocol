// Guard 7: a message that says it is late, suggests stopping, or puts work off to tomorrow. When to stop is the owner's to decide.
//
// It knows the usual English ways of saying so, and only when the sentence is about "I", "we" or "you" stopping or waiting: a delivery that
// comes tomorrow, a late invoice or a job set for tomorrow passes. So does a day the owner picked, when the message says so ("as you asked").
// The day counts only as the day the work would be done: "tomorrow's meeting", "for tomorrow", "not tomorrow" and "tomorrow at 9" pass, and
// so does a day that belongs to something else in the sentence ("so it fires tomorrow"). A stop that asks for the owner's yes passes too.

import { PASS, refuse, withoutFences, withoutQuotes } from "./types.mjs";

const WHO = "(?:let['’]?s|let us|shall (?:we|I)|should (?:we|I)|(?:we|I) (?:can|could|should|will|would)|(?:we|I)['’]ll|want me to|you (?:can|could|should|may want to|might want to))";
const TIME = "(?:\\d|noon|midday|midnight|half )";
// The day the work would be done, not a day that names a thing, a deadline, a day ruled out or a set time.
const DAY = "(?<!\\b(?:for|before|by|from|starting|until|till|on|not|of|than|is|are|due|comes|arrives|starts|opens|runs|fires|goes (?:out|live)) )"
  + `(?<!\\bat \\d{1,2}(?::\\d\\d)? ?(?:[ap]m)? )\\b(?:tomorrow|in the morning|another day)\\b(?! ?(?:morning|afternoon|evening|night)?(?:['’]s\\b| (?:at|by|before|after|around) ${TIME}))`;
// What may stand between the work and its day: nothing that starts another clause, or says the work is done now.
const GAP = (n) => `(?:(?!\\b(?:now|so|that|which|who|what|when|where|because|since|if|before|after|for(?! you\\b)|and (?:it|they|you|he|she))\\b)[^.?!;:\\n]){0,${n}}`;
const WORK = "continue|resume|finish|start|do|fix|handle|tackle|look (?:at|into) (?:it|this|that|these|those|them|the (?:rest|others?))|get to|come back to";
const PUT_OFF = [
  /\bit(?:['’]s| is) (?:getting|already|quite|very|pretty|so|rather) late\b(?! (?:for|in|to)\b)/i,
  /\bit(?:['’]s| is) late(?= ?(?:[.!;]|$|at night|here\b|there\b|where you))/im,
  /\bcall it a (?:day|night)\b/i,
  /\b(?:get|take) (?:some|a good night['’]s|a) (?:rest|sleep)\b/i,
  /\ba (?:good|natural|sensible|fine) (?:place|point|time|moment) to (?:stop|pause|wrap up|take a break)\b/i,
  /\b(?:it|this|that|they|the rest|the others) (?:can|could|will) (?:all )?wait (?:un)?till? (?:the morning|morning|tomorrow|another day)\b/i,
  new RegExp(`\\b${WHO}\\b[^.?!\\n]{0,40}\\b(?:pick|take) (?:this|it|that|things|the rest) (?:back )?up\\b${GAP(20)}${DAY}`, "i"),
  new RegExp(`\\b${WHO}\\b[^.?!\\n]{0,20}\\b(?:${WORK})\\b(?: that\\b)?${GAP(60)}${DAY}`, "i"),
];
const FOR_THE_DAY = "for (?:today|tonight|now|the day|the night)";
const STOP = [
  new RegExp(`\\b${WHO}\\b[^.?!\\n]{0,40}\\b(?:stop|pause|wrap up) (?:here|there|${FOR_THE_DAY})\\b`, "i"),
  // "I'll leave it here for you" hands a thing over; "I'll leave it there." stops.
  new RegExp(`\\b${WHO}\\b[^.?!\\n]{0,40}\\bleave (?:it|this) (?:(?:here|there)(?= ?(?:[.!?]|$))|(?:(?:here|there) )?${FOR_THE_DAY}\\b)`, "i"),
];
const ASKS_OWNER = /\b(?:I|we|it|this|that) needs? (?:your|you to)\b|\b(?:until|till|unless|before|once) (?:I (?:have|get|hear)|you (?:say|confirm|approve|answer|reply|decide|choose|pick|tell))\b|\b(?:waiting|wait) (?:for|on) you(?:r)?\b|\bfor your (?:yes|ok|okay|go|answer|approval|decision|choice)\b/i;
const OWNERS_DAY = /\b(?:as|like|when|the (?:day|time)) you (?:asked|said|wanted|told|chose|picked|set)\b|\byou asked (?:me|for)\b/i;

export function putOffGuard(text) {
  if (typeof text !== "string") return PASS;
  const t = withoutQuotes(withoutFences(text));
  // Sentence by sentence, so that a day the owner picked excuses its own sentence alone.
  // What a stop needs from the owner may stand in the sentence before it or after it.
  const all = t.split(/(?<=[.!?])\s+|\n+/);
  const stops = (s, i) => STOP.some((re) => re.test(s)) && !all.slice(Math.max(0, i - 1), i + 2).some((n) => ASKS_OWNER.test(n));
  const said = all.some((s, i) => !OWNERS_DAY.test(s) && (PUT_OFF.some((re) => re.test(s)) || stops(s, i)));
  if (!said) return PASS;
  return refuse(
    "This says it is late, suggests stopping, or puts work off, and when to stop is the owner's to decide.",
    'Take it out and go on with the work, or say what you need from the owner; only when the owner did pick that day, say so ("tomorrow, as you asked").',
  );
}
