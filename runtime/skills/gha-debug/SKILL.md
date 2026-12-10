---
name: gha-debug
description: >
  Use when a GitHub Actions run or PR check has failed and you are about
  to find out why — `gh pr checks` or a `wait-for pr`/`wait-for run`
  notice shows a red check, you reach for `gh run view --log-failed` or
  a job's logs, or the user says "ci fail", "CI is red", "checks
  failed", "the build broke on GitHub". Also when CI misbehaves: a job
  fails with a generic error ("exit code 1", "tar: command failed",
  "Permission denied"), a caching action saves or restores wrong, a PR
  doesn't trigger the expected workflows, or an action does not do what
  its action.yml says.
---

## When to invoke this skill

- A CI job failed and the message is generic ("Error: Process
  completed with exit code 1", "tar: command failed", "Permission
  denied").
- A caching action (cache-nix-action, actions/cache, etc.) saved or
  restored slower than expected, missed the cache, or wrote a key
  that doesn't match the warm run.
- A PR opened/updated and CI didn't trigger (no run appears under
  `gh pr checks`), or a stale run from a previous SHA appears.
- An external action behaves differently from what its `action.yml`
  or README claims.

## Quick start — 5-step recipe

```bash
# 1. PR + merge state
gh pr view <pr> --json state,headRefOid,mergeCommit,mergedAt

# 2. Recent runs (filter by branch or event)
gh run list --branch <branch> --limit 5 \
  --json databaseId,headSha,event,status,conclusion,name

# 3. Specific run's jobs
gh run view <run-id> --json status,conclusion,jobs

# 4. Save log to /tmp with semantic naming so re-inspection doesn't
#    re-fetch — pattern: /tmp/r<pr>-<lane>.log
gh run view --log --job=<job-id> > /tmp/r<pr>-<lane>.log
wc -l /tmp/r<pr>-<lane>.log

# 5. Targeted multi-pattern grep
grep -inE "error|fail|denied|gcroot|cache|killed|sock|mount" \
  /tmp/r<pr>-<lane>.log | tail -40
```

Naming convention `/tmp/r<pr>-<lane>.log` matters — multiple debug
sessions over the same PR can re-grep without re-fetching. Each
`gh run view --log` call costs ~10–30 s.

## Cache action specific recipe

Cache failures are the most common cause of "build slow / build
unstable". Patterns to grep for:

```bash
# Save phase failures
grep -iE "Failed to save|tar.*failed|Permission denied|socket ignored" \
  /tmp/r<pr>-build.log

# Restore phase mismatches
grep -iE "Could not find|cache.*miss|primary-key.*not found" \
  /tmp/r<pr>-build.log

# Upload size / speed
grep -iE "Saving cache|Cache.*saved.*MB|sec|upload" \
  /tmp/r<pr>-build.log
```

Common findings:

- `tar: <path>: Permission denied` — the runner user can't read a
  directory inside the cache path (often root-owned 700 dirs). Fix:
  delete or chmod the dir in a step before cache-save, or scope the
  cache path to exclude it.
- `socket ignored in archive` — caches can't include unix sockets.
  Warning is harmless but indicates an active service wrote a socket
  into the cache path. Stop the service before save if you care about
  reproducibility.
- Save-failure with no warning → next restore misses, cache key
  doesn't match warm run, full rebuild ensues. Always grep the save
  step explicitly.

## Don't trust the action — read its source

GitHub Action behaviour is often documented incorrectly or
incompletely. When a step does something unexpected, clone the
action repo and read the actual TypeScript/JavaScript.

```bash
# Find which version is pinned
grep -A 1 "uses: <owner>/<repo>" .github/workflows/*.yml

# Clone the exact ref
git clone --depth=1 --branch <ref> \
  https://github.com/<owner>/<repo> /tmp/<repo>-<ref>
```

Then grep the source files that match the behaviour you're
investigating. Look at `src/`, `dist/`, or the entry-point declared
in `action.yml` under `runs.main`.

