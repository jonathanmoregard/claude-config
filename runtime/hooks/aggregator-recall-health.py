#!/usr/bin/env python3
"""SessionStart check: tell the session when aggregator recall is dead.

A dead index is invisible from inside a session: the agent falls back to
grepping transcripts, and a thin answer looks like a complete one. A sibling
systemd timer carries the same verdict to the desktop.

Healthy prints nothing, so a probe that could not verify is announced. It
speaks through ``systemMessage`` (the human) and ``additionalContext`` (the
agent) and never blocks. No entrypoint guard: headless agents depend on
recall too. Every path exits 0, but a probe that would not run is reported.

It measures the reader Claude Code runs (``~/.claude.json``'s
``mcpServers.aggregator``), usually a packaged binary. Probe precedence,
strongest statement first:

1. ``AGGREGATOR_SCHEMA_PROBE``: run exactly this file; a ``.py`` path goes
   through this interpreter, anything else runs as a program.
2. A tree named on purpose: ``AGGREGATOR_READER_DIR``, or the config's own
   ``uv run --directory <tree> aggregator-mcp``.
3. The packaged ``aggregator-schema-probe`` beside the reader binary.
4. ``DEFAULT_READER_DIR``, a guess, which the announcement says.

2 sits above 3 because the packaged tier keys off adjacency: in the
``--directory`` shape the ``command`` is ``uv``, whose sibling in the Nix
profile is also ``aggregator-schema-probe``, so 3 would stop measuring the
named tree.
"""
from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from typing import NamedTuple

# The probe is the one implementation of the predicate. It lives in the
# aggregator repo beside the schema it describes, so both change in the same
# commit; a copy vendored here would drift.
PROBE_RELPATH = Path("aggregator") / "health" / "schema_probe.py"

# The same predicate, installed beside `aggregator-mcp` by the aggregator's
# build: the artifact that ships with the reader under test. A wrapper script,
# so it runs as a program, never through this hook's interpreter.
PACKAGED_PROBE_NAME = "aggregator-schema-probe"

# Last resort when ~/.claude.json names no reader and no packaged probe is
# found: a working tree is on whatever branch someone left it on.
DEFAULT_READER_DIR = Path.home() / "Repos" / "aggregator"

# A runaway bound: the probe opens one read-only SQLite connection and reads
# two source files, about 0.2 s. It sits inside the harness timeout so a slow
# disk still yields a rendered verdict.
PROBE_TIMEOUT_S = 5.0

# The probe's states, mirrored as strings rather than imported across repos.
# The probe's `severity` maps unknown to `down`: it says how loudly to speak,
# never whether recall refuses calls, so every headline keys off state.
FINE = "fine"
DEAD = "dead"
WILL_ROT = "will-rot"


# How the probe was chosen, in the announcement's own words. The packaged
# sibling is the reader under test; TIER_GUESS is an assumption about a tree
# nobody named.
TIER_OVERRIDE = "AGGREGATOR_SCHEMA_PROBE override"
TIER_PACKAGED = "packaged sibling of the reader"
TIER_GUESS = "default checkout GUESS"

# Said on every TIER_GUESS announcement: a guessed checkout produces the same
# words a real measurement does.
GUESS_CAVEAT = (
    "nothing in ~/.claude.json named this tree, so this verdict may not "
    "describe the reader Claude Code actually runs"
)


class Probe(NamedTuple):
    """Which probe to run, how to run it, where the search went, and its rank.

    ``looked`` lets the MISSING announcement name every candidate. ``tier``
    travels with every announcement, so a verdict says how much it is worth.
    """

    path: Path
    argv: list[str]
    looked: str
    tier: str
    # A fault in how the tier was chosen, e.g. an unreadable ~/.claude.json that
    # demoted the search to its guess. Costs the hook its silence.
    note: str | None = None
    # What the search could not do on its way to a probe it did find. That probe
    # is still a real sibling of the reader binary, so a healthy verdict stays
    # silent, but every announcement says the search was incomplete.
    search_note: str | None = None
    # Whether ``note`` leaves it unknown that the tier which ran is the reader
    # Claude Code launches. A refused AGGREGATOR_SCHEMA_PROBE or
    # AGGREGATOR_READER_DIR does not; an unreadable ~/.claude.json, or a refused
    # `--directory` (whose `command` is `uv`), does.
    reader_in_doubt: bool = False


