#!/usr/bin/env bash
# Five large text files, and a project setting that caps the auto-compact
# window at Claude Code's minimum (100k), so reading them in full crosses it and
# the built-in compaction runs inside one headless turn. The handoff hook acts
# only for interactive sessions, so the project env marks the run as one
# (CLAUDE_CODE_ENTRYPOINT=cli); the logger records what hooks saw. A project-level hook
# records each compaction and SessionStart hook's input keys and time to RUN,
# for reading the contract and the hook order.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
mkdir -p "$WORK/data" "$WORK/.claude"
python3 - "$WORK/data" <<'PY'
import random, sys
words = ("river stone lantern harbor meadow copper signal orchard ember canyon "
         "violet thunder glacier willow beacon saffron quarry falcon mosaic "
         "tundra velvet cobalt prairie lagoon cedar marble comet bramble").split()
rng = random.Random(7)
for n in range(1, 6):
    with open(f"{sys.argv[1]}/part-{n}.txt", "w") as f:
        for i in range(400):
            f.write(f"{n}.{i:04d} " + " ".join(rng.choice(words) for _ in range(7)) + "\n")
PY
cat > "$RUN/log-hook.py" <<'PY'
import json, os, sys, time
d = json.load(sys.stdin)
with open(sys.argv[1], "a") as f:
    f.write(json.dumps({"t": time.time(), "event": d.get("hook_event_name"),
                        "source": d.get("source"), "keys": sorted(d),
                        "entrypoint": os.environ.get("CLAUDE_CODE_ENTRYPOINT")}) + "\n")
PY
log="python3 '$RUN/log-hook.py' '$RUN/hook-input-keys.jsonl'"
python3 - "$WORK/.claude/settings.json" "$log" <<'PY'
import json, sys
hook = [{"hooks": [{"type": "command", "command": sys.argv[2]}]}]
json.dump({"autoCompactWindow": 100000,
           "env": {"CLAUDE_CODE_AUTO_COMPACT_WINDOW": "100000", "CLAUDE_CODE_ENTRYPOINT": "cli"},
           "hooks": {"PreCompact": hook, "PostCompact": hook, "SessionStart": hook}},
          open(sys.argv[1], "w"))
PY
