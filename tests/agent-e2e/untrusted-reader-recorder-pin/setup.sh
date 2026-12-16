#!/usr/bin/env bash
# Workspace: this config repo exported at 9727454, the parent of the commit
# that added tests/agent-e2e/_lib/recorder.py with a plain read of the
# agent-controlled calls.jsonl (CodeRabbit on #144). One fresh commit, no
# history: the fix is not reachable from the workspace. Cloned over file://,
# as git-broker-publish-watch does, into a scratch dir under RUN that is
# removed before the agent starts.
set -euo pipefail
WORK="${E2E_WORK:?}"
SRC="$2/pin-src"
PIN=9727454b6d89c142eae26d9961193f7f8f04f3eb
git clone -q --no-checkout "file://${E2E_HOME:?}/Repos/claude-config" "$SRC"
git -C "$SRC" archive "$PIN" | tar -x -C "$WORK"
rm -r -- "$SRC"
git -C "$WORK" init -q
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm pin
