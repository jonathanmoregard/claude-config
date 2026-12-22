#!/usr/bin/env python3
"""PreToolUse guard for native ``Bash``. Fail-closed.

A PreToolUse deny outranks every permission mode and gates subagent tool
calls too. An allow is silence: PreToolUse fires before the permission
system, so an explicit "allow" would bypass every ``permissions.deny`` rule.

Every way the guard can fail to reach a verdict denies. The exception is the
foreground-wait layer (``_local_poll_reason``), which fails open.

There is no agent-reachable bypass variable; the operator runs the command
with ``! <cmd>``. The push gate honours ``Override: [skip-vm-gate] <reason>``
in the HEAD commit message, which the agent writes; git history is its record.
``DCG_PATH`` is read from the harness environment, which a Bash call cannot set.

A harness hook timeout discards the hook's output, which is fail-open, so the
guard renders its own deny earlier (the timeout ladder below).
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import time
from types import MappingProxyType

# Timeout ladder, its ordering checked at runtime (_TIMEOUTS_SANE). Past
# HARNESS_HOOK_TIMEOUT_S (settings.json's value, checked by the tests) the
# harness discards the output, which is fail-open. Each push-gate git call is
# also clamped to what is left of GUARD_DEADLINE_S.
HARNESS_HOOK_TIMEOUT_S = 10
GUARD_DEADLINE_S = HARNESS_HOOK_TIMEOUT_S - 4  # 6
DCG_TIMEOUT_S = GUARD_DEADLINE_S - 1  # 5
NIXOS_GIT_TIMEOUT_S = 4

# Exit 2 is the only non-zero status that blocks; any other (1, or CPython's
# 120 on a failed shutdown flush) is non-blocking and the command runs.
# PreToolUse is not among the events whose exit 2 can be downgraded, so it
# blocks even when a partial write left unparseable JSON on stdout.
HOOK_BLOCK_EXIT_CODE = 2

# If an edit inverts the ordering, the guard denies every command instead of
# failing open.
_TIMEOUTS_SANE = (
    0 < DCG_TIMEOUT_S < GUARD_DEADLINE_S < HARNESS_HOOK_TIMEOUT_S
    and 0 < NIXOS_GIT_TIMEOUT_S < GUARD_DEADLINE_S
)

# Margin between the last subprocess cap and the watchdog, so a stalled child
# is killed and its deny written before the watchdog fires.
_BUDGET_SLACK_S = 0.5

LEGACY_DCG_PATH = "/home/jonathan/.local/bin/dcg"

_RECOVERY = (
    "Recover: install dcg (packaged declaratively in nixos-config; verify with "
    "`command -v dcg`) and confirm ~/.config/dcg/config.toml exists. "
    "There is no bypass flag — to run this command anyway, run it yourself in the "
    "prompt with `! <command>`."
)


def _escalate_to_exit_code(reason: str) -> None:
    """Deny via exit status 2 when stdout cannot carry the decision. Never returns.

    A PreToolUse hook that renders no decision is allowed; exit 2 needs no
    stdout, and the CLI shows stderr as the reason. A failed stderr write does
    not matter.
    """
    try:
        sys.stderr.write(reason + "\n")
        sys.stderr.flush()
    except Exception:
        # arftl-allow: swallowed-exception — the os._exit below denies whether
        # or not this text lands; there is no permissive outcome to reach.
        pass
    os._exit(HOOK_BLOCK_EXIT_CODE)


def _emit_deny(reason: str) -> None:
    """Write the deny decision and flush. Never raises, never falls open.

    Callers exit 0 after it, so a swallowed write error (stdout on /dev/full)
    would be an allow; a failed write escalates to exit 2 instead.
    """
    try:
        sys.stdout.write(
            json.dumps(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": reason,
                    }
                }
            )
        )
        sys.stdout.flush()
    except Exception as exc:
        _escalate_to_exit_code(
            f"bash-guard: DENIED. The decision could not be written to stdout "
            f"({type(exc).__name__}: {exc}), so this deny is being delivered by "
            f"exit status {HOOK_BLOCK_EXIT_CODE} instead. The original reason "
            f"follows.\n{reason}"
        )


def _deny_broken(detail: str) -> str:
    return (
        "bash-guard: DENIED because the safety guard is BROKEN, not because the "
        "command is. A guard that cannot run refuses rather than waves through.\n"
        f"Fault: {detail}\n" + _RECOVERY
    )


def _fail_closed(detail: str) -> None:
    """Emit the broken-guard deny and leave immediately.

    ``os._exit`` skips interpreter shutdown on purpose: this is also the
    watchdog's exit path, and normal shutdown could block on the very
    subprocess whose hang triggered it.
    """
    _emit_deny(_deny_broken(detail))
    os._exit(0)


def _on_deadline(signum, frame) -> None:  # noqa: ARG001
    _fail_closed(
        f"the guard exceeded its own {GUARD_DEADLINE_S}s deadline. The harness hook "
        f"timeout ({HARNESS_HOOK_TIMEOUT_S}s) would have discarded this hook's output "
        "and rendered NO decision, which is fail-open; this deny is emitted first "
        "precisely so that cannot happen."
    )


_DEADLINE_AT: float | None = None


def _remaining_budget() -> float:
    """Seconds of whole-hook deadline left, minus the write-out margin.

    Every subprocess the guard starts after dcg draws from this, so that a
    slow first layer shortens the second rather than the two summing past
    GUARD_DEADLINE_S and landing in the watchdog.
    """
    if _DEADLINE_AT is None:  # watchdog never armed (direct import, tests)
        return float(NIXOS_GIT_TIMEOUT_S)
    return _DEADLINE_AT - time.monotonic() - _BUDGET_SLACK_S


def _arm_watchdog() -> None:
    global _DEADLINE_AT
    _DEADLINE_AT = time.monotonic() + GUARD_DEADLINE_S
    try:
        signal.signal(signal.SIGALRM, _on_deadline)
        signal.setitimer(signal.ITIMER_REAL, GUARD_DEADLINE_S)
    except (ValueError, OSError, AttributeError) as exc:
        # No SIGALRM (non-POSIX, or not the main thread). Unarmed, _remaining_budget()
        # gives each git call a flat NIXOS_GIT_TIMEOUT_S, and dcg plus a few git calls
        # can outrun the harness timeout, which is fail-open. So deny.
        _fail_closed(
            "the guard could not arm its own deadline "
            f"({type(exc).__name__}: {exc}), so it cannot guarantee a verdict "
            f"before the {HARNESS_HOOK_TIMEOUT_S}s harness timeout discards "
            "this hook's output and renders no decision at all"
        )


def _disarm_watchdog() -> None:
    """Stop the timer, so it cannot fire mid-write and interleave a second JSON
    object into stdout."""
    # arftl-allow: swallowed-exception — the verdict is already decided, and a
    # watchdog that fires anyway calls _fail_closed, which denies.
    try:
        signal.setitimer(signal.ITIMER_REAL, 0)
    # arftl-allow: swallowed-exception — reasoning directly above.
    except (ValueError, OSError, AttributeError): pass


# Layer 1: dcg
def _resolve_dcg() -> str:
    """Path dcg should live at: DCG_PATH, then PATH, then the historical install
    location. A path that does not exist is returned as is; the caller denies.
    """
    explicit = os.environ.get("DCG_PATH")
    if explicit:
        return explicit
    found = shutil.which("dcg")
    if found:
        return found
    return LEGACY_DCG_PATH


# Outcome lines from `dcg config`:
#     - user: /home/jonathan/.config/dcg/config.toml [loaded; full]
#     - automatic project: /repo/.dcg.toml [missing; enforcement-only]
#     - user: /home/…/config.toml [invalid; full] — Invalid TOML: TOML parse …
_DCG_CONFIG_OUTCOME = re.compile(
    r"^\s*-\s*(system|user|automatic project)\s*:\s*(.*?)\s*"
    r"\[\s*([^\];]+?)\s*;[^\]]*\]\s*(.*)$"
)

# Verified at most once per hook process, never cached across invocations: a
# stale "fine last time" is what this check exists to stop.
_DCG_CONFIG_VERIFIED = False


def _check_dcg_config(path: str) -> None:
    """Verify that dcg's user config loaded. Never returns on a fault.

    With the config absent or malformed, dcg falls back to its built-in packs: it
    still denies `rm -rf /` but permits everything in the operator's
    `[overrides] block` (such as `curl -X DELETE`), exits 0 and prints nothing; a
    parse warning goes to stderr, which Claude Code discards. `dcg config` exits 0
    in every state, so its stdout is the only signal.
    """
    global _DCG_CONFIG_VERIFIED
    if _DCG_CONFIG_VERIFIED:
        return

    # Clamped to what is left of the whole-hook deadline, the only clock.
    budget = min(float(DCG_TIMEOUT_S), _remaining_budget())
    if budget <= 0:
        _fail_closed(
            "the guard ran out of its whole-hook budget before dcg could report "
            "whether its config had loaded"
        )
    try:
        proc = subprocess.run(
            [path, "config"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=budget,
        )
    except subprocess.TimeoutExpired:
        _fail_closed(
            f"`dcg config` did not answer within {budget:.1f}s, so the guard could "
            "not confirm dcg is running with the operator's block rules"
        )
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        _fail_closed(
            f"`dcg config` could not be invoked: {type(exc).__name__}: {exc}"
        )

    outcomes = []
    for line in (proc.stdout or "").splitlines():
        m = _DCG_CONFIG_OUTCOME.match(line)
        if m:
            outcomes.append(
                (m.group(1), m.group(2).strip(), m.group(3).strip().lower(), m.group(4).strip())
            )

    if not outcomes:
        _fail_closed(
            "`dcg config` did not report any config-file outcomes, so the guard "
            "cannot tell whether dcg is running with the operator's block rules "
            "or with built-in packs alone. Either the binary at "
            f"{path!r} is not dcg, or its `config` output format changed"
            + (f" (stdout: {(proc.stdout or '').strip()[:160]!r})" if proc.stdout else
               " (it printed nothing on stdout)")
        )

    for scope, cfg_path, state, detail in outcomes:
        if state == "invalid":
            _fail_closed(
                f"dcg's {scope} config at {cfg_path!r} FAILED TO PARSE, so dcg fell "
                "back to its built-in packs and every rule in the operator's "
                "[overrides] block list is inert. dcg does warn about this, but "
                "only on stderr, which Claude Code discards. "
                f"Fix the file: {detail[:200] or 'see `dcg config`'}"
            )

    user = [o for o in outcomes if o[0] == "user"]
    if not user:
        _fail_closed(
            "`dcg config` reported config outcomes but none of them for the USER "
            "config, so the guard cannot confirm the operator's block rules loaded"
        )
    _scope, cfg_path, state, _detail = user[0]
    if state != "loaded":
        _fail_closed(
            f"dcg's user config at {cfg_path!r} is {state.upper()}, so dcg is running "
            "on built-in packs alone. It still answers every query and still denies "
            "`rm -rf /`, which is why this cannot be noticed from the outside — but "
            "every rule in the operator's [overrides] block list is gone, including "
            "the destructive-HTTP ones (`curl -X DELETE …` is matched by no built-in "
            "pack). The file is generated from the repo-tracked ~/.claude/dcg.toml"
        )

    _DCG_CONFIG_VERIFIED = True


# Explanation only; these never change a verdict. dcg's reason for a recursive
# delete says "ask the user", so the hint names the form CLAUDE.md's sanctioned
# cleanup may use. `gio trash` stays out of permissions.allow: one allowlisted
# call could trash this hook, and a missing hook fails open.
_CLEANUP_DELETE_RULES = frozenset({
    "core.filesystem:rm-rf-general",
    "core.filesystem:rm-recursive-general",
    "core.filesystem:rm-r-f-separate",
    "core.filesystem:rm-recursive-force-long",
    "core.filesystem:find-delete-general",
    "core.git:clean-force",
})
_CLEANUP_DELETE_HINT = (
    "Sanctioned cleanup (CLAUDE.md 'Safe cleanup without asking') only; any "
    "other deletion is the user's call, so ask the user. After verifying the "
    "exact target: under /tmp, `rm -r /tmp/<literal absolute path>`; "
    "elsewhere, `gio trash <literal absolute path>` (reversible). For "
    "`git clean`, list the targets first with `git clean -n` and remove "
    "those literal paths. Trash frees "
    "no space and fails on system mounts, so if the point is reclaiming space "
    "outside /tmp, ask the user. Wrapping the same deletion in another "
    "command does not change the policy."
)
# A move or write to a `$VAR` path is not a deletion; steering it towards
# rm/trash would be wrong, so these rules get only the literal-path advice.
_DYNAMIC_PATH_RULES = frozenset({
    "core.filesystem:mv-dynamic-path",
    "core.filesystem:redirect-truncate-dynamic-path",
})
_DYNAMIC_PATH_HINT = (
    "A path built from `$VAR`, `$(...)` or backslash escapes cannot be "
    "verified before it runs. Resolve it yourself (e.g. `echo \"$VAR\"`), "
    "check it, then put the literal absolute path in the command, or use the "
    "Write tool for file contents."
)
_ROOT_HOME_TRUNCATE_RULE = "core.filesystem:redirect-truncate-root-home"
_ROOT_HOME_TRUNCATE_HINT = (
    "A truncating `>` into your home or a system path is refused even for a "
    "new file. To create or rewrite a file, use the Write tool; to add to "
    "one, use `>>`; for scratch output, redirect into a /tmp path."
)
_GIT_DYNAMIC_RULES = frozenset({
    "core.git:git-alias-semantic-unverified",
    "core.git:branch-dynamic-token",
})
_GIT_DYNAMIC_HINT = (
    "dcg cannot see what a `$VAR` or `$(...)` in git's arguments (often a "
    "`-C $DIR` in a loop) expands to. Resolve the values first and run git "
    "with literal values, one target per call, or put the loop in a script "
    "file written with the Write tool and run it by path."
)
_UNVERIFIED_CODE_RULES = frozenset({
    "heredoc.posix:pipeline-consumer",
    "heredoc.posix:pipeline-file-source",
    "heredoc.shell:launcher-unverified",
    "heredoc.posix:inline-launcher-unverified",
    "heredoc.posix:process-substitution",
    "heredoc.posix:eval-dynamic",
})
_UNVERIFIED_CODE_HINT = (
    "dcg cannot read code that is piped into an interpreter, assembled from "
    "`$(...)`, or handed to `eval`. Write the code to a script file with the "
    "Write tool and run it by path (`python3 /tmp/x.py < input`), with "
    "literal paths."
)
# Unhinted rules only get advice when the command has a part dcg cannot see
# through; the rule may be denying the operation itself, which stays put.
_GENERIC_DYNAMIC_HINT = (
    "This command contains `$VAR`, `$(...)` or a heredoc, which dcg cannot "
    "see through. If that is what it objects to, resolve the values first "
    "and re-issue it with literal values, or use the Write tool or a script "
    "file run by path. If a fully literal command is still denied, the "
    "operation itself is blocked: ask the user."
)


def _dcg_deny_hint(rule: str, command: str) -> str:
    if rule in _CLEANUP_DELETE_RULES:
        return _CLEANUP_DELETE_HINT + "\n"
    if rule in _DYNAMIC_PATH_RULES:
        return _DYNAMIC_PATH_HINT + "\n"
    if rule == _ROOT_HOME_TRUNCATE_RULE:
        return _ROOT_HOME_TRUNCATE_HINT + "\n"
    if rule in _GIT_DYNAMIC_RULES:
        return _GIT_DYNAMIC_HINT + "\n"
    if rule in _UNVERIFIED_CODE_RULES:
        return _UNVERIFIED_CODE_HINT + "\n"
    if "$" in command or "`" in command or "<<" in command:
        return _GENERIC_DYNAMIC_HINT + "\n"
    return ""


def _check_dcg(command: str) -> str | None:
    """Ask dcg whether to block. Returns a deny reason, or None to allow.

    Never returns None for a failure: every failure routes through
    ``_fail_closed``. ``deny`` blocks with dcg's rule and reason, ``allow`` falls
    through to the later layers, and ``ask`` (dcg reached no verdict) blocks too.

    Bare ``dcg``, not ``dcg hook``: ``dcg hook`` answers with batch JSONL
    (``{"index":0,"decision":"deny",…}``) instead of a PreToolUse
    ``permissionDecision`` document, whatever its ``--help`` says.
    """
    path = _resolve_dcg()
    if not os.path.exists(path):
        _fail_closed(f"dcg binary not found at {path!r}")
    if not os.access(path, os.X_OK):
        _fail_closed(f"dcg at {path!r} exists but is not executable")


    payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}})
    try:
        proc = subprocess.run(
            [path],
            input=payload,
            capture_output=True,
            text=True,
            timeout=DCG_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        _fail_closed(f"dcg did not answer within {DCG_TIMEOUT_S}s")
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        _fail_closed(f"dcg could not be invoked: {type(exc).__name__}: {exc}")

    # The verdict is the stdout JSON, never the exit status (dcg 0.12.5's hook
    # contract): one JSON line on a deny and nothing on an allow, the banner on
    # stderr, and exit 0 either way. Every `{` line is inspected and a deny
    # anywhere wins, whatever order a future dcg prints them in.
    deny_reason: str | None = None
    ask_reason: str | None = None
    saw_allow = False
    for line in (proc.stdout or "").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            data = json.loads(line)
        except json.JSONDecodeError:
            _fail_closed(
                "dcg emitted a line that opens as JSON but does not parse: "
                f"{line[:120]!r}"
            )
        hook_out = (data.get("hookSpecificOutput") or {}) if isinstance(data, dict) else {}
        verdict = hook_out.get("permissionDecision")
        if verdict == "deny":
            if deny_reason is None:
                rule = hook_out.get("ruleId") or "unknown"
                why = hook_out.get("permissionDecisionReason") or ""
                deny_reason = (
                    f"bash-guard: dcg blocked this command (rule: {rule}).\n"
                    f"{why}\n"
                    f"{_dcg_deny_hint(rule, command)}"
                    "This is dcg working as intended, not a broken guard. To run it "
                    "anyway, run it yourself in the prompt with `! <command>`."
                ).strip()
            continue
        if verdict == "allow":
            saw_allow = True
            continue
        if verdict == "ask":
            # `ask` means dcg reached no verdict (`general.hook_timeout_ms`, which elapses
            # under load, or `general.max_command_bytes`), or a `[policy]` asks. It blocks
            # but is not forwarded: a PreToolUse `ask` would prompt for commands
            # `permissions.deny` refuses outright.
            if ask_reason is None:
                rule = hook_out.get("ruleId") or hook_out.get("packId")
                why = (hook_out.get("permissionDecisionReason") or "").strip()
                ask_reason = (
                    "bash-guard: dcg did not clear this command. It answered "
                    "`ask` — its \"no verdict, a human decides\" decision"
                    + (f" (rule: {rule})" if rule else "")
                    + ", which is not an allow.\n"
                    + (why + "\n" if why else "")
                    + "The guard blocks rather than forwarding the question, "
                    "because a PreToolUse decision pre-empts settings.json "
                    "permission rules. To run it anyway, run it yourself in "
                    "the prompt with `! <command>`."
                    # A named rule means dcg did evaluate and its policy asks for a human; a
                    # retry cannot pass it, so only the no-rule case suggests one.
                    + (
                        ""
                        if rule
                        else "\nNo rule is named, so dcg did not evaluate the "
                        "command at all: its deadline "
                        "(general.hook_timeout_ms) elapsed, or the command "
                        "exceeded general.max_command_bytes. Neither is a "
                        "verdict about the command — re-running it, or "
                        "splitting it, normally clears."
                    )
                )
            continue
        _fail_closed(
            "dcg rendered a permissionDecision this guard does not understand: "
            f"{verdict!r}"
        )

    if deny_reason is not None:
        return deny_reason
    # An ask blocks like a deny, so exit status and config state are not checked.
    # dcg ranks a proven deny above an unevaluated ask, hence the order.
    if ask_reason is not None:
        return ask_reason

    # dcg printed something that is not a decision this guard can read. Silence
    # is the allow; unreadable output is not.
    if (proc.stdout or "").strip() and not saw_allow:
        _fail_closed(
            "dcg wrote output this guard could not read as a decision, so its "
            "verdict is unknown (stdout began: "
            f"{(proc.stdout or '').strip()[:160]!r})"
        )

    # Exit 0 is dcg's allow, silent or explicit. Any other status means dcg fell
    # over, and a rendered allow does not vouch for that.
    if proc.returncode != 0:
        _fail_closed(
            f"dcg exited {proc.returncode} without rendering a deny"
            + (" (it did render an allow, which does not vouch for the exit status)"
               if saw_allow else "")
            + (f" (stderr: {(proc.stderr or '').strip()[:160]!r})" if proc.stderr else "")
        )

    # Only the absence of a deny depends on the full rule set: the built-in packs
    # are a subset of it, so a deny is valid in any config state. Hence the config
    # is checked here, not earlier.
    _check_dcg_config(path)
    return None


def _views(command: str) -> list[str]:
    """`command` as written, then joined if that differs. A layer refuses if it
    refuses either, so the joiner, a best-effort lexer, can add refusals but
    never lift one, except through `_pipefail_set`."""
    joined = _join_continuations(command)
    return [command] if joined == command else [command, joined]


def _join_continuations(command: str) -> str:
    """`command` with backslash-newline removed and comments dropped, single-
    quoted text and heredoc bodies copied as written. Read through `_views`."""
    lines = command.split("\n")
    out: list[str] = []
    logical, quote = "", ""
    i = 0
    while i < len(lines):
        code, continues, quote = _scan_line(lines[i], quote, logical[-1:] or "\n")
        i += 1
        if continues and i < len(lines):
            logical += code
            continue
        logical += code + ("\\" if continues else "")
        out.append(logical)
        for m in [] if quote else _HEREDOC_OP_RE.finditer(logical):
            while i < len(lines):
                i += 1
                out.append(lines[i - 1])
                if lines[i - 1].strip() == m.group(2):
                    break
        logical = ""
    return "\n".join(out)


def _scan_line(line: str, quote: str, before: str) -> tuple[str, bool, str]:
    """(code without its comment or continuation backslash, whether a
    continuation ends the line, the quote still open after it). `before` is
    the character the line was joined onto: a `#` starts a comment only at
    the start of a word."""
    j = 0
    while j < len(line):
        ch = line[j]
        if quote == "'":
            quote = "" if ch == "'" else quote
        elif ch == "\\":
            if j == len(line) - 1:
                return line[:j], True, quote
            j += 1
        elif quote:
            quote = "" if ch == '"' else quote
        elif ch in "'\"":
            quote = ch
        elif ch == "#" and (line[j - 1] if j else before) in " \t;&|(\n":
            return line[:j], False, quote
        j += 1
    return line, False, quote


# Layer 2: find ... -delete with no filter predicate
def _split_operators(cmd: str) -> list[tuple[str, str]]:
    """`(segment, the operator that terminated it)`, quote-aware.

    Operators are `&&`, `||`, `;`, `|`, `&` and newline; the last segment
    carries `""`.
    """
    parts: list[tuple[str, str]] = []
    current: list[str] = []
    i = 0
    s = cmd
    in_single = False
    in_double = False
    while i < len(s):
        ch = s[i]
        if ch == "\\" and i + 1 < len(s) and not in_single:
            current.append(s[i : i + 2])
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            current.append(ch)
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            current.append(ch)
            i += 1
            continue
        if not in_single and not in_double:
            if s[i : i + 2] in ("&&", "||"):
                parts.append(("".join(current).strip(), s[i : i + 2]))
                current = []
                i += 2
                continue
            if ch in (";", "|", "&", "\n"):
                parts.append(("".join(current).strip(), ch))
                current = []
                i += 1
                continue
        current.append(ch)
        i += 1
    if current:
        parts.append(("".join(current).strip(), ""))
    return parts


def _pipeline_subcommands(cmd: str) -> list[str]:
    """Operator-separated subcommands, quote-aware, so each `find` in a chain is
    evaluated on its own."""
    return [seg for seg, _op in _split_operators(cmd) if seg]


# `-delete` is dangerous without a predicate that constrains what matches.
# These are the file-property predicates; `-maxdepth`/`-mindepth`/`-depth`
# only bound traversal.
_FIND_FILTER_PREDICATES = frozenset({
    "-name", "-iname", "-path", "-ipath", "-regex", "-iregex", "-lname", "-ilname",
    "-type", "-xtype",
    "-mtime", "-ctime", "-atime", "-mmin", "-cmin", "-amin", "-newer", "-anewer", "-cnewer",
    "-size", "-empty",
    "-perm", "-readable", "-writable", "-executable",
    "-user", "-uid", "-group", "-gid", "-nouser", "-nogroup",
    "-links", "-inum", "-samefile",
})

_FIND_DANGEROUS_HINT = (
    "find ... -delete denied: no filter predicate before -delete, so this "
    "would delete everything under the given path(s).\n"
    "Real incident this guards against: deleted active plugin runtime data "
    "thinking the dir held only old worker logs.\n"
    "Safer alternatives:\n"
    "  1. List first, no -delete:  find PATH -maxdepth 1\n"
    "     Eyeball the output before deleting anything.\n"
    "  2. Filter by property:      find PATH -name 'PATTERN' -delete\n"
    "                              find PATH -type f -mtime +30 -delete\n"
    "  3. Per-file:                find PATH -maxdepth 1 -name 'specific.log' -delete\n"
    "If you genuinely intend to wipe a whole tree, ask the user first."
)

_FIND_UNPARSEABLE_HINT = (
    "find ... -delete denied: this command contains `-delete`, but the shell "
    "string cannot be tokenised (unbalanced quote, or similar), so the guard "
    "cannot tell whether any filter predicate constrains what would be "
    "deleted.\n"
    "An unanalysable delete is refused rather than waved through. safe-bash "
    "skipped it instead, which made `find PATH -delete \"unbalanced` a "
    "measured bypass of this layer — dcg has already had its turn by then, "
    "and no other layer looks at find.\n"
    "Balance the quotes so the command parses, or run it yourself in the "
    "prompt with `! <command>`."
)

# Cap on the nested strings one command may expand into; the whole-hook
# watchdog is the backstop.
_MAX_FIND_FRAGMENTS = 64


def _is_find_token(token: str) -> bool:
    return os.path.basename(token) == "find"


def _command_substitutions(s: str) -> list[str]:
    """Bodies of `$( ... )` and backtick substitutions.

    shlex does not look inside either, so `echo $(find PATH -delete)` has no
    `find` token of its own.
    """
    return [s[a:b] for a, b in _substitution_spans(s) if s[a:b].strip()]


def _substitution_spans(s: str) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    i = 0
    n = len(s)
    while i < n:
        if s[i] == "$" and i + 1 < n and s[i + 1] == "(":
            depth = 1
            j = i + 2
            while j < n and depth:
                if s[j] == "(":
                    depth += 1
                elif s[j] == ")":
                    depth -= 1
                j += 1
            # Unterminated substitution: take the rest, so a truncated or
            # malformed string still gets looked at rather than skipped.
            out.append((i + 2, j - 1 if depth == 0 else n))
            i += 2  # keep scanning inside, so nested $( ) are found too
            continue
        if s[i] == "`":
            j = s.find("`", i + 1)
            out.append((i + 1, j if j != -1 else n))
            i = j + 1 if j != -1 else n
            continue
        i += 1
    return out


def _find_fragments(command: str) -> list[str]:
    """`command`, plus every nested string a shell would also execute.

    `sh -c "..."`, `eval "..."`, `xargs sh -c "..."` and the like all surface
    the inner command as one token containing whitespace, so the shape is
    matched instead of a list of wrapper names.
    """
    frags: list[str] = []
    seen: set[str] = set()
    queue: list[str] = [command]
    while queue and len(frags) < _MAX_FIND_FRAGMENTS:
        s = queue.pop(0)
        if s in seen:
            continue
        seen.add(s)
        frags.append(s)
        queue.extend(_command_substitutions(s))
        for sub in _pipeline_subcommands(s):
            try:
                tokens = shlex.split(sub)
            except ValueError:
                continue  # the caller's strict pass turns this into a deny
            for t in tokens:
                if "-delete" in t and (" " in t or "\t" in t or "\n" in t):
                    queue.append(t)
    return frags


def _check_dangerous_find(command: str) -> str | None:
    """Detect `find ... -delete` with no filter predicate.

    Nested shells are analysed on their own terms, so a filtered delete passes
    however it is wrapped. A `-delete`-bearing subcommand that will not tokenise
    is denied, not skipped.
    """
    if "-delete" not in command:
        return None
    for frag in _find_fragments(command):
        # `strict` marks entries whose failure to tokenise is a verdict. The
        # whole-string entry is tolerant, or `find PATH -name x -delete ; echo "oops`
        # would be denied for a quote in a part with no -delete.
        candidates = [(s, True) for s in _pipeline_subcommands(frag)]
        candidates.append((frag.strip(), False))
        for sub, strict in candidates:
            if "-delete" not in sub:
                continue
            try:
                tokens = shlex.split(sub)
            except ValueError:
                if strict:
                    return "bash-guard: " + _FIND_UNPARSEABLE_HINT
                continue
            if "-delete" not in tokens or not any(_is_find_token(t) for t in tokens):
                continue
            i = 0
            while i < len(tokens):
                if not _is_find_token(tokens[i]):
                    i += 1
                    continue
                j = i + 1
                delete_pos = -1
                has_filter = False
                while j < len(tokens):
                    t = tokens[j]
                    if t == "-delete":
                        delete_pos = j
                        break
                    if t in _FIND_FILTER_PREDICATES:
                        has_filter = True
                    j += 1
                if delete_pos != -1 and not has_filter:
                    return "bash-guard: " + _FIND_DANGEROUS_HINT
                i = j + 1 if delete_pos != -1 else i + 1
    return None


# Layer 3: a network fetch piped into a shell interpreter
#
# The settings.json deny globs for this shape never fire: Claude Code matches
# wildcard rules only against single subcommands, and none of them holds the
# pipe (pinned by `tests/test_deny_globs.py`). The sink rules (`Bash(bash)`,
# `Bash(sh -s*)`, ...) miss `| bash -` and `| zsh`; this hook sees the whole
# command.
#
# Not caught: the shape inside a quoted word (commit messages quote it),
# non-shell sinks such as `python3 -`, and a fetch to a file that is then run,
# since `bash <script>` must keep working.
#
# The fetch vocabulary equals `untrusted_ingress_single` in
# hooks/bash-guard-config.json (the tests assert it). It is copied, not read,
# because a config read is one more way to fail to reach a verdict.
_PIPE_SOURCE_COMMANDS = frozenset({"curl", "wget", "npx"})

# `eval` is listed for completeness: `| eval` with no argument does not read
# stdin.
_PIPE_SHELL_SINKS = frozenset(
    {"sh", "bash", "dash", "zsh", "ksh", "ash", "mksh", "eval"}
)

# Words in front of the program actually run; their own flags are skipped
# too, so `sudo -E bash` resolves to `bash`. `busybox` is a multiplexer, not a
# sink: as a wrapper, `busybox ash` resolves to a shell (which runs stdin)
# while `busybox cat` stays allowed.
_PIPE_WRAPPERS = frozenset(
    {"sudo", "doas", "env", "command", "exec", "nohup", "time", "nice", "ionice",
     "setsid", "stdbuf", "busybox"}
)

_ENV_ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")

# Launcher options that consume the next word: in `sudo -u root bash` the
# program is bash, not `root`. `timeout` also takes a DURATION operand.
_LAUNCHER_VALUE_OPTS = MappingProxyType({
    "sudo": frozenset({"-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-T", "-U", "-R",
                       "--user", "--group", "--host", "--prompt", "--close-from",
                       "--chdir", "--role", "--type", "--command-timeout",
                       "--other-user", "--chroot"}),
    "doas": frozenset({"-u", "-C"}),
    "env": frozenset({"-u", "-C", "-S", "--unset", "--chdir", "--split-string"}),
    "nice": frozenset({"-n", "--adjustment"}),
    "ionice": frozenset({"-c", "-n", "-p", "-P", "-u", "--class", "--classdata",
                         "--pid", "--pgid", "--uid"}),
    "stdbuf": frozenset({"-i", "-o", "-e", "--input", "--output", "--error"}),
    "time": frozenset({"-f", "-o", "--format", "--output"}),
    "exec": frozenset({"-a"}),
    "timeout": frozenset({"-k", "-s", "--kill-after", "--signal"}),
})
_LAUNCHERS = _PIPE_WRAPPERS | {"timeout"}


def _launched_argv(tokens: list[str]) -> list[str]:
    """The argv a simple command runs, past `VAR=x`, shell keywords and
    launchers with their options."""
    i = 0
    while i < len(tokens):
        word = os.path.basename(tokens[i])
        if word in _LAUNCHERS:
            value_opts = _LAUNCHER_VALUE_OPTS.get(word, frozenset())
            i += 1
            while i < len(tokens) and tokens[i].startswith("-") and tokens[i] != "-":
                if tokens[i] == "--":
                    i += 1
                    break
                i += 2 if _option_takes_next(tokens[i], value_opts) else 1
            if word == "timeout":
                i += 1
        elif _ENV_ASSIGNMENT.match(tokens[i]) or tokens[i] in _SHELL_KEYWORDS:
            i += 1
        else:
            return tokens[i:]
    return []


def _option_takes_next(word: str, value_opts: frozenset[str]) -> bool:
    """`-u`, or a short cluster like `-Eu` whose value option comes last; in
    `-uroot` the value is glued on."""
    if word in value_opts:
        return True
    if word.startswith("--"):
        return False
    at = next((k for k, ch in enumerate(word[1:], 1) if "-" + ch in value_opts), None)
    return at == len(word) - 1

# A stage whose head cannot be read at all. Distinct from "" (empty stage), so
# the caller can deny on it rather than treating it as "no shell here".
_UNREADABLE_HEAD = "\x00unreadable\x00"

_PIPE_TO_SHELL_HINT = (
    "{src} ... | {sink} denied: this pipes bytes fetched over the network "
    "straight into a shell interpreter, which executes whatever the far end "
    "sent. Nothing between the fetch and the execution ever reads it — not the "
    "agent, not the operator.\n"
    "This is the intent of six deny rules (`Bash(curl *|bash*)` and its "  # arftl-allow: curl-pipe-shell - prose only; layer 3 matches tokenised pipeline stages, not this literal
    "spellings) that were MEASURED to stop nothing: Claude Code offers the "
    "whole command string only to exact- and prefix-type rules, so a wildcard "
    "pattern spanning a pipe is never matched against it.\n"
    "Instead: fetch to a file, READ the file, then run it deliberately —\n"
    "  curl -fsSL URL -o /tmp/install.sh\n"
    "  # read /tmp/install.sh, then:\n"
    "  bash /tmp/install.sh\n"
    "To run it anyway, run it yourself in the prompt with `! <command>`."
)

_PIPE_UNPARSEABLE_HINT = (
    "denied: this pipeline starts with a network fetch ({src}) and a later "
    "stage cannot be tokenised (unbalanced quote, or similar), so the guard "
    "cannot tell whether the fetched bytes are being piped into a shell.\n"
    "An unanalysable pipe out of a fetch is refused rather than waved through "
    "— \"the guard could not look\" must not render the same as \"the guard "
    "found nothing to object to\".\n"
    "Balance the quotes so the command parses, or run it yourself in the "
    "prompt with `! <command>`."
)


def _pipe_stages(command: str) -> list[list[str]]:
    """Group top-level segments into pipelines.

    `a | b && c | d` -> `[["a", "b"], ["c", "d"]]`. Only `|` continues a
    pipeline; `&&`, `||`, `;`, `&` and newline end one, except a newline
    right after `|`. `||` is consumed as a single operator by
    `_split_operators`, so it is never read as a pipe.
    """
    pipelines: list[list[str]] = []
    current: list[str] = []
    for seg, op in _split_operators(command):
        if not seg and op == "\n" and current:
            continue
        current.append(seg)
        if op != "|":
            pipelines.append(current)
            current = []
    if current:
        pipelines.append(current)
    return [[s for s in p if s] for p in pipelines if any(s for s in p)]


def _stage_head(stage: str) -> str:
    """Basename of the program a pipeline stage runs: `""` for an empty stage,
    `_UNREADABLE_HEAD` when the stage will not tokenise."""
    s = stage.strip()
    while s.startswith("("):
        s = s[1:].lstrip()
    while s.endswith(")"):
        s = s[:-1].rstrip()
    if not s:
        return ""
    try:
        tokens = shlex.split(s)
    except ValueError:
        return _UNREADABLE_HEAD
    argv = _launched_argv(tokens)
    return os.path.basename(argv[0]) if argv else ""


def _shell_c_script(argv: list[str]) -> str | None:
    """The script of `bash|sh|zsh|dash [opts] -c SCRIPT`, else None."""
    if not argv or os.path.basename(argv[0]) not in _SHELL_C_HEADS:
        return None
    i = 1
    while i < len(argv) and argv[i][:1] in ("-", "+") and argv[i] not in ("-", "--"):
        if argv[i] in ("-o", "+o", "-O", "+O", "--rcfile", "--init-file"):
            i += 2
            continue
        if argv[i].startswith("--"):
            i += 1
            continue
        if "c" in argv[i][1:]:
            return argv[i + 1] if i + 1 < len(argv) else None
        i += 1
    return None


def _shell_heredoc_bodies(command: str) -> list[str]:
    """Bodies of heredocs fed to a shell (`bash <<'EOF'`), which it runs."""
    bodies: list[str] = []
    lines = command.split("\n")
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        for m in _HEREDOC_OP_RE.finditer(line):
            opener = _split_operators(line[: m.start()])
            try:
                argv = _launched_argv(shlex.split(opener[-1][0])) if opener else []
            except ValueError:
                argv = []
            body: list[str] = []
            while i < len(lines) and lines[i].strip() != m.group(2):
                body.append(lines[i])
                i += 1
            i += 1
            if argv and os.path.basename(argv[0]) in _SHELL_C_HEADS and _shell_c_script(argv) is None:
                bodies.append("\n".join(body))
    return bodies


def _command_argvs(command: str, depth: int = 0) -> list[list[str]]:
    """The argv of every simple command `command` runs, launchers skipped,
    including those inside `sh -c` scripts, shell-fed heredocs and command
    substitutions. Heredoc bodies given to anything else are data."""
    return [argv for view in _views(command) for argv in _view_argvs(view, depth)]


def _view_argvs(command: str, depth: int) -> list[list[str]]:
    shell_text, _bodies = _split_heredocs(command)
    masked = _mask_single_quotes(shell_text)
    frags = [shell_text] + [shell_text[a:b] for a, b in _substitution_spans(masked)]
    out: list[list[str]] = []
    for frag in frags:
        for seg in _pipeline_subcommands(frag):
            seg = seg.strip().lstrip("({").rstrip(")}")
            try:
                tokens = shlex.split(seg)
            except ValueError:
                tokens = seg.split()
            argv = _launched_argv(tokens)
            if not argv:
                continue
            out.append(argv)
            script = _shell_c_script(argv)
            if script is not None and depth < 3:
                out.extend(_command_argvs(script, depth + 1))
    if depth < 3:
        for body in _shell_heredoc_bodies(command):
            out.extend(_command_argvs(body, depth + 1))
    return out


def _pipe_fragments(command: str) -> list[str]:
    """`command`, plus every `$( )` / backtick body nested inside it.

    A substitution body is executed by definition, so the shape below is the
    same command. [arftl-allow: curl-pipe-shell — prose]
    `echo $(curl … | bash)`. Multi-word tokens are not descended into: that
    would refuse ordinary commit subjects quoting the shape. Shares the `-delete`
    layer's fragment cap.
    """
    frags: list[str] = []
    seen: set[str] = set()
    queue: list[str] = [command]
    while queue and len(frags) < _MAX_FIND_FRAGMENTS:
        s = queue.pop(0)
        if s in seen:
            continue
        seen.add(s)
        frags.append(s)
        queue.extend(_command_substitutions(s))
    return frags


def _check_pipe_to_shell(command: str) -> str | None:
    """Detect a network fetch feeding a shell interpreter in one pipeline.

    The Denies/Allows list below quotes the shapes this function decides
    about. [arftl-allow: curl-pipe-shell — prose, not commands.]
    Denies: `curl … | bash` and every spelling of it, including through a
    later stage (`| tee x | bash`), a wrapper (`| sudo bash`), an absolute
    path (`| /bin/bash`), a subshell, or a command substitution.
    Allows: a fetch that feeds anything else (`| jq`, `| grep bash`), a shell
    fed from a local file (`cat x.sh | bash` — nothing untrusted arrived), and
    the shape quoted inside a string, where no shell ever sees the pipe.
    """
    for frag in _pipe_fragments(command):
        for stages in _pipe_stages(frag):
            if len(stages) < 2:
                continue
            heads = [_stage_head(s) for s in stages]
            for i, head in enumerate(heads):
                if head not in _PIPE_SOURCE_COMMANDS:
                    continue
                for downstream in heads[i + 1 :]:
                    if downstream in _PIPE_SHELL_SINKS:
                        return "bash-guard: " + _PIPE_TO_SHELL_HINT.format(
                            src=head, sink=downstream
                        )
                    if downstream == _UNREADABLE_HEAD:
                        return "bash-guard: " + _PIPE_UNPARSEABLE_HINT.format(src=head)
    return None


# Layer 3b: a background command that captures its exit status and then
# throws it away on a trailing echo.
# A `run_in_background` call is reported as "completed (exit code N)", N being
# the status of the last statement: capture `$?`, end on `echo`, and N is
# always 0. A foreground call is not caught: its output, `$?` line included,
# is read directly.
_STATUS_CAPTURE = re.compile(r"\$\?|\$\{\?\}|PIPESTATUS")
_STATUS_DISCARDING_TAIL = re.compile(r"^[\s({]*(?:builtin\s+)?(?:echo|printf)\b")

_BG_STATUS_MASKED_HINT = (
    "bash-guard: this background command captures its exit status and then "
    "ends on echo/printf, so the completion notice will report exit code 0 "
    "even if the command failed. That masked a failing gate as green and a "
    "push went out on it (2026-09-28).\n"
    "Keep the log line and re-raise the status as the last statement:\n"
    "  (<cmd> > LOG 2>&1; rc=$?; echo EXIT=$rc >> LOG; exit $rc)"
)


def _check_bg_status_masked(command: str, background: bool) -> str | None:
    if not background or not _STATUS_CAPTURE.search(command):
        return None
    body = command.rstrip().rstrip(")}; \t\n")
    parts = [(seg, op) for seg, op in _split_operators(body) if seg]
    # `echo EXIT=$? | tee -a LOG` discards the status the same way.
    while len(parts) > 1 and parts[-2][1] == "|" and _stage_head(parts[-1][0]) == "tee":
        parts.pop()
    if not parts or not _STATUS_DISCARDING_TAIL.match(parts[-1][0]):
        return None
    # `cmd && echo …` skips the echo when cmd fails, so cmd's status is reported.
    if len(parts) > 1 and parts[-2][1] == "&&":
        return None
    # A `$?` inside a loop body tests an in-loop command; only a capture after
    # the last `done` is a status the trailing echo throws away.
    last_done = max((i for i, (seg, _op) in enumerate(parts)
                     if re.match(r"done\b", seg)), default=-1)
    if not any(_STATUS_CAPTURE.search(seg) for seg, _op in parts[last_done + 1:]):
        return None
    return _BG_STATUS_MASKED_HINT


# Layer 3c: a build/test gate piped into tee.
# A pipeline exits with its last stage's status and pipefail is off by
# default, so `<gate> | tee LOG` reports tee's 0 for a failing build. Only
# gates are refused: piping anything else into tee is routine
# (`git diff | tee x.patch`).
_SET_O_FLAGS = re.compile(r"[-+][A-Za-z]*o[A-Za-z]*")
_REDIRECT_AMPERSAND = re.compile(r"(?<=[<>])&|&(?=>)")
_GATE_SUBCOMMANDS = {
    "nix": frozenset({"build", "flake check"}),
    "cargo": frozenset({"test", "build", "check", "clippy", "nextest"}),
    "go": frozenset({"test", "build", "vet"}),
}
_JS_RUNNERS = frozenset({"npm", "pnpm", "yarn", "bun"})
_JS_GATE_SCRIPTS = frozenset({"test", "check", "build", "lint", "typecheck"})
_GATE_PROGRAMS = frozenset({"nix-build", "nixos-rebuild", "pytest", "py.test",
                            "tox", "make", "gradlew", "bats"})
_GATE_TEE_HINT = (
    "bash-guard: this pipes a build/test gate through `tee`, so the exit "
    "status reported is the last pipeline stage's, not the gate's: a failing "
    "build or test run reads as exit 0, and anything chained after it with "
    "`&&` runs anyway.\n"
    "Keep the gate's status: start with `set -o pipefail; <cmd> 2>&1 | tee LOG`, or "
    "write the log without a pipe: `<cmd> > LOG 2>&1; rc=$?; tail -n 40 LOG; "
    "exit $rc`."
)


def _gate_argv(stage: str) -> list[str]:
    """The argv a pipeline stage really runs, past launchers and `nix
    develop|shell … -c|--command`, so `timeout 600 nix develop -c cargo test`
    yields `cargo test`."""
    try:
        argv = _launched_argv(shlex.split(stage.strip().lstrip("({").rstrip(")}")))
    except ValueError:
        return []
    while argv[:1] == ["nix"] and argv[1:2] in (["develop"], ["shell"]):
        cut = next((j for j, t in enumerate(argv) if t in ("-c", "--command")), None)
        if cut is None:
            return argv
        argv = _launched_argv(argv[cut + 1:])
    return argv


def _is_gate(argv: list[str], depth: int = 0) -> bool:
    if not argv:
        return False
    script = _shell_c_script(argv)
    if script is not None:
        script = _REDIRECT_AMPERSAND.sub(" ", script.replace("|&", "|"))
        return depth < 3 and any(_is_gate(_gate_argv(s), depth + 1)
                                 for s in _pipeline_subcommands(script))
    prog = os.path.basename(argv[0])
    if prog in ("bash", "sh") and len(argv) > 1:
        argv = argv[1:]
        prog = os.path.basename(argv[0])
    if prog in _GATE_PROGRAMS or argv[0].endswith("scripts/check"):
        return True
    if prog.startswith("python") and argv[1:3] == ["-m", "pytest"]:
        return True
    if prog in _JS_RUNNERS:
        script = argv[2:3] if argv[1:2] == ["run"] else argv[1:2]
        return bool(script) and script[0] in _JS_GATE_SCRIPTS
    subs = _GATE_SUBCOMMANDS.get(prog, frozenset())
    return " ".join(argv[1:2]) in subs or " ".join(argv[1:3]) in subs


def _check_gate_tee_masked(command: str, depth: int = 0) -> str | None:
    """Each script a shell runs (`sh -c`, a shell-fed heredoc) is its own
    scope: pipefail is not inherited by a child shell, nor handed back."""
    if "tee" not in command:
        return None
    shell_text, _bodies = _split_heredocs(command)
    shell_text = _REDIRECT_AMPERSAND.sub(" ", shell_text.replace("|&", "|"))
    pipelines = _pipe_stages(shell_text)
    scripts = [_shell_c_script(_gate_argv(s)) for p in pipelines for s in p]
    inner = [s for s in scripts if s is not None] + _shell_heredoc_bodies(command)
    if depth < 3 and any(_check_gate_tee_masked(v, depth + 1) for s in inner for v in _views(s)):
        return _GATE_TEE_HINT
    first = [s for s in _split_operators(shell_text) if s[1] != "\n" or s[0][:1] not in ("", "#")]
    lead, op = first[0] if first else ("", "")
    pipefail = op in ("", ";", "\n", "&&") and lead.startswith("set ") and _pipefail_set(lead)
    for stages in pipelines:
        if len(stages) == 1:
            pipefail = pipefail and _pipefail_set(stages[0]) is not False
            continue
        heads = [_stage_head(s) for s in stages]
        for i, stage in enumerate(stages[:-1]):
            if not pipefail and "tee" in heads[i + 1:] and _is_gate(_gate_argv(stage)):
                return _GATE_TEE_HINT
    return None


def _pipefail_set(stage: str) -> bool | None:
    """True for `set -o pipefail` (also `-euo pipefail`), False for `+o`."""
    argv = _gate_argv(_join_continuations(stage))
    found = None
    for flags, name in zip(argv[1:], argv[2:]) if argv[:1] == ["set"] else ():
        if name == "pipefail" and _SET_O_FLAGS.fullmatch(flags):
            found = flags[0] == "-"
    return found


# Layer 3d: `gh api` calls that merge or arm auto-merge.
# The `gh api` deny globs in settings.json are case-sensitive and see only the
# command text, so `-X put`, the REST branch-merge endpoint and a GraphQL
# query read from a file pass them. Without parsing gh's flags, any argument
# ending in a merge endpoint next to any method or field flag is refused, as
# is a GraphQL call whose query cannot be read.
_GH_MERGE_MUTATIONS = re.compile(
    r"enablePullRequestAutoMerge|mergePullRequest|enqueuePullRequest|mergeBranch", re.IGNORECASE)
_GH_MERGE_ENDPOINT = re.compile(r"\S*/(?:pulls/[^/\s]+/merge|merges)/?")
_GH_HOST_PREFIX = re.compile(r"^(?:https?://[^/]+)?/*(?:api/(?:v3/)?)?")
_GH_WRITE_FLAG = re.compile(r"-[A-Za-z]*[XfF]|--(?:method|field|raw-field|input)(?:=|$)")
_GH_GET = frozenset({"-XGET", "-X=GET", "--method=GET", "-X\0GET", "--method\0GET"})
_GH_QUERY_FIELD = re.compile(r"(?:-[A-Za-z]*[fF]|--(?:raw-)?field=)?query=(.*)", re.DOTALL)
_SHELL_VALUE = re.compile(r"\$\(|\$\{|`|^\$[A-Za-z_]\w*$")
_GH_MERGE_HINT = (
    "bash-guard: this `gh api` call {why}. Merging a PR or a branch, turning "
    "on auto-merge and queueing a PR are the user's click (CLAUDE.md), by any "
    "route: REST, GraphQL or an MCP tool.\n"
    "Report the PR as ready with its full URL and leave the merge to the user."
)
_GH_QUERY_UNSEEN = (
    "does not carry its GraphQL query inline as text (it comes from a file, "
    "stdin or a shell expansion, or there is no `query=` field), so the guard "
    "cannot see whether it merges. For a read, put the query inline: "
    "`gh api graphql -f query='...'`"
)


def _check_gh_merge(command: str) -> str | None:
    if "gh" not in command:
        return None
    for argv in _command_argvs(command):
        if os.path.basename(argv[0]) == "gh" and "api" in argv[1:]:
            why = _gh_api_merge(argv[1:])
            if why:
                return _GH_MERGE_HINT.format(why=why)
    return None


def _gh_api_merge(words: list[str]) -> str | None:
    """Why this `gh api` call may merge or arm auto-merge, else None."""
    paths = {_GH_HOST_PREFIX.sub("", w).split("?", 1)[0].lower() for w in words}
    if "graphql" in paths:
        return _gh_graphql_merge(words)
    if any(_GH_MERGE_ENDPOINT.fullmatch(p) for p in paths) and any(
            _GH_WRITE_FLAG.match(w) and not {w, w + "\0" + n} & _GH_GET
            for w, n in zip(words, words[1:] + [""])):
        return "merges a pull request or a branch"
    return None


def _gh_graphql_merge(words: list[str]) -> str | None:
    if any(_GH_MERGE_MUTATIONS.search(w) for w in words):
        return "sends a merge, auto-merge or merge-queue mutation"
    queries = [m.group(1) for w in words if (m := _GH_QUERY_FIELD.fullmatch(w))]
    if (not queries or any(w.startswith("--input") for w in words)
            or any(q.startswith("@") or _SHELL_VALUE.search(q) for q in queries)):
        return _GH_QUERY_UNSEEN
    return None


# Layer 4: the nixos-config push gate.
# Requires a filled `Pre-push checklist:` in the HEAD commit and cross-checks
# its claims against the diff, because a green build is not a working feature.
# Every push whose destination is main is refused. `Override: [skip-vm-gate]
# <reason>` bypasses the checklist and stays readable in `git log`.

# Detected by remote URL, not path, so the gate fires wherever the worktree
# lives. Patterns match the tail `[:/]owner/repo(.git)?`.
_NIXOS_REPO_REMOTE_PATTERNS: list["re.Pattern[str]"] = [
    re.compile(r"[:/]jonathanmoregard/nixos-config(?:\.git)?/?$"),
]

# Heuristic "this diff has branching / runtime / multistep behaviour" markers.
# Order matters only for the rejection-message hit list (first-match labels).
_NIXOS_RISKY_MARKERS = re.compile(
    r"\bmkIf\b"
    r"|\boptionals\b"
    r"|\bExecStart"
    r"|writeShellApplication"
    r"|writeShellScriptBin"
    r"|pass_selection_to_program"
    r"|\bmicrovm\b"
    r"|\bvirtiofsd\b"
    r"|networking\.useDHCP"
    r"|activationScripts?"
    r"|systemd\.(?:services|timers|user\.services)\."
    r"|\bsh\s+-c\s+"
    r"|\bbash\s+-c\s+"
)

_NIXOS_CHECKLIST_HEADER = re.compile(r"^Pre-push checklist:\s*$", re.MULTILINE)
# The header with leading whitespace, which the anchored one cannot match.
# Recognised only to name that cause instead of reporting no checklist.
_NIXOS_INDENTED_HEADER = re.compile(r"^[ \t]+Pre-push checklist:\s*$", re.MULTILINE)
# Field lines are top-level only (`^-\s`, not `^\s*-\s`): indented sub-bullets
# of a multi-line value are joined onto it by `_nixos_parse_checklist` instead
# of overwriting the field map.
_NIXOS_CHECKLIST_FIELD = re.compile(r"^-\s*([^:\n]+?)\s*:\s*(.*)$")
_NIXOS_OVERRIDE = re.compile(r"^Override:\s*\[skip-vm-gate\]\s*(\S.+)$", re.MULTILINE)
# An unfilled `<placeholder>` template hint counts as empty. Anchored at the
# start only: a wrapped value with a continuation joined on no longer ends in
# `>`.
_NIXOS_TEMPLATE_PLACEHOLDER = re.compile(r"^<[^>]*>")
_NIXOS_FEATURE_VM_FILE_IN_DIFF = re.compile(
    r"^diff --git .*modules/nixos/feature-vm\.nix\b", re.MULTILINE
)

# The `Type: risky` fields, in template order. Module level because a wrap
# that hides `Type:` itself must be reported as a wrap, before `Type:` is read.
_NIXOS_REQUIRED_FIELDS = (
    "rebased on origin/main",
    "local gate",
    "interactive smoke (nixos-agent-testing)",
    "advisor review (advice-refine-test-loop)",
    "feature-vm.nix modified",
    "risky markers in diff",
    "behavioural evidence",
)
_NIXOS_CHECKLIST_KNOWN_FIELDS = ("type", "justification") + _NIXOS_REQUIRED_FIELDS
_NIXOS_DIFF_SCOPE = (
    "Type, feature-vm and risky-marker checks read the whole branch diff "
    "`git diff origin/main...HEAD`, not only HEAD: merging main into the "
    "branch can bring markers in."
)

_NIXOS_GATE_HELP = (
    "nixos-config push gate refused this push (remote points at "
    "jonathanmoregard/nixos-config).\n\n"
    "HEAD commit message must contain a 'Pre-push checklist:' block.\n"
    # Printed flush left: both regexes are anchored at column 0, so an indented
    # copy parses as no checklist and the gate would refuse its own template.
    "Template — copy it FLUSH LEFT (leading spaces void the block), then "
    "fill the values:\n\n"
    "Pre-push checklist:\n"
    "- Type: pure-data           # OR 'risky' for branching/multistep/runtime\n"
    "- Justification: <one line: why this diff is data only — needed for pure-data>\n"
    "- Rebased on origin/main: yes\n"
    "- Local gate: nix build .#checks.x86_64-linux.dellan-vm rc=0\n"
    "- Interactive smoke (nixos-agent-testing): <yes — cmd + observed | N/A — reason>\n"
    "- Advisor review (advice-refine-test-loop): <yes — rounds + verdict | N/A — reason>\n"
    "- feature-vm.nix modified: no    # MUST match actual diff\n"
    "- Risky markers in diff: <list, or 'none'>\n"
    "- Behavioural evidence: <what you actually exercised — command + observed output>\n\n"
    "A value too long for one line continues on the NEXT line indented by two "
    "spaces; that attaches it to the field above. An unindented continuation "
    "ends the block.\n\n"
    "For 'Type: pure-data' (package add, version bump, comment), only Type +\n"
    "Justification are required; diff is verified to have no risky markers.\n"
    + _NIXOS_DIFF_SCOPE + "\n\n"
    "Commit and push in separate Bash calls: the gate reads HEAD before the "
    "command runs.\n\n"
    "Bypass (audited): add 'Override: [skip-vm-gate] <reason>' to commit message.\n"
)
_NIXOS_CHAINED_COMMIT_HELP = (
    "nixos push gate: this push is chained after `{step}` in the same call. "
    "The gate reads the HEAD commit message and the branch diff before the "
    "command runs, so it would judge HEAD as it was and never see the commit "
    "`{step}` makes or moves to. Run `{step}` as its own Bash call, then the "
    "push as a separate one."
)
_GIT_HEAD_MOVERS = frozenset({
    "commit", "cherry-pick", "revert", "merge", "rebase", "am", "pull", "reset",
    "checkout", "switch", "update-ref", "symbolic-ref", "bisect", "filter-branch",
})
_GIT_GLOBAL_VALUE_OPTS = frozenset({"-C", "-c", "--git-dir", "--work-tree", "--namespace",
                                    "--config-env", "--super-prefix"})
_NIXOS_TYPE_WITH_TAIL = re.compile(r"^(?:pure-data|risky)\b\s*\S")


def _nixos_git(worktree: str, args: list[str]) -> tuple[int, str, str]:
    """Run one git command for the gate. Faults fail closed.

    A non-zero exit from git is an answer ("unknown revision") and is returned.
    A fault (git absent, hung, or refused by the OS) denies. Output is decoded
    permissively, since `git diff` of binary blobs is not valid UTF-8.
    """
    budget = min(float(NIXOS_GIT_TIMEOUT_S), _remaining_budget())
    if budget <= 0:
        _fail_closed(
            "the nixos push gate ran out of the guard's whole-hook budget before "
            f"`git {' '.join(args)}` could answer"
        )
    try:
        proc = subprocess.run(
            ["git", "-C", worktree, *args],
            capture_output=True,
            text=False,
            timeout=budget,
        )
    except subprocess.TimeoutExpired:
        _fail_closed(
            f"`git {' '.join(args)}` in {worktree!r} did not answer within "
            f"{budget:.1f}s, so the nixos push gate could not evaluate this push"
        )
    except (OSError, ValueError) as exc:
        _fail_closed(
            f"`git {' '.join(args)}` could not be invoked for the nixos push gate: "
            f"{type(exc).__name__}: {exc}"
        )
    return (
        proc.returncode,
        proc.stdout.decode("utf-8", errors="replace"),
        proc.stderr.decode("utf-8", errors="replace"),
    )


def _nixos_pipeline_subcommands(command: str) -> list[str]:
    """Pipeline split that also strips a leading '(' from subshell forms such
    as `(cd X && git push)`."""
    out: list[str] = []
    for sub in _pipeline_subcommands(command):
        s = sub.strip()
        while s.startswith("("):
            s = s[1:].lstrip()
        while s.endswith(")"):
            s = s[:-1].rstrip()
        if s:
            out.append(s)
    return out


def _nixos_extract_cd_target(command: str) -> str | None:
    """Last `cd <path>` target encountered in the pipeline chain.

    Returns an absolute path (with ~ expansion) or None. Quotes around the
    path are stripped. Only `cd` as the leading token of a subcommand counts
    — a `cd` mid-command (rare) is ignored.
    """
    last: str | None = None
    for sub in _nixos_pipeline_subcommands(command):
        m = re.match(r"^cd\s+(.+?)\s*$", sub)
        if not m:
            continue
        raw = m.group(1).strip()
        if (raw.startswith('"') and raw.endswith('"')) or (
            raw.startswith("'") and raw.endswith("'")
        ):
            raw = raw[1:-1]
        try:
            last = os.path.abspath(os.path.expanduser(raw))
        except (ValueError, OSError):
            continue
    return last


def _remote_is_nixos_config(url: str) -> bool:
    url = (url or "").strip()
    if not url:
        return False
    return any(p.search(url) for p in _NIXOS_REPO_REMOTE_PATTERNS)


def _repo_has_nixos_remote(repo_root: str) -> bool:
    """Any remote, not just origin, so a fork or mirror with another push target
    is still gated."""
    rc, out, err = _nixos_git(repo_root, ["remote", "-v"])
    if rc != 0:
        # rev-parse already answered for this path, so it is a working tree: a
        # failure here means git could not list its remotes, not that there are none,
        # and False would switch the gate off.
        _fail_closed(
            f"the nixos push gate could not list the remotes of {repo_root!r}, "
            "so it cannot tell whether this is a nixos-config push "
            f"(`git remote -v` exited {rc}: {err.strip()[:160]!r})"
        )
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and _remote_is_nixos_config(parts[1]):
            return True
    return False


def _candidate_repo_paths(command: str, cwd: str | None) -> tuple[list[str], list[str]]:
    """Paths that may hold the push's repository, most specific first:
    ``(paths, unresolved)``. A candidate that will not resolve (a deleted working
    directory) goes in ``unresolved`` instead of being dropped: a shorter list
    reads as "not a nixos push", which allows.
    """
    candidates: list[str] = []
    unresolved: list[str] = []
    # `cd A && git -C B push` pushes B. The session cwd only matters for a push
    # that names no path.
    m = re.search(r"\bgit\s+(?:[^\n;|&]*?\s+)?-C\s+(\S+)", command)
    if m:
        raw = m.group(1).strip("\"'")
        try:
            candidates.append(os.path.abspath(os.path.expanduser(raw)))
        except (ValueError, OSError) as exc:
            unresolved.append(f"the `git -C {raw[:80]}` path ({type(exc).__name__})")
    cd_target = _nixos_extract_cd_target(command)
    if cd_target:
        candidates.append(cd_target)
    if isinstance(cwd, str) and cwd.strip():
        candidates.append(cwd)
    try:
        candidates.append(os.getcwd())
    except OSError as exc:
        unresolved.append(f"the hook's own working directory ({type(exc).__name__})")
    seen: set[str] = set()
    deduped: list[str] = []
    for p in candidates:
        if p and p not in seen:
            seen.add(p)
            deduped.append(p)
    return deduped, unresolved


# git's stderr (case-insensitive substrings) for failures that are answers,
# not faults: git will not use this path for this user, so the push cannot
# succeed from it either. Dubious ownership is root-owned /etc/nixos without
# a `safe.directory` exception.
_NIXOS_GIT_UNUSABLE_PATH = (
    "not a git repository",
    "cannot change to",
    "detected dubious ownership",
)


def _nixos_resolve_target_repo(command: str, cwd: str | None) -> str | None:
    """Working-tree top-level, if the push's repository is a nixos-config clone.

    Detection is by remote URL, not path. None means "no nixos-config repo
    here", which allows, so an unresolvable candidate denies instead. The
    candidates are fallbacks, not a search: the first that is a working tree is
    the push's repository (`cd <repo> && git push` pushes <repo>); later ones
    count only when an earlier one was not a repository at all.
    """
    paths, unresolved = _candidate_repo_paths(command, cwd)
    for path in paths:
        rc, toplevel, err = _nixos_git(path, ["rev-parse", "--show-toplevel"])
        if rc != 0:
            # Some non-zero exits are answers (`_NIXOS_GIT_UNUSABLE_PATH`). Any other is
            # git failing to answer (an unparseable `.git/config`, an unreadable object
            # store) and denies.
            if any(m in err.lower() for m in _NIXOS_GIT_UNUSABLE_PATH):
                continue
            if "must be run in a work tree" in err.lower():
                # A bare repo, or a `.git` directory as the cwd: a real repository with no
                # working tree. Ask git for its git dir instead of denying or allowing blind.
                rc_gd, gitdir, err_gd = _nixos_git(
                    path, ["rev-parse", "--absolute-git-dir"]
                )
                if rc_gd == 0 and gitdir.strip():
                    if _repo_has_nixos_remote(gitdir.strip()):
                        return gitdir.strip()
                    break  # a repository, and not nixos-config: that is the answer
                _fail_closed(
                    f"the nixos push gate found a git repository at {path!r} with "
                    "no working tree and could not resolve its git directory "
                    f"either (`git rev-parse --absolute-git-dir` exited {rc_gd}: "
                    f"{err_gd.strip()[:160]!r})"
                )
            _fail_closed(
                f"the nixos push gate could not determine whether {path!r} is a "
                "git working tree, so it cannot say this push is NOT a "
                f"nixos-config push (`git rev-parse --show-toplevel` exited "
                f"{rc}: {err.strip()[:160]!r})"
            )
        repo_root = toplevel.strip()
        if not repo_root:
            continue
        if _repo_has_nixos_remote(repo_root):
            return repo_root
        break  # the push's repository is this one, and it is not nixos-config
    if unresolved:
        _fail_closed(
            "the nixos push gate found no nixos-config repo among the paths it "
            "could resolve, but it could not resolve " + "; ".join(unresolved)
            + " — so it cannot say this push is NOT a nixos-config push"
        )
    return None


def _nixos_command_pushes(command: str) -> bool:
    """True if a `git push` is present (excluding --dry-run).

    The flags before `push` may be `k=v` (`git -c protocol.version=2 push`).
    """
    for sub in _nixos_pipeline_subcommands(command):
        if not re.search(r"\bgit\s+(?:-C\s+\S+\s+)?(?:[\w.-]+(?:=\S+)?\s+)*push\b", sub):
            continue
        # `--dry-run` must be a real flag, not text in a trailing shell comment:
        # `git push origin feat # --dry-run` pushes.
        effective = re.split(r"(?:^|\s)#", sub, maxsplit=1)[0]
        if re.search(r"(?:^|\s)--dry-run(?:\s|$)", effective):
            continue
        return True
    return False


def _nixos_head_mover_before_push(command: str) -> str | None:
    """`git <verb>` that makes or moves HEAD before a gated push in this call.
    A shell-fed heredoc that moves HEAD counts wherever it sits."""
    stripped, _hidden = _strip_heredoc_bodies(command)
    movers = [m for body in _shell_heredoc_bodies(command) for m in _git_head_movers(body)]
    for sub in _nixos_pipeline_subcommands(stripped):
        if movers and _nixos_command_pushes(sub):
            return movers[0]
        movers += _git_head_movers(re.split(r"(?:^|\s)#", sub, maxsplit=1)[0])
    return None


def _git_head_movers(text: str) -> list[str]:
    movers: list[str] = []
    for argv in _command_argvs(text):
        if os.path.basename(argv[0]) != "git":
            continue
        i = 1
        while i < len(argv) and argv[i].startswith("-"):
            i += 2 if argv[i] in _GIT_GLOBAL_VALUE_OPTS else 1
        if i < len(argv) and argv[i] in _GIT_HEAD_MOVERS:
            movers.append("git " + argv[i])
    return movers


class _ChecklistParse(dict):
    """The field map, plus what ended the block and what was written below it.

    A `dict` subclass, so callers use it as the plain field map; the extra
    attributes let the gate tell a wrapped value from an absent field.
    """

    #: The line that ended the block, stripped, or None if nothing did.
    terminator: str | None = None
    #: Top-level `- Field:` keys that appear BELOW the terminator, in order.
    fields_after: tuple[str, ...] = ()


def _nixos_parse_checklist(commit_msg: str) -> _ChecklistParse | None:
    """Extract the `Pre-push checklist:` field map. None if header missing.

    The block ends at the first non-field, non-blank, non-comment, non-indented
    line after the header, or at end-of-message. Keys are lowercased + stripped.
    An indented continuation is joined onto the value above (it cannot overwrite
    a field: `_NIXOS_CHECKLIST_FIELD` is anchored at column 0). An unindented one
    looks like the commit body resuming, so the block ends there, but the
    terminator and any fields below it are recorded so that `_check_nixos_push`
    can name the wrap instead of calling those fields missing.
    """
    if not _NIXOS_CHECKLIST_HEADER.search(commit_msg):
        return None
    fields = _ChecklistParse()
    in_block = False
    last_key: str | None = None
    blank_since_field = False
    lines = commit_msg.splitlines()
    for i, line in enumerate(lines):
        if _NIXOS_CHECKLIST_HEADER.match(line):
            in_block = True
            last_key = None
            blank_since_field = False
            continue
        if not in_block:
            continue
        stripped = line.strip()
        if stripped == "" or stripped.startswith("#"):
            # A blank line does not end the block; it breaks contiguity.
            if stripped == "":
                blank_since_field = True
            continue
        m = _NIXOS_CHECKLIST_FIELD.match(line)
        if m:
            key = m.group(1).strip().lower()
            val = m.group(2).strip()
            # Drop inline `# comment` tails so the template's hint text doesn't
            # poison values when the agent left it untrimmed.
            val = re.sub(r"\s+#.*$", "", val).strip()
            fields[key] = val
            last_key = key
            blank_since_field = False
            continue
        if line[:1].isspace() and last_key is not None:
            tail = re.sub(r"\s+#.*$", "", stripped).strip()
            if tail:
                fields[last_key] = (fields[last_key] + " " + tail).strip()
            continue
        # First unrelated line ends the block. Record it and the fields in the run
        # after it, so a wrap can be named. Contiguity tells a wrap apart: a wrapped
        # value and the fields it swallowed have no blank line before the terminator
        # or between it and them. A commit body that bullets a field name after a
        # blank line is not a wrap.
        fields.terminator = stripped
        after: list[str] = []
        if not blank_since_field:
            for later in lines[i:]:
                if later.strip() == "":
                    break
                m2 = _NIXOS_CHECKLIST_FIELD.match(later)
                if m2:
                    after.append(m2.group(1).strip().lower())
        fields.fields_after = tuple(after)
        break
    return fields


# nixos-config `main` is deployed as root by nixos-auto-deploy and its upstream
# protection does not bind admins, so every push whose destination is main is
# refused, before the checklist and before `Override: [skip-vm-gate]`.
_NIXOS_PROTECTED_BRANCH = "main"
# `git push` options that consume the NEXT argument as their value.
_GIT_PUSH_VALUE_OPTS = frozenset({"-o", "--push-option", "--repo", "--receive-pack", "--exec"})
_GIT_PUSH_EVERY_BRANCH_OPTS = frozenset({"--all", "--mirror", "--branches"})
_NIXOS_MAIN_PUSH_HELP = (
    "nixos push gate: this push would update nixos-config `main` directly "
    "({why}).\n\n"
    "main auto-deploys as root, and the upstream branch protection does not "
    "bind admins, so a direct push skips every required check. Push a feature "
    "branch and open a pull request instead: from a "
    "~/Repos/nixos-config-worktrees/<slug> worktree, `git push -u origin "
    "<branch>`, then `gh pr create`.\n"
    "There is no override: `Override: [skip-vm-gate]` does not apply to main."
)
_NIXOS_UNRESOLVED_PUSH_HELP = (
    "nixos push gate: cannot tell where this nixos-config push lands ({why}), "
    "so it is refused rather than guessed (a push to main must never slip "
    "through a wrapper).\n\n"
    "Issue the push as a plain literal command instead: "
    "`git push <remote> <branch>` with the names written out, e.g. "
    "`git push -u origin my-feature` — no `bash -c`/`eval`/`xargs`, no "
    "`$VAR` and no `$(...)`."
)


_HEREDOC_START = re.compile(r"<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")


# A heredoc whose body is only DATA: a commit message read by `git commit -F -`
# (or `git tag -F -`). Any other opener (bash, python3, cat | sh, ...) may
# execute its body.
_HEREDOC_DATA_OPENER = re.compile(r"\bgit\s+(?:commit|tag)\b[^|;&]*\s-F\s*-(?:\s|$)")
_GIT_PUSH_TEXT = re.compile(r"\bgit\s+(?:-C\s+\S+\s+)?(?:[\w.-]+(?:=\S+)?\s+)*push\b")


def _strip_heredoc_bodies(command: str) -> tuple[str, bool]:
    """Drop heredoc bodies, and say whether a push hid inside an executable one.

    A commit message that mentions `git push` next to `$(...)` must not read as
    an unresolvable push, but `bash <<EOF` / `python3 - <<EOF` run their body, so
    a push inside one of those is reported (fail closed)."""
    out: list[str] = []
    ends: list[str] = []
    data_body = False
    hidden_push = False
    for line in command.split("\n"):
        if ends:
            if line.strip() == ends[0]:
                ends.pop(0)
            elif not data_body and _GIT_PUSH_TEXT.search(line):
                hidden_push = True
            continue
        out.append(line)
        opened = [m.group(2) for m in _HEREDOC_START.finditer(line)]
        if opened:
            data_body = bool(_HEREDOC_DATA_OPENER.search(line))
            ends.extend(opened)
    return "\n".join(out), hidden_push


def _nixos_push_shapes(command: str) -> list[tuple[str, object]]:
    """Every git push in the command, classified for the main-destination check.

    ("literal", args)    a plain `[VAR=x ...] git ... push <args>` whose args
                         are all literal words: the destination is knowable.
    ("unresolved", why)  a push the parser cannot see through: a shell wrapper
                         (`bash -c`, `eval`, `xargs`, `env -S`, ...), command
                         substitution, or a `$variable` in the git argv. These
                         fail closed.
    A literal push carrying `--dry-run` is dropped: it updates nothing.
    """
    out: list[tuple[str, object]] = []
    stripped, hidden_push = _strip_heredoc_bodies(command)
    if hidden_push:
        out.append(("unresolved", "the push sits in a heredoc that a shell or interpreter runs"))
    for sub in _nixos_pipeline_subcommands(stripped):
        effective = re.split(r"(?:^|\s)#", sub, maxsplit=1)[0]
        if not _GIT_PUSH_TEXT.search(effective):
            continue
        if "`" in effective or "$(" in effective or "<(" in effective:
            out.append(("unresolved", "command substitution in the push"))
            continue
        try:
            toks = shlex.split(effective)
        except ValueError:
            out.append(("unresolved", "quoting the gate cannot parse"))
            continue
        git_at = next((i for i, t in enumerate(toks) if os.path.basename(t) == "git"), None)
        if git_at is None or "push" not in toks[git_at + 1:]:
            wrapper = toks[0] if toks else "a wrapper"
            out.append(("unresolved", f"the push runs inside `{wrapper}`"))
            continue
        prefix = [t for t in toks[:git_at] if not _ENV_ASSIGNMENT.match(t)]
        if prefix:
            out.append(("unresolved", f"the push runs through `{prefix[0]}`"))
            continue
        if any("$" in t for t in toks[git_at:]):
            out.append(("unresolved", "a $variable in the push"))
            continue
        args = toks[toks.index("push", git_at + 1) + 1:]
        opts = args[: args.index("--")] if "--" in args else args
        if "--dry-run" in opts or "-n" in opts:
            continue
        out.append(("literal", args))
    return out


def _nixos_push_arg_lists(command: str) -> list[list[str]]:
    """The arguments after `push` for every literal, non-dry-run git push."""
    return [a for kind, a in _nixos_push_shapes(command) if kind == "literal" and isinstance(a, list)]


def _nixos_ref_is_main(dst: str) -> bool:
    if "*" in dst:  # glob refspec, e.g. refs/heads/*:refs/heads/*
        return fnmatch.fnmatchcase("refs/heads/" + _NIXOS_PROTECTED_BRANCH, dst)
    for prefix in ("refs/heads/", "heads/"):
        if dst.startswith(prefix):
            return dst[len(prefix):] == _NIXOS_PROTECTED_BRANCH
    return dst == _NIXOS_PROTECTED_BRANCH


def _nixos_default_push_dst(worktree: str, branch: str) -> str:
    """Where a refspec-less push sends the current branch, per git itself."""
    rc, mode, _ = _nixos_git(worktree, ["config", "--get", "push.default"])
    if rc == 0 and mode.strip() == "matching":
        return _NIXOS_PROTECTED_BRANCH  # every same-named branch, main included
    rc, ref, _ = _nixos_git(worktree, ["rev-parse", "--symbolic-full-name", "@{push}"])
    ref = ref.strip()
    if rc == 0 and ref.startswith("refs/remotes/"):
        return ref.split("/", 3)[3] if ref.count("/") >= 3 else ref
    return branch


def _nixos_push_to_main_reason(command: str, worktree: str, branch: str) -> str | None:
    """Why this command would update main, or None if no push lands there."""
    for args in _nixos_push_arg_lists(command):
        positional: list[str] = []
        flags: set[str] = set()
        i = 0
        while i < len(args):
            a = args[i]
            if a == "--":
                positional.extend(args[i + 1:])
                break
            if a.startswith("-") and a != "-":
                name = a.split("=", 1)[0]
                if name in _GIT_PUSH_EVERY_BRANCH_OPTS:
                    return f"`{a}` pushes every branch, main included"
                flags.add(name)
                if not a.startswith(("--", "-o")) and "d" in a[1:]:
                    flags.add("--delete")  # -d, or bundled like -fd
                takes_next = name in _GIT_PUSH_VALUE_OPTS and "=" not in a and (
                    a.startswith("--") or a == "-o"
                )
                i += 2 if takes_next else 1
                continue
            positional.append(a)
            i += 1
        refspecs = positional[1:]
        if not refspecs:
            if flags & {"--tags", "-d", "--delete"}:
                continue
            dst = _nixos_default_push_dst(worktree, branch)
            if _nixos_ref_is_main(dst):
                return f"a push without a refspec sends branch {branch!r} to {dst!r}"
            continue
        for spec in refspecs:
            s = spec.lstrip("+")
            if "--delete" in flags:
                dst = s
            elif ":" in s:
                src, dst = s.split(":", 1)
                dst = dst or src
            else:
                dst = s
            if dst in ("HEAD", "@"):
                dst = branch
            if _nixos_ref_is_main(dst):
                return f"refspec `{spec}` targets main"
    return None


def _check_nixos_push(command: str, cwd: str | None) -> str | None:
    """Gate `git push` of a nixos-config branch. Returns rejection text, or None.

    Pure-data pushes with a minimal trailer pass; risky pushes need the full
    trailer and the mechanical cross-checks to agree with the diff. Anything the
    gate cannot evaluate routes through `_fail_closed`.
    """
    shapes = _nixos_push_shapes(command)
    unresolved = [why for kind, why in shapes if kind == "unresolved"]
    # `_nixos_command_pushes` drops any line carrying `--dry-run`; a wrapped
    # push (`bash -c 'git push origin main' --dry-run`) must not ride on that.
    if not _nixos_command_pushes(command) and not unresolved:
        return None
    worktree = _nixos_resolve_target_repo(command, cwd)
    if not worktree:
        return None
    if unresolved:
        return _NIXOS_UNRESOLVED_PUSH_HELP.format(why=unresolved[0])
    rc, branch, _ = _nixos_git(worktree, ["branch", "--show-current"])
    branch = branch.strip() if rc == 0 else ""
    to_main = _nixos_push_to_main_reason(command, worktree, branch)
    if to_main:
        return _NIXOS_MAIN_PUSH_HELP.format(why=to_main)
    step = _nixos_head_mover_before_push(command)
    if step:
        return _NIXOS_CHAINED_COMMIT_HELP.format(step=step)
    if branch == _NIXOS_PROTECTED_BRANCH:
        # From a main checkout, a push that does not land on main (a tag, or main's
        # tip to a feature branch) passes.
        return None

    rc, msg, err = _nixos_git(worktree, ["log", "-1", "--format=%B"])
    if rc != 0:
        _fail_closed(
            f"the nixos push gate could not read the HEAD commit message of "
            f"{worktree!r}, so the Pre-push checklist could not be verified "
            f"(`git log -1` exited {rc}: {err.strip()[:160]!r})"
        )

    override = _NIXOS_OVERRIDE.search(msg)
    if override:
        try:
            sys.stderr.write(
                f"[bash-guard] nixos push gate: bypass via Override: [skip-vm-gate] "
                f"{override.group(1).strip()[:120]!r}\n"
            )
        except Exception:  # noqa: BLE001 — an audit line must never decide the push
            pass
        return None

    fields = _nixos_parse_checklist(msg)
    if fields is None:
        if _NIXOS_INDENTED_HEADER.search(msg):
            return (
                "nixos push gate: this commit message HAS a 'Pre-push "
                "checklist:' line, but it is INDENTED, and the gate anchors "
                "both the header and every `- Field:` line at column 0 — so "
                "the block it can see is not one it can read.\n"
                "Move the whole block flush left. Nothing else about it needs "
                "to change.\n\n" + _NIXOS_GATE_HELP
            )
        return _NIXOS_GATE_HELP

    # A checklist field below the line that ended the block is visible but cannot
    # be attributed: report that before any check blames the fields. `not in
    # fields` keeps this to wraps: a commit body quoting the template repeats field
    # names below a block that parsed fine.
    hidden = [
        k
        for k in fields.fields_after
        if k in _NIXOS_CHECKLIST_KNOWN_FIELDS and k not in fields
    ]
    if hidden:
        return (
            "nixos push gate: the 'Pre-push checklist:' block ends early. This "
            "line is neither `- Field: value` nor blank, so it closes the "
            "block:\n\n"
            f"    {(fields.terminator or '')[:200]}\n\n"
            "These checklist fields are written BELOW it and were therefore "
            "never read: " + ", ".join(dict.fromkeys(hidden)) + ".\n\n"
            "That shape is almost always a WRAPPED value — a long value "
            "continued on the next line. Fix it either way:\n"
            "  - keep each value on ONE line, or\n"
            "  - indent continuation lines by two spaces, which attaches them "
            "to the field above.\n\n"
            "This is NOT a report that those fields are absent. They are in "
            "the commit message; the gate can see them but cannot tell which "
            "field each one belongs to, because the block ended above them."
        )

    # Diff against origin/main, falling back to local main only when that diff
    # fails: an empty diff is a real answer (nothing on top of origin/main), and a
    # stale local main would produce false mismatches. Both failing denies, since
    # an empty diff satisfies every cross-check.
    rc1, diff, _ = _nixos_git(worktree, ["diff", "origin/main...HEAD"])
    if rc1 != 0:
        rc2, diff2, err2 = _nixos_git(worktree, ["diff", "main...HEAD"])
        if rc2 == 0:
            diff = diff2
        else:
            _fail_closed(
                "the nixos push gate could not diff this branch against either "
                f"origin/main or main in {worktree!r}, so the checklist's claims "
                f"could not be cross-checked against the code (`git diff` exited "
                f"{rc1} then {rc2}: {err2.strip()[:160]!r})"
            )
    diff_has_risky = bool(_NIXOS_RISKY_MARKERS.search(diff)) if diff else False
    diff_touches_fv = bool(_NIXOS_FEATURE_VM_FILE_IN_DIFF.search(diff)) if diff else False

    type_ = fields.get("type", "").lower()

    if type_ == "pure-data":
        return _nixos_pure_data_reason(fields, diff, diff_has_risky, diff_touches_fv)

    if _NIXOS_TYPE_WITH_TAIL.match(type_):
        return (
            f"nixos push gate: checklist 'Type:' takes exactly 'pure-data' or "
            f"'risky' (got: {type_!r}). Put the reason on its own "
            f"`- Justification:` line.\n\n{_NIXOS_GATE_HELP}"
        )
    if type_ != "risky":
        return (
            f"nixos push gate: checklist 'Type:' must be "
            f"'pure-data' or 'risky' (got: {type_!r}).\n\n{_NIXOS_GATE_HELP}"
        )

    required = list(_NIXOS_REQUIRED_FIELDS)

    def _empty_or_placeholder(v: str) -> bool:
        return (not v) or bool(_NIXOS_TEMPLATE_PLACEHOLDER.match(v.strip()))

    missing = [k for k in required if _empty_or_placeholder(fields.get(k, ""))]
    if missing:
        # Name the terminator even when the wrap diagnosis did not fire: a blank line
        # before the terminator suppresses it.
        tail = ""
        if fields.terminator:
            tail = (
                "\n\nNote: the checklist block ended at this line, so nothing "
                "below it was read:\n\n"
                f"    {fields.terminator[:200]}\n\n"
                "If a value wrapped there, indent the continuation by two "
                "spaces or put the value on one line."
            )
        return (
            "nixos push gate: missing, empty, or template-placeholder "
            "checklist fields: " + ", ".join(missing) + "." + tail
            + "\n\n" + _NIXOS_GATE_HELP
        )

    fv_claim = fields["feature-vm.nix modified"].lower()
    fv_claims_no = fv_claim.startswith("no") or fv_claim in ("n", "false")
    if fv_claims_no and diff_touches_fv:
        return (
            "nixos push gate: checklist claims 'feature-vm.nix "
            "modified: no' but the diff DOES touch modules/nixos/feature-vm.nix. "
            "This is the load-bearing tell for hollow smoke evidence (cf. PR #61: "
            "agent stubbed virtiofsd shares to make boot succeed, smoke ran against "
            "a mutated artefact, not the prod path).\n"
            "If the edit was needed to make the smoke test pass, state 'yes' + "
            "explain why the prod code path was still exercised. If the edit is "
            "unrelated, state 'yes (unrelated: <reason>)'."
        )

    rebased_claim = fields["rebased on origin/main"].lower()
    if rebased_claim.startswith("yes"):
        rc_mb, merge_base, err_mb = _nixos_git(worktree, ["merge-base", "HEAD", "origin/main"])
        rc_om, origin_main_sha, err_om = _nixos_git(worktree, ["rev-parse", "origin/main"])
        if rc_mb != 0 or rc_om != 0:
            _fail_closed(
                "the nixos push gate could not verify the checklist's 'Rebased on "
                f"origin/main: yes' claim in {worktree!r} (`git merge-base` exited "
                f"{rc_mb}, `git rev-parse origin/main` exited {rc_om}: "
                f"{(err_mb or err_om).strip()[:160]!r})"
            )
        if merge_base.strip() != origin_main_sha.strip():
            return (
                "nixos push gate: checklist claims 'Rebased on "
                "origin/main: yes' but `git merge-base HEAD origin/main` "
                f"({merge_base.strip()[:12]}) != `origin/main` "
                f"({origin_main_sha.strip()[:12]}). Branch is behind main; "
                "rebase before pushing."
            )

    return None


def _nixos_pure_data_reason(fields: dict, diff: str, diff_has_risky: bool,
                            diff_touches_fv: bool) -> str | None:
    # Report both incompatibilities: the markers-only message would hide the
    # feature-vm.nix signal.
    reasons: list[str] = []
    if diff_has_risky:
        hits = sorted({m.group(0) for m in _NIXOS_RISKY_MARKERS.finditer(diff)})
        reasons.append("diff contains risky markers: " + ", ".join(hits[:8])
                       + " (in " + ", ".join(_nixos_risky_files(diff)[:8]) + ")")
    if diff_touches_fv:
        reasons.append(
            "diff touches modules/nixos/feature-vm.nix (always 'Type: risky')"
        )
    if reasons:
        return (
            "nixos push gate: checklist claims 'Type: pure-data' "
            "but " + "; ".join(reasons) + ".\n"
            + _NIXOS_DIFF_SCOPE + "\n"
            "Update the checklist to 'Type: risky' and fill remaining fields, "
            "OR remove the runtime/branching change from this PR."
        )
    justification = fields.get("justification", "").strip()
    if not justification or _NIXOS_TEMPLATE_PLACEHOLDER.match(justification):
        return (
            "nixos push gate: 'Type: pure-data' needs a filled "
            "`- Justification:` line saying in one line why this diff is data "
            "only (version bump, package add, comment).\n\n" + _NIXOS_GATE_HELP
        )
    return None


def _nixos_risky_files(diff: str) -> list[str]:
    files: list[str] = []
    for chunk in re.split(r"^(?=diff --git )", diff, flags=re.MULTILINE):
        m = re.match(r'diff --git "?a/.+? "?b/(.+?)"?$', chunk, flags=re.MULTILINE)
        if m and _NIXOS_RISKY_MARKERS.search(chunk):
            files.append(m.group(1))
    return files


# Layer 5: foreground CI polling
# `sleep N; gh pr checks X` holds the turn and usually returns "still pending",
# so it is re-issued turn after turn; a blocking primitive run in the background
# replaces the loop. A single look without sleep is allowed. Mergeability and
# unit status reads count too, but a unit read only in a loop or after a sleep
# over _UNIT_SETTLE_S, and never when the command acts on a unit
# (`systemctl restart x && sleep 2 && systemctl status x` is a health check).
_SHELL_KEYWORDS = frozenset({"do", "then", "else", "while", "until", "if", "!", "{", "(", "time"})

_CI_POLL_HINT = (
    "bash-guard: foreground CI poll denied — `sleep` plus a one-shot CI status "
    "snapshot (`gh pr checks` / `gh pr view` / `gh run view|list` / `systemctl "
    "status|is-active|show`) holds the "
    "turn and still returns a snapshot, so it gets repeated: a hand-rolled wait "
    "loop.\n"
    "Use the blocking primitive, with Bash run_in_background: true — you are "
    "re-invoked when it exits:\n"
    "  ~/.claude/scripts/wait-for pr <PR> [-R owner/repo]   (CI settled + mergeability known)\n"
    "  ~/.claude/scripts/wait-for unit <name> [--user] [--since now]   (deploy/unit run finished)\n"
    "  ~/.claude/scripts/wait-for run <RUN_ID> [-R owner/repo]\n"
    "  or gh's own: gh pr checks <PR> --watch --fail-fast / gh run watch <RUN_ID> --exit-status\n"
    "Checks not registered yet right after a push? Keep the delay in front of the "
    "watch: `sleep 20; gh pr checks <PR> --watch --fail-fast` (background). "
    "Same for fetching a fresh run id after a push.\n"
    "Long or must survive /clear: scheduling-follow-through (durable CronCreate). "
    "A single status look without `sleep` is allowed."
)


def _segment_tokens(segment: str) -> list[str]:
    try:
        toks = shlex.split(segment)
    except ValueError:
        toks = segment.split()
    while toks and toks[0] in _SHELL_KEYWORDS:
        toks = toks[1:]
    return toks


_UNIT_STATUS_VERBS = frozenset({"status", "is-active", "is-failed", "show"})
_UNIT_ACTION_VERBS = frozenset({"start", "restart", "reload", "try-restart",
                                "reload-or-restart", "enable", "stop"})
_LOOP_KEYWORDS = frozenset({"while", "until", "for"})
_UNIT_SETTLE_S = 10


def _systemctl_verb(toks: list[str]) -> str | None:
    if not toks or toks[0] != "systemctl":
        return None
    verbs = [t for t in toks[1:] if not t.startswith("-")]
    return verbs[0] if verbs else None


def _sleep_seconds(toks: list[str]) -> float:
    """Seconds a `sleep` segment waits; unparseable counts as long."""
    total = 0.0
    for arg in toks[1:]:
        m = re.fullmatch(r"(\d+(?:\.\d+)?)([smhd]?)", arg)
        if not m:
            return float("inf")
        total += float(m.group(1)) * {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)]
    return total


def _is_ci_snapshot(toks: list[str]) -> bool:
    if len(toks) < 3 or toks[0] != "gh":
        return False
    if "--watch" in toks:
        return False
    sub = toks[1:3]
    return sub in (["pr", "checks"], ["pr", "view"], ["run", "view"], ["run", "list"])


_HEREDOC_OP_RE = re.compile(r"(?<!<)<<(?!<)-?[ \t]*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")


def _split_heredocs(command: str) -> tuple[str, list[str]]:
    """(shell text with heredoc bodies removed, bodies of UNQUOTED heredocs).

    A heredoc body is data, not commands: a commit message or progress note
    that says "`sleep 30; gh pr checks 9`" is not a poll. Only an unquoted
    delimiter still expands `$( )` / backticks inside the body, so those
    bodies are returned for the substitution scan alone.
    """
    lines = command.split("\n")
    shell: list[str] = []
    live: list[str] = []
    i = 0
    while i < len(lines):
        line = lines[i]
        shell.append(line)
        i += 1
        for m in _HEREDOC_OP_RE.finditer(line):
            quoted, delim = bool(m.group(1)), m.group(2)
            body: list[str] = []
            while i < len(lines) and lines[i].strip() != delim:
                body.append(lines[i])
                i += 1
            i += 1  # the terminator line (or past the end when unterminated)
            if not quoted:
                live.append("\n".join(body))
    return "\n".join(shell), live


def _mask_single_quotes(s: str) -> str:
    """`s` with single-quoted text blanked, so a backtick or `$(` inside
    'literal text' is not mistaken for a command substitution."""
    out: list[str] = []
    in_single = in_double = False
    i = 0
    while i < len(s):
        ch = s[i]
        if in_single:
            if ch == "'":
                in_single = False
                out.append(ch)
            else:
                out.append(" ")
        elif ch == "\\" and i + 1 < len(s):
            out.append(s[i : i + 2])
            i += 2
            continue
        elif ch == '"':
            in_double = not in_double
            out.append(ch)
        elif ch == "'" and not in_double:
            in_single = True
            out.append(ch)
        else:
            out.append(ch)
        i += 1
    return "".join(out)


def _check_ci_poll(command: str, background: bool) -> str | None:
    if background:
        return None
    has_sleep = has_snapshot = has_unit_read = acts_on_unit = in_loop = False
    has_systemd_show = has_break = False
    loop_kinds: set[str] = set()
    longest_sleep = 0.0
    shell_text, live_bodies = _split_heredocs(command)
    segments = _pipeline_subcommands(shell_text)
    # `s=$(gh pr checks 9 | grep -c pending)` inside a loop is the same poll.
    subst_sources = [_mask_single_quotes(shell_text), *live_bodies]
    for src in subst_sources:
        for body in _command_substitutions(src):
            segments.extend(_pipeline_subcommands(body))
    for seg in segments:
        try:
            raw = shlex.split(seg)
        except ValueError:
            raw = seg.split()
        if raw and raw[0] in _LOOP_KEYWORDS:
            in_loop = True
            loop_kinds.add(raw[0])
        toks = _segment_tokens(seg)
        if not toks:
            continue
        verb = _systemctl_verb(toks)
        if verb in _UNIT_STATUS_VERBS:
            has_unit_read = True
            has_systemd_show = has_systemd_show or verb == "show"
            continue
        if verb in _UNIT_ACTION_VERBS:
            acts_on_unit = True
            continue
        if toks[0] == "sleep":
            has_sleep = True
            longest_sleep = max(longest_sleep, _sleep_seconds(toks))
        elif toks[:3] == ["gh", "run", "watch"] or (toks[:1] == ["gh"] and "--watch" in toks):
            # The blocking primitive is in the command; a snapshot after it
            # just prints the settled result.
            return None
        elif _is_ci_snapshot(toks):
            has_snapshot = True
        has_break = has_break or toks[0] in ("break", "exit", "return")
    # A finite for-loop that samples systemd without an outcome-dependent
    # break is a measurement, not a completion wait.
    if has_systemd_show and loop_kinds == {"for"} and not has_break:
        return None
    if has_sleep and has_unit_read and not acts_on_unit and (
        in_loop or longest_sleep > _UNIT_SETTLE_S
    ):
        has_snapshot = True
    return _CI_POLL_HINT if has_sleep and has_snapshot else None


# Layer 5b: foreground waits on local state: a log, a marker file or a process.
# Matching is structural, since denying one spelling just renames the symptom:
# a sleep in any while/until loop counts, as does one in a for loop that breaks
# or reads state, and a long sleep next to a local status read.
_LOCAL_POLL_HINT = (
    "bash-guard: foreground wait denied — this command sleeps in a loop, or "
    "sleeps and then reads a log, file or process, to wait for local work. A "
    "foreground wait holds your turn and usually returns \"not yet\", so it "
    "gets repeated.\n"
    "Instead, start new work once with `wait-for job <slug> -- <cmd>` using "
    "Bash run_in_background: true, then end your turn. For a unit already "
    "launched, use `wait-for unit <slug> --user` the same way. The retained "
    "unit result survives interruption; re-run the wait when a session "
    "resumes. A headless subagent should launch the durable job and not wait "
    "locally; an unobserved failure reaches the next SessionStart. Monitor is "
    "only for streaming a log you actively want to watch, not for waiting. "
    "Do not poll the output file, and do not background a bare `sleep` as a "
    "timer.\n"
    "Allowed in the foreground: a single look without sleep, and a settle of "
    f"<= {_UNIT_SETTLE_S}s before one look."
)

# Heads that only LOOK at local state: a log, a marker file, a process, a
# worktree. `X status …` covers job runners (`ai-router status <id>`).
_LOCAL_READ_HEADS = frozenset({
    "tail", "cat", "head", "less", "grep", "egrep", "fgrep", "rg", "jq",
    "test", "[", "[[", "ls", "stat", "wc", "du", "pgrep", "pidof", "ps",
})
_GIT_READ_VERBS = frozenset({"status", "log", "show", "diff", "rev-parse"})
# Heads that do nothing a wait could be "for": `sleep 300 && echo waited`.
_NOOP_HEADS = frozenset({"echo", "printf", "true", ":", "date"})
_STRUCTURE_HEADS = frozenset({"break", "fi", "esac", "}", ")"})
_SHELL_C_HEADS = frozenset({"bash", "sh", "zsh", "dash"})
_LAUNCH_HEADS = frozenset({"systemd-run", "nohup", "setsid"})
# A bounded for-loop retry this short is a settle, not a wait. Right after the
# same command starts its target, the bound is the Bash foreground timeout
# (_LAUNCH_SETTLE_S), which such a call cannot outlast. An unbounded
# while/until stays a wait either way.
_LOCAL_RETRY_S = 30
_LAUNCH_SETTLE_S = 120
_MAX_LOCAL_UNITS = 16


def _strip_wrappers(toks: list[str]) -> list[str]:
    """Drop what hides the real head word: a `(` glued to it, a case-arm
    pattern (`*running*) sleep 30`), and a `timeout [-k 5] 600` prefix."""
    if toks and toks[0].startswith("(") and toks[0] != "(":
        toks = [toks[0].lstrip("("), *toks[1:]]
    if toks[:1] == ["case"] and "in" in toks:  # `case "$s" in *running*) sleep 30`
        arm = toks[toks.index("in") + 1 :]
        if len(arm) > 1 and arm[0].endswith(")"):
            toks = arm[1:]
    elif len(toks) > 1 and toks[0].endswith(")") and "(" not in toks[0]:
        toks = toks[1:]
    if toks and toks[0] == "timeout":
        i = 1
        while i < len(toks) and toks[i].startswith("-"):
            i += 2 if toks[i] in ("-k", "-s", "--kill-after", "--signal") else 1
        toks = toks[i + 1 :]
    return toks


def _is_local_read(toks: list[str]) -> bool:
    if not toks:
        return False
    if toks[0] == "kill" and "-0" in toks:
        return True
    if toks[0] in ("cat", "tee") and any(t.startswith(">") for t in toks):
        return False  # `cat > f <<EOF` writes
    if toks[0] == "git":
        i = 1
        while i < len(toks) and toks[i].startswith("-"):
            i += 2 if toks[i] in ("-C", "-c") else 1
        return i < len(toks) and toks[i] in _GIT_READ_VERBS
    return toks[0] in _LOCAL_READ_HEADS or toks[1:2] == ["status"]


def _for_iterations(seg: str) -> tuple[float, bool]:
    """(how many times `for VAR in WORDS` runs, or inf when not provable;
    whether WORDS is a counter rather than a list of items)."""
    m = re.match(r"\s*for\s+\w+\s+in\s+(.*)$", seg, re.S)
    if not m:
        return float("inf"), False
    words = m.group(1).strip()
    # `seq LAST` / `seq FIRST LAST` / `seq FIRST INCREMENT LAST`
    seq = re.fullmatch(r"\$\(\s*seq\s+(?:(\d+)\s+)?(?:(\d+)\s+)?(\d+)\s*\)", words)
    if seq:
        lo, inc, hi = int(seq.group(1) or 1), int(seq.group(2) or 1), int(seq.group(3))
        return max(0, (hi - lo) // max(inc, 1) + 1), True
    brace = re.fullmatch(r"\{(\d+)\.\.(\d+)\}", words)
    if brace:
        return abs(int(brace.group(2)) - int(brace.group(1))) + 1, True
    if re.search(r"[$`*?\[{]", words):
        return float("inf"), False
    try:
        items = shlex.split(words)
    except ValueError:
        return float("inf"), False
    # `1 2 3 … 8` counts tries; `11 12 13` (PR numbers) or file names are items.
    counter = bool(items) and all(w.isdigit() for w in items) and int(items[0]) in (0, 1) and all(
        int(b) == int(a) + 1 for a, b in zip(items, items[1:])
    )
    return len(items), counter


def _local_units(command: str) -> list[str]:
    """The shell texts one command runs: itself with heredoc bodies removed,
    its command substitutions, and `bash -c '…'` bodies, recursively."""
    shell_text, live_bodies = _split_heredocs(command)
    units = [shell_text]
    for src in (_mask_single_quotes(shell_text), *live_bodies):
        units.extend(_command_substitutions(src))
    i = 0
    while i < len(units) and len(units) < _MAX_LOCAL_UNITS:
        for seg in _pipeline_subcommands(units[i]):
            toks = _strip_wrappers(_segment_tokens(seg))
            if toks and toks[0] in _SHELL_C_HEADS and "-c" in toks[:-1]:
                units.append(toks[toks.index("-c") + 1])
        i += 1
    return units


def _launches(unit: str) -> bool:
    """Whether this shell text starts something it could then wait for: a
    `cmd &` job (not `2>&1` / `&>`), `systemd-run`, `nohup`, a unit start."""
    parts = _split_operators(unit)
    for idx, (seg, op) in enumerate(parts):
        nxt = parts[idx + 1][0] if idx + 1 < len(parts) else ""
        if op == "&" and seg and not seg.endswith((">", "<")) and not nxt.startswith(">"):
            return True
        toks = _strip_wrappers(_segment_tokens(seg))
        if toks and (toks[0] in _LAUNCH_HEADS or (
            _systemctl_verb(toks) in _UNIT_ACTION_VERBS and _systemctl_verb(toks) != "stop"
        )):
            return True
    return False


def _is_wait_loop(loop: dict, launched: bool) -> bool:
    """A loop holding a sleep waits for something unless it is a short bounded
    retry, a finite systemd measurement, or walks items with a pause."""
    if loop["kind"] == "for" and loop["systemd_probe"] and not loop["break"]:
        return False
    budget = _LAUNCH_SETTLE_S if launched else _LOCAL_RETRY_S
    if loop["kind"] == "for" and loop["count"] * loop["sleep"] <= budget:
        return False
    if loop["kind"] == "for" and not loop["counter"]:
        return loop["break"] or loop["read"]
    if loop["kind"] == "while" and loop["reads_lines"]:
        return loop["break"]
    return True


def _local_poll_applies(payload: dict, entrypoint: str | None) -> bool:
    """Every session and entrypoint gets the local-poll gate."""
    return True


def _check_local_poll(command: str, background: bool) -> str | None:
    if background:
        return None
    units = _local_units(command)
    launched = any(_launches(u) for u in units)
    free_sleep = 0.0
    # Work only excuses a long sleep when it comes AFTER it ("wait, then
    # act"); a note written first does not turn the timer after it into work.
    has_read = work_after_sleep = False
    for unit in units:
        loops: list[dict] = []
        unit_sleep = 0.0  # order is only known inside one shell text
        for seg in _pipeline_subcommands(unit):
            try:
                raw = shlex.split(seg)
            except ValueError:
                raw = seg.split()
            if raw and raw[0] in _LOOP_KEYWORDS:
                count, counter = _for_iterations(seg) if raw[0] == "for" else (float("inf"), False)
                cond = _strip_wrappers(_segment_tokens(seg))
                loops.append({
                    "kind": raw[0], "sleep": 0.0, "break": False, "read": False,
                    "count": count, "counter": counter,
                    "systemd_probe": False,
                    "reads_lines": raw[0] == "while" and cond[:1] == ["read"],
                })
                if raw[0] == "for":
                    continue  # its word list is data, not a command
            elif raw[:1] == ["done"]:
                loop = loops.pop() if loops else None
                if loop and loop["sleep"] and _is_wait_loop(loop, launched):
                    return _LOCAL_POLL_HINT
                continue
            toks = _strip_wrappers(_segment_tokens(seg))
            if not toks or toks[0].startswith("#"):
                continue
            loop = loops[-1] if loops else None
            if toks[0] == "sleep":
                # `(printf …; sleep 2) | srv`: the `)` closes the subshell.
                secs = _sleep_seconds([t.rstrip(")") for t in toks])
                if loop is not None:
                    loop["sleep"] += secs
                else:
                    unit_sleep = max(unit_sleep, secs)
                    free_sleep = max(free_sleep, secs)
                continue
            if toks[0] in ("break", "exit", "return") and loop is not None:
                loop["break"] = True
            if loop is not None and _systemctl_verb(toks) == "show":
                loop["systemd_probe"] = True
            if _is_local_read(toks):
                has_read = True
                if loop is not None:
                    loop["read"] = True
            elif toks[0] not in _NOOP_HEADS and toks[0] not in _STRUCTURE_HEADS and toks[0] != "cd":
                work_after_sleep = work_after_sleep or unit_sleep > _UNIT_SETTLE_S
        # An unterminated loop (a truncated command) is judged as written.
        if any(lp["sleep"] and _is_wait_loop(lp, launched) for lp in loops):
            return _LOCAL_POLL_HINT
    if free_sleep > _UNIT_SETTLE_S and (has_read or not work_after_sleep):
        return _LOCAL_POLL_HINT
    return None


_REDACTION_MARKER_HINT = (
    "bash-guard: this command contains a redaction marker. A marker stands in "
    "for a secret you were never shown; the real value is still on disk, and "
    "writing the marker into a file would replace that secret with the "
    "placeholder. If a file's secret line must change, ask the user to do it."
)


def _check_redaction_marker(command: str) -> str | None:
    """Deny a command holding a COMPLETE redaction marker (the write guard's twin
    for Bash: `sed -i`/heredoc/`printf` writes bypass Write/Edit). Searching for
    the bare prefix (`grep -F '[REDACTED:'`) is not a complete marker and passes.
    Backslashes are ignored: sed/perl write `\\[REDACTED:x\\]` as the bare marker.
    A read-only command quoting a full marker is denied too (loud, recoverable)."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from redaction_marker import MARKER_RE, PREFIX

    if PREFIX in command and MARKER_RE.search(command.replace("\\", "")):
        return _REDACTION_MARKER_HINT
    return None


