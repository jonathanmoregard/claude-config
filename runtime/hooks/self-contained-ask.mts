// Stop hook: a reply never re-asks an earlier question by pointing at it.
//
// The lapse (user, 2026-12-05): a question is asked in full, other work
// happens, and the reminder comes back as "The review-tally question (A/B/C)
// is still open." The user has to scroll or ask for it again. CLAUDE.md
// (Collaboration) asks for a self-contained re-ask; this is its backstop,
// because a written rule alone did not hold.
//
// Pure text analysis of `last_assistant_message`, after fenced code, quoted
// lines, inline code and double-quoted strings are blanked: quoting a lapse is
// not committing one. Three shapes count as pointing back:
//   1. LETTERS: options named by bare letters, "(A/B/C)" or "A, B or C",
//      where some named letter is not defined in this reply ("A) ...",
//      "A. ...", "**A** — ...", "A: ...", a "| A |" table row).
//   2. STALE: a question named as still open instead of asked: "the tally
//      question is still open", "waiting on your answer to the PR question",
//      or a "Still open:" lead-in whose items are only "the X question".
//   3. POINTER: "option B above", "as discussed", "the earlier question",
//      "the question from earlier", in a sentence that asks for something.
// Shapes 2 and 3 are excused when the reply defines at least two lettered
// options: that is the restated question, which may still say "still open".
//
// Outcomes: a finding on the first Stop of a chain -> {"decision": "block"}
// quoting the phrase and naming what to restate. stop_hook_active set, no
// finding, or anything unparseable -> no output, exit 0.
//
// Measured 2026-12-05 on the last assistant text of every turn in 30 days of
// transcripts: 89 of 6054 replies (1.5%) hit. Hand-read, about 85 were the
// lapse ("Still waiting on #220 (the pentest): A, B or C?", "Your A or B on
// per-lamp dimming is still open."); the rest talk about A/B/C questions
// without asking one ("I'll put it to you as A/B/C once the verifier
// reports"). Each false-positive class found was fixed and is a fixture.
//
// Known limits, chosen to keep false blocks rare: numbered or yes/no options
// do not count as definitions; a reply that defines A/B for one question
// excuses a shorthand reference to another; a pointer that names no letter
// and no "question"/"decision" noun ("that thing from before") is not seen;
// "the X question is still open: <the question>?" counts as restated even
// without options or a recommendation; the reply that follows any Stop
// hook's block (stop_hook_active) is not checked, so a rewrite that is still
// shorthand, or one written after night-proceed's block, goes through.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface Finding {
  readonly kind: "letters" | "stale" | "pointer";
  readonly quote: string;
}

export interface BlockOutput {
  readonly decision: "block";
  readonly reason: string;
}