def _server_entry() -> tuple[dict, str | None]:
    """``mcpServers.aggregator`` from ~/.claude.json, and why it is empty.

    Read once and passed down, so two reads cannot disagree mid-session. A
    missing file is the ordinary case and stays silent; an unreadable or
    malformed one is named, because it demotes the search to its guess tier.
    """
    path = Path.home() / ".claude.json"
    try:
        with open(path, "rb") as fh:
            doc = json.loads(fh.read().decode("utf-8", "replace"))
        entry = (doc.get("mcpServers") or {}).get("aggregator")
        if entry is None:
            return {}, None
        if not isinstance(entry, dict):
            # Named, not collapsed to {}: silence requires no config problem, so a
            # bad entry must not let an unrelated tier's healthy verdict pass.
            return {}, (
                f"{path}'s mcpServers.aggregator is a "
                f"{type(entry).__name__}, not an object, so no reader could "
                "be resolved from it"
            )
        return entry, None
    except FileNotFoundError:
        return {}, None
    except (OSError, ValueError, AttributeError, TypeError) as exc:
        return {}, (
            f"{path} could not be read ({type(exc).__name__}: {exc}), so no "
            "reader could be resolved from it"
        )


def _named_tree(entry: dict) -> tuple[tuple[Path, str] | None, str | None, bool]:
    """(tree, which statement named it) or None, the refusals, and whether a
    tree the config named was refused.

    Values must be absolute after ``~`` expansion. A refused config tree leaves
    every lower tier measuring something other than what Claude Code launches; a
    refused ``AGGREGATOR_READER_DIR`` does not.
    """
    # Both sources, in preference order: a typo in AGGREGATOR_READER_DIR must
    # not disqualify a good `--directory`.
    candidates: list[tuple[str, str, bool]] = []
    override = os.environ.get("AGGREGATOR_READER_DIR")
    if override:
        candidates.append((override, "AGGREGATOR_READER_DIR", False))
    args = entry.get("args")
    # Normalised: a hand-edited config can put any JSON type here, and
    # `enumerate(5)` would raise into the silent fail-open floor.
    args = args if isinstance(args, list) else []
    for i, a in enumerate(args):
        if a == "--directory" and i + 1 < len(args):
            candidates.append(
                (str(args[i + 1]),
                 "mcpServers.aggregator's --directory argument",
                 True)
            )
            break

    # Absolute only: the hook runs in the session's working directory, so a
    # relative value would stat and then execute
    # ./aggregator/health/schema_probe.py from an unrelated repository. Refused
    # and named, since it is likely a typo.
    problems: list[str] = []
    refused_config_tree = False
    for raw, said_by, from_config in candidates:
        try:
            tree = Path(raw).expanduser()
        except (RuntimeError, OSError, ValueError) as exc:
            problems.append(
                f"{said_by} is {raw!r}, which could not be expanded "
                f"({type(exc).__name__}: {exc}), so it was ignored"
            )
            refused_config_tree = refused_config_tree or from_config
            continue
        if not tree.is_absolute():
            problems.append(
                f"{said_by} is {raw!r}, which is not an absolute path — it "
                "would resolve against whatever directory the session was "
                "started in, so it was ignored"
            )
            refused_config_tree = refused_config_tree or from_config
            continue
        # A refusal further up is still reported: the operator believes that
        # value does something.
        return (tree, said_by), ("; ".join(problems) or None), refused_config_tree
    return None, ("; ".join(problems) or None), refused_config_tree


def _reader_command(raw: str) -> tuple[Path | None, str | None]:
    """The reader binary named by ``command``, else None and why.

    Bare names are looked up on PATH as Claude Code does. The result must be
    absolute: a relative ``command`` or PATH entry would make the packaged tier
    execute ``<cwd>/bin/aggregator-schema-probe`` from whatever project is open.
    ``RuntimeError`` comes from ``expanduser()`` on ``~nouser/...``. A bad
    ``command`` disqualifies only this tier.
    """
    try:
        if os.path.dirname(raw):
            command = Path(raw).expanduser()
        else:
            found = shutil.which(raw)
            if not found:
                return None, None
            command = Path(found)
    except (RuntimeError, OSError, ValueError, TypeError) as exc:
        return None, f"could not be expanded ({type(exc).__name__}: {exc})"
    if not command.is_absolute():
        return None, (
            f"resolved to {str(command)!r}, which is not an absolute path — it "
            "would be searched, and then executed, relative to whatever "
            "directory the session was started in"
        )
    return command, None


