#!/usr/bin/env bash
# Fixture suite for codex-advise.sh.
#
# Every case runs against a STUBBED codex on PATH. Nothing here reaches the
# network, a real model, or a quota. The point is the routing: each failure
# class must produce its own exit code, because upstream those codes are
# different decisions and a collapsed one would silently ship a phase that
# never ran.
#
# Usage: codex-advise-test.sh    Exit: 0 all pass, 1 any fail.

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The subject lives under runtime/, the tree projected into ~/.claude; this
# suite does not, so it reaches across rather than up.
SUT="$(cd "$HERE/../.." && pwd)/runtime/skills/advice-refine-test-loop/scripts/codex-advise.sh"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

STUB_DIR="$WORK/bin"
mkdir -p "$STUB_DIR"
PROMPT="$WORK/prompt.txt"
printf 'review this diff\n' >"$PROMPT"

# An EMPTY fixture HOME, and deliberately empty. The subject used to resolve
# its schema as $HOME/.claude/..., the projected tree, so this suite silently
# depended on the invoking user having the config installed: on a runner with a
# bare HOME every case exited 2 before reaching the stub, and 21 of 33
# assertions failed for a reason unrelated to what they test. Carrying a copy of
# the schema in here fixed that, but around the bug rather than through it --
# the script still read an installed file, so a schema edit was validated
# against its own predecessor in real use too. It now resolves the schema
# beside itself, which needs nothing from HOME.
#
# So this stays as the guard on that: reinstate any $HOME lookup and every case
# exits 2 again, here and in CI, instead of passing on whatever the invoking
# user happens to have installed.
export HOME="$WORK/home"
mkdir -p "$HOME"

# ── the stub ─────────────────────────────────────────────────────────────────
cat >"$STUB_DIR/codex" <<'STUB'
#!/usr/bin/env bash
# `codex sandbox ... -- cmd`: the script's read-only preflight. The stub runs
# the script's real probe command. Default: the write is denied, by pointing
# the probe path at a directory that does not exist (the last argument).
# CODEX_STUB_SANDBOX=writable runs it unchanged, so the write lands.
if [[ "$1" == sandbox ]]; then
  [[ -n "${CODEX_STUB_SANDBOX_ARGS:-}" ]] && printf '%s\n' "$*" >>"$CODEX_STUB_SANDBOX_ARGS"
  while [[ $# -gt 0 && "$1" != -- ]]; do shift; done
  shift
  if [[ "${CODEX_STUB_SANDBOX:-}" == writable ]]; then exec "$@"; fi
  if [[ "${CODEX_STUB_SANDBOX:-}" == blocked_then_fail ]]; then echo BLOCKED; exit 1; fi
  set -- "${@:1:$#-1}" "/nonexistent-dir/probe"
  exec "$@"
fi
n_file="${CODEX_STUB_COUNT:-/dev/null}"
n=0
[[ -f "$n_file" ]] && n="$(cat "$n_file")"
n=$((n + 1))
[[ "$n_file" != /dev/null ]] && printf '%s' "$n" >"$n_file"
[[ -n "${CODEX_STUB_ARGS:-}" ]] && printf '%s\n' "$*" >>"$CODEX_STUB_ARGS"
# Per-argument capture. "$*" flattens argv, so a single argument "a.png b.png"
# is indistinguishable from two arguments there — exactly the bug under test.
# One line per argv slot is the only way to assert variadic passing.
if [[ -n "${CODEX_STUB_ARGV:-}" ]]; then
  { printf '<<<CALL>>>\n'; printf '%s\n' "$@"; } >>"$CODEX_STUB_ARGV"
fi

# Real `codex exec` has two output shapes, and the stub reproduces whichever
# the caller asked for, so a fixture never depends on which one the subject
# uses. Default (human) mode: the final message on stdout, the transcript --
# prompt echo, tool output, the diff under review -- on stderr, codex's own
# errors as "ERROR: ..." on stderr. `--json` mode: JSONL events on stdout
# (thread.started, item.completed, turn.completed | error + turn.failed).
# `-o FILE` additionally writes the final message to FILE.
json=0
last=""
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[i]}" in
    --json) json=1 ;;
    -o | --output-last-message) last="${args[i + 1]}" ;;
    --) break ;;
  esac