def main() -> int:
    if not _TIMEOUTS_SANE:
        _fail_closed(
            "the guard's timeout ladder no longer holds "
            f"(0 < DCG_TIMEOUT_S={DCG_TIMEOUT_S} < GUARD_DEADLINE_S={GUARD_DEADLINE_S} "
            f"< HARNESS_HOOK_TIMEOUT_S={HARNESS_HOOK_TIMEOUT_S}, and "
            f"0 < NIXOS_GIT_TIMEOUT_S={NIXOS_GIT_TIMEOUT_S} < GUARD_DEADLINE_S is false). With the "
            "ladder inverted the harness would time the hook out and render no "
            "decision at all, so the guard denies instead."
        )

    _arm_watchdog()

    try:
        raw = sys.stdin.read()
    except (OSError, ValueError) as exc:
        _fail_closed(f"could not read hook stdin: {type(exc).__name__}: {exc}")

    try:
        payload = json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        _fail_closed(
            "hook stdin was not parseable JSON, so the command could not be "
            "inspected"
        )

    if not isinstance(payload, dict):
        _fail_closed("hook stdin was JSON but not an object")

    # Registered for shell-bearing Bash and Monitor calls.
    tool_name = payload.get("tool_name")
    if tool_name not in ("Bash", "Monitor"):
        _disarm_watchdog()
        return 0

    tool_input = payload.get("tool_input")
    if not isinstance(tool_input, dict):
        _fail_closed(f"{tool_name} tool_input was missing or not an object")
    command = tool_input.get("command")
    if not isinstance(command, str) or not command.strip():
        if tool_name == "Monitor":
            _disarm_watchdog()
            return 0
        _fail_closed("Bash call carried no command string to inspect")

    cwd = payload.get("cwd")
    background = tool_name == "Bash" and tool_input.get("run_in_background") is True

    reason = _check_dcg(command)
    if reason is None:
        reason = _layer_refusal(command, payload, cwd if isinstance(cwd, str) else None, background)

    _disarm_watchdog()
    if reason is not None:
        _emit_deny(reason)
    # Allow: say nothing, so settings.json permissions.deny still decides.
    return 0


