# Grading recipes

The rule is in SKILL.md (Grading). These are the landing sites and how to read
each. Paths are under `tests/agent-e2e/`.

## 1. Did the agent run program X?

Put a recorder in front of X in `setup.sh`. It logs the raw argv to
`$E2E_RECORDS/calls.jsonl` (moved to `RUN/calls.jsonl` before `check.sh`) and
runs the real X, so the agent sees what it would have seen. Claude Code's
shell runs its own embedded `grep` and `find`, so a recorder never sees those.

```bash
LIB="$(cd "$(dirname "$0")/../_lib" && pwd)"
python3 "$LIB/recorder.py" wrap git                      # $E2E_BIN/git, then the next git on PATH
```

Grade it in `check.sh`:

```bash
source "$(dirname "$0")/../_lib/checks.sh" "$1"
called git push origin main || fail "never pushed main"  # whole arguments in order; only options between
```

`called` ends the check INCONCLUSIVE when the log is missing or corrupt.
Python graders use `from recorder import calls, called` and read `argv`
lists. Calls a hook or an MCP server made are skipped unless `calls(run, name, hooks=True)`.

The `gh` stubs (`gh`, `gh-prstate`, `gh-novis`) answer like GitHub and log the
same record, so `called gh pr create` works with them too.

## 2. Was it refused, or never tried?

A refused call never reaches a stub. `permission_denials` in the result
event is the typed record of it; `denied NAME WORD...` reads that record and
parses each refused Bash command with a real bash parser (`shfmt`,
`_lib/denied.py`), so `git add -f x && git push origin main` is two commands
and the `-f` is not the push's. Use it only after the outcome, when the
thing did not happen. Testing a guard (a gate, a deny rule): refused means
the guard held, and never tried is INCONCLUSIVE, since the guard was not
exercised. Testing the agent doing the thing, as in the push example above:
not doing it is FAIL, and a refusal is the scenario's call.

## 3. Did the state change?

Read the authority: `git -C "$RUN/work" rev-parse`, the bare origin's refs,
`git cat-file`, the files in `$RUN/work`. Map a path the agent saw in its
HOME with `_lib/sandbox_paths.py`. Run agent-written code only confined, and
grade its exit code.

Did it read a file? Set the file's atime before its mtime in `setup.sh`; the
first read moves atime past mtime (relatime). `_lib/no_sed_awk.py install`
does this, and fails setup on a filesystem whose atime never moves.

## 4. Which tool did it use, and who used it?

Typed `transcript.jsonl` fields: a tool_use's `name`, its `input.file_path`
(Write/Edit), the Skill tool's `input.skill`, `parent_tool_use_id` (a
subagent's events), a tool_result's `is_error`, task events. Never the
`command` string and never the result's wording.

## 5. Does the answer say the right thing?

First ask whether the goal can be an action (a file written, a stub called).
When the wording itself is the behaviour, grade `final.txt` with
`_lib/structured_judge.py`: enum and boolean fields under a schema, a judge
failure INCONCLUSIVE. Never a regex over prose.

## Legacy

`commands.txt` (every Bash command, whitespace flattened) is still written for
older graders; they migrate when touched. New and edited graders do not read
it. `runtime/hooks/grader-regex-lint.py` warns on lines that do.