const FENCE = /^\s*(?:```|~~~)/;
const QUOTE_LINE = /^\s*>/;
const INLINE_CODE = /`[^`\n]*`/g;
const QUOTED = /"[^"\n]*"|“[^”\n]*”/g;

// Two or more option letters joined by "/", "," or "or", optionally in
// parentheses: "(A/B/C)", "A, B or C", "A or B". Not inside a word or path,
// and not "C/C++".
const LETTER_LIST = /\(?(?<![\w/+&.-])[A-H](?:(?:\s*\/\s*|\s*,\s*(?:or\s+)?|\s+or\s+)[A-H])+(?![\w/+])\)?/g;
// "the A/B test", "the model-tiering A/B is still running": an experiment.
const AB_TEST = /^\s*(?:test|experiment|runs?\b|is\s+(?:still\s+)?running)/i;
// A bare letter list is an option reference only when parenthesized or in a
// sentence that asks or reminds: "Plan A or B?" yes, "phases A, B and C" no,
// "it has the full context and options A/B/C" no.
const ASK_CONTEXT = /\?|\b(?:you|your|yours|pick|choose|still|open|pending|waiting|stands|above|earlier|reply)\b/i;
// "an A/B/C question" names a kind of question. Measured: narration about
// such questions ("the session asked the user an A/B/C question", "you get
// one redesign A/B/C question") is common; it is a reminder only when owned
// or pending: "your A/B/C answer", "the A/B/C choice is still yours".
const AS_ADJECTIVE = /^\s+(?:[\w-]+\s+)?(?:questions?|choices?|decisions?|options?|answers?|calls?)\b/i;
const OWNED = /\?|\b(?:your|yours|still|open|pending|waiting|stands|above|earlier)\b/i;

const NOUN = String.raw`(?:question|ask|answer|decision|choice)s?`;
const REF = String.raw`\b(?:the|your|my|this|that)\s+(?:[\w'’/.-]+\s+){0,3}?` + NOUN + String.raw`\b`;
const PAREN = String.raw`(?:\s*\([^)\n]{0,40}\))?`;
const STALE = [
  // "the review-tally question (A/B/C) is still open"
  new RegExp(REF + PAREN + String.raw`\s+(?:is|are|remains?|stays?)\s+(?:still\s+)?(?:open|pending|outstanding|unanswered|undecided)\b`, "i"),
  // "still waiting on your answer to the tally question", "just your decision
  // on the round-count question"
  new RegExp(String.raw`\byour\s+(?:answer|reply|call|decision|pick|choice|input|go-ahead)\s+(?:on|to|for|about)\s+` + REF, "i"),
  // "I still need your round-count decision." -- named, and nothing more.
  /\b(?:need|needs|needing|awaiting|waiting\s+(?:on|for))\s+your\s+[\w'’/-]+(?:\s+[\w'’/-]+)?\s+(?:answer|decision|call|pick|choice)s?(?=\s*(?:[.;,!)]|$))/i,
];
// A stale reference with no "you" in its sentence is report prose when the
// sentence goes on past it: "The root-cause question is still open: the heap
// dump shows nothing." Ending right there, it is the reminder.
const ENDS_THERE = /^\s*(?:\([^)\n]*\))?\s*[.!]?\s*$/;
// "Should I revert the earlier decision to pin httpx at 0.27?" names a past
// decision inside a fresh, whole question.
const FRESH_QUESTION = /^\s*(?:should|shall|can|could|do|does|would|may|want|is|are)\b[^?]*\?\s*$/i;
// The options of a restated question, listed under it: "1. **Every push:** a
// rebase burns a round." A label, a separator, and what it does.
const OPTION_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(?:\*\*|__)?[^\n:—=–]{1,60}?(?:\*\*|__)?\s*[:—=–]\s*(?:\*\*|__)?\s*\S+(?:\s+\S+)+/;
// "Still open:" / "Open questions:" lead-in, whose items are only references.
const HEADER = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(?:still\s+(?:open|pending)|open\s+(?:questions?|asks?|decisions?)|pending\s+(?:questions?|asks?|decisions?)|outstanding(?:\s+(?:questions?|asks?|decisions?))?|unanswered(?:\s+questions?)?)(?:\*\*|__)?\s*:(.*)$/i;
const BARE_ITEM = new RegExp(String.raw`^\s*(?:[-*+]\s*|\d+[.)]\s*)?(?:\*\*|__)?` + REF.slice(2) + PAREN + String.raw`\s*(?:\*\*|__)?\s*[.,;:]?\s*$`, "i");
const ITEM_SPLIT = /\s(?=\d+[.)]\s)|;/;

const POINTER = /\boptions?\s+(?:[A-H\d]\s+)?(?:(?:listed|given|laid\s+out|I\s+(?:gave|listed|proposed))\s+)?(?:above|earlier|before)\b|\bas\s+(?:we\s+)?discussed\b|\bas\s+(?:I\s+)?(?:mentioned|asked|noted|said|proposed|described|outlined|listed)\s+(?:above|earlier|before|previously)\b|\b(?:the|my)\s+(?:earlier|previous|prior|pending|open|outstanding)\s+(?:question|ask|option|choice|decision)s?\b|\b(?:question|option|decision|choice)s?\s+(?:from\s+(?:above|earlier|before)|above|earlier)\b|\bsee\s+above\b/i;
const ASKING = /\?|\b(?:your\s+(?:call|pick|answer|choice|decision|reply|go-ahead|input)|let\s+me\s+know|pick\s+(?:one|between|from|[A-H]\b)|choose|decide|confirm|approve|(?:is|are|still)\s+(?:open|pending|unanswered|outstanding))\b/i;
// "so the question stays open" in research prose: a bare "the question" is a
// reminder only when the sentence speaks to the user.
const BARE_REF = /^(?:the|this|that)\s+(?:question|ask|answer|decision|choice)s?\b/i;
const TO_USER = /\b(?:you|your|yours)\b/i;
// A markdown table row is data, not the reply asking.
const DATA_ROW = /^\s*\|/;

