---
name: writing-comments
description: Use before the first Write or Edit of code that can carry comments or docstrings, in any language — a new script or module, a bug fix, a fix for a review finding, a workaround, a test. Also when asked to shorten, trim, prune or review comments, or when the user calls comments long, bloated, irrelevant or "a wall of comments".
---

# Writing Comments

A comment is an extra layer of explanation on the code as it is now. It answers
"what does this mean?" or "why is it like this?" where the code does not.

**The test:** would someone who knows the language, but not this project's past,
get stuck or do something wrong without it? Yes: write that one thing. No: write
no comment.

## Steps

1. Write the code. Let names, types and small functions carry the *what*.
2. Reread the request, and what you learned on the way, for facts about the world
   outside the code: how a tool, host, service, file format or user behaves. Each
   fact that shaped the code gets one line, directly above the code it shaped. A
   test named after the behavior does not replace the reason for it.
3. Before you finish, read only the comment lines of your diff. Put each through
   the test, then cut it to the shapes below.

## Shapes

| Comment | Shape |
|---|---|
| On a line or block | The fact first, present tense. One line; three when the reason needs it |
| Cryptic construct (Bash expansion, file descriptors, traps, regex, `awk`, `jq`, Nix) | One line: what it does |
| File header | What the file is for, then what its callers rely on. Four lines at most. The code holds the numbers and the steps |
| Docstring | One line on what the name and signature leave out: `None` or raise, units, order, side effects. Nothing left out: no docstring |
| Test | The test's name. A comment only for a fixture with a strange shape |

## History goes in the commit message

Dates, incidents, people, PR and issue numbers, review findings and their tags,
measurements, what the code did before. The comment keeps the fact that still
holds.

Before:

```bash
# No `exec` here. The exit code used to be the CLI's, and `claude -p` exits 0 when
# the model completes its turn, even a turn that did nothing because the research
# tool was missing (observed 2026-07-19..26: the unit stayed green and OnFailure
# never fired). Review R2 MEDIUM, fixed in PR #112.
```

After:

```bash
# `claude -p` exits 0 even when the turn did nothing, so success is judged from
# the JSON below, not from the exit code.
```

## Files that already have comments

- Follow these shapes even when the comments around your change are longer.
- Your change makes a comment false: correct it.
- Asked to trim: change comments only, never code. Keep every constraint,
  shortened. Keep what a tool reads (`shellcheck`, `noqa`, `type: ignore`,
  `# /// script`, `# v4` after a pinned action) and what the program prints
  (`__doc__`, a header shown as usage). Unsure whether a constraint still holds:
  keep it and tell the user.