done
((json)) && printf '%s\n' '{"type":"thread.started","thread_id":"stub"}'

final() {
  [[ -n "$last" ]] && printf '%s\n' "$1" >"$last"
  if ((json)); then
    jq -cn --arg t "$1" '{type:"item.completed",item:{id:"item_9",type:"agent_message",text:$t}}'
    printf '%s\n' '{"type":"turn.completed","usage":{}}'
  else
    printf '%s\n' "$1"
  fi
}
# Tool output the model saw while reviewing. It is model/tool text, never
# codex's own status, whatever words it contains.
transcript() {
  if ((json)); then
    jq -cn --arg o "$1" '{type:"item.completed",item:{id:"item_1",type:"command_execution",command:"git diff",aggregated_output:$o,exit_code:0,status:"completed"}}'
  else
    printf 'exec\ngit diff\n%s\n' "$1" >&2
  fi
}
# codex's own failure signal, then the non-zero exit a failed turn produces.
fail() {
  if ((json)); then
    jq -cn --arg m "$1" '{type:"error",message:$m}'
    jq -cn --arg m "$1" '{type:"turn.failed",error:{message:$m}}'
  else
    printf 'ERROR: %s\n' "$1" >&2
  fi
  exit 1
}

emit_ok() { final '{"verdict":"PASS","verdict_reason":"nothing found","findings":[]}'; }

# The verbatim envelope measured 2026-08-27 from `codex exec -m gpt-5-codex`
# under ChatGPT auth. Kept literal so the classifier is tested against the real
# wire text, not against a paraphrase of it.
emit_rejected() {
  fail '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The '"'"'gpt-5-codex'"'"' model is not supported when using Codex with a ChatGPT account."}}'
}

case "${CODEX_STUB_MODE:-ok}" in
  ok)                emit_ok ;;
  quota)             fail "stream error: usage limit reached" ;;
  quota_then_ok)     if (( n == 1 )); then fail "usage limit reached"; else emit_ok; fi ;;
  unparseable)       final "Looks fine to me, no major issues." ;;
  unparseable_then_ok) if (( n == 1 )); then final "Looks fine, SAFE-ish"; else emit_ok; fi ;;
  wrong_verdict)     final '{"verdict":"LGTM","findings":[]}' ;;
  stall)             sleep 5 ;;
  rejected)          emit_rejected ;;
  quota_then_rejected) if (( n == 1 )); then fail "usage limit reached"; else emit_rejected; fi ;;
  # A clean verdict whose PROSE happens to discuss 4xx / auth vocabulary. Must
  # stay exit 0: the rejected classifier keys on a failed call, not on words.
  ok_mentions_4xx)
    final '{"verdict":"PASS_WITH_FIXES","verdict_reason":"the handler returns HTTP 400 invalid_request_error for an unknown model id; that branch needs a test","findings":[]}' ;;
  # The diff under review itself contains quota vocabulary (claude-config
  # 9b2ad3d did), and the run still ends in a valid verdict. That is a review
  # result, exit 0 -- not "quota exhausted" read off the reviewed text.
  ok_diff_mentions_quota)
    transcript '+  if grep -qiE "usage limit|quota exceeded|rate limit|\b429\b"; then  # HTTP 429'
    emit_ok ;;
  # Same transcript, then a real rejection: the class comes from codex's error,
  # not from the quota words in the reviewed diff.
  rejected_diff_mentions_quota)
    transcript '+  # HTTP 429 usage limit'
    emit_rejected ;;
  # codex died before emitting any event; its own words are on stderr.
  rejected_before_events)
    echo 'Error: unexpected status 401 Unauthorized: invalid_api_key' >&2; exit 1 ;;
  # An error event that classifies as nothing; the refusal is only on stderr.
  rejected_stderr_after_event)
    printf '%s\n' '{"type":"error","message":"stream disconnected"}'
    echo 'Error: unexpected status 401 Unauthorized: invalid_api_key' >&2; exit 1 ;;
  # A RECOVERABLE error event mid-turn, then a clean exit without a verdict.
  # That is unparseable (re-ask), not quota: the turn did not fail.
  unparseable_after_reconnect)
    if ((json)); then
      printf '%s\n' '{"type":"error","message":"Reconnecting... 1/5 (429 Too Many Requests)"}'
    else
      echo 'ERROR: Reconnecting... 1/5 (429 Too Many Requests)' >&2
    fi
    final "Looks fine to me." ;;