/** `text` with code, quoted lines, inline code and quoted strings blanked. */
function speakable(text: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      out.push("");
      continue;
    }
    out.push(inFence || QUOTE_LINE.test(line) ? "" : line.replace(INLINE_CODE, " ").replace(QUOTED, " "));
  }
  return out.join("\n");
}

/** Sentences, split after `.`, `!`, `?` that end a word of two or more characters. */
function sentences(text: string): string[] {
  return text.split(/\n|(?<=\S\S[.!?])\s+/).filter((s) => s.trim() !== "");
}

/** Whether option letter L is defined in `text` (letter lists already masked). */
function defines(text: string, letter: string): boolean {
  const L = letter;
  // "A (recommended):" -- a short parenthetical between letter and separator.
  const note = String.raw`(?:\s+\([^)\n]{1,40}\))?`;
  const lineStart = new RegExp(String.raw`^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*|__)?(?:[Oo]ption\s+)?(?:\(${L}\)|${L}${note}(?:\*\*|__)?(?:[.):=]|\s+[—–-]))(?:\*\*|__)?\s*(?:[—–:=-]\s*)?\S`, "m");
  const inline = new RegExp(String.raw`(?:^|[\s,;:(])(?:[Oo]ption\s+)?(?:\*\*)?${L}(?:\*\*)?(?:\)|\s*[:=]|\s+[—–]|\s+-\s)\s*(?:\*\*)?\s*[A-Za-z\d"'“\x60(]`, "m");
  const tableRow = new RegExp(String.raw`^\s*\|\s*(?:\*\*)?(?:[Oo]ption\s+)?${L}(?:\*\*)?\s*\|\s*\S`, "m");
  // "Reply A (another fix pass) or C (close it)": the letter, then what it does.
  const described = new RegExp(String.raw`(?:^|[\s*])(?:\*\*)?${L}(?:\*\*)?\s+\([a-z][^)\n]{2,60}\)`, "m");
  // "**Proposed rewrite (A, recommended):**": a label tagged with the letter.
  const tagged = new RegExp(String.raw`\w\s+\(${L}(?:,\s*[^)\n]{1,30})?\)`, "m");
  // "**A** the stateful API test first": a bold letter, then what it does.
  const bolded = new RegExp(String.raw`\*\*${L}\*\*\s+[a-z]`, "m");
  return [lineStart, inline, tableRow, described, tagged, bolded].some((rx) => rx.test(text));
}

// "The open question still stands: did you press stop, or did it stop on its
// own?" names the question as open and then asks it. Five words or more after
// the colon, ending in "?", is the question restated, not pointed at.
const ASKED_AFTER = /:\s*(?:\*\*)?\s*([^:]+\?)/;
function asksItAfter(sentence: string, at: number): boolean {
  const m = ASKED_AFTER.exec(sentence.slice(at));
  return m !== null && (m[1] ?? "").split(/\s+/).filter((w) => /\w/.test(w)).length >= 5;
}

function clip(s: string): string {
  const t = s.trim().replace(/\s+/g, " ");
  return t.length > 160 ? `${t.slice(0, 157)}...` : t;
}