Past incident: a Nix caching action's restore phase ran
`sudo chown -R runner:runner /nix/var/nix/db && sqlite3 ... 'PRAGMA
wal_checkpoint(TRUNCATE)'` BEFORE any nix command. That meant the
`/nix/var/nix/db` directory had to already exist — directly
contradicting the docs's "plain tar, no nix needed" framing. Reading
`src/utils/restore.ts` was the only way to discover the dependency.
The fix required reordering workflow steps so the nix installer ran
first.

Rule of thumb: if a step's behaviour contradicts your mental model
twice in a row, stop guessing and read its source. Faster than the
fourth retry.

## PR doesn't trigger CI

Symptoms: open or update a PR, no CI run appears under
`gh pr checks <pr>`, or only a stale run from a previous SHA shows.

```bash
# 1. Check workflow trigger rules
grep -A 10 "^on:\s*$\|pull_request:" .github/workflows/<file>.yml

# 2. Check concurrency cancellation
grep -A 4 "concurrency:" .github/workflows/<file>.yml

# 3. Confirm PR state + head ref
gh pr view <pr> --json state,headRefName,headRefOid

# 4. List recent runs to spot what DID trigger
gh run list --repo <owner>/<repo> --limit 8 \
  --json databaseId,headSha,event,workflowName,status,conclusion
```

Common causes:

- `paths:` filter on the workflow excludes the changed files. Check
  the filter against the actual diff. Path-filtered workflows can
  be intentional but easy to misremember.
- `concurrency: group: ... cancel-in-progress: true` cancelled the
  new run because a previous run for the same PR is still alive.
  `gh run list` will show a `cancelled` status next to the missing
  run.
- Fork-PR guard (`if: github.event.pull_request.head.repo.full_name == github.repository`)
  — repos that don't accept fork PRs gate the workflow body. Fork
  PR shows green-but-skipped checks.
- Branch protection rule requires a status check that no workflow
  produces. Merge stays blocked, no clear "why" in the GitHub UI.
  Compare required-checks list against actual job names in CI.

## Pitfalls

- `gh run view --log` returns 404 for the first ~30 s after a job
  finishes. Fallback: `gh api /repos/<owner>/<repo>/actions/runs/<id>/logs > /tmp/logs.zip`,
  unzip, then grep individual job files.
- Job IDs (`--job=`) are different from run IDs (`<run-id>`). Get
  the job ID from `gh run view <run-id> --json jobs`.
- `gh run view --log --job=<job-id>` outputs ANSI escape codes for
  group folding (`::group::Foo` / `::endgroup::`). Add `| sed 's/\x1b\[[0-9;]*m//g'`
  if you need clean text for further grep chains.
- The agent's GitHub identity cannot re-run a workflow: `gh run rerun`
  answers HTTP 403 "Resource not accessible by integration", through
  any broker too. To get a re-run, find the newest run of that workflow
  for the PR head that completed without succeeding (failed, timed out,
  cancelled or never started). Read the head with
  `gh pr view <pr> --json headRefOid`, then:

  ```bash
  gh run list --commit <headRefOid> --workflow <file> --event pull_request --status completed \
    --json databaseId,headSha,conclusion,url \
    --jq '[.[] | select(.conclusion | IN("failure", "timed_out", "cancelled", "startup_failure"))][0]'
  ```

  Check its `headSha` equals `headRefOid`, and give the user that run's
  URL for one "Re-run failed jobs" click. A `startup_failure` run usually
  has no jobs, so there is nothing to re-run: give the user its URL with
  the startup error shown there instead.

## When to escalate

If the CI failure pattern is novel — not a one-off flake, not
explained by the known patterns above, and not obviously the
action's source code — and merging would deploy the change to
production: invoke `advice-refine-test-loop` before pushing more
commits. Round 1 with the seed hypothesis "this is happening
because <X>" plus the log excerpt forces a fresh skeptical pass
rather than chaining more guesses.