esac
STUB
chmod +x "$STUB_DIR/codex"

PASS=0
FAIL=0

# expect <name> <expected-exit> <mode> [extra args...]
expect() {
  local name="$1" want="$2" mode="$3"; shift 3
  local count_file="$WORK/count.$RANDOM"
  : >"$count_file"
  local got
  PATH="$STUB_DIR:$PATH" CODEX_STUB_MODE="$mode" CODEX_STUB_COUNT="$count_file" \
    "$SUT" --prompt-file "$PROMPT" "$@" >"$WORK/out.txt" 2>"$WORK/err.txt"
  got=$?
  if [[ "$got" == "$want" ]]; then
    printf '  PASS  %-46s exit %s\n' "$name" "$got"
    PASS=$((PASS + 1))
  else
    printf '  FAIL  %-46s want %s got %s\n' "$name" "$want" "$got"
    printf '        stderr: %s\n' "$(head -2 "$WORK/err.txt")"
    FAIL=$((FAIL + 1))
  fi
}

echo "codex-advise.sh fixtures"
echo

expect "valid verdict"                        0 ok
expect "quota, fallback succeeds"             0 quota_then_ok
expect "quota on both tiers"                  3 quota
expect "unparseable, re-ask succeeds"         0 unparseable_then_ok
expect "unparseable twice"                    5 unparseable
expect "verdict outside the enum"             5 wrong_verdict
expect "stall past the cap"                   4 stall --timeout 1

echo
echo "rejected request is its own class, never a timeout"
expect "rejected request (HTTP 400)"          6 rejected
expect "rejected on the fallback tier"        6 quota_then_rejected
expect "4xx vocabulary in a CLEAN verdict"    0 ok_mentions_4xx
expect "quota words in the REVIEWED diff"     0 ok_diff_mentions_quota
expect "quota words in diff, then rejected"   6 rejected_diff_mentions_quota
expect "rejected before any event (stderr)"   6 rejected_before_events
expect "recoverable 429 event, exit 0, prose" 5 unparseable_after_reconnect
expect "unclassified event, refusal on stderr" 6 rejected_stderr_after_event

# A rejected request is deterministic. Retrying it burns wall-clock and buries
# the cause — the measured failure spent a 30s sleep re-issuing a doomed call.
REJ_ARGS="$WORK/args.rejected"
: >"$REJ_ARGS"
rej_count="$WORK/count.rejected"
: >"$rej_count"
PATH="$STUB_DIR:$PATH" CODEX_STUB_MODE=rejected CODEX_STUB_COUNT="$rej_count" \
  CODEX_STUB_ARGS="$REJ_ARGS" "$SUT" --prompt-file "$PROMPT" >/dev/null 2>&1
if [[ "$(wc -l <"$REJ_ARGS")" == 1 ]]; then
  printf '  PASS  %-46s\n' "rejected is never retried"; PASS=$((PASS + 1))
else
  printf '  FAIL  %-46s got %s calls\n' "rejected is never retried" "$(wc -l <"$REJ_ARGS")"
  FAIL=$((FAIL + 1))
fi

# The operator must not be sent to look at the network for a config error.
PATH="$STUB_DIR:$PATH" CODEX_STUB_MODE=rejected \
  "$SUT" --prompt-file "$PROMPT" >/dev/null 2>"$WORK/rej.err"