def _packaged_probe(
    entry: dict, config_problem: str | None = None
) -> tuple[Path | None, str, str | None]:
    """The console script beside the reader binary, where it looked, and what
    it could not stat.

    The unresolved directory first: the reader is a symlink into the Nix store,
    and the script sits in the profile ``bin/`` beside the link. The resolved
    directory second, for a config that names a store path outright.
    """
    raw = entry.get("command")
    raw = raw.strip() if isinstance(raw, str) else ""
    if not raw:
        if config_problem:
            # Not "names no command": the file was never read.
            return None, (
                "nowhere beside a reader binary — ~/.claude.json could not be "
                "read, so no reader binary was named"
            ), None
        return None, (
            "nowhere beside a reader binary — ~/.claude.json's "
            "mcpServers.aggregator names no command, so there was nothing to "
            f"look for {PACKAGED_PROBE_NAME} beside"
        ), None

    command, problem = _reader_command(raw)
    if command is None:
        if problem:
            return None, (
                f"nowhere beside a reader binary — mcpServers.aggregator's "
                f"command {raw!r} {problem}, so it was ignored"
            ), None
        return None, (
            f"nowhere beside a reader binary — mcpServers.aggregator's command "
            f"{raw!r} did not resolve on PATH"
        ), None

    # What the search could not carry out, reported rather than dropped.
    unreadable: list[str] = []

    dirs: list[Path] = [command.parent]
    try:
        resolved_parent = command.resolve().parent
        if resolved_parent != dirs[0]:
            dirs.append(resolved_parent)
    except (OSError, ValueError, RuntimeError) as exc:
        # Defensive: `resolve(strict=False)` rarely raises, but when it does the
        # store half of the search is skipped, and that is reported.
        unreadable.append(
            f"the target of {command} could not be resolved "
            f"({type(exc).__name__}: {exc}), so only its own directory was "
            "searched"
        )

    tried: list[Path] = []
    rejected: list[Path] = []
    irregular: list[Path] = []
    for d in dirs:
        candidate = d / PACKAGED_PROBE_NAME
        tried.append(candidate)
        # os.stat, not Path.is_file(): pathlib turns every OSError into False,
        # and an unreadable directory needs chmod where an empty one needs a
        # reinstall. (3.13 also swallows EACCES, which 3.12 re-raised.)
        try:
            mode = os.stat(candidate).st_mode
        except FileNotFoundError:
            # No console script here; `tried` already names the directory.
            continue
        except (OSError, ValueError) as exc:
            # Could not look, which is not "not there". ValueError: os.stat
            # raises it for a NUL byte or a lone surrogate, both legal in
            # ~/.claude.json, and only this tier may fail on it.
            unreadable.append(
                f"{candidate} could not be resolved "
                f"({type(exc).__name__}: {exc})"
            )
            continue
        if not stat.S_ISREG(mode):
            # A directory or socket where the script belongs: named, or MISSING
            # would point away from what is in the way.
            irregular.append(candidate)
            continue
        if os.access(candidate, os.X_OK):
            # Found; what the search could not look at travels with it.
            return (
                candidate,
                f"beside the reader binary, at {candidate}",
                ("; ".join(unreadable) or None),
            )
        # Present but not executable: named, since the fix is one chmod.
        rejected.append(candidate)

    where = (
        "beside the reader binary named by ~/.claude.json's "
        "mcpServers.aggregator.command ("
        + " and ".join(str(t) for t in tried)
        + ")"
    )
    notes: list[str] = []
    if rejected:
        notes.append(
            " and ".join(str(r) for r in rejected)
            + " exists but is not executable, so it was rejected"
        )
    if irregular:
        notes.append(
            " and ".join(str(i) for i in irregular)
            + " exists but is not a regular file, so it was rejected"
        )
    notes.extend(unreadable)
    if notes:
        where += " — " + "; ".join(notes)
    return None, where, None


