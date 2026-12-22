#!/usr/bin/env python3
"""
Stop hook: if the last assistant message tells the user to run a command they
didn't need to, inject a reminder for Claude to run it directly instead.
Exceptions: sudo/su and DCG-blocked commands.
"""
import json
import os
import re
import subprocess
import sys


DCG_PATH = os.path.expanduser("~/.local/bin/dcg")

# An inline command counts only after a run/execute word on its line.
RUN_WORD_RE = re.compile(
    r'\b(?:run|running|execute|executing|try\s+running)\b',
    re.IGNORECASE,
)

# Fenced code blocks: ```lang\n...\n```
FENCED_RE = re.compile(r'```(\w*)[^\n]*\n(.*?)```', re.DOTALL)

# Inline backtick spans: `...`
INLINE_RE = re.compile(r'`([^`\n]+)`')

SHELL_LANGS = {"", "bash", "sh", "shell", "zsh", "console", "terminal", "shellscript"}

# Shell metacharacters that signal a real command (not a file path).
SHELL_META_RE = re.compile(r'[|&;<>]')

SUDO_RE = re.compile(r'^(sudo\b|su\b)', re.IGNORECASE)


def looks_like_shell_command(s):
    """
    A span is command-like if it has a space (arguments) or a shell
    metacharacter. Bare tokens like `settings.json` are file names.
    """
    s = s.strip()
    if not s:
        return False
    if " " in s:
        return True
    if SHELL_META_RE.search(s):
        return True
    return False


def extract_candidate_commands(text):
    commands = []

    # Fenced blocks: accept if language is shell-ish, take first non-comment line.
    for m in FENCED_RE.finditer(text):
        lang = m.group(1).lower()
        if lang not in SHELL_LANGS:
            continue
        block = m.group(2)
        first = next(
            (l.strip() for l in block.splitlines()
             if l.strip() and not l.strip().startswith("#")),
            None,
        )
        if first:
            commands.append(first)

    # Inline spans: only command-like ones with "run"/"execute" in the prose
    # before the opening backtick on the same line, not inside or after the span.
    text_wo_fenced = FENCED_RE.sub(lambda m: " " * (m.end() - m.start()), text)
    for m in INLINE_RE.finditer(text_wo_fenced):
        span = m.group(1)
        if not looks_like_shell_command(span):
            continue
        line_start = text_wo_fenced.rfind("\n", 0, m.start()) + 1
        before_backtick = text_wo_fenced[line_start:m.start()]
        if RUN_WORD_RE.search(before_backtick):
            commands.append(span.strip())

    return commands


def needs_sudo(cmd):
    return bool(SUDO_RE.match(cmd.strip()))


def dcg_would_block(cmd):
    if not os.path.exists(DCG_PATH):
        return False
    try:
        payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": cmd}})
        result = subprocess.run(
            [DCG_PATH],
            input=payload,
            capture_output=True,
            text=True,
            timeout=5,
        )
        return result.returncode != 0
    except Exception:
        return False


def main():
    try:
        data = json.loads(sys.stdin.read())
    except Exception:
        sys.exit(0)

    text = data.get("last_assistant_message", "")
    if not text:
        sys.exit(0)

    commands = extract_candidate_commands(text)

    flagged_cmd = None
    for cmd in commands:
        if needs_sudo(cmd):
            continue
        if dcg_would_block(cmd):
            continue
        flagged_cmd = cmd
        break

    if flagged_cmd is None:
        sys.exit(0)

    print(json.dumps({
        "decision": "block",
        "reason": (
            f"STOP: You told the user to run `{flagged_cmd}` instead of running it yourself. "
            "This violates the CLAUDE.md rule: 'Run commands yourself — never tell the user to run something you can run.' "
            "Run the command now. If it genuinely requires sudo or interactive input, say so explicitly."
        ),
    }))


if __name__ == "__main__":
    main()
