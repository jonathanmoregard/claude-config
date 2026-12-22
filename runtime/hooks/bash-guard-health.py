#!/usr/bin/env python3
"""SessionStart health check for the fail-closed bash guards.

Reports three states:
  1. Guard down: dcg absent, not executable, its config missing, or the ingress
     vocabulary gone. bash-guard.py fails closed, so Bash is about to be refused.
  2. Guard armed on the full config: silent.
  3. Guard armed on the bootstrap fallback that nixos-config seeds on a fresh
     host: announced, never denied. Refusing every command there would lock the
     operator out.

The state comes from dcg's own loader (`dcg config --format json`): the
BOOTSTRAP FALLBACK sentinel in `.overrides.block[].reason`, and the block list
probed with one command per rule class, so a reworded seed still fires.
`.config_sources[]` cannot tell 2 from 3: the seed sits at the operator's own path.
nixos-config's marker file only corroborates a live reading; one the loader
contradicts is stale. A `dcg config` that will not run or answer readably is
reported as down, since bash-guard.py refuses Bash in that state.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time

LEGACY_DCG_PATH = "/home/jonathan/.local/bin/dcg"
DEFAULT_DCG_CONFIG = os.path.expanduser("~/.config/dcg/config.toml")
DEFAULT_INGRESS_CONFIG = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "bash-guard-config.json"
)

# Both sit inside the hook timeout in settings.json, with room to render: a
# timed-out hook's output is discarded.
HOOK_BUDGET_S = 8.0
DCG_CONFIG_TIMEOUT_S = 5.0

# The config is a hand-edited pattern list; nothing past this is read.
CONFIG_SCAN_LIMIT = 512 * 1024

# The seed's self-announcement, defined in nixos-config home/dcg-fallback.toml
# and carried in every reason string the fallback emits.
FALLBACK_SENTINEL = "BOOTSTRAP FALLBACK"

# The marker contract is owned by nixos-config home/dcg.nix. The path is a
# literal on both sides because neither repo can import the other.
DEFAULT_FALLBACK_MARKER = os.path.expanduser(
    "~/.local/state/dcg/fallback-active.json"
)
MARKER_SCHEMA = 1
MARKER_STATE = "fallback-active"

_START = time.monotonic()

# Severities pick the headline and footer: a guard refusing everything and a
# guard armed on fewer rules call for different actions.
DOWN = "down"
REDUCED = "reduced"
HOOKS = "hooks"

# Rule classes the tracked ~/.claude/dcg.toml carries and the fallback does not,
# each with one representative command. dcg's own loaded patterns are run against
# these strings, so rewording a pattern cannot make a class look absent. Nothing
# here is executed; example.invalid (RFC 2606) never resolves.
FULL_ONLY_CLASSES: list[tuple[str, str]] = [
    (
        "adb device operations (uninstall, pm uninstall/clear, shell rm, "
        "reboot, wipe, settings put, am kill)",
        "adb uninstall com.example.app",
    ),
    (
        "wget destructive methods (--method DELETE|PUT|PATCH)",
        "wget --method=DELETE https://example.invalid/x",
    ),
    (
        "httpie destructive methods (http DELETE|PUT|PATCH)",
        "http DELETE https://example.invalid/x ",
    ),
    (
        "Python requests destructive calls (requests.delete/put/patch)",
        "requests.delete('https://example.invalid/x')",
    ),
    (
        "Python httpx destructive calls (httpx.delete/put/patch)",
        "httpx.delete('https://example.invalid/x')",
    ),
    (
        "POST needs explicit approval (curl, wget, httpie, requests, httpx)",
        "curl -X POST https://example.invalid/x",
    ),
]

# The one class the fallback DOES cover. Reported as still-in-force, so the
# announcement is not misread as "the guard is off".
SHARED_CLASS: tuple[str, str] = (
    "curl -X / --request DELETE|PUT|PATCH",
    "curl -X DELETE https://example.invalid/x",
)

# `dcg config` in its plain text form, for a build that ignores
# `--format json`. Same shape bash-guard.py parses:
#   - user: /home/jonathan/.config/dcg/config.toml [loaded; full]
_TEXT_OUTCOME = re.compile(
    r"^\s*-\s*(system|user|automatic project)\s*:\s*(.*?)\s*"
    r"\[\s*([^\];]+?)\s*;[^\]]*\]\s*(.*)$"
)

# Used only when a live reading proved the file is the seed; otherwise the file
# is the operator's and is never removed. Mirrors home/dcg.nix's `remedy`;
# change both together. Never name a git checkout in ~/.claude as the fix: on a
# projected host ~/.claude is a read-only projection.
_SEED_COLLISION_STEPS = (
    "FIX (safe only because a live reading just proved this file IS the seed, "
    "byte-identical to nixos-config's home/dcg-fallback.toml — nothing of "
    "yours is in it): on a projected host (~/.claude/.projection-enabled "
    "exists), FIRST check the projection actually serves the real file — "
    "`head -1 ~/.claude/runtime/dcg.toml` must succeed. If it does not, "
    "repair the projection before going further: the bind mount is a per-path "
    "unit whose name is escaped, so derive it rather than guess — "
    "`unit=$(systemd-escape --path --suffix=mount ~/.claude/runtime)`, then "
    "`systemctl status \"$unit\" claude-runtime-deploy.service` and `sudo "
    "systemctl restart \"$unit\"` if its source is gone (a dead bind is "
    "re-bound by its own mount unit, never by the deploy). Repair first, "
    "because moving the seed aside while the projection is down leaves dcg "
    "with NO user layer at all. Then move it rather than delete it — `mv "
    "~/.claude/dcg.toml ~/dcg.toml.seed-backup` — and `sudo systemctl restart "
    "claude-runtime-links.service` to put the link back. On a flat ~/.claude "
    "checkout: `git -C ~/.claude checkout -- dcg.toml`. Then `sudo systemctl "
    "restart home-manager-jonathan.service` (or `nixos-rebuild switch`), and "
    "confirm with `dcg config --format json` that the user layer reads "
    "`loaded` and the block list carries your adb / httpie / POST patterns."
)

# Everything else: dcg could not load a usable config, or loaded one this check
# cannot identify, so the file is treated as the operator's and never touched.
_LOADER_FAILURE_STEPS = (
    "FIX: this does NOT say your config is the bootstrap seed — it says dcg "
    "could not load a usable rule set — so treat the file at "
    "~/.config/dcg/config.toml as YOURS: do not delete or overwrite it. Copy "
    "it first (`cp -L ~/.config/dcg/config.toml ~/dcg.toml.bak`), then read "
    "what dcg reported above and fix what it names. If that path is a "
    "dangling symlink into ~/.claude/runtime, the projection is the fault "
    "rather than the file — `systemctl status \"$(systemd-escape --path "
    "--suffix=mount ~/.claude/runtime)\" claude-runtime-deploy.service`, and "
    "restart that mount unit if its source is gone. Confirm with "
    "`dcg config --format json` that the user layer reads "
    "`loaded` and the block list carries your adb / httpie / POST patterns."
)


def _remaining() -> float:
    return HOOK_BUDGET_S - (time.monotonic() - _START)


def _resolve_dcg() -> str:
    """Same resolution order bash-guard.py uses, so both agree on the path."""
    explicit = os.environ.get("DCG_PATH")
    if explicit:
        return explicit
    found = shutil.which("dcg")
    if found:
        return found
    return LEGACY_DCG_PATH


def _covered_classes(block) -> tuple[set[str], int]:
    """Which rule classes the loaded pattern list covers: (labels, uninspectable).

    `uninspectable` counts entries whose pattern Python's `re` cannot compile;
    they are reported, not counted as absent.
    """
    compiled = []
    uninspectable = 0
    for entry in block if isinstance(block, list) else []:
        pattern = entry.get("pattern") if isinstance(entry, dict) else None
        if not isinstance(pattern, str):
            uninspectable += 1
            continue
        try:
            compiled.append(re.compile(pattern))
        except (re.error, RecursionError, OverflowError):
            uninspectable += 1
    covered = set()
    for label, probe in FULL_ONLY_CLASSES + [SHARED_CLASS]:
        if any(rx.search(probe) for rx in compiled):
            covered.add(label)
    return covered, uninspectable


def _has_sentinel(block) -> bool:
    for entry in block if isinstance(block, list) else []:
        reason = entry.get("reason") if isinstance(entry, dict) else None
        if isinstance(reason, str) and FALLBACK_SENTINEL in reason:
            return True
    return False


def _config_file_has_sentinel(path: str) -> bool | None:
    """Whether the config file names itself as the seed; None = could not read.

    A substring scan, not a TOML parse: dcg's loader is the authority on what is
    in force.
    """
    try:
        with open(path, "rb") as fh:
            return FALLBACK_SENTINEL.encode() in fh.read(CONFIG_SCAN_LIMIT)
    except OSError:
        return None


def _read_marker(path: str) -> tuple[str, object]:
    """nixos-config's activation marker: ('absent'|'fallback'|'suspect', payload).

    `suspect` is anything not confidently healthy: unreadable, not JSON, an
    unknown schema or state. home/dcg.nix's contract says those must warn.
    """
    try:
        with open(path, "rb") as fh:
            raw = fh.read(CONFIG_SCAN_LIMIT)
    except FileNotFoundError:
        return "absent", ""
    except OSError as exc:
        return "suspect", (
            f"nixos-config's dcg fallback marker at {path} could not be read "
            f"({type(exc).__name__}: {exc}), so this check cannot rule out "
            "that the host is running the bootstrap fallback"
        )
    try:
        doc = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return "suspect", (
            f"nixos-config's dcg fallback marker at {path} does not parse as "
            "JSON. Per its own contract that must be read as 'the fallback "
            "may be active', never as 'unparseable, therefore fine'"
        )
    if not isinstance(doc, dict):
        return "suspect", (
            f"nixos-config's dcg fallback marker at {path} is not a JSON "
            "object, so the fallback cannot be ruled out"
        )
    schema = doc.get("schema")
    if schema != MARKER_SCHEMA:
        return "suspect", (
            f"nixos-config's dcg fallback marker at {path} declares schema "
            f"{schema!r}; this reader knows schema {MARKER_SCHEMA}. Treating "
            "it as 'the fallback may be active' — update "
            "hooks/bash-guard-health.py to the new contract."
        )
    state = doc.get("state")
    if state != MARKER_STATE:
        return "suspect", (
            f"nixos-config's dcg fallback marker at {path} reports state "
            f"{state!r}, which this reader does not recognise (it knows "
            f"{MARKER_STATE!r}), so the fallback cannot be ruled out"
        )
    return "fallback", doc


def _marker_signal(path: str, doc: dict) -> str:
    observed = doc.get("observed_at") or "an unstated time"
    target = doc.get("target") or "(no target recorded)"
    return (
        f"nixos-config's activation marker {path} records the bootstrap "
        f"fallback as active (observed {observed}, target {target})"
    )


def _unconfirmed_marker_hint(path: str, doc: dict) -> tuple[str, str]:
    """The marker, when dcg's loader could not be asked to confirm it.

    Only emitted beside a DOWN fault, so it never sets the headline, and worded
    as a lead to check: the marker may be stale.
    """
    observed = doc.get("observed_at") or "an unstated time"
    lost = "; ".join(label for label, _ in FULL_ONLY_CLASSES)
    return REDUCED, (
        f"UNCONFIRMED: nixos-config's activation marker {path} records the "
        f"dcg BOOTSTRAP FALLBACK as in force as of {observed}. dcg could not "
        "be asked what it has loaded right now (see above), so this may be "
        "stale — once dcg answers, `dcg config --format json` is the "
        "authority. If the marker is current, these rule classes are NOT IN "
        f"FORCE: {lost}. " + _LOADER_FAILURE_STEPS
    )


def _run_dcg_config(path: str) -> tuple[str, object]:
    """Ask dcg's own loader what it resolved.

    Returns ("json", doc) | ("text", outcomes) | ("unusable", why).

    `dcg config` is read-only, while a bare `dcg` hook invocation may rewrite
    ~/.claude/settings.json (self_heal_hook), so this never speaks the hook
    protocol.
    """
    budget = min(DCG_CONFIG_TIMEOUT_S, _remaining() - 0.5)
    if budget <= 0:
        return "unusable", (
            "the health check ran out of its own budget before `dcg config` "
            "could answer"
        )
    try:
        proc = subprocess.run(
            [path, "config", "--format", "json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=budget,
        )
    except subprocess.TimeoutExpired:
        return "unusable", (
            f"`dcg config` did not answer within {budget:.1f}s, so the check "
            "could not tell which rule set dcg is running"
        )
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        return "unusable", (
            f"`dcg config` could not be invoked: {type(exc).__name__}: {exc}"
        )

    body = (proc.stdout or "").strip()
    if body.startswith("{"):
        try:
            doc = json.loads(body)
        except ValueError:
            doc = None
        if isinstance(doc, dict) and isinstance(doc.get("config_sources"), list):
            return "json", doc

    outcomes = []
    for line in (proc.stdout or "").splitlines():
        m = _TEXT_OUTCOME.match(line)
        if m:
            outcomes.append(
                (m.group(1).strip(), m.group(2).strip(), m.group(3).strip().lower(),
                 m.group(4).strip())
            )
    if outcomes:
        return "text", outcomes

    return "unusable", (
        "`dcg config --format json` answered in a shape this check cannot "
        f"read, so it could not tell whether dcg is running the tracked "
        f"pattern list or the bootstrap fallback (binary: {path!r}; stdout: "
        f"{body[:160]!r})"
    )


def _fallback_fault(signals: list[str], missing: list[str],
                    uninspectable: int) -> tuple[str, str]:
    lost = "; ".join(missing) if missing else "(none identified)"
    caveat = (
        f" ({uninspectable} loaded rule(s) could not be inspected here, so "
        "the lost list may be understated.)"
        if uninspectable else ""
    )
    return REDUCED, (
        "dcg is ARMED but running the BOOTSTRAP FALLBACK config, not your "
        "pattern list. Signals: " + "; ".join(signals) + ". That config is "
        "what home-manager activation seeds from nixos-config "
        "home/dcg-fallback.toml when ~/.claude/dcg.toml is absent — a fresh "
        "host, since ~/.claude is never auto-cloned. Activation does print a "
        "banner, but inside home-manager-jonathan.service, and nixos-rebuild "
        "does not stream unit logs, so it reaches journalctl and nobody "
        "else. NOT IN FORCE: " + lost + "." + caveat + " STILL IN FORCE: "
        "dcg's built-in packs (core, system.disk) and the fallback's own "
        "curl -X DELETE|PUT|PATCH rules — which is why nothing looks wrong "
        "from the outside. " + _SEED_COLLISION_STEPS
    )


def _dcg_rule_set_faults(dcg_path: str, cfg_path: str, marker_path: str,
                         marker_state: str,
                         marker_doc: dict) -> list[tuple[str, str]]:
    """States 2 and 3, told apart by what dcg says it loaded."""
    kind, payload = _run_dcg_config(dcg_path)
    marker_says_fallback = marker_state == "fallback"

    if kind == "unusable":
        out: list[tuple[str, str]] = [(DOWN, str(payload))]
        # The marker is the only remaining hint that this host was seeded: pass it
        # on as an unconfirmed lead.
        if marker_says_fallback:
            out.append(_unconfirmed_marker_hint(marker_path, marker_doc))
        return out

    file_sentinel = _config_file_has_sentinel(cfg_path)

    if kind == "text":
        # A dcg that ignores `--format json` (older builds, test stubs): the config file
        # stands in for the resolved rule set. `_run_dcg_config` returns ("text",
        # outcomes) only with a non-empty list of 4-tuples, which `object` hides.
        # arftl-allow: suppression-marker — reasoning directly above.
        outcomes = [o for o in payload if o[0] == "user"]  # type: ignore[union-attr]
        if not outcomes:
            return [(DOWN, (
                "`dcg config` reported no outcome for the USER config layer, "
                "so the check could not tell whether the operator's rules "
                "loaded at all"
            ))]
        _scope, reported_path, state, detail = outcomes[0]
        if state != "loaded":
            return [(DOWN, (
                f"dcg reports its user config layer as {state.upper()} at "
                f"{reported_path!r}"
                + (f" ({detail})" if detail else "")
                + ". Every rule in your [overrides] block is inert, "
                "bash-guard.py fails closed on exactly this, and dcg still "
                "denies `rm -rf /` from a built-in pack — so the guard looks "
                "alive. " + _LOADER_FAILURE_STEPS
            ))]
        if file_sentinel is None:
            return [(DOWN, (
                f"dcg answered `config` in its plain text format, which does "
                f"not expose the loaded rule set, and the config file at "
                f"{cfg_path!r} could not be read either — so the check could "
                "not tell the tracked pattern list from the bootstrap "
                "fallback"
            ))]
        signals = []
        if file_sentinel:
            signals.append(
                f"the config file at {cfg_path!r} names itself as the "
                f"bootstrap seed ({FALLBACK_SENTINEL!r})"
            )
            # Corroboration only: the file read just now is the live
            # reading; a marker it does not back up is stale.
            if marker_says_fallback:
                signals.append(_marker_signal(marker_path, marker_doc))
        if signals:
            return [_fallback_fault(
                signals, [label for label, _ in FULL_ONLY_CLASSES], 0
            )]
        return []

    doc = payload  # JSON
    # `_run_dcg_config` returns ("json", doc) only for a dict whose
    # `config_sources` is a list.
    # arftl-allow: suppression-marker — reasoning directly above.
    sources = doc.get("config_sources") or []  # type: ignore[union-attr]
    loaded = [
        s for s in sources
        if isinstance(s, dict)
        and s.get("authority") == "full"
        and s.get("status") == "loaded"
    ]
    if not loaded:
        full_layers = [
            s for s in sources
            if isinstance(s, dict) and s.get("authority") == "full"
        ]
        states = ", ".join(
            f"{s.get('level')}={s.get('status')}" for s in full_layers
        ) or "(none reported)"
        detail = next(
            (s.get("detail") for s in full_layers if s.get("detail")), None
        )
        return [(DOWN, (
            "dcg loaded NO full-authority config layer — it reports "
            f"{states}"
            + (f" ({str(detail)[:160]})" if detail else "")
            + ". Every rule in your [overrides] block is inert. dcg still "
            "answers every query and still denies `rm -rf /` from a built-in "
            "pack, which is why this cannot be seen from the outside; "
            "bash-guard.py fails closed on it. " + _LOADER_FAILURE_STEPS
        ))]

    faults: list[tuple[str, str]] = []

    # Same dict; `or {}` covers a missing `overrides`, and `_covered_classes`
    # accepts a `block` of any shape.
    # arftl-allow: suppression-marker — reasoning directly above.
    block = (doc.get("overrides") or {}).get("block")  # type: ignore[union-attr]
    covered, uninspectable = _covered_classes(block)
    missing = [label for label, _ in FULL_ONLY_CLASSES if label not in covered]
    full_only_covered = len(FULL_ONLY_CLASSES) - len(missing)

    signals: list[str] = []
    if _has_sentinel(block):
        signals.append(
            f"the rules dcg loaded carry {FALLBACK_SENTINEL!r} in their reason "
            "text, which is how the seed announces itself"
        )
    if file_sentinel:
        signals.append(
            f"the config file at {cfg_path!r} carries the same marker"
        )
    if full_only_covered == 0 and SHARED_CLASS[0] in covered:
        signals.append(
            "none of the rule classes your tracked list carries are in force, "
            "while the fallback's curl rules are — the seed's exact shape"
        )
    # The marker corroborates a live reading and is never one: dcg answered, so a
    # marker without a live signal is stale (the next activation deletes it).
    if signals and marker_says_fallback:
        signals.append(_marker_signal(marker_path, marker_doc))

    if signals:
        faults.append(_fallback_fault(signals, missing, uninspectable))
    elif full_only_covered == 0:
        # Not the seed (the seed blocks curl), but no destructive-HTTP rule is loaded.
        faults.append((REDUCED, (
            "dcg's user config LOADED, but the rule set it resolved covers "
            "none of the classes your tracked ~/.claude/dcg.toml declares: "
            + "; ".join(missing) + ". This is not the bootstrap fallback "
            "(that one at least blocks curl -X DELETE) — the loaded file "
            "genuinely carries no matching [overrides] block rule. dcg's "
            "built-in packs (core, system.disk) are all that is left. "
            + _LOADER_FAILURE_STEPS
        )))

    # With self_heal_hook on (upstream's default), each bare-`dcg` call rewrites
    # ~/.claude/settings.json to put its own PreToolUse entry ahead of the guard.
    # Announced, not denied: the guard still works. `is True`: any other value, a
    # non-dict `general` included, stays quiet.
    # arftl-allow: suppression-marker — reasoning directly above.
    if (doc.get("general") or {}).get("self_heal_hook") is True:  # type: ignore[union-attr]
        faults.append((REDUCED, (
            "dcg's `self_heal_hook` is ENABLED (upstream's default). In that "
            "state one bare-`dcg` invocation — one per Bash tool call, since "
            "bash-guard.py consults it that way — rewrites "
            "~/.claude/settings.json, inserting dcg's own PreToolUse entry "
            "at index 0 ahead of the real guard and re-serialising the whole "
            "file. Set `self_heal_hook = false` under [general] in the config "
            f"dcg loaded ({cfg_path!r}). Nothing is lost by disabling it: it "
            "only re-registers a direct dcg hook we never had and do not "
            "want."
        )))

    return faults


def _faults() -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []

    dcg = _resolve_dcg()
    dcg_usable = True
    if not os.path.exists(dcg):
        dcg_usable = False
        out.append((DOWN, (
            f"dcg is ABSENT (looked at {dcg}). bash-guard.py fails closed, so "
            "every Bash command will be denied until dcg is back on PATH. It "
            "is packaged declaratively in nixos-config — check that the "
            "deploy landed."
        )))
    elif not os.access(dcg, os.X_OK):
        dcg_usable = False
        out.append((DOWN, (
            f"dcg at {dcg} exists but is NOT EXECUTABLE, so every Bash "
            "command will be denied until its mode is fixed."
        )))

    dcg_config = os.environ.get("DCG_CONFIG") or DEFAULT_DCG_CONFIG
    config_present = os.path.exists(dcg_config)
    if not config_present:
        out.append((DOWN, (
            f"dcg's config is MISSING at {dcg_config}. dcg would run with none "
            "of the operator's block rules — the same silent inertness that "
            "hid its disappearance last time. It is generated from the "
            "repo-tracked ~/.claude/dcg.toml."
        )))

    marker_path = os.environ.get("DCG_FALLBACK_MARKER") or DEFAULT_FALLBACK_MARKER
    marker_state, marker_payload = _read_marker(marker_path)
    if marker_state == "suspect":
        out.append((REDUCED, str(marker_payload)))
    marker_doc = marker_payload if isinstance(marker_payload, dict) else {}

    # Asked only when there is a binary and a config file for it to load.
    if dcg_usable and config_present:
        out.extend(_dcg_rule_set_faults(
            dcg, dcg_config, marker_path, marker_state, marker_doc
        ))
    elif marker_state == "fallback":
        # No loader answer (the DOWN fault says why): the marker goes on as an
        # unconfirmed lead.
        out.append(_unconfirmed_marker_hint(marker_path, marker_doc))

    ingress = os.environ.get("BASH_GUARD_CONFIG") or DEFAULT_INGRESS_CONFIG
    if not os.path.exists(ingress):
        out.append((DOWN, (
            f"the untrusted-ingress config bash-guard-config.json is MISSING at "
            f"{ingress}. tool-output-redact.py fails toward tagging, so it wraps "
            "the output of EVERY Bash command as untrusted until the file is restored."
        )))

    hook_fault = _hook_script_fault(os.path.expanduser("~/.claude"))
    if hook_fault:
        out.append(hook_fault)

    return out


def _hook_script_fault(claude_root: str) -> tuple[str, str] | None:
    try:
        with open(os.path.join(claude_root, "settings.json"), encoding="utf-8") as fh:
            hooks = json.load(fh).get("hooks") or {}
        missing = _missing_hook_scripts(hooks, claude_root)
    except FileNotFoundError:
        return None
    except (OSError, ValueError, AttributeError, TypeError) as exc:
        return (HOOKS, f"settings.json could not be read, so hook scripts are unchecked: {exc}")
    if not missing:
        return None
    return (HOOKS, "settings.json names hook scripts that do not exist: "
            + ", ".join(f"{path} ({event})" for event, path in missing))


def _missing_hook_scripts(hooks: dict, claude_root: str) -> list[tuple[str, str]]:
    """(event, path) for every path under `claude_root` that a hook command
    names and that is absent, spelt `$HOME/.claude/…`, `~/.claude/…` or as
    `claude_root` itself."""
    prefix = re.compile(r"^(?:\$HOME|\$\{HOME\}|~)/\.claude/|^" + re.escape(claude_root) + "/")
    commands = [(event, hook.get("command") or "")
                for event, groups in hooks.items()
                for group in groups
                for hook in group.get("hooks") or []]
    missing: list[tuple[str, str]] = []
    for event, command in commands:
        for token in re.split(r"[\s;|&()\[\]=\"']+", command):
            if not prefix.match(token):
                continue
            path = prefix.sub(claude_root + "/", token, count=1)
            if not os.path.exists(path) and (event, path) not in missing:
                missing.append((event, path))
    return missing


# Set once a report is on stdout, so the crash handler never writes a second
# JSON object: two objects on stdout parse as neither.
_EMITTED = False


def _report(message: str, context: str) -> None:
    """Write the SessionStart report. Marks stdout as spoken for."""
    global _EMITTED
    _EMITTED = True
    json.dump(
        {
            "systemMessage": message,
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": context,
            },
        },
        sys.stdout,
    )
    sys.stdout.flush()


def main() -> int:
    # arftl-allow: swallowed-exception — stdin is drained only to spare the harness
    # a broken pipe; no verdict reads the payload.
    try:
        sys.stdin.read()
    # arftl-allow: swallowed-exception — reasoning directly above.
    except (OSError, ValueError): pass

    try:
        faults = _faults()
    except OSError as exc:
        faults = [(DOWN, f"the health check itself could not inspect the "
                         f"filesystem: {exc}")]

    if not faults:
        return 0

    # Claiming commands are denied when they are not trains the operator to ignore
    # this check, so severity picks the framing.
    down = [text for sev, text in faults if sev == DOWN]
    if down:
        head = "BASH GUARD HEALTH: the fail-closed bash guards are not fully armed."
        foot = (
            "Until this is fixed, Bash commands are denied or their output "
            "withheld. You can still run a command yourself in the prompt "
            "with `! <command>`."
        )
    elif any(sev == REDUCED for sev, _text in faults):
        head = (
            "BASH GUARD HEALTH: the guards are ARMED but running a REDUCED "
            "rule set."
        )
        foot = (
            "This is an announcement, not a refusal — dcg is still evaluating "
            "every Bash command, just against fewer rules than you think."
        )
    else:
        head = "HOOK HEALTH: hook scripts named in settings.json are MISSING."
        foot = (
            "A missing `python3` hook script exits 2, which blocks the tool or "
            "prompt it is registered on unless the command guards it with "
            "`[ -f <script> ] || exit 0`. Restore the file (on a projected "
            "host, check the ~/.claude/runtime projection) or fix the path in "
            "settings.json."
        )

    bullets = "\n".join(f"  - {text}" for _sev, text in faults)
    _report(
        f"{head}\n{bullets}\n{foot}",
        "Guard health at session start: "
        + " ".join(text for _sev, text in faults),
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as _exc:
        # A broken health check must not break startup, nor look like "healthy":
        # exit 0 with a report that guard health is unknown.
        if not _EMITTED:
            try:
                _report(
                    "BASH GUARD HEALTH: the health check itself CRASHED "
                    f"({type(_exc).__name__}: {str(_exc)[:200]}), so the state "
                    "of the bash guards at this session's start is UNKNOWN — "
                    "not confirmed good. Run "
                    "`python3 ~/.claude/hooks/bash-guard-health.py </dev/null` "
                    "to see the failure, and `dcg config --format json` to "
                    "check the guard directly.",
                    "The bash-guard health check crashed; guard health is "
                    "unknown, not verified.",
                )
            except BaseException:
                # arftl-allow: swallowed-exception — stdout is unwritable here, so there is
                # nothing left to report to, and a raise would break startup.
                pass
        sys.exit(0)