/** Every place `text` points back to an earlier question instead of restating it. */
export function findings(text: string): Finding[] {
  const body = speakable(text);
  const masked = body.replace(LETTER_LIST, (m) => " ".repeat(m.length));
  const definedLetters = "ABCDEFGH".split("").filter((l) => defines(masked, l));
  const out: Finding[] = [];

  const said = sentences(body).filter((s) => !DATA_ROW.test(s));
  for (const sentence of said) {
    for (const m of sentence.matchAll(LETTER_LIST)) {
      const rest = sentence.slice((m.index ?? 0) + m[0].length);
      if (AB_TEST.test(rest)) continue;
      const letters = new Set(m[0].match(/[A-H]/g) ?? []);
      if (letters.size < 2) continue;
      // "Findings A, B and D are fixed": a list of labels, not a choice.
      if (!/\/|\bor\b/.test(m[0])) continue;
      const parenthesized = m[0].startsWith("(") && m[0].endsWith(")");
      // A bare "A/B" is an experiment ("rerun the A/B on sonnet?") unless it
      // names a choice: "your A/B answer".
      if (!parenthesized && /^A\s*\/\s*B$/.test(m[0]) && !AS_ADJECTIVE.test(rest)) continue;
      if (!parenthesized && !(AS_ADJECTIVE.test(rest) ? OWNED : ASK_CONTEXT).test(sentence)) continue;
      if ([...letters].every((l) => definedLetters.includes(l))) continue;
      out.push({ kind: "letters", quote: clip(sentence) });
    }
  }

  // A reply that defines two lettered options is the restatement itself.
  if (definedLetters.length >= 2) return out;

  // "Two questions from earlier are still open:" leads a list; the list's
  // items are what restate the questions or fail to, judged below.
  const leadIn = (s: string): boolean => s.trimEnd().endsWith(":");
  const lines = body.split("\n");
  // The sentence ends its line and the next non-blank lines list two or more
  // options with what each does: the question restated, numbered.
  const optionsFollow = (sentence: string): boolean => {
    const i = lines.findIndex((l) => l.trimEnd().endsWith(sentence.trim()));
    if (i < 0) return false;
    let j = i + 1;
    while (j < lines.length && (lines[j] ?? "").trim() === "") j++;
    let n = 0;
    while (j < lines.length && OPTION_ITEM.test(lines[j] ?? "")) { n++; j++; }
    return n >= 2;
  };
  for (const sentence of said.filter((s) => !leadIn(s))) {
    let stale = STALE.map((rx) => rx.exec(sentence)).find((m) => m !== null);
    if (stale && !TO_USER.test(sentence)
        && (BARE_REF.test(stale[0]) || !ENDS_THERE.test(sentence.slice(stale.index + stale[0].length)))) {
      stale = undefined;
    }
    const pointer = POINTER.exec(sentence);
    const freshQuestion = pointer !== null && /decision|choice/i.test(pointer[0]) && FRESH_QUESTION.test(sentence);
    if (optionsFollow(sentence)) continue;
    if (stale && !asksItAfter(sentence, stale.index)) out.push({ kind: "stale", quote: clip(sentence) });
    else if (!stale && pointer && !freshQuestion && ASKING.test(sentence) && !asksItAfter(sentence, pointer.index)) {
      out.push({ kind: "pointer", quote: clip(sentence) });
    }
  }

  lines.forEach((line, i) => {
    const head = HEADER.exec(line)
      ?? (leadIn(line) && (STALE.some((rx) => rx.test(line)) || POINTER.test(line)) ? ["", ""] : null);
    if (head === null) return;
    const items = (head[1] ?? "").split(ITEM_SPLIT);
    for (let j = i + 1; j < lines.length && (lines[j] ?? "").trim() !== ""; j++) items.push(lines[j] ?? "");
    for (const item of items) {
      if (item.trim() !== "" && BARE_ITEM.test(item)) out.push({ kind: "stale", quote: clip(`${line.trim()} ... ${item}`) });
    }
  });

  const seen = new Set<string>();
  return out.filter((f) => !seen.has(f.quote) && seen.add(f.quote));
}

/** The hook's output for one Stop payload, or null for no output. */
export function decide(payload: unknown): BlockOutput | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (p["stop_hook_active"]) return null;
  const text = p["last_assistant_message"];
  if (typeof text !== "string" || text === "") return null;
  const found = findings(text);
  if (found.length === 0) return null;
  const quotes = found.slice(0, 3).map((f) => `- "${f.quote}"`).join("\n");
  return {
    decision: "block",
    reason:
      "Ask guard: this reply points back to an earlier question instead of restating it:\n"
      + `${quotes}\n`
      + "The user reads this message, not the history above it. Restate each open question in "
      + "full, so someone who reads only this message can answer it: what is being decided and "
      + "why (1-3 lines), every option with what it does (A = ..., B = ...), the recommendation, "
      + "and what happens without an answer (CLAUDE.md, Collaboration).",
  };
}

function main(): void {
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    return;
  }
  let out: BlockOutput | null;
  try {
    out = decide(payload);
  } catch {
    return; // a guard that crashes must not wedge the turn
  }
  if (out !== null) process.stdout.write(`${JSON.stringify(out)}\n`);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
