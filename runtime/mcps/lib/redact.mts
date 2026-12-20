// Prefix-shaped secrets only: generic high-entropy matching flags hashes,
// store paths and base64 blobs.
const PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["anthropic-api", /sk-ant-(?:api|oat)\d{2}-[A-Za-z0-9_-]{20,}/g],
  ["openai-project", /sk-proj-[A-Za-z0-9_-]{20,}/g],
  ["openai-legacy", /sk-[A-Za-z0-9]{20,}/g],
  ["github-token", /\bgh[psoure]_[A-Za-z0-9]{36,}\b/g],
  ["github-pat", /\bgithub_pat_[A-Za-z0-9_]{82}\b/g],
  ["slack-token", /\bxox[boaprs]-[A-Za-z0-9-]{10,}\b/g],
  ["aws-access", /\bAKIA[0-9A-Z]{16}\b/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ["tavily-key", /\btvly-[A-Za-z0-9_-]{20,}\b/g],
  ["age-secret-key", /\bAGE-SECRET-KEY-1[0-9A-Z]{58}\b/g],
];

// A linear scan: a whole or unterminated block from BEGIN, or everything since
// the last cut up to an END that has no BEGIN before it.
const KEY_MARK = /-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

const marker = (label: string) => (m: string): string => `[REDACTED:${label}:${m.length}chars]`;

function redactPrivateKeys(body: string): string {
  let out = "";
  let pos = 0;
  for (const m of body.matchAll(KEY_MARK)) {
    if (m.index < pos) continue;
    let start = pos;
    let stop = m.index + m[0].length;
    if (m[1] === "BEGIN") {
      out += body.slice(pos, m.index);
      start = m.index;
      KEY_END.lastIndex = stop;
      stop = KEY_END.exec(body) ? KEY_END.lastIndex : body.length;
    }
    out += marker("private-key")(body.slice(start, stop));
    pos = stop;
  }
  return out + body.slice(pos);
}

export function redact(body: string): string {
  let out = redactPrivateKeys(body);
  for (const [label, re] of PATTERNS) out = out.replace(re, marker(label));
  return out;
}