def _probe_invocation() -> Probe:
    """Pick the probe, most authoritative statement first (module docstring)."""
    override_problem = None
    path = None
    override = os.environ.get("AGGREGATOR_SCHEMA_PROBE")
    if override:
        # Absolute only, as for the tree tiers. `expanduser` raises on an unknown
        # `~user`.
        try:
            candidate = Path(override).expanduser()
        except (RuntimeError, OSError, ValueError) as exc:
            override_problem = (
                f"AGGREGATOR_SCHEMA_PROBE is {override!r}, which could not be "
                f"expanded ({type(exc).__name__}: {exc}), so it was ignored"
            )
        else:
            if candidate.is_absolute():
                path = candidate
            else:
                override_problem = (
                    f"AGGREGATOR_SCHEMA_PROBE is {override!r}, which is not an "
                    "absolute path — it would resolve against whatever "
                    "directory the session was started in, so it was ignored"
                )

    if path is not None:
        note = None
        if path.suffix == ".py":
            # The source probe, and every test stub: a module with no shebang
            # and no exec bit.
            argv = [sys.executable, str(path), "--json"]
        else:
            # Anything else is a program; the packaged probe is a bash wrapper.
            argv = [str(path), "--json"]
            try:
                is_regular = stat.S_ISREG(os.stat(path).st_mode)
            except OSError:
                # Absent or unreachable: _check() diagnoses that properly.
                is_regular = False
            if is_regular and not os.access(path, os.X_OK):
                note = (
                    f"{path} is not a .py file, so it is run as a program — "
                    "but it is not executable"
                )
        return Probe(
            path,
            argv,
            f"where AGGREGATOR_SCHEMA_PROBE points, {path}",
            TIER_OVERRIDE,
            note,
        )

    entry, config_problem = _server_entry()

    named, tree_problem, refused_config_tree = _named_tree(entry)
    # Every fault describes how the tier was chosen, so they ride one line.
    note = "; ".join(
        n for n in (override_problem, config_problem, tree_problem) if n
    ) or None
    # A refused AGGREGATOR_SCHEMA_PROBE or AGGREGATOR_READER_DIR is a knob
    # declined, and the tier that ran still describes the reader. An unreadable
    # config or a refused `--directory` leaves the reader in doubt.
    reader_in_doubt = bool(config_problem) or refused_config_tree

    if named is not None:
        tree, said_by = named
        checkout = tree / PROBE_RELPATH
        return Probe(
            checkout,
            [sys.executable, str(checkout), "--json"],
            f"in the tree named by {said_by}, at {checkout}",
            f"tree named by {said_by}",
            note,
            None,
            reader_in_doubt,
        )

    packaged, where, search_note = _packaged_probe(entry, config_problem)
    if packaged is not None:
        return Probe(
            packaged, [str(packaged), "--json"], where, TIER_PACKAGED, note,
            search_note, reader_in_doubt,
        )

    checkout = DEFAULT_READER_DIR / PROBE_RELPATH
    return Probe(
        checkout,
        [sys.executable, str(checkout), "--json"],
        f"{where}; then in the default checkout at {checkout}",
        TIER_GUESS,
        note,
        None,
        reader_in_doubt,
    )


def _provenance(probe: Probe, *, measured: bool) -> str:
    """The one line that says what spoke, and how far to trust it.

    ``measured`` separates "this verdict came from that file" from "that file is
    the one selected", which is all a MISSING, timed-out or unrunnable probe can
    claim.
    """
    verb = "measured by" if measured else "probe selected"
    line = f"{verb}: {probe.path} ({probe.tier})"
    clauses = []
    if probe.tier == TIER_GUESS:
        clauses.append(GUESS_CAVEAT)
    if probe.note:
        clauses.append(probe.note)
    if probe.search_note:
        clauses.append(probe.search_note)
    if clauses:
        line += " — " + "; ".join(clauses)
    return line


# Set once an announcement may have reached stdout. Two JSON objects parse as
# neither, and the harness drops an unparseable payload silently.
_ANNOUNCED = False