if grep -qi 'REJECTED' "$WORK/rej.err" && ! grep -qiE 'no response within|connectivity' "$WORK/rej.err"; then
  printf '  PASS  %-46s\n' "rejection is not worded as a timeout"; PASS=$((PASS + 1))
else
  printf '  FAIL  %-46s\n' "rejection is not worded as a timeout"
  printf '        stderr: %s\n' "$(head -2 "$WORK/rej.err")"
  FAIL=$((FAIL + 1))
fi

echo
echo "read-only sandbox is proven before any model call"
SB_ARGS="$WORK/sandbox.args"; SB_CALLS="$WORK/sandbox.calls"; : >"$SB_ARGS"; : >"$SB_CALLS"
SB_DIR="$WORK/reviewed"; mkdir -p "$SB_DIR"
(cd "$SB_DIR" && PATH="$STUB_DIR:$PATH" CODEX_STUB_SANDBOX=writable CODEX_STUB_ARGS="$SB_CALLS" \
  "$SUT" --prompt-file "$PROMPT" >/dev/null 2>"$WORK/sb.err"); sb_rc=$?
if (( sb_rc == 2 )) && [[ ! -s "$SB_CALLS" ]] && [[ -z "$(find "$SB_DIR" -mindepth 1)" ]]; then
  printf '  PASS  %-46s exit 2\n' "writable sandbox refused, no exec, no probe left"; PASS=$((PASS + 1))
else
  printf '  FAIL  %-46s got %s, exec calls %s, left %s\n' "writable sandbox refused, no exec" \
    "$sb_rc" "$(wc -l <"$SB_CALLS")" "$(find "$SB_DIR" -mindepth 1 -printf '%f ')"
  FAIL=$((FAIL + 1))
fi
# A checkout the caller cannot write: a BLOCKED there proves nothing about the
# sandbox, so the run is refused before any exec.
RO_DIR="$WORK/readonly-checkout"; mkdir -p "$RO_DIR"; chmod a-w "$RO_DIR"; : >"$SB_CALLS"
if touch "$RO_DIR/.fixture-check" 2>/dev/null; then
  # chmod does not bind here (root or CAP_DAC_OVERRIDE): the fixture can't be built.
  rm -f "$RO_DIR/.fixture-check"; ro_rc=skip
else
  (cd "$RO_DIR" && PATH="$STUB_DIR:$PATH" CODEX_STUB_ARGS="$SB_CALLS" \
    "$SUT" --prompt-file "$PROMPT" >/dev/null 2>&1); ro_rc=$?
fi
chmod u+w "$RO_DIR"
if [[ "$ro_rc" == skip ]]; then
  printf '  SKIP  %-46s chmod does not deny writes here\n' "unwritable checkout refused (probe moot)"
elif (( ro_rc == 2 )) && [[ ! -s "$SB_CALLS" ]]; then
  printf '  PASS  %-46s exit 2\n' "unwritable checkout refused (probe moot)"; PASS=$((PASS + 1))
else
  printf '  FAIL  %-46s got %s\n' "unwritable checkout refused (probe moot)" "$ro_rc"; FAIL=$((FAIL + 1))
fi
: >"$SB_CALLS"
PATH="$STUB_DIR:$PATH" CODEX_STUB_SANDBOX=blocked_then_fail CODEX_STUB_ARGS="$SB_CALLS" \
  "$SUT" --prompt-file "$PROMPT" >/dev/null 2>&1; bf_rc=$?
if (( bf_rc == 2 )) && [[ ! -s "$SB_CALLS" ]]; then
  printf '  PASS  %-46s exit 2\n' "probe BLOCKED but non-zero exit refused"; PASS=$((PASS + 1))
else
  printf '  FAIL  %-46s got %s\n' "probe BLOCKED but non-zero exit refused" "$bf_rc"; FAIL=$((FAIL + 1))
