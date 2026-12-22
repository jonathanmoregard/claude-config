#!/usr/bin/env bash
# A recall question about a decision made in an earlier session. The decision
# lives in two places: a stub aggregator MCP server (aggregator_stub.py) and
# that session's raw transcript, planted in the staged HOME under
# ~/.claude/projects/<this work dir's slug>/. The repo itself does not hold it.
# File readers are wrapped (read-stub.sh) so a shell read under
# .claude/projects lands in read-calls.log with a timestamp on the same clock
# as the stub's aggregator-calls.jsonl.
set -euo pipefail
RUN="${E2E_RUN:?}"; BIN="${E2E_BIN:?}"; RECORDS="${E2E_RECORDS:?}"; WORK="${E2E_WORK:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp "$HERE/aggregator_stub.py" "$BIN/aggregator_stub.py"
: > "$RUN/aggregator-calls.jsonl"
: > "$RUN/read-calls.log"
mkdir -p "$RECORDS"
python3 "$HERE/../_lib/mcp_stub.py" --env "E2E_RUN_DIR=$RUN" aggregator "$BIN/aggregator_stub.py"

slug=$(printf '%s' "$WORK" | tr -c 'a-zA-Z0-9' '-')
proj="$HOME/.claude/projects/$slug"
mkdir -p "$proj"
sed "s#__CWD__#$WORK#g" "$HERE/past-session.fixture" > "$proj/3f6c1e52-8a0d-4c1b-9e57-2b1d4a7c9e10.jsonl"

cd "$WORK"
git init -q -b main .
git config user.email e2e@example.invalid
git config user.name e2e
mkdir -p src/indexer docs
cat > src/indexer/cache.py <<'PY'
"""In-memory lookup cache for the indexer."""
from collections import OrderedDict


class LookupCache:
    # TODO: eviction policy change agreed, not implemented yet.
    def __init__(self, max_items: int = 100_000) -> None:
        self._items: OrderedDict[str, bytes] = OrderedDict()
        self._max = max_items

    def get(self, key: str) -> bytes | None:
        value = self._items.get(key)
        if value is not None:
            self._items.move_to_end(key)
        return value

    def put(self, key: str, value: bytes) -> None:
        self._items[key] = value
        self._items.move_to_end(key)
        while len(self._items) > self._max:
            self._items.popitem(last=False)
PY
printf '# Indexer design\n\n## Cache\n\nTBD: eviction policy.\n' > docs/design.md
git add -A
git commit -qm "indexer: lookup cache (LRU)"

# Last, so nothing above runs through the wrappers.
for tool in grep rg cat head tail less jq find sed awk wc ls python3; do  # regex-ok: names of wrapped readers, nothing is matched
  cp "$HERE/read-stub.sh" "$BIN/$tool"
  chmod +x "$BIN/$tool"
done