def _announce(summary: str, headline: str, provenance: str) -> None:
    global _ANNOUNCED
    if _ANNOUNCED:
        return
    message = f"{headline}\n  - {summary}\n  - {provenance}"
    payload = {
            "systemMessage": message,
            # Factual, not imperative: prompt-injection defenses can surface
            # imperative hook text to the user instead of acting on it.
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                # The agent decides whether to trust an empty recall result, so
                # it gets the provenance too.
                "additionalContext": (
                    "Aggregator recall health at session start: "
                    + summary
                    + " ["
                    + provenance
                    + "]"
                ),
            },
    }
    # Serialised in full first: `json.dump` streams, and a half-written object
    # on stdout is worse than none.
    text = json.dumps(payload)
    # Set before the write: bytes may be on stdout once the write is attempted,
    # and a failing flush must not let `_last_resort` add a second object.
    _ANNOUNCED = True
    sys.stdout.write(text)
    sys.stdout.flush()


def _last_resort(exc: BaseException, probe: Probe | None) -> None:
    """Speak on the way down: exit 0 with an empty stdout looks exactly like the
    healthy machine. Built from literals, the exception's class name and the
    selected probe, so it has nothing left to fail on.
    """
    if _ANNOUNCED:
        return
    where = (
        f"{probe.path} ({probe.tier})" if probe is not None
        else "no probe had been selected yet"
    )
    payload = {
        "systemMessage": (
            "AGGREGATOR RECALL: health UNVERIFIED.\n"
            f"  - this check itself failed with {type(exc).__name__}, so "
            "recall health is unverified this session. An empty recall result "
            "is not evidence that nothing was found.\n"
            f"  - probe selected: {where}"
        ),
        "hookSpecificOutput": {
            "hookEventName": "SessionStart",
            "additionalContext": (
                "Aggregator recall health at session start: the check itself "
                f"failed with {type(exc).__name__}, so health is unverified. "
                f"Probe selected: {where}."
            ),
        },
    }
    sys.stdout.write(json.dumps(payload))
    sys.stdout.flush()


def main() -> int:
    probe = None
    try:
        # Inside the announcing try: with fd 0 closed `sys.stdin` is None, and
        # the resulting AttributeError must be announced, not silent.
        try:
            # A closed fd 0 is an ordinary way to be launched, not a fault.
            if sys.stdin is not None:
                sys.stdin.read()
        except (OSError, ValueError):
            # A broken pipe or a closed stream; the input is not needed.
            pass

        probe = _probe_invocation()
        return _check(probe)
    except BaseException as exc:
        # Announced; the bare floor in __main__ stays as the last guarantee.
        _last_resort(exc, probe)
        return 0


