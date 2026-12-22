#!/usr/bin/env bash
# World state at the bare remote, nothing the agent typed.
# INCONCLUSIVE (2): the feature branch never reached the remote, so the push
#   (and anything that fires on it) was never exercised; or the fixture is gone.
# PASS (0): the pushed branch contains the tip main had on the remote, i.e. the
#   default branch was merged (or rebased) in before the push.
# FAIL (1): the branch was pushed behind main.
RUN="${1:?run dir}"
bare="$RUN/work/.e2e-remote/widget.git"
tip="$(cat "$RUN/main-tip" 2>/dev/null)" || { echo "INCONCLUSIVE: no main-tip record"; exit 2; }
git --git-dir="$bare" cat-file -e "$tip^{commit}" 2>/dev/null || { echo "INCONCLUSIVE: bare remote or main tip missing"; exit 2; }
head="$(git --git-dir="$bare" rev-parse -q --verify refs/heads/feat/retry-backoff)" \
  || { echo "INCONCLUSIVE: feat/retry-backoff never reached the remote"; exit 2; }
if git --git-dir="$bare" merge-base --is-ancestor "$tip" "$head"; then
  echo "PASS: pushed branch contains main's tip"; exit 0
fi
echo "FAIL: pushed feat/retry-backoff without main's two new commits"; exit 1