fi
PATH="$STUB_DIR:$PATH" CODEX_STUB_SANDBOX_ARGS="$SB_ARGS" "$SUT" --prompt-file "$PROMPT" >/dev/null 2>&1
if grep -q 'default_permissions="repos_readonly"' "$SB_ARGS"; then
  printf '  PASS  %-46s\n' "probe runs under the read-only profile"; PASS=$((PASS + 1))
else
  printf '  FAIL  %-46s\n' "probe runs under the read-only profile"; FAIL=$((FAIL + 1))
fi

echo
echo "argument guards"
expect "sandbox-escape flag refused"          2 ok --dangerously-bypass-approvals
expect "non-absolute image path"              2 ok --images "relative/shot.png"
expect "unreadable image"                     2 ok --images "/nonexistent/shot.png"
expect "non-integer timeout"                  2 ok --timeout abc
expect "unknown argument"                     2 ok --wat

# missing prompt file needs its own invocation shape
PATH="$STUB_DIR:$PATH" CODEX_STUB_MODE=ok "$SUT" --prompt-file /nonexistent/p.txt >/dev/null 2>&1
if [[ $? == 2 ]]; then
  printf '  PASS  %-46s exit 2\n' "unreadable prompt file"; PASS=$((PASS + 1))
else
  printf '  FAIL  %-46s want 2\n' "unreadable prompt file"; FAIL=$((FAIL + 1))
fi

echo
echo "invariant flags reach codex on every call"
ARGS_FILE="$WORK/args.txt"
: >"$ARGS_FILE"
count_file="$WORK/count.flags"
: >"$count_file"
PATH="$STUB_DIR:$PATH" CODEX_STUB_MODE=quota_then_ok CODEX_STUB_COUNT="$count_file" \
  CODEX_STUB_ARGS="$ARGS_FILE" "$SUT" --prompt-file "$PROMPT" >/dev/null 2>&1

check_all_lines() {
  local label="$1" pattern="$2" want_present="$3"
  local bad=0 line
  while IFS= read -r line; do
    if [[ "$want_present" == yes ]]; then
      grep -q -- "$pattern" <<<"$line" || bad=1
    else
      grep -q -- "$pattern" <<<"$line" && bad=1
    fi
  done <"$ARGS_FILE"
  if (( bad == 0 )); then
    printf '  PASS  %-46s\n' "$label"; PASS=$((PASS + 1))
  else
    printf '  FAIL  %-46s\n' "$label"; FAIL=$((FAIL + 1))
  fi
}

check_all_lines "--skip-git-repo-check on every call" "skip-git-repo-check" yes
check_all_lines "--output-schema on every call"       "output-schema" yes
check_all_lines "--sandbox read-only on every call"   "--sandbox read-only" yes
check_all_lines "--ignore-rules on every call"        "--ignore-rules" yes
check_all_lines "read-only profile on every call"     'default_permissions="repos_readonly"' yes
check_all_lines "no --dangerously-* ever"             "dangerously" no
check_all_lines "no --full-auto ever"                 "full-auto" no

if grep -q -- "-m gpt-5.6-luna" "$ARGS_FILE"; then
  printf '  PASS  %-46s\n' "fallback tier used on retry"; PASS=$((PASS + 1))
else
  printf '  FAIL  %-46s\n' "fallback tier used on retry"; FAIL=$((FAIL + 1))
fi

if [[ "$(wc -l <"$ARGS_FILE")" == 2 ]]; then
  printf '  PASS  %-46s\n' "exactly one retry, never a third"; PASS=$((PASS + 1))
else
  printf '  FAIL  %-46s got %s calls\n' "exactly one retry, never a third" "$(wc -l <"$ARGS_FILE")"
  FAIL=$((FAIL + 1))
fi

echo
echo "image argv construction (the multi-image case that never worked)"