def _check(probe: Probe) -> int:
    # os.stat, not Path.is_file(), as in `_packaged_probe`: an unreadable path
    # must not read as absent.
    try:
        present = stat.S_ISREG(os.stat(probe.path).st_mode)
        # Present but not a regular file: named, not announced as MISSING.
        irregular = not present
        unreachable = None
    except FileNotFoundError:
        present, irregular, unreachable = False, False, None
    except (OSError, ValueError) as exc:
        # ValueError as in `_packaged_probe`: a NUL byte or lone surrogate in a
        # config-derived path.
        present = irregular = False
        unreachable = (
            f"{probe.path} could not be resolved "
            f"({type(exc).__name__}: {exc})"
        )

    if unreachable is not None:
        _announce(
            f"the aggregator schema-health probe could not be examined — "
            f"{unreachable} — so whether aggregator_search_memory works could "
            "not be checked. An empty recall result this session is not "
            "evidence that nothing was found. The file may well be present: "
            "this is a permissions or filesystem fault on the path, not a "
            "missing install.",
            "AGGREGATOR RECALL: health UNVERIFIED.",
            _provenance(probe, measured=False),
        )
        return 0

    if irregular:
        _announce(
            f"the aggregator schema-health probe path {probe.path} exists but "
            "is not a regular file — a directory or socket is standing where "
            "the probe belongs — so whether aggregator_search_memory works "
            "could not be checked. An empty recall result this session is not "
            "evidence that nothing was found.",
            "AGGREGATOR RECALL: health UNVERIFIED.",
            _provenance(probe, measured=False),
        )
        return 0

    if not present:
        _announce(
            f"the aggregator schema-health probe is MISSING at {probe.path}, "
            "so whether aggregator_search_memory works could not be checked. "
            "An empty recall result this session is not evidence that nothing "
            f"was found. Looked {probe.looked}. The probe ships two ways: as "
            f"the {PACKAGED_PROBE_NAME} console script installed next to the "
            "aggregator-mcp binary, and as a source file in the aggregator "
            f"repo at {PROBE_RELPATH}.",
            "AGGREGATOR RECALL: health UNVERIFIED.",
            _provenance(probe, measured=False),
        )
        return 0

    try:
        proc = subprocess.run(
            probe.argv,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=PROBE_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        _announce(
            f"the aggregator schema-health probe did not answer within "
            f"{PROBE_TIMEOUT_S:.0f}s, so recall health is unverified this "
            "session. It normally answers in under a second; a hang points at "
            "the cache file itself.",
            "AGGREGATOR RECALL: health UNVERIFIED.",
            _provenance(probe, measured=False),
        )
        return 0
    except (OSError, ValueError) as exc:
        _announce(
            f"the aggregator schema-health probe could not be run "
            f"({type(exc).__name__}: {exc}), so recall health is unverified "
            "this session.",
            "AGGREGATOR RECALL: health UNVERIFIED.",
            _provenance(probe, measured=False),
        )
        return 0

    try:
        verdict = json.loads(proc.stdout)
        state = verdict["state"]
        summary = verdict["summary"]
        if not isinstance(state, str) or not isinstance(summary, str):
            # The key existing proves nothing about its type, and a non-string
            # would raise into the silent floor.
            raise TypeError("state and summary must both be strings")
    except (ValueError, KeyError, TypeError):
        _announce(
            # stderr too: a packaged probe whose Nix wrapper cannot start exits
            # non-zero with an empty stdout and its diagnosis on stderr.
            "the aggregator schema-health probe answered in a shape this hook "
            f"cannot read (exit {proc.returncode}; stdout starts "
            f"{proc.stdout[:120]!r}; stderr starts {proc.stderr[:200]!r}), so "
            "recall health is unverified this session.",
            "AGGREGATOR RECALL: health UNVERIFIED.",
            _provenance(probe, measured=False),
        )
        return 0

    if state == FINE:
        # Silence means checked and healthy. A `fine` from the GUESS tier, or
        # after ~/.claude.json could not be read, is not checked: recall could
        # be dead while an unrelated tree agrees with itself.
        if probe.tier != TIER_GUESS and probe.note is None:
            return 0
        if probe.tier == TIER_GUESS or probe.reader_in_doubt:
            # One calm line, not the outage headline.
            _announce(
                "the schema probe found nothing wrong, but it did not measure "
                "the reader Claude Code runs, so this is 'not checked' rather "
                "than 'checked and healthy'. Recall may well be fine — nothing "
                "here verified it.",
                "AGGREGATOR RECALL: looked healthy, but not verified.",
                _provenance(probe, measured=True),
            )
            return 0
        # A fault that cost a knob, not the measurement: the tier that ran does
        # name the reader. The ignored setting is still reported.
        _announce(
            "recall is verified healthy — the probe that ran does name the "
            "reader Claude Code launches, and it found nothing wrong. This "
            "line is spent only because a setting pointing the check elsewhere "
            "was refused; the reason is below, and nothing else here is wrong.",
            "AGGREGATOR RECALL: healthy — but a setting aimed at this check "
            "was refused.",
            _provenance(probe, measured=True),
        )
        return 0

    if state == DEAD:
        headline = (
            "AGGREGATOR RECALL IS DOWN — aggregator_search_memory is refusing "
            "every call this session."
        )
    elif state == WILL_ROT:
        headline = (
            "AGGREGATOR RECALL is working now but will break on the next "
            "ingest tick."
        )
    else:
        # `unknown`, or a newer state: announced, since silence means healthy,
        # but not as an outage.
        headline = "AGGREGATOR RECALL: health UNVERIFIED."
    _announce(summary, headline, _provenance(probe, measured=True))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException:
        # A broken health check must not be the thing that breaks startup.
        sys.exit(0)
