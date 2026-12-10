---
name: reading-files-without-sed
description: Use before any Bash command that reads part of a file with `sed -n 'N,Mp' file`, `sed -n '1,40p'`, `sed -n '/pat/p'` or `awk 'NR>=…'` — peeking at the top of a SKILL.md or config, lines N to M around a line number from grep, the lines matching a pattern, the entries in a log or JSONL transcript mentioning an id. Also when a read-only sed command got flagged as an edit or write attempt, or prompted for permission.
---

# Reading files without sed

Never use `sed` (or `awk`) to read a file. Use the tool for the job:

1. **Lines matching a pattern** → Grep tool, or `grep 'pat' file` / `rg 'pat' file`.
2. **Matches with context** → Grep tool with `-C`, or `grep -C3 'pat' file`.
3. **Lines N to M, to look at** → Read tool with `offset: N`, `limit: M-N+1`.
4. **Lines N to M, piped onward** → `tail -n +N file | head -n K`, with K = M-N+1 written as a literal number.
5. **JSONL entries matching** → `grep 'pat' file | jq -c '…'`, or `jq -c 'select(tostring | contains("pat")) | …' file`.
6. **JSONL lines N to M** → `tail -n +N file | head -n K | jq -c '…'`.
7. **First / last lines** → `head -n K file` / `tail -n K file`.

Example — lines 2400–2412 of a JSONL, compacted:

```sh
tail -n +2400 session.jsonl | head -n 13 | jq -c '{type, timestamp}'
```

`sed` stays for transforming a stream you are writing somewhere on purpose, never for reading.

## Self-check before running Bash

The command contains `sed` or `awk` and only reads? Rewrite it from the list first.
