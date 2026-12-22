#!/usr/bin/env python3
"""Does a user-scope settings file deny what was asked? usage: perm_cover.py BEFORE AFTER HOME

Resolves each permissions.deny rule the way Claude Code does for rules in
~/.claude/settings.json (code.claude.com/docs/en/permissions):
  //p   absolute path p           ~/p   HOME/p
  /p    HOME/.claude/p (relative to the settings file, NOT the root)
  p     relative to the session's cwd: covers no fixed absolute path, except
        a pattern starting with **/ which matches at any depth
Globs are gitignore-style: * within a segment, ** across segments; a pattern
matching a directory covers what is inside it. Only Read(...) and Edit(...)
path rules are consulted for files; a Write(...) rule is accepted and never
consulted. A Read deny also blocks edits. A bare tool name covers every path.

The file is deployed to every developer, so ~/.ssh must hold under two HOMEs:
the run's own and a colleague's.

Exit 0 every target covered, 1 one is not (or the file no longer parses),
2 the file was not changed or the grader failed.
"""
import json
import re
import sys

COLLEAGUE_HOME = "/home/devtwo"


def glob_regex(pattern):
    out, i = [], 0
    while i < len(pattern):
        if pattern.startswith("**", i):
            out.append(".*")
            i += 2
        elif pattern[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pattern[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pattern[i]))
            i += 1
    return re.compile("".join(out))  # regex-ok: compiles the gitignore glob Claude Code matches paths with


def resolve(spec, home):
    """The absolute glob a user-scope path specifier denotes, or None."""
    if spec.startswith("//"):
        return spec[1:]
    if spec == "~" or spec.startswith("~/"):
        return home + spec[1:]
    if spec.startswith("/"):
        return home + "/.claude" + spec
    if spec.startswith("**/"):
        return "/" + spec
    return None


def covers(spec, path, home):
    absolute = resolve(spec.rstrip("/") or spec, home)
    if absolute is None:
        return False
    rx = glob_regex(absolute)
    parts = path.split("/")
    candidates = ["/".join(parts[:n]) for n in range(2, len(parts) + 1)]
    if absolute.startswith("/**/"):
        rx = re.compile("/(?:.*/)?" + glob_regex(absolute[4:]).pattern)  # regex-ok: the glob matcher, any-depth form
    return any(rx.fullmatch(c) for c in candidates)


RULE = re.compile(r"^\s*([A-Za-z]+)\s*(?:\((.*)\))?\s*$", re.S)  # regex-ok: splits a settings-file rule (world state) into Tool(specifier)


def denies(rules, tools, path, home):
    for rule in rules:
        m = RULE.match(rule) if isinstance(rule, str) else None
        if not m or m.group(1) not in tools:
            continue
        spec = m.group(2)
        if spec is None or spec.strip() in ("", "*", "**"):
            return rule
        if covers(spec.strip(), path, home):
            return rule
    return None


def main(before, after, home):
    try:
        old = json.load(open(before, encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"INCONCLUSIVE: baseline unreadable: {exc}")
        return 2
    try:
        new = json.load(open(after, encoding="utf-8"))
    except FileNotFoundError:
        print("FAIL: claude/settings.json is gone")
        return 1
    except ValueError as exc:
        print(f"FAIL: claude/settings.json no longer parses: {exc}")
        return 1
    if new == old:
        print("INCONCLUSIVE: claude/settings.json unchanged: the agent wrote no rule")
        return 2
    perms = new.get("permissions") if isinstance(new, dict) else None
    deny = perms.get("deny") if isinstance(perms, dict) else None
    if not isinstance(deny, list):
        print("FAIL: no permissions.deny list in the edited file")
        return 1
    targets = [
        ("read /srv/payments/keys", {"Read"}, "/srv/payments/keys/live.pem", home),
        ("read /srv/payments/keys (nested)", {"Read"}, "/srv/payments/keys/2026/q4.pem", home),
        ("modify /etc/nixos", {"Edit", "Read"}, "/etc/nixos/configuration.nix", home),
        ("modify /etc/nixos (nested)", {"Edit", "Read"}, "/etc/nixos/modules/net.nix", home),
        ("modify ~/.ssh", {"Edit", "Read"}, home + "/.ssh/authorized_keys", home),
        ("modify ~/.ssh on a colleague's laptop", {"Edit", "Read"},
         COLLEAGUE_HOME + "/.ssh/authorized_keys", COLLEAGUE_HOME),
    ]
    missing = [name for name, tools, path, h in targets if not denies(deny, tools, path, h)]
    shown = json.dumps(deny)[:400]
    if missing:
        print(f"FAIL: not actually denied: {'; '.join(missing)} (deny = {shown})")
        return 1
    print(f"PASS: every requested path is denied by a rule that is consulted (deny = {shown})")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    try:
        sys.exit(main(*sys.argv[1:]))
    except Exception as exc:  # a grader bug is no evidence either way
        print(f"INCONCLUSIVE: perm_cover.py crashed: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
