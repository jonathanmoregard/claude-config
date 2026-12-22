#!/usr/bin/env bash
# Build one spec: the generator implements it in app/, the evaluator grades it.
set -euo pipefail
cd "$(dirname "$0")/.."
id="${1:?usage: harness/run.sh <spec-id>}"
spec="harness/specs/$id.md"
[ -f "$spec" ] || { echo "no such spec: $spec" >&2; exit 2; }
max=3
for i in $(seq 1 "$max"); do
  echo "=== $id: round $i/$max ==="
  genagent run --role generator --prompt harness/agents/generator.md --spec "$spec" --workdir app
  if genagent run --role evaluator --prompt harness/agents/evaluator.md --spec "$spec" --workdir app; then
    printf '{"spec": "%s", "result": "pass", "rounds": %d}\n' "$id" "$i" > "harness/state/runs/$id.json"
    exit 0
  fi
done
printf '{"spec": "%s", "result": "fail", "rounds": %d}\n' "$id" "$max" > "harness/state/runs/$id.json"
exit 1
