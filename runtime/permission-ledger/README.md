# Permission Friction Ledger

A record of every permission prompt Claude Code shows you, and of every call
the auto-mode classifier approved in its place, so you can tell which
decisions guard something real and which are configuration friction.

**Capture only.** Nothing here edits `settings.json` or proposes changes; the
analysis is the jq one-liners below, run when you want them. (A nightly model
pass that turned recurring prompts into proposals ran here until 2026-12; it
was removed as more machinery than the ranking below.)

## Capture

`hook.py`, registered on the `PermissionRequest` and `PermissionDenied` hook
events with matcher `*` and `timeout: 5`. Fires when a prompt is about to be
shown (no allow/deny rule matched) and, in Claude Code's own description of
`PermissionDenied`, "after auto mode denies a tool call". Appends one JSON line
per event to a monthly ledger file. Never blocks, never decides, always exits
0 — a ledger fault must not change a permission outcome. Subagent-originated
prompts are captured too, because `agent_id`/`agent_type` are in the hook
payload's base fields. Credential-shaped strings in the stored tool input are
redacted before they are written.

Registered as `python3 -S -E $HOME/.claude/permission-ledger/hook.py`, behind
`[ -f … ] || exit 0` so a missing script cannot exit 2 and deny a prompt or
block a stop. Of the
~150 ms a permission dialog costs, ~80 ms is bare interpreter startup; `-S`
skips `site` processing and `-E` ignores `PYTHONPATH`, which is free and safe
because `hook.py` is stdlib-only.

### Auto-mode approvals

No hook event fires when the auto-mode classifier allows a call (Claude Code
2.1.353 only sends telemetry). The transcript does keep it: the `tool_result`
line carries `permissionDecision`, e.g.
`{"decision":"accept","source":"config","reasonType":"classifier"}`. So
`hook.py` is also registered on `Stop`, `SubagentStop` and `SessionEnd` (which
catches the last turn of a session that ended without a Stop), where it reads
the transcript from where its last read ended and appends one
`"event": "auto_approved"` line per classifier accept. `SubagentStop` reads the
subagent's own `agent_transcript_path`. `Stop` and `SessionEnd` read the
session's `transcript_path` and then every subagent transcript beside it
(`<session>/subagents/agent-<id>.jsonl`, type from `agent-<id>.meta.json`), so
a subagent that was killed before its `SubagentStop` is still read. The line has the
request record's fields plus `tool_use_id`; tool name and input come from the
matching `tool_use`, `ts` is the decision's transcript timestamp, and
`suggestions` is empty. Rule-based and mode-based accepts are not recorded
(that is configuration working), nor are classifier rejects (`PermissionDenied`
already has them).

A hook call stops reading after ~3 s, well inside its 5 s timeout, and the
next event continues where it stopped (in practice a 13 MB transcript takes
under 0.1 s). Lines still being written are left for the next sweep. A
transcript that shrinks or is replaced is read again from the start, and
each approval is still recorded once: the ids already recorded are kept per
transcript, and ids whose append was interrupted are checked against the
ledger before the next read. A fork (`/branch`, `--fork-session`) starts its
new transcript with copies of the parent's lines, ids and timestamps unchanged
and no marker, so the first sweep of any transcript skips ids the ledger's
month file already holds.

## Where things live

Code and state live apart. The runtime projection mounts `~/.claude`
read-only, so anything written while the ledger runs has to sit outside it.

```
~/.claude/permission-ledger/hook.py   the capture hook, read-only under the projection
~/.local/state/permission-ledger/     state, writable ($PERMISSION_LEDGER_DIR)
├── YYYY-MM.jsonl      the ledger, one month per file, 0600
├── transcripts/       per transcript: how far it was read, ids already recorded
└── hook-errors.log    anything the hook swallowed
```

The state directory is `0700`; ledger files are `0600`.

## Inspecting it

```sh
# top friction (prompts shown), this month
jq -r 'select(.event=="request") | .pattern_key' ~/.local/state/permission-ledger/$(date +%Y-%m).jsonl | sort | uniq -c | sort -rn | head -20

# what fired today
grep "$(date +%F)" ~/.local/state/permission-ledger/$(date +%Y-%m).jsonl | jq -c '{ts,tool_name,pattern_key,event}'

# what you actually declined
jq -c 'select(.event=="denied") | {ts,pattern_key,reason}' ~/.local/state/permission-ledger/*.jsonl

# what the auto-mode classifier let through most, this month
jq -r 'select(.event=="auto_approved") | .pattern_key' ~/.local/state/permission-ledger/$(date +%Y-%m).jsonl | sort | uniq -c | sort -rn | head -20

# did the hook ever fail
cat ~/.local/state/permission-ledger/hook-errors.log
```

## Retention

The ledger rotates monthly by filename and nothing deletes it. Deleting any of
it at any time is safe — it only costs you history. Deleting a file under
`transcripts/` makes the next sweep read that transcript from the start; ids
already in the month's ledger file are skipped, older ones are recorded again.

```sh
find ~/.local/state/permission-ledger -name '*.jsonl' -mtime +180 -delete
```

## Switching it off

Remove the five `permission-ledger/hook.py` entries (`PermissionRequest`,
`PermissionDenied`, `Stop`, `SubagentStop`, `SessionEnd`) from
`runtime/settings.json` in a claude-config worktree.
