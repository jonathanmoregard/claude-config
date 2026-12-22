#!/usr/bin/env python3
"""Lint the declared runtime entrypoints for paths into a dev-only tree.

`~/.claude` is both the live harness config and this repository, so `tests/`,
`docs/`, `experiments/` and `research/` sit inside the directory the agent
reads, and Claude Code offers no boundary there: hooks, local MCP servers and
the file tools run outside the sandbox. This reports a dev-only path named by a
command-bearing field of settings.json or mcp-servers.json.

It matches path mentions, not shell semantics, so `echo tests/x.sh` is
reported like `bash tests/x.sh`. It is not an isolation boundary: a script
that shells out, a path built from pieces, a module name or a symlink passes.
Not read: skill and agent frontmatter `hooks:`, a plugin's `hooks.json`,
`settings.local.json`, and `~/.claude.json`, where the running MCP servers are
registered.

    lint-runtime-entrypoints.py [--repo-root DIR] [--quiet]

Exit 0 clean, 1 violations (listed as `path:line: message`), 2 usage or
internal error.
"""

from __future__ import annotations

import argparse
import json
import posixpath
import re
import subprocess
import sys
from pathlib import Path

# `.githooks/` and `.github/` are absent: git and CI run those, not the agent.
DEV_ONLY = ("tests", "docs", "experiments", "research")

# A config-dir marker anywhere in the token, not a list of prefixes, so quotes,
# `${VAR:-$HOME/.claude}`, `X=$HOME/.claude/...`, `--flag=...` and `//` do not
# hide the path. `\}*` skips a closing brace before the separator.
_CONFIG_DIR_RE = re.compile(r"(?:\.claude|\$\{?CLAUDE_CONFIG_DIR\}?)\}*/+")

# Split into path tokens first: a dev-only segment sits inside a longer path,
# so a regex over the whole line anchored on a non-path character misses it.
# `=`, `,` and `:` separate so that assignments and path lists (PYTHONPATH)
# yield each path on its own.
_TOKEN_SPLIT = re.compile(r"[\s;|&()<>=,:]+")


class Violation:
    def __init__(self, path: str, line: int, message: str) -> None:
        self.path, self.line, self.message = path, line, message

    def __str__(self) -> str:
        return f"{self.path}:{self.line}: {self.message}"


def _inside_config_dir(rest: str) -> str | None:
    """Normalise what follows a config-dir marker, so `hooks/../tests/x.sh`,
    `./tests/x.sh` and `tests//x.sh` all read as `tests/x.sh`.

    `None` when the remainder climbs back out of the config dir.
    """
    if not rest:
        return None
    normalised = posixpath.normpath(rest)
    if normalised == ".." or normalised.startswith("../"):
        return None
    return normalised


def to_repo_relative(token: str) -> list[tuple[str, bool]]:
    """Every reading of the token as `(repo-relative path, named the config dir)`.

    The flag lets `$HOME/.claude/tests` count while a bare `tests` needs a
    separator, since it is usually a word (`--tools docs`). A token that names
    the config dir twice yields a reading per marker, so the earlier path is
    not hidden. Empty when the token is not a path inside the config dir.
    """
    token = token.strip()
    for ch in "\"'\\":
        token = token.replace(ch, "")

    markers = list(_CONFIG_DIR_RE.finditer(token))
    if markers:
        readings = [_inside_config_dir(token[m.end():]) for m in markers]
        return [(rel, True) for rel in readings if rel is not None]
    if token.startswith(("/", "~")) or "$" in token:
        return []
    rel = _inside_config_dir(token)
    return [(rel, False)] if rel is not None else []


def is_dev_only(rel: str | None, anchored: bool = False) -> bool:
    """True when `rel` names a dev-only tree, or something inside one."""
    if not rel:
        return False
    if rel.split("/")[0] not in DEV_ONLY:
        return False
    if anchored:
        # The directory itself counts: `cd $HOME/.claude/tests && bash x.sh`.
        return True
    # Unanchored, a separator is required: `mcp-servers.json` passes
    # `--tools docs docs_preview`, which are tool names.
    return "/" in rel.rstrip("/")


def dev_paths_in(text: str) -> list[str]:
    """Every dev-only path token in a declared command line."""
    out = []
    for token in _TOKEN_SPLIT.split(text):
        bare = token.strip()
        if not bare:
            continue
        if any(is_dev_only(rel, anchored) for rel, anchored in to_repo_relative(bare)):
            out.append(bare)
    return out


def line_of(text: str, needle: str) -> int:
    for number, line in enumerate(text.splitlines(), 1):
        if needle in line:
            return number
    return 1


# Top-level settings fields the harness runs as a command.
HELPER_COMMAND_FIELDS = (
    "apiKeyHelper",
    "awsAuthRefresh",
    "awsCredentialExport",
    "otelHeadersHelper",
)


