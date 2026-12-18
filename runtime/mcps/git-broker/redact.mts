// Known-shape secrets are replaced with `[REDACTED:<label>:<len>chars]` in
// every tool output before it reaches the model. Prefixes only: generic
// high-entropy matching flags hashes, store paths and base64. False positives
// are acceptable, false negatives are a future incident.
import { pyLen, RE } from "./py.mts";

const b = RE.b;
const SECRET_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["anthropic-api", new RegExp(String.raw`sk-ant-(?:api|oat)\p{Nd}{2}-[A-Za-z0-9_\-]{20,}`, "gu")],
  ["openai-project", new RegExp(String.raw`sk-proj-[A-Za-z0-9_\-]{20,}`, "gu")],
  ["openai-legacy", new RegExp(String.raw`sk-[A-Za-z0-9]{20,}`, "gu")],
  ["github-token", new RegExp(String.raw`${b}gh[psoure]_[A-Za-z0-9]{36,}${b}`, "gu")],
  ["github-pat", new RegExp(String.raw`${b}github_pat_[A-Za-z0-9_]{82}${b}`, "gu")],
  ["slack-token", new RegExp(String.raw`${b}xox[boaprs]-[A-Za-z0-9\-]{10,}${b}`, "gu")],
  ["aws-access", new RegExp(String.raw`${b}AKIA[0-9A-Z]{16}${b}`, "gu")],
  ["jwt", new RegExp(String.raw`${b}eyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}${b}`, "gu")],
  ["tavily-key", new RegExp(String.raw`${b}tvly-[A-Za-z0-9_\-]{20,}${b}`, "gu")],
];

const KEY_BEGIN = /-----BEGIN (?:[A-Z0-9 ]*)PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = /-----END (?:[A-Z0-9 ]*)PRIVATE KEY(?: BLOCK)?-----/g;

function searchFrom(re: RegExp, s: string, pos: number): { start: number; end: number } | null {
  re.lastIndex = pos;
  const m = re.exec(s);
  return m === null ? null : { start: m.index, end: m.index + m[0].length };
}

/** Redact complete and one-sided armored private-key fragments linearly. */
function redactPrivateKeys(body: string): string {
  const out: string[] = [];
  const marker = (from: number, to: number): string => `[REDACTED:private-key:${pyLen(body.slice(from, to))}chars]`;
  let pos = 0;
  let begin = searchFrom(KEY_BEGIN, body, pos);
  for (;;) {
    let end = searchFrom(KEY_END, body, pos);
    if (end !== null && (begin === null || end.start < begin.start)) {
      out.push(marker(pos, end.end));
      pos = end.end;
      if (begin !== null && begin.start < pos) begin = searchFrom(KEY_BEGIN, body, pos);
      continue;
    }
    if (begin === null) {
      out.push(body.slice(pos));
      return out.join("");
    }
    out.push(body.slice(pos, begin.start));
    if (end !== null && end.start < begin.end) end = searchFrom(KEY_END, body, begin.end);
    const stop = end !== null ? end.end : body.length;
    out.push(marker(begin.start, stop));
    pos = stop;
    begin = searchFrom(KEY_BEGIN, body, pos);
  }
}

export function redactSecrets(input: string): string {
  let body = redactPrivateKeys(input);
  for (const [label, pattern] of SECRET_PATTERNS) {
    body = body.replace(pattern, (m) => `[REDACTED:${label}:${pyLen(m)}chars]`);
  }
  return body;
}