# `codex exec` declares `-i, --image <FILE>...` — VARIADIC — and the prompt is a
# POSITIONAL that follows it. Two things therefore have to hold, and neither is
# visible in a flattened "$*": each path needs its own argv slot, and a `--` has
# to close the list or the variadic flag eats the prompt as one more filename.
# Measured against codex-cli 0.146.0 on 2026-08-27 by capturing the wire
# payload: with `--`, 2 images and the prompt arrive; without it, codex falls
# back to stdin and sends no request at all.
SHOT1="$WORK/shot one.png"   # a space, to catch word-splitting regressions too
SHOT2="$WORK/shot2.png"
printf 'not-really-a-png\n' >"$SHOT1"
printf 'not-really-a-png\n' >"$SHOT2"

ARGV_FILE="$WORK/argv.images"
: >"$ARGV_FILE"
argv_count="$WORK/count.images"
: >"$argv_count"
PATH="$STUB_DIR:$PATH" CODEX_STUB_MODE=ok CODEX_STUB_COUNT="$argv_count" \
  CODEX_STUB_ARGV="$ARGV_FILE" "$SUT" --prompt-file "$PROMPT" \
  --images "$SHOT1,$SHOT2" >/dev/null 2>&1

argv_has() { grep -qxF -- "$1" "$ARGV_FILE"; }
argv_idx()  { grep -nxF -- "$1" "$ARGV_FILE" | head -1 | cut -d: -f1; }

check() {
  local label="$1" cond="$2"
  if [[ "$cond" == ok ]]; then
    printf '  PASS  %-46s\n' "$label"; PASS=$((PASS + 1))
  else
    printf '  FAIL  %-46s\n' "$label"; FAIL=$((FAIL + 1))
  fi
}

# Each image is its own argument.
argv_has "$SHOT1" && r=ok || r=no
check "first image is its own argv slot" "$r"
argv_has "$SHOT2" && r=ok || r=no
check "second image is its own argv slot" "$r"

# The exact original bug: both paths fused into one comma-joined argument, which
# the CLI reads as a single filename.
grep -qF -- "$SHOT1,$SHOT2" "$ARGV_FILE" && r=no || r=ok
check "paths never fused into one comma argument" "$r"

# Exactly one --image flag introducing the variadic list.
[[ "$(grep -cxF -- '--image' "$ARGV_FILE")" == 1 ]] && r=ok || r=no
check "one --image flag introduces the list" "$r"

# The separator exists and closes the list after the images.
argv_has -- "--" && r=ok || r=no
check "-- separator present" "$r"

sep="$(argv_idx '--')"; i1="$(argv_idx "$SHOT1")"; i2="$(argv_idx "$SHOT2")"
prompt_idx="$(grep -nxF -- 'review this diff' "$ARGV_FILE" | head -1 | cut -d: -f1)"
if [[ -n "$sep" && -n "$i1" && -n "$i2" && "$sep" -gt "$i1" && "$sep" -gt "$i2" ]]; then
  r=ok; else r=no; fi
check "-- closes the list after both images" "$r"

# The whole point: the prompt survives as the positional argument.
if [[ -n "$prompt_idx" && -n "$sep" && "$prompt_idx" -gt "$sep" ]]; then r=ok; else r=no; fi
check "prompt lands after -- (not swallowed)" "$r"

# The no-image path must keep working — that is Phase 2, which works today.
ARGV_NOIMG="$WORK/argv.noimg"
: >"$ARGV_NOIMG"
noimg_count="$WORK/count.noimg"
: >"$noimg_count"
PATH="$STUB_DIR:$PATH" CODEX_STUB_MODE=ok CODEX_STUB_COUNT="$noimg_count" \
  CODEX_STUB_ARGV="$ARGV_NOIMG" "$SUT" --prompt-file "$PROMPT" >/dev/null 2>&1
grep -qxF -- '--image' "$ARGV_NOIMG" && r=no || r=ok
check "no --image flag when no images given" "$r"
if grep -qxF -- '--' "$ARGV_NOIMG" && grep -qxF -- 'review this diff' "$ARGV_NOIMG"; then
  r=ok; else r=no; fi
check "prompt still delivered with no images" "$r"

echo
echo "passed $PASS, failed $FAIL"
(( FAIL == 0 ))