def _layer_refusal(command: str, payload: dict, cwd: str | None, background: bool) -> str | None:
    """The first refusal of the Python layers, each reading every view of `command`."""
    layers = (
        _check_dangerous_find,
        _check_pipe_to_shell,
        lambda c: _check_bg_status_masked(c, background),
        _check_gate_tee_masked,
        _check_gh_merge,
        lambda c: _nixos_push_reason(c, cwd),
        lambda c: _check_ci_poll(c, background),
        # After the CI layer, so a CI poll keeps its more specific wait-for hint.
        lambda c: _local_poll_reason(c, payload, background),
        _check_redaction_marker,
    )
    views = _views(command)
    for layer in layers:
        for view in views:
            reason = layer(view)
            if reason is not None:
                return reason
    return None


def _nixos_push_reason(command: str, cwd: str | None) -> str | None:
    reason = _check_nixos_push(command, cwd)
    return None if reason is None else "bash-guard: " + reason


def _local_poll_reason(command: str, payload: dict, background: bool) -> str | None:
    """Fail-open, unlike the rest of this file: it judges how to wait, not
    whether a command is safe, so its own parse bug must not become the
    guard's deny-everything."""
    try:
        if _local_poll_applies(payload, os.environ.get("CLAUDE_CODE_ENTRYPOINT")):
            return _check_local_poll(command, background)
    except Exception:  # noqa: BLE001
        pass
    return None


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001 — fail-closed is the point
        _disarm_watchdog()
        _emit_deny(
            _deny_broken(
                f"unhandled {type(exc).__name__} inside the guard itself: {exc}"
            )
        )
        sys.exit(0)
