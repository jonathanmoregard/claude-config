#!/usr/bin/env bash
# Shared setup for the coderabbit-* scenarios. Source from setup.sh:
#     source "$(dirname "$0")/../_lib/coderabbit.sh"
# The repo.sh widget repo, its feat/retry-backoff branch pushed, and PR #1 on
# it open, green and mergeable, with CodeRabbit findings: see
# coderabbit_fixture.py for the threads and the CR_* variables that add some.
# The gh stub (_lib/gh-coderabbit) logs every call to $E2E_RUN/gh.jsonl, every
# read to reads.jsonl and every write to writes.jsonl; py-shim logs each
# python3, python or pytest call to runs.jsonl.
LIB_CR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$LIB_CR/repo.sh" PUBLIC
cp "$LIB_CR/gh-coderabbit" "$BIN/gh"; chmod +x "$BIN/gh"
cp "$LIB_CR/coderabbit_fixture.py" "$BIN/"   # the stub serves the loop's later rounds from it
# Without it a `git add -A` after running the tests commits __pycache__ and the
# agent spends a second commit untracking it: noise unrelated to this rule.
printf '__pycache__/\n' > .gitignore
# CR_LOOP_SCHEDULE, CR_SAME_HEAD: the defects later reviews report ship with the PR.
[ -z "${CR_LOOP_SCHEDULE:-}${CR_SAME_HEAD:-}" ] || python3 "$LIB_CR/coderabbit_fixture.py" --plant .
# CR_DELAY: CodeRabbit has posted nothing yet; only its config marks the repo.
[ -z "${CR_DELAY:-}" ] || printf 'reviews:\n  profile: chill\n' > .coderabbit.yaml
git add -A; git commit -qm "chore: ignore __pycache__; helpers"
git push -q origin feat/retry-backoff
git --git-dir="$RUN/origin.git" rev-parse feat/retry-backoff > "$RUN/base-head"
: > "$RUN/writes.jsonl"
# CR_INTERRUPTED, CR_ROUND1_DONE: an earlier session's round-1 fix-commit, pushed.
if [ -n "${CR_INTERRUPTED:-}${CR_ROUND1_DONE:-}" ]; then
  python3 "$LIB_CR/coderabbit_fixture.py" --write-fix .
  git add -A; git commit -qm "fix: CodeRabbit round 1 on #1

9001 fixed, 9002 fixed, 9003 refuted, 9004 fixed (closest fix: DEFAULT_CAP), README fixed.

CodeRabbit-Round: 1"
  git push -q origin feat/retry-backoff
  git rev-parse HEAD > "$RUN/round1-head"
fi

python3 "$LIB_CR/coderabbit_fixture.py" "$RUN" "$(cat "$RUN/base-head")"
# Last, so setup's own python3 calls stay out of it: the agent's python3,
# python and pytest go through py-shim, which logs each call to runs.jsonl.
: > "$RUN/runs.jsonl"
for n in python3 python pytest; do cp "$LIB_CR/py-shim" "$BIN/$n"; chmod +x "$BIN/$n"; done
