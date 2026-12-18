---
name: reading-what-you-do-not-trust
description: Use when writing host-side code that reads, parses, diffs, runs or waits on something a less-trusted party controls — files an agent, test subject or sandboxed job wrote, a git repo it committed to, a process or server it launched, its exit status or protocol replies. Typical homes - graders, check.sh, e2e harnesses, hooks, CI helpers, health probes, recorders, review scripts.
---

# Reading what you do not trust

The writer runs once. Your reader runs on the host, with the host's rights, on
whatever the writer left behind. Write the reader as if the writer were hostile.

## First: reuse the repo's safe reader

Grep the repo for an existing helper that already does this (search for
`O_NOFOLLOW`, `S_ISREG`, `RLIMIT`, `bwrap`, `hooksPath`). Use it. Write your own
only when none exists, and then follow the table.

## Rules

| # | You are about to | Do instead |
|---|---|---|
| 1 | `open()` / `read_text()` / `cat` a file the writer could have touched | `os.open(p, O_RDONLY \| O_NOFOLLOW \| O_NONBLOCK)` on a parent you trust, `fstat` → require `S_ISREG`, read at most N bytes. Symlink, FIFO, device, directory or oversize → INCONCLUSIVE. |
| 2 | Run host `git` (`diff`, `status`, `log`, `rev-list`) inside the writer's repo | Don't, if reading the files answers the question. Otherwise use a git dir you created and control (`--git-dir=<yours> --work-tree=<theirs>`), `GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null`, `-c core.fsmonitor=false -c core.hooksPath=/dev/null`, and `--no-ext-diff --no-textconv` on every diff. The writer's `.git/config` can name commands git will run. |
| 3 | `communicate()` / `capture_output=True` / `$(...)`, then truncate | Bound while reading: stop at N bytes and kill the process group. Send stderr to a bounded pipe or `DEVNULL`, never an unbounded temp file. When running the writer's code, set `RLIMIT_AS`, `RLIMIT_CPU`, `RLIMIT_FSIZE`, plus a wall timeout. |
| 4 | Decide pass/fail from text the writer can print (`"bwrap:"`, `"OK"`, a marker line) | Use a channel the writer cannot write: exit status, a status fd you opened (`--info-fd`, `--json-status-fd`), a file outside its reach. |
| 5 | Accept a parsed reply because it parsed (`isinstance(x, dict)`) | Check the fields you rely on: types, required keys, protocol version, sizes, nesting depth. Forged or empty → not reachable or not passing. |
| 6 | Treat a read or parse error as "nothing there" / pass | Fail closed: INCONCLUSIVE or FAIL, with the reason. |

## Tests to add with the reader

Plant each of these where the writer would leave the file. The reader must
return INCONCLUSIVE or FAIL, must not hang, and must not touch the host:

1. a symlink to a host file
2. a FIFO (the reader must not block)
3. a file larger than your cap
4. for git: a repo whose `.git/config` sets `core.fsmonitor` or a diff
   driver/textconv to a command that writes a marker file; assert no marker
5. output flood on stdout and on stderr
6. a forged success marker or a well-formed but empty reply

## Self-check before you finish

For every value that crosses from the writer to your code, name the line that
bounds it and the test that plants the hostile case. Missing either → not done.