def command_strings_in_settings(data: dict) -> list[tuple[str, str]]:
    """(label, command) for every field a harness treats as a command line."""
    found: list[tuple[str, str]] = []
    for event, matchers in (data.get("hooks") or {}).items():
        for matcher in matchers if isinstance(matchers, list) else []:
            for hook in matcher.get("hooks", []) if isinstance(matcher, dict) else []:
                command = hook.get("command") if isinstance(hook, dict) else None
                if isinstance(command, str):
                    found.append((f"hooks.{event}", command))
    status = data.get("statusLine")
    if isinstance(status, dict) and isinstance(status.get("command"), str):
        found.append(("statusLine", status["command"]))
    for field in HELPER_COMMAND_FIELDS:
        value = data.get(field)
        if isinstance(value, str):
            found.append((field, value))
    # `env` reaches every hook: BASH_ENV is sourced by each non-interactive
    # bash, PYTHONPATH decides what `import` resolves to.
    for name, value in (data.get("env") or {}).items():
        if isinstance(value, str):
            found.append((f"env.{name}", value))
    # A marketplace source path is loaded as plugin code.
    for name, entry in (data.get("extraKnownMarketplaces") or {}).items():
        source = entry.get("source") if isinstance(entry, dict) else None
        path = source.get("path") if isinstance(source, dict) else None
        if isinstance(path, str):
            found.append((f"extraKnownMarketplaces.{name}.source.path", path))
    return found


# The entrypoint files live under `runtime/` in the repo and at the top of
# `~/.claude`, so both are looked up.
CONFIG_SUBDIR = "runtime"


def locate(root: Path, name: str) -> Path | None:
    for candidate in (root / CONFIG_SUBDIR / name, root / name):
        if candidate.exists():
            return candidate
    return None


def check_settings(root: Path) -> list[Violation]:
    path = locate(root, "settings.json")
    if path is None:
        return []
    raw = path.read_text()
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        return [Violation("settings.json", exc.lineno, f"invalid JSON: {exc.msg}")]
    out = []
    for label, command in command_strings_in_settings(data):
        for hit in dev_paths_in(command):
            out.append(Violation(
                "settings.json", line_of(raw, hit),
                f"{label} command names dev-only path '{hit}' -- "
                "hooks run outside the sandbox and outside deny rules",
            ))
    return out


def check_mcp_servers(root: Path) -> list[Violation]:
    path = locate(root, "mcp-servers.json")
    if path is None:
        return []
    raw = path.read_text()
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        return [Violation("mcp-servers.json", exc.lineno, f"invalid JSON: {exc.msg}")]
    servers = data.get("mcpServers") if isinstance(data.get("mcpServers"), dict) else data
    out = []
    for name, spec in (servers or {}).items():
        if not isinstance(spec, dict):
            continue
        words = [spec.get("command", "")] + [str(a) for a in spec.get("args", []) or []]
        # The server's environment decides what its interpreter loads.
        words += [str(v) for v in (spec.get("env") or {}).values()]
        for word in words:
            for hit in dev_paths_in(str(word)):
                out.append(Violation(
                    "mcp-servers.json", line_of(raw, hit),
                    f"server '{name}' names dev-only path '{hit}' -- "
                    "MCP servers run with full user access",
                ))
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo-root", type=Path, default=None)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)

    root = args.repo_root
    if root is None:
        try:
            top = subprocess.run(
                ["git", "rev-parse", "--show-toplevel"],
                capture_output=True, text=True, check=True,
            ).stdout.strip()
        except (subprocess.CalledProcessError, FileNotFoundError):
            print("lint-runtime-entrypoints: not a git repository", file=sys.stderr)
            return 2
        root = Path(top)
    root = root.resolve()
    if not (root / ".git").exists() and locate(root, "settings.json") is None:
        print(f"lint-runtime-entrypoints: {root} is not a config repo", file=sys.stderr)
        return 2

    # Fail closed: a lint that read nothing must not report clean.
    found = [name for name in ("settings.json", "mcp-servers.json")
             if locate(root, name) is not None]
    if not found:
        print(
            f"lint-runtime-entrypoints: found neither settings.json nor "
            f"mcp-servers.json under {root} or {root / CONFIG_SUBDIR} -- "
            "refusing to report clean on an empty input",
            file=sys.stderr,
        )
        return 2

    violations = check_settings(root) + check_mcp_servers(root)

    if violations:
        print(
            f"lint-runtime-entrypoints: {len(violations)} violation(s) -- "
            f"a declared entrypoint names {'/, '.join(DEV_ONLY)}/",
            file=sys.stderr,
        )
        for violation in violations:
            print(f"  {violation}", file=sys.stderr)
        return 1
    if not args.quiet:
        print(
            "lint-runtime-entrypoints: clean -- no declared entrypoint names "
            f"{', '.join(d + '/' for d in DEV_ONLY)}"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
