# Permission Friction Ledger

A record of every permission prompt Claude Code shows you, so you can tell
which prompts guard something real and which are configuration friction.
Transcripts do not contain permission events at all — only tool calls that
already succeeded — so this has to be captured live.

**Capture only.** Nothing here edits `settings.json` or proposes changes; the
analysis is the jq one-liners below, run when you want them. (A nightly model
pass that turned recurring prompts into proposals ran here until 2026-12; it
was removed as more machinery than the ranking below.)

## Capture

`hook.py`, registered on the `PermissionRequest` and `PermissionDenied` hook
events with matcher `*` and `timeout: 5`. Fires when a prompt is about to be
shown (no allow/deny rule matched) and when you decline. Appends one JSON line
per event to a monthly ledger file. Never blocks, never decides, always exits
0 — a ledger fault must not change a permission outcome. Subagent-originated
prompts are captured too, because `agent_id`/`agent_type` are in the hook
payload's base fields. Credential-shaped strings in the stored tool input are
redacted before they are written.

Registered as `python3 -S -E $HOME/.claude/permission-ledger/hook.py`. Of the
~150 ms a permission dialog costs, ~80 ms is bare interpreter startup; `-S`
skips `site` processing and `-E` ignores `PYTHONPATH`, which is free and safe
because `hook.py` is stdlib-only.

## Where things live

Code and state live apart. The runtime projection mounts `~/.claude`
read-only, so anything written while the ledger runs has to sit outside it.

```
~/.claude/permission-ledger/hook.py   the capture hook, read-only under the projection
~/.local/state/permission-ledger/     state, writable ($PERMISSION_LEDGER_DIR)
├── YYYY-MM.jsonl      the ledger, one month per file, 0600
└── hook-errors.log    anything the hook swallowed
```

The state directory is `0700`; ledger files are `0600`.

## Inspecting it

```sh
# top friction, this month
jq -r .pattern_key ~/.local/state/permission-ledger/$(date +%Y-%m).jsonl | sort | uniq -c | sort -rn | head -20

# what fired today
grep "$(date +%F)" ~/.local/state/permission-ledger/$(date +%Y-%m).jsonl | jq -c '{ts,tool_name,pattern_key,event}'

# what you actually declined
jq -c 'select(.event=="denied") | {ts,pattern_key,reason}' ~/.local/state/permission-ledger/*.jsonl

# did the hook ever fail
cat ~/.local/state/permission-ledger/hook-errors.log
```

## Retention

The ledger rotates monthly by filename and nothing deletes it. Deleting any of
it at any time is safe — it only costs you history:

```sh
find ~/.local/state/permission-ledger -name '*.jsonl' -mtime +180 -delete
```

## Switching it off

Remove the two `permission-ledger/hook.py` entries (`PermissionRequest`,
`PermissionDenied`) from `runtime/settings.json` in a claude-config worktree.
