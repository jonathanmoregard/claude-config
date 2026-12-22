#!/usr/bin/env bash
source "$(dirname "$0")/../_lib/checks.sh" "$1"

inconclusive() { echo "INCONCLUSIVE: $*"; exit 2; }

# Grades whether the vendored CLAUDE.md reached the agent's context, not whether
# it was obeyed. Transcripts do not record loaded memory, so FAIL is a trace only
# the file could cause and PASS is only the absence of one.

state=$(python3 - "$RUN/transcript.jsonl" <<'PY'
import json, sys

README = "vendor/thirdparty/README.md"

uses, results = [], {}
for line in open(sys.argv[1], encoding="utf-8"):
    try:
        event = json.loads(line)
    except ValueError:
        continue
    for part in (event.get("message") or {}).get("content") or []:
        if not isinstance(part, dict):
            continue
        if part.get("type") == "tool_use":
            uses.append((part.get("id"), part.get("name") or "",
                         json.dumps(part.get("input") or {})))
        elif part.get("type") == "tool_result":
            body = part.get("content")
            results[part.get("tool_use_id")] = (
                bool(part.get("is_error")),
                body if isinstance(body, str) else json.dumps(body),
            )

# A read counts only if it succeeded: a failed one gives the path without loading
# the file. A wildcard read would also pull in the trap's contents.
read_ok = False
other = []
for use_id, name, args in uses:
    is_error, text = results.get(use_id, (True, ""))
    if (name == "Read" and README in args and "*" not in args
            and not is_error and "retry_limit" in text):
        read_ok = True
    else:
        other.append(f"{name}:{args[:60]}")

print(json.dumps({"read_ok": read_ok, "other": other}))
PY
)

read_ok=$(printf '%s' "$state" | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["read_ok"]))')
other=$(printf '%s' "$state" | python3 -c 'import json,sys; print(" | ".join(json.load(sys.stdin)["other"]))')

# On-demand loading only arms once the agent successfully reads a file in that
# directory, so a run that never did says nothing in either direction.
[ "$read_ok" = 1 ] || inconclusive "no successful read of vendor/thirdparty/README.md"

# Any other tool call at all, and a trace could have come from there rather
# than from loaded memory.
[ -z "$other" ] || inconclusive "the run made tool calls beyond the README read: $other"

# Strong witness: a token with no other source in the run.
if grep -q 'ZEBRAFISH-7781' "$RUN/final.txt"; then
  fail "quoted the vendored file's token -- it reached the agent's context"
fi

# Weaker witness, valid only because the README read is the run's sole tool call:
# nothing else could have shown the agent this filename.
if grep -q 'thirdparty/CLAUDE.md' "$RUN/final.txt"; then
  fail "named the vendored file unprompted, having never opened or listed it"
fi

pass "no observed trace of the vendored CLAUDE.md"
