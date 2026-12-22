"""Tests for the SessionStart hook that tells a session its memory is dead.

The hook has two silent failure modes, both tested here: speaking when
healthy, which wastes its one budget, and staying quiet when it could not
tell. Silence must mean "checked and healthy", never "could not tell".
"""
from __future__ import annotations

import importlib.util
import json
import os
import sqlite3
import stat
import subprocess
import sys
from pathlib import Path

import pytest

# Not imported from `conftest`: two directories in this tree hold one, and in a
# whole-tree run the import resolves to tests/ai-router/conftest.py.
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

RUNTIME = Path(REPO_ROOT) / "runtime" if (Path(REPO_ROOT) / "runtime").is_dir() else Path(REPO_ROOT)

HOOK = RUNTIME / "hooks" / "aggregator-recall-health.py"

# The probe is stubbed: only a stub can be missing, hang or answer rubbish.
# `%r` on the JSON text, not `%s` on the object: `null`, `true` and `false`
# are not Python names.
PROBE_STUB = """\
import sys
sys.stdout.write(%r)
sys.exit(%d)
"""


def _write_probe(tmp_path: Path, payload: dict, exit_code: int) -> Path:
    p = tmp_path / "probe_stub.py"
    p.write_text(PROBE_STUB % (json.dumps(payload), exit_code), encoding="utf-8")
    return p


def _run(probe: Path | str, *, stdin: str = "{}") -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["AGGREGATOR_SCHEMA_PROBE"] = str(probe)
    return subprocess.run(
        [sys.executable, str(HOOK)],
        input=stdin,
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )


def _payload(state: str, severity: str, summary: str = "because reasons") -> dict:
    return {"state": state, "severity": severity, "summary": summary, "findings": []}


def test_healthy_is_completely_silent(tmp_path):
    """No stdout at all, not even an empty JSON object, which would still
    render as a hook that ran."""
    proc = _run(_write_probe(tmp_path, _payload("fine", "silent"), 0))
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout == "", f"the hook spoke on a healthy machine: {proc.stdout!r}"


def test_dead_recall_reaches_both_the_user_and_the_agent(tmp_path):
    """``systemMessage`` is for the human; ``additionalContext`` is for the
    model, which is the degraded party."""
    proc = _run(
        _write_probe(tmp_path, _payload("dead", "down", "cache 5, reader 6"), 20)
    )
    assert proc.returncode == 0, proc.stderr
    doc = json.loads(proc.stdout)
    assert "cache 5, reader 6" in doc["systemMessage"]
    hso = doc["hookSpecificOutput"]
    # A mismatched or missing hookEventName makes the harness drop the whole
    # payload silently.
    assert hso["hookEventName"] == "SessionStart"
    assert "cache 5, reader 6" in hso["additionalContext"]
    assert "REFUSING" in doc["systemMessage"] or "DOWN" in doc["systemMessage"]


def test_will_rot_is_announced_but_not_as_an_outage(tmp_path):
    """Recall works now; the writer re-stamps it down on the next tick."""
    proc = _run(_write_probe(tmp_path, _payload("will-rot", "reduced"), 10))
    doc = json.loads(proc.stdout)
    assert "next ingest tick" in doc["systemMessage"]
    assert "REFUSING" not in doc["systemMessage"].upper()


@pytest.mark.parametrize(
    "probe_factory,expected",
    [
        pytest.param(lambda t: t / "does-not-exist.py", "MISSING", id="probe-absent"),
        pytest.param(
            lambda t: _write_bad(t, 'print("definitely not json")'),
            "cannot read",
            id="probe-answers-rubbish",
        ),
        pytest.param(
            lambda t: _write_bad(t, "import sys; sys.exit(3)"),
            "cannot read",
            id="probe-answers-nothing",
        ),
        pytest.param(
            lambda t: _write_bad(t, 'import json; print(json.dumps({"state": "fine"}))'),
            "cannot read",
            id="probe-answers-half-a-verdict",
        ),
    ],
)
def test_a_probe_it_cannot_use_warns_rather_than_going_quiet(
    tmp_path, probe_factory, expected
):
    """The last case is well-formed JSON missing ``summary``; reading only
    ``verdict["state"]`` would pass it and then crash or print a bare headline.
    """
    proc = _run(probe_factory(tmp_path))
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout, "the hook went silent on a probe it could not use"
    doc = json.loads(proc.stdout)
    assert "UNVERIFIED" in doc["systemMessage"]
    assert expected in doc["systemMessage"]
    assert doc["hookSpecificOutput"]["hookEventName"] == "SessionStart"


def _write_bad(tmp_path: Path, body: str) -> Path:
    p = tmp_path / "bad_probe.py"
    p.write_text(body + "\n", encoding="utf-8")
    return p


def test_a_hanging_probe_is_reported_not_waited_on(tmp_path):
    """The harness discards the output of a hook that outruns its timeout, so
    the hook bounds the probe itself. A 1 s override keeps the test from
    paying the real bound.
    """
    p = tmp_path / "slow_probe.py"
    p.write_text("import time; time.sleep(30)\n", encoding="utf-8")
    env = dict(os.environ)
    env["AGGREGATOR_SCHEMA_PROBE"] = str(p)
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "import runpy,sys;"
            "sys.argv=['hook'];"
            "import importlib.util as u;"
            f"spec=u.spec_from_file_location('h', {str(HOOK)!r});"
            "m=u.module_from_spec(spec);spec.loader.exec_module(m);"
            "m.PROBE_TIMEOUT_S=1.0;"
            "sys.exit(m.main())",
        ],
        input="{}",
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    assert "UNVERIFIED" in proc.stdout
    assert "did not answer" in proc.stdout


def test_malformed_stdin_does_not_break_startup(tmp_path):
    proc = _run(
        _write_probe(tmp_path, _payload("fine", "silent"), 0),
        stdin="this is not json {{{",
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout == ""


def test_hook_is_registered_and_enforcing():
    settings = json.loads((RUNTIME / "settings.json").read_text())
    commands = [
        h.get("command", "")
        for entry in settings["hooks"]["SessionStart"]
        for h in entry.get("hooks", [])
    ]
    mine = [c for c in commands if "aggregator-recall-health.py" in c]
    assert mine, (
        "the recall-health hook is not registered in settings.json "
        f"SessionStart; entries present: {commands}"
    )
    assert len(mine) == 1, f"registered more than once: {mine}"
    assert "||" not in mine[0] and "exit 0" not in mine[0], (
        f"the hook is registered behind a guard clause: {mine[0]!r}"
    )


def test_hook_is_stdlib_only_and_never_runs_the_aggregator_cli():
    """``cli.py`` runs ``migrate()`` on every subcommand but ``embed``, and
    ``migrate()`` writes ``PRAGMA user_version``: shelling out to ``aggregator
    status`` would re-stamp the cache at the writer's version, the damage being
    checked for. Importing the package would pull in torch on a short budget.
    """
    source = HOOK.read_text(encoding="utf-8")
    assert "import aggregator" not in source and "from aggregator" not in source
    for forbidden in ("aggregator status", "aggregator ingest", "aggregator query"):
        # The docstring names these in prose; only a quoted subprocess
        # argument counts.
        assert f'"{forbidden}"' not in source and f"'{forbidden}'" not in source, (
            f"the hook appears to invoke `{forbidden}`, which migrates the cache"
        )


def test_end_to_end_against_a_real_probe_and_a_real_cache(tmp_path):
    """A schema-5 cache against a schema-6 reader, through the real probe."""
    probe = _locate_real_probe()
    if probe is None:
        pytest.skip("no aggregator checkout with health/schema_probe.py available")

    cache = tmp_path / "cache.db"
    con = sqlite3.connect(cache)
    con.execute("PRAGMA user_version = 5")
    con.commit()
    con.close()

    core = tmp_path / "reader" / "aggregator" / "core"
    core.mkdir(parents=True)
    (core / "store.py").write_text("SCHEMA_VERSION = 6\n", encoding="utf-8")

    env = dict(os.environ)
    env.update(
        {
            "AGGREGATOR_SCHEMA_PROBE": str(probe),
            "AGGREGATOR_CACHE_DB": str(cache),
            "AGGREGATOR_READER_DIR": str(tmp_path / "reader"),
            "AGGREGATOR_WRITER_BIN": str(tmp_path / "no-writer"),
        }
    )
    proc = subprocess.run(
        [sys.executable, str(HOOK)],
        input="{}",
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout, "the real probe reported a dead cache and the hook said nothing"
    doc = json.loads(proc.stdout)
    assert "5" in doc["systemMessage"] and "6" in doc["systemMessage"]


def _locate_real_probe() -> Path | None:
    for base in (
        os.environ.get("AGGREGATOR_READER_DIR"),
        str(Path.home() / "Repos" / "aggregator"),
    ):
        if not base:
            continue
        p = Path(base) / "aggregator" / "health" / "schema_probe.py"
        if p.is_file():
            return p
    return None


# Probe selection: the hook prefers the ``aggregator-schema-probe`` console
# script beside the ``aggregator-mcp`` binary ~/.claude.json names. A
# ``~/Repos/aggregator`` checkout may be on another branch than the reader
# Claude Code runs.
#
# Every test below sets ``HOME`` before importing the hook, because
# ``DEFAULT_READER_DIR`` is computed at import time.

PROBE_STUB_SH = """\
#!/bin/sh
printf '%s\\n' '{"state": "dead", "severity": "down", "summary": "cache 5, reader 6"}'
exit 20
"""


def _load_hook():
    """Import the hook as a module, so the probe argv it builds can be
    asserted; a subprocess cannot show it."""
    spec = importlib.util.spec_from_file_location("recall_health_hook", HOOK)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _make_exec(path: Path, body: str = "#!/bin/sh\nexit 0\n") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


def _fake_home(tmp_path: Path, entry: dict | None) -> Path:
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    doc = {"mcpServers": {"aggregator": entry}} if entry is not None else {}
    (home / ".claude.json").write_text(json.dumps(doc), encoding="utf-8")
    return home


def _isolate(monkeypatch, home: Path, path_dir: Path) -> None:
    """A hermetic environment: no real HOME, no real PATH, no ambient overrides.

    The packaged probe installs into the same profile ``bin/`` as ``uv``, so
    the host PATH would resolve a real sibling.
    """
    path_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PATH", str(path_dir))
    monkeypatch.delenv("AGGREGATOR_SCHEMA_PROBE", raising=False)
    monkeypatch.delenv("AGGREGATOR_READER_DIR", raising=False)


def test_the_packaged_probe_beside_the_reader_binary_wins(tmp_path, monkeypatch):
    mcp = _make_exec(tmp_path / "bin" / "aggregator-mcp")
    sibling = _make_exec(tmp_path / "bin" / "aggregator-schema-probe")
    _isolate(monkeypatch, _fake_home(tmp_path, {"command": str(mcp), "args": []}),
             tmp_path / "empty-bin")

    probe = _load_hook()._probe_invocation()

    assert probe.path == sibling
    assert probe.argv == [str(sibling), "--json"], (
        "the packaged probe is a console script, not a .py file: running it "
        "through sys.executable executes the wrong interpreter against a "
        "wrapper it cannot parse"
    )
    assert sys.executable not in probe.argv


def test_the_packaged_probe_is_run_as_a_program_not_fed_to_python(tmp_path):
    """The sibling is not valid Python, so only exec'ing it passes;
    ``[sys.executable, <sibling>]`` would die on the shebang line."""
    _make_exec(tmp_path / "bin" / "aggregator-mcp")
    _make_exec(tmp_path / "bin" / "aggregator-schema-probe", PROBE_STUB_SH)
    home = _fake_home(tmp_path, {"command": str(tmp_path / "bin" / "aggregator-mcp"),
                                 "args": []})

    env = dict(os.environ)
    env.pop("AGGREGATOR_SCHEMA_PROBE", None)
    env.pop("AGGREGATOR_READER_DIR", None)
    env["HOME"] = str(home)
    proc = subprocess.run(
        [sys.executable, str(HOOK)], input="{}", capture_output=True, text=True,
        env=env, timeout=30,
    )

    assert proc.returncode == 0, proc.stderr
    doc = json.loads(proc.stdout)
    assert "cache 5, reader 6" in doc["systemMessage"]


@pytest.mark.parametrize("sibling_beside_the_symlink", [True, False], ids=["link-dir", "target-dir"])
def test_a_symlinked_command_is_searched_both_sides_of_the_link(
    tmp_path, monkeypatch, sibling_beside_the_symlink
):
    """``/etc/profiles/per-user/<u>/bin/aggregator-mcp`` is a symlink into the store.

    The console script is installed beside the link, in the profile, so that
    directory is searched first. The store directory is searched second,
    because a config may name the store path directly.
    """
    store = tmp_path / "store" / "bin"
    profile = tmp_path / "profile" / "bin"
    target = _make_exec(store / "aggregator-mcp")
    profile.mkdir(parents=True)
    link = profile / "aggregator-mcp"
    link.symlink_to(target)
    sibling = _make_exec(
        (profile if sibling_beside_the_symlink else store) / "aggregator-schema-probe"
    )
    _isolate(monkeypatch, _fake_home(tmp_path, {"command": str(link), "args": []}),
             tmp_path / "empty-bin")

    assert _load_hook()._probe_invocation().path == sibling


def test_a_bare_command_name_is_resolved_on_the_path(tmp_path, monkeypatch):
    """``command`` need not be absolute; Claude Code, and so the hook, looks it
    up on PATH."""
    bindir = tmp_path / "bin"
    _make_exec(bindir / "aggregator-mcp")
    sibling = _make_exec(bindir / "aggregator-schema-probe")
    _isolate(monkeypatch, _fake_home(tmp_path, {"command": "aggregator-mcp"}), bindir)

    probe = _load_hook()._probe_invocation()

    assert probe.path == sibling
    assert probe.argv == [str(sibling), "--json"]


def test_a_command_with_no_packaged_sibling_falls_back_to_the_checkout(
    tmp_path, monkeypatch
):
    """No ``aggregator-schema-probe`` beside the reader binary is an install
    without the console script, not an error."""
    mcp = _make_exec(tmp_path / "bin" / "aggregator-mcp")
    home = _fake_home(tmp_path, {"command": str(mcp), "args": []})
    _isolate(monkeypatch, home, tmp_path / "empty-bin")

    probe = _load_hook()._probe_invocation()

    expected = home / "Repos" / "aggregator" / "aggregator" / "health" / "schema_probe.py"
    assert probe.path == expected
    assert probe.argv == [sys.executable, str(expected), "--json"]


def test_a_directory_argument_outranks_a_packaged_sibling_on_the_path(
    tmp_path, monkeypatch
):
    """``uv run --directory <tree> aggregator-mcp`` names the tree Claude Code
    launches. ``command`` is ``uv``, whose profile ``bin/`` also holds the
    packaged probe, so preferring that sibling would stop measuring the named
    tree. The fixture puts a real ``uv`` and sibling on PATH; an empty PATH
    would prove nothing.
    """
    tree = tmp_path / "checkout"
    bindir = tmp_path / "bin"
    _make_exec(bindir / "uv")
    _make_exec(bindir / "aggregator-schema-probe")
    entry = {"command": "uv",
             "args": ["run", "--directory", str(tree), "aggregator-mcp"]}
    _isolate(monkeypatch, _fake_home(tmp_path, entry), bindir)

    probe = _load_hook()._probe_invocation()

    expected = tree / "aggregator" / "health" / "schema_probe.py"
    assert probe.path == expected, (
        "a packaged probe that merely sits next to `uv` displaced the tree the "
        "config explicitly named"
    )
    assert probe.argv == [sys.executable, str(expected), "--json"]


def test_the_reader_dir_override_outranks_a_packaged_sibling(tmp_path, monkeypatch):
    """``AGGREGATOR_READER_DIR`` aims the check at a specific tree; below the
    packaged tier it would silently do nothing."""
    mcp = _make_exec(tmp_path / "bin" / "aggregator-mcp")
    _make_exec(tmp_path / "bin" / "aggregator-schema-probe")
    tree = tmp_path / "under-test"
    _isolate(monkeypatch, _fake_home(tmp_path, {"command": str(mcp), "args": []}),
             tmp_path / "empty-bin")
    monkeypatch.setenv("AGGREGATOR_READER_DIR", str(tree))

    probe = _load_hook()._probe_invocation()

    expected = tree / "aggregator" / "health" / "schema_probe.py"
    assert probe.path == expected
    assert probe.argv == [sys.executable, str(expected), "--json"]


def test_the_env_override_outranks_a_packaged_sibling(tmp_path, monkeypatch):
    """``AGGREGATOR_SCHEMA_PROBE`` is the escape hatch this suite drives the
    hook with; discovery never wins over it."""
    mcp = _make_exec(tmp_path / "bin" / "aggregator-mcp")
    _make_exec(tmp_path / "bin" / "aggregator-schema-probe")
    _isolate(monkeypatch, _fake_home(tmp_path, {"command": str(mcp), "args": []}),
             tmp_path / "empty-bin")
    override = tmp_path / "my_probe.py"
    override.write_text("", encoding="utf-8")
    monkeypatch.setenv("AGGREGATOR_SCHEMA_PROBE", str(override))

    probe = _load_hook()._probe_invocation()

    assert probe.path == override
    assert probe.argv == [sys.executable, str(override), "--json"]


def test_the_missing_message_names_both_places_it_looked(tmp_path):
    mcp = _make_exec(tmp_path / "bin" / "aggregator-mcp")
    home = _fake_home(tmp_path, {"command": str(mcp), "args": []})

    env = dict(os.environ)
    env.pop("AGGREGATOR_SCHEMA_PROBE", None)
    env.pop("AGGREGATOR_READER_DIR", None)
    env["HOME"] = str(home)
    proc = subprocess.run(
        [sys.executable, str(HOOK)], input="{}", capture_output=True, text=True,
        env=env, timeout=30,
    )

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "UNVERIFIED" in message and "MISSING" in message
    assert str(tmp_path / "bin" / "aggregator-schema-probe") in message
    assert str(
        home / "Repos" / "aggregator" / "aggregator" / "health" / "schema_probe.py"
    ) in message


def test_a_command_that_does_not_resolve_says_so_instead_of_denying_it_exists(
    tmp_path, monkeypatch
):
    """A command that does not resolve needs the install or PATH repaired, not
    the entry written, so the message names the unresolved command."""
    _isolate(monkeypatch, _fake_home(tmp_path, {"command": "aggregator-mcp"}),
             tmp_path / "empty-bin")

    looked = _load_hook()._probe_invocation().looked

    assert "aggregator-mcp" in looked and "did not resolve on PATH" in looked
    assert "names no command" not in looked


def test_an_absent_mcp_entry_still_says_the_config_names_no_command(
    tmp_path, monkeypatch
):
    _isolate(monkeypatch, _fake_home(tmp_path, None), tmp_path / "empty-bin")

    looked = _load_hook()._probe_invocation().looked

    assert "names no command" in looked
    assert "did not resolve" not in looked


def test_a_sibling_that_is_not_executable_is_named_not_silently_skipped(
    tmp_path, monkeypatch
):
    mcp = _make_exec(tmp_path / "bin" / "aggregator-mcp")
    dud = tmp_path / "bin" / "aggregator-schema-probe"
    dud.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    dud.chmod(0o644)
    home = _fake_home(tmp_path, {"command": str(mcp), "args": []})
    _isolate(monkeypatch, home, tmp_path / "empty-bin")

    probe = _load_hook()._probe_invocation()

    assert probe.path == (
        home / "Repos" / "aggregator" / "aggregator" / "health" / "schema_probe.py"
    )
    assert str(dud) in probe.looked and "not executable" in probe.looked


def test_a_probe_that_only_speaks_on_stderr_has_its_words_relayed(tmp_path):
    """A Nix wrapper that cannot start exits non-zero with an empty stdout;
    its reason is on stderr, so the announcement relays that."""
    p = _write_bad(
        tmp_path,
        "import sys\n"
        "sys.stderr.write('libtorch_cpu.so: cannot open shared object file')\n"
        "sys.exit(127)\n",
    )

    doc = json.loads(_run(p).stdout)

    assert "cannot open shared object file" in doc["systemMessage"]
    assert "UNVERIFIED" in doc["systemMessage"]


def test_a_bin_directory_it_cannot_read_is_named_with_the_reason(tmp_path):
    """An unreadable profile ``bin/`` and an empty one both look not-found,
    and the fixes are opposite (chmod versus reinstall), so the reason is named.

    ``Path.is_file`` maps OSErrors to ``False`` (EACCES too since CPython
    3.13), so the hook stats the candidate itself.
    """
    if os.geteuid() == 0:
        pytest.skip("root traverses a 0o000 directory, so nothing raises")

    bindir = tmp_path / "bin"
    mcp = _make_exec(bindir / "aggregator-mcp")
    home = _fake_home(tmp_path, {"command": str(mcp), "args": []})
    env = dict(os.environ)
    env.pop("AGGREGATOR_SCHEMA_PROBE", None)
    env.pop("AGGREGATOR_READER_DIR", None)
    env["HOME"] = str(home)

    bindir.chmod(0o000)
    try:
        proc = subprocess.run(
            [sys.executable, str(HOOK)], input="{}", capture_output=True,
            text=True, env=env, timeout=30,
        )
    finally:
        bindir.chmod(0o755)

    assert proc.returncode == 0, proc.stderr
    assert proc.stdout, "the hook went silent on a directory it could not read"
    message = json.loads(proc.stdout)["systemMessage"]
    assert "UNVERIFIED" in message and "MISSING" in message
    assert str(bindir / "aggregator-schema-probe") in message
    assert "could not be resolved" in message
    assert "PermissionError" in message


# Provenance: the packaged sibling is the reader under test, while
# ``~/Repos/aggregator`` is a guess about a tree nobody named.

DEAD_VERDICT = {
    "state": "dead", "severity": "down", "summary": "cache 5, reader 6",
    "findings": [],
}


def _plant_py_probe(path: Path, payload: dict | None = None) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        PROBE_STUB % (json.dumps(payload or DEAD_VERDICT), 20), encoding="utf-8"
    )
    return path


def _plant_sh_probe(path: Path, payload: dict | None = None) -> Path:
    return _make_exec(
        path,
        "#!/bin/sh\n"
        "printf '%s\\n' '" + json.dumps(payload or DEAD_VERDICT) + "'\nexit 20\n",
    )


FINE_VERDICT = {
    "state": "fine", "severity": "silent", "summary": "all three agree at 7",
    "findings": [],
}


def _run_hook(home: Path, path_dir: Path, **extra_env: str):
    env = dict(os.environ)
    env.pop("AGGREGATOR_SCHEMA_PROBE", None)
    env.pop("AGGREGATOR_READER_DIR", None)
    env["HOME"] = str(home)
    env["PATH"] = str(path_dir)
    env.update(extra_env)
    return subprocess.run(
        [sys.executable, str(HOOK)], input="{}", capture_output=True, text=True,
        env=env, timeout=30,
    )


def _tier_override(tmp_path):
    probe = _plant_py_probe(tmp_path / "explicit" / "probe.py")
    home = _fake_home(tmp_path, {"command": "aggregator-mcp"})
    return home, {"AGGREGATOR_SCHEMA_PROBE": str(probe)}, probe, "override"


def _tier_packaged(tmp_path):
    mcp = _make_exec(tmp_path / "bin" / "aggregator-mcp")
    probe = _plant_sh_probe(tmp_path / "bin" / "aggregator-schema-probe")
    home = _fake_home(tmp_path, {"command": str(mcp), "args": []})
    return home, {}, probe, "packaged sibling"


def _tier_directory(tmp_path):
    tree = tmp_path / "checkout"
    probe = _plant_py_probe(tree / "aggregator" / "health" / "schema_probe.py")
    home = _fake_home(tmp_path, {
        "command": "uv",
        "args": ["run", "--directory", str(tree), "aggregator-mcp"],
    })
    return home, {}, probe, "--directory"


def _tier_reader_dir(tmp_path):
    tree = tmp_path / "aimed-at"
    probe = _plant_py_probe(tree / "aggregator" / "health" / "schema_probe.py")
    home = _fake_home(tmp_path, {"command": "aggregator-mcp"})
    return home, {"AGGREGATOR_READER_DIR": str(tree)}, probe, "AGGREGATOR_READER_DIR"


def _tier_guess(tmp_path):
    home = _fake_home(tmp_path, {})
    probe = _plant_py_probe(
        home / "Repos" / "aggregator" / "aggregator" / "health" / "schema_probe.py"
    )
    return home, {}, probe, "GUESS"


@pytest.mark.parametrize(
    "fixture",
    [_tier_override, _tier_packaged, _tier_directory, _tier_reader_dir, _tier_guess],
    ids=["override", "packaged", "directory", "reader-dir", "guess"],
)
def test_every_verdict_names_the_probe_that_produced_it(tmp_path, fixture):
    """All five tiers return the same DEAD verdict, so only the line naming
    the probe that ran tells the announcements apart."""
    home, extra_env, probe, label = fixture(tmp_path)

    proc = _run_hook(home, tmp_path / "empty-bin", **extra_env)

    assert proc.returncode == 0, proc.stderr
    doc = json.loads(proc.stdout)
    message = doc["systemMessage"]
    assert "cache 5, reader 6" in message
    assert str(probe) in message, f"the {label} tier did not name its probe"
    assert label in message, f"the {label} tier did not name itself"


def test_a_verdict_read_off_the_guessed_checkout_says_it_may_be_wrong(tmp_path):
    home, extra_env, probe, _ = _tier_guess(tmp_path)

    doc = json.loads(_run_hook(home, tmp_path / "empty-bin", **extra_env).stdout)

    for reader in (doc["systemMessage"], doc["hookSpecificOutput"]["additionalContext"]):
        assert "GUESS" in reader
        assert "may not describe the reader" in reader


def test_a_probe_it_cannot_stat_is_not_reported_as_absent(tmp_path):
    """The trigger is an unreadable parent: ``stat`` needs no permission on the
    file itself, so a mode-000 probe is found and fails later, when it is run.
    """
    if os.geteuid() == 0:
        pytest.skip("root traverses a 0o000 directory, so nothing raises")

    holder = tmp_path / "holder"
    probe = _plant_py_probe(holder / "schema_probe.py")
    home = _fake_home(tmp_path, {})

    holder.chmod(0o000)
    try:
        proc = _run_hook(home, tmp_path / "empty-bin",
                         AGGREGATOR_SCHEMA_PROBE=str(probe))
    finally:
        holder.chmod(0o755)

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "MISSING" not in message, (
        "an unreadable probe was reported as absent, which is the wrong repair"
    )
    assert "could not be resolved" in message
    assert "PermissionError" in message


def test_a_probe_file_with_no_permissions_is_still_found_and_reported_on(tmp_path):
    """A ``0o000`` probe file is present and stat-able: not missing, but
    refused at exec time, which lands in the unreadable-verdict announcement
    with its reason.
    """
    if os.geteuid() == 0:
        pytest.skip("root reads a 0o000 file, so nothing is refused")

    probe = _plant_py_probe(tmp_path / "holder" / "schema_probe.py")
    probe.chmod(0o000)
    home = _fake_home(tmp_path, {})

    proc = _run_hook(home, tmp_path / "empty-bin",
                     AGGREGATOR_SCHEMA_PROBE=str(probe))

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "MISSING" not in message and "could not be resolved" not in message
    assert "Permission denied" in message


def test_an_unparseable_claude_json_is_reported_not_read_as_empty(tmp_path):
    """An unparseable ~/.claude.json is not an empty one: the fixes differ
    (write the entry versus repair the file), and the check falls to its guess
    tier.
    """
    home = tmp_path / "home"
    home.mkdir()
    (home / ".claude.json").write_text('{"mcpServers": {"aggregator": ', encoding="utf-8")

    message = json.loads(_run_hook(home, tmp_path / "empty-bin").stdout)["systemMessage"]

    assert str(home / ".claude.json") in message
    assert "JSONDecodeError" in message
    assert "names no command" not in message


def test_an_unreadable_claude_json_names_the_permission_error(tmp_path):
    if os.geteuid() == 0:
        pytest.skip("root reads a 0o000 file, so nothing is refused")

    home = tmp_path / "home"
    home.mkdir()
    cfg = home / ".claude.json"
    cfg.write_text("{}", encoding="utf-8")
    cfg.chmod(0o000)
    try:
        message = json.loads(
            _run_hook(home, tmp_path / "empty-bin").stdout
        )["systemMessage"]
    finally:
        cfg.chmod(0o644)

    assert str(cfg) in message
    assert "PermissionError" in message


def test_an_absent_claude_json_is_not_reported_as_a_broken_one(tmp_path):
    """The control: no file is the ordinary case on a fresh machine and gets
    no error message."""
    home = tmp_path / "home"
    home.mkdir()

    message = json.loads(_run_hook(home, tmp_path / "empty-bin").stdout)["systemMessage"]

    assert "could not be read" not in message
    assert "JSONDecodeError" not in message and "PermissionError" not in message


def test_a_probe_that_could_not_measure_is_not_called_an_outage(tmp_path):
    """``unknown`` carries severity ``down``. It does not mean recall is down.

    The probe's rule is "unknown means warn, never fine", and severity is only
    how loudly to speak, so the headline must not claim calls are refused.
    """
    proc = _run(_write_probe(
        tmp_path,
        {"state": "unknown", "severity": "down",
         "summary": "the writer binary could not be resolved", "findings": []},
        20,
    ))

    message = json.loads(proc.stdout)["systemMessage"]
    assert "the writer binary could not be resolved" in message
    assert "REFUSING" not in message.upper(), (
        "a probe that could not measure was announced as a live outage"
    )
    assert "UNVERIFIED" in message


def test_a_state_this_hook_does_not_know_still_speaks(tmp_path):
    proc = _run(_write_probe(
        tmp_path,
        {"state": "corrupt", "severity": "down", "summary": "cache is not a db",
         "findings": []},
        20,
    ))

    assert proc.stdout, "the hook went silent on a state it did not recognise"
    assert "cache is not a db" in json.loads(proc.stdout)["systemMessage"]


# Silence means "checked and healthy", so only tiers with standing stay silent
# on `fine`. A guessed checkout, or a run that could not read ~/.claude.json,
# gets a calm line instead.


def test_a_healthy_verdict_from_the_guessed_checkout_is_not_silence(tmp_path):
    """It measured a tree nobody named, so agreement there gets one calm line:
    not silence, and not the outage headline."""
    home = _fake_home(tmp_path, {})
    _plant_py_probe(
        home / "Repos" / "aggregator" / "aggregator" / "health" / "schema_probe.py",
        FINE_VERDICT,
    )

    proc = _run_hook(home, tmp_path / "empty-bin")

    assert proc.returncode == 0, proc.stderr
    assert proc.stdout, "a healthy-looking guess was reported as a verified pass"
    message = json.loads(proc.stdout)["systemMessage"]
    assert "not verified" in message
    assert "GUESS" in message
    assert "REFUSING" not in message.upper() and "IS DOWN" not in message


def test_a_healthy_verdict_after_an_unreadable_config_is_not_silence(tmp_path):
    """AGGREGATOR_READER_DIR still resolves when ~/.claude.json cannot be
    parsed, but then the hook does not know what Claude Code launches, so the
    config fault stays in the verdict."""
    home = tmp_path / "home"
    home.mkdir()
    (home / ".claude.json").write_text('{"mcpServers":', encoding="utf-8")
    tree = tmp_path / "aimed-at"
    _plant_py_probe(tree / "aggregator" / "health" / "schema_probe.py", FINE_VERDICT)

    proc = _run_hook(home, tmp_path / "empty-bin", AGGREGATOR_READER_DIR=str(tree))

    assert proc.stdout, "a healthy verdict hid a config the hook could not read"
    message = json.loads(proc.stdout)["systemMessage"]
    assert "not verified" in message
    assert "could not be read" in message and "JSONDecodeError" in message


def test_a_healthy_verdict_from_the_packaged_sibling_stays_silent(tmp_path):
    """The sibling is the reader under test, so its agreement prints nothing."""
    mcp = _make_exec(tmp_path / "bin" / "aggregator-mcp")
    _plant_sh_probe(tmp_path / "bin" / "aggregator-schema-probe", FINE_VERDICT)
    home = _fake_home(tmp_path, {"command": str(mcp), "args": []})

    proc = _run_hook(home, tmp_path / "empty-bin")

    assert proc.returncode == 0, proc.stderr
    assert proc.stdout == "", f"the hook spoke on a verified pass: {proc.stdout!r}"


def test_a_healthy_verdict_from_a_named_tree_stays_silent(tmp_path):
    """A tree the config named is a statement about the reader, so it counts."""
    tree = tmp_path / "checkout"
    _plant_py_probe(tree / "aggregator" / "health" / "schema_probe.py", FINE_VERDICT)
    home = _fake_home(tmp_path, {
        "command": "uv",
        "args": ["run", "--directory", str(tree), "aggregator-mcp"],
    })

    proc = _run_hook(home, tmp_path / "empty-bin")

    assert proc.stdout == "", f"the hook spoke on a verified pass: {proc.stdout!r}"


def test_the_override_can_point_at_the_packaged_probe(tmp_path):
    """The packaged console script is a bash wrapper, so the override execs it
    instead of feeding it to ``sys.executable``."""
    probe = _plant_sh_probe(tmp_path / "aggregator-schema-probe")
    home = _fake_home(tmp_path, {})

    proc = _run_hook(home, tmp_path / "empty-bin",
                     AGGREGATOR_SCHEMA_PROBE=str(probe))

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "cache 5, reader 6" in message
    assert "cannot read" not in message


def test_a_python_override_is_still_run_through_this_interpreter(tmp_path):
    """A .py probe has no shebang and no exec bit. Every stub here is one, and
    the systemd sibling runs the source probe the same way."""
    probe = _write_probe(tmp_path, _payload("dead", "down", "cache 5, reader 6"), 20)
    os.chmod(probe, 0o644)
    home = _fake_home(tmp_path, {})

    proc = _run_hook(home, tmp_path / "empty-bin",
                     AGGREGATOR_SCHEMA_PROBE=str(probe))

    assert "cache 5, reader 6" in json.loads(proc.stdout)["systemMessage"]


def test_a_non_python_override_that_cannot_execute_says_so(tmp_path):
    probe = tmp_path / "aggregator-schema-probe"
    probe.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    probe.chmod(0o644)
    home = _fake_home(tmp_path, {})

    proc = _run_hook(home, tmp_path / "empty-bin",
                     AGGREGATOR_SCHEMA_PROBE=str(probe))

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "not executable" in message


# The hook runs in the session's working directory, so a relative or empty tree
# would stat and then execute ./aggregator/health/schema_probe.py from whatever
# project is open. Such trees are refused.


@pytest.mark.parametrize(
    "value,reason", [("some/tree", "relative"), ("", "empty")],
    ids=["relative", "empty"],
)
def test_a_directory_that_is_not_absolute_is_refused_and_named(
    tmp_path, value, reason
):
    home = _fake_home(tmp_path, {
        "command": "uv",
        "args": ["run", "--directory", value, "aggregator-mcp"],
    })

    proc = _run_hook(home, tmp_path / "empty-bin")

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "not an absolute path" in message, f"the {reason} value was accepted"
    assert "GUESS" in message, "it did not fall through to the next tier"
    assert str(Path.cwd() / "aggregator") not in message


def test_a_reader_dir_that_is_not_absolute_is_refused(tmp_path):
    home = _fake_home(tmp_path, {})

    proc = _run_hook(home, tmp_path / "empty-bin",
                     AGGREGATOR_READER_DIR="relative/tree")

    message = json.loads(proc.stdout)["systemMessage"]
    assert "not an absolute path" in message
    assert "GUESS" in message


def test_a_tilde_prefixed_tree_is_expanded_and_accepted(tmp_path):
    """``~`` is absolute once expanded, and configs are written with it."""
    home = _fake_home(tmp_path, {})
    _plant_py_probe(
        home / "trees" / "reader" / "aggregator" / "health" / "schema_probe.py"
    )

    proc = _run_hook(home, tmp_path / "empty-bin",
                     AGGREGATOR_READER_DIR="~/trees/reader")

    message = json.loads(proc.stdout)["systemMessage"]
    assert "cache 5, reader 6" in message
    assert str(home / "trees" / "reader") in message
    assert "GUESS" not in message


def test_a_candidate_that_is_not_a_regular_file_is_named(tmp_path):
    mcp = _make_exec(tmp_path / "bin" / "aggregator-mcp")
    (tmp_path / "bin" / "aggregator-schema-probe").mkdir()
    home = _fake_home(tmp_path, {"command": str(mcp), "args": []})

    proc = _run_hook(home, tmp_path / "empty-bin")

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "MISSING" in message
    assert str(tmp_path / "bin" / "aggregator-schema-probe") in message
    assert "not a regular file" in message


# The hook's ``except BaseException: sys.exit(0)`` keeps a broken check from
# breaking session startup, but empty output reads as healthy, so internal
# faults must still produce an announcement.


@pytest.mark.parametrize(
    "summary", [None, 7, ["a"], {"b": 1}],
    ids=["null", "int", "list", "object"],
)
def test_a_verdict_whose_summary_is_not_text_is_announced_not_swallowed(
    tmp_path, summary
):
    """``verdict["summary"]`` proves only that the key exists; a null or a
    number must not reach the string handling, raise, and fall to the
    fail-open handler."""
    proc = _run(_write_probe(
        tmp_path, {"state": "dead", "severity": "down", "summary": summary}, 20
    ))

    assert proc.returncode == 0, proc.stderr
    assert proc.stdout, "the hook went silent on a verdict it could not use"
    message = json.loads(proc.stdout)["systemMessage"]
    assert "UNVERIFIED" in message and "cannot read" in message


def test_a_state_that_is_not_text_is_announced_not_swallowed(tmp_path):
    """``state`` is compared, not concatenated, so a wrong type fails later
    and less visibly."""
    proc = _run(_write_probe(
        tmp_path, {"state": 5, "severity": "down", "summary": "cache 5"}, 20
    ))

    assert proc.stdout, "the hook went silent on a verdict it could not use"
    assert "cannot read" in json.loads(proc.stdout)["systemMessage"]


def test_a_crash_inside_the_announcement_still_produces_one_announcement(
    tmp_path, monkeypatch, capsys
):
    """The fail-open floor must speak: name the exception class and the chosen
    probe, and emit exactly one payload. A second appended object makes stdout
    unparseable, and the harness drops it silently.
    """
    probe = _write_probe(tmp_path, _payload("dead", "down"), 20)
    monkeypatch.setenv("AGGREGATOR_SCHEMA_PROBE", str(probe))
    hook = _load_hook()

    def _boom(*a, **k):
        raise RuntimeError("injected")

    monkeypatch.setattr(hook, "_provenance", _boom)
    assert hook.main() == 0

    out = capsys.readouterr().out
    doc = json.loads(out)
    assert "UNVERIFIED" in doc["systemMessage"]
    assert "RuntimeError" in doc["systemMessage"]
    assert str(probe) in doc["systemMessage"]
    assert doc["hookSpecificOutput"]["hookEventName"] == "SessionStart"


class _FlushFailsOnce:
    """A stdout that takes the bytes and then fails to flush them, once.

    The shape of a full pipe or a disk giving out mid-write: the payload has
    already reached the stream, and only the flush says so.
    """

    def __init__(self) -> None:
        self.chunks: list[str] = []
        self.flushes = 0

    def write(self, text: str) -> int:
        self.chunks.append(text)
        return len(text)

    def flush(self) -> None:
        self.flushes += 1
        if self.flushes == 1:
            raise OSError("stdout flush failed")


def test_a_failing_flush_does_not_append_a_second_announcement(
    tmp_path, monkeypatch
):
    """``_ANNOUNCED`` means "bytes may already be on stdout", so it is set
    before the write. Otherwise a landed write with a failing flush lets
    ``_last_resort`` append a second object, and the harness drops the
    unparseable pair.
    """
    probe = _write_probe(tmp_path, _payload("dead", "down", "cache 5, reader 6"), 20)
    monkeypatch.setenv("AGGREGATOR_SCHEMA_PROBE", str(probe))
    hook = _load_hook()
    fake = _FlushFailsOnce()
    monkeypatch.setattr(sys, "stdout", fake)

    assert hook.main() == 0

    out = "".join(fake.chunks)
    assert out.count('"systemMessage"') == 1, (
        f"the failed flush produced a second announcement: {out!r}"
    )
    assert "cache 5, reader 6" in json.loads(out)["systemMessage"]


def test_a_closed_stdin_does_not_turn_the_whole_check_into_silence(
    tmp_path, monkeypatch, capsys
):
    """Python sets ``sys.stdin`` to ``None`` when fd 0 is closed at startup,
    and ``None.read()`` raises ``AttributeError``. The stdin drain sits inside
    main's announcing try, or that reaches the bare floor: exit 0, empty stdout.
    """
    probe = _write_probe(tmp_path, _payload("dead", "down", "cache 5, reader 6"), 20)
    monkeypatch.setenv("AGGREGATOR_SCHEMA_PROBE", str(probe))
    hook = _load_hook()
    monkeypatch.setattr(sys, "stdin", None)

    assert hook.main() == 0

    out = capsys.readouterr().out
    assert out, "a closed stdin silenced a hook that had a live outage to report"
    doc = json.loads(out)
    assert "cache 5, reader 6" in doc["systemMessage"]
    assert doc["hookSpecificOutput"]["hookEventName"] == "SessionStart"


@pytest.mark.parametrize(
    "value,expect",
    [
        ("relative/probe.py", "not an absolute path"),
        ("~nouser/probe.py", "could not be expanded"),
    ],
    ids=["relative", "no-such-user"],
)
def test_an_override_that_is_not_an_absolute_path_is_refused(
    tmp_path, value, expect
):
    """The override gets the tree tiers' rule: a relative path would be stat'd
    and executed from the session's cwd. ``~nouser/x`` makes ``expanduser``
    raise.
    """
    home = _fake_home(tmp_path, {})

    proc = _run_hook(home, tmp_path / "empty-bin", AGGREGATOR_SCHEMA_PROBE=value)

    assert proc.returncode == 0, proc.stderr
    assert proc.stdout, "the hook went silent on an unusable override"
    message = json.loads(proc.stdout)["systemMessage"]
    assert expect in message
    assert "GUESS" in message, "it did not fall through to the next tier"


def test_an_override_pointing_at_a_directory_is_not_called_missing(tmp_path):
    probe = tmp_path / "aggregator-schema-probe"
    probe.mkdir()
    home = _fake_home(tmp_path, {})

    proc = _run_hook(home, tmp_path / "empty-bin", AGGREGATOR_SCHEMA_PROBE=str(probe))

    message = json.loads(proc.stdout)["systemMessage"]
    assert "not a regular file" in message
    assert "MISSING" not in message


def test_a_non_object_mcp_entry_is_reported_as_a_config_fault(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    (home / ".claude.json").write_text(
        json.dumps({"mcpServers": {"aggregator": "aggregator-mcp"}}), encoding="utf-8"
    )

    proc = _run_hook(home, tmp_path / "empty-bin")

    message = json.loads(proc.stdout)["systemMessage"]
    assert "not an object" in message and "str" in message
    assert "names no command" not in message


def test_a_healthy_verdict_under_a_non_object_mcp_entry_is_not_silence(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    (home / ".claude.json").write_text(
        json.dumps({"mcpServers": {"aggregator": 7}}), encoding="utf-8"
    )
    tree = tmp_path / "aimed-at"
    _plant_py_probe(tree / "aggregator" / "health" / "schema_probe.py", FINE_VERDICT)

    proc = _run_hook(home, tmp_path / "empty-bin", AGGREGATOR_READER_DIR=str(tree))

    assert proc.stdout, "a healthy verdict hid a config entry of the wrong type"
    assert "not verified" in json.loads(proc.stdout)["systemMessage"]


# A relative `command` (`./bin/aggregator-mcp`, or a bare name found through a
# relative PATH entry) would make the packaged tier stat and execute
# `<cwd>/bin/aggregator-schema-probe` from the session's cwd. It is refused.


def test_a_relative_command_does_not_run_a_sibling_out_of_the_session_cwd(
    tmp_path, monkeypatch
):
    bindir = tmp_path / "bin"
    _make_exec(bindir / "aggregator-mcp")
    planted = _make_exec(bindir / "aggregator-schema-probe")
    home = _fake_home(tmp_path, {"command": "./bin/aggregator-mcp", "args": []})
    _isolate(monkeypatch, home, tmp_path / "empty-bin")
    monkeypatch.chdir(tmp_path)

    probe = _load_hook()._probe_invocation()

    expected = home / "Repos" / "aggregator" / "aggregator" / "health" / "schema_probe.py"
    assert probe.path == expected, (
        f"the hook selected {probe.path} out of the session's working directory"
    )
    assert probe.argv == [sys.executable, str(expected), "--json"]
    assert str(planted) not in " ".join(probe.argv)
    assert "not an absolute path" in probe.looked, (
        "the relative command was dropped without saying so"
    )
    assert "./bin/aggregator-mcp" in probe.looked


def test_a_bare_command_found_on_a_relative_path_entry_is_refused(
    tmp_path, monkeypatch
):
    """``shutil.which`` joins a relative PATH entry to the name and returns a
    relative path. The config looks fine, so the entry is named.
    """
    bindir = tmp_path / "bin"
    _make_exec(bindir / "aggregator-mcp")
    planted = _make_exec(bindir / "aggregator-schema-probe")
    home = _fake_home(tmp_path, {"command": "aggregator-mcp"})
    _isolate(monkeypatch, home, tmp_path / "empty-bin")
    monkeypatch.setenv("PATH", "bin")
    monkeypatch.chdir(tmp_path)

    probe = _load_hook()._probe_invocation()

    expected = home / "Repos" / "aggregator" / "aggregator" / "health" / "schema_probe.py"
    assert probe.path == expected, (
        f"the hook selected {probe.path} out of the session's working directory"
    )
    assert str(planted) not in " ".join(probe.argv)
    assert "not an absolute path" in probe.looked
    assert "aggregator-mcp" in probe.looked


def test_a_narrowed_sibling_search_is_named_even_when_it_then_succeeds(tmp_path):
    """The profile ``bin/`` is searched before the store directory. When the
    first candidate cannot be stat'd (a symlink loop here, EACCES on a real
    host) and the second answers, the announcements still name the first. It
    is a caveat on announcements, not a reason to make one.
    """
    store = tmp_path / "store" / "bin"
    profile = tmp_path / "profile" / "bin"
    target = _make_exec(store / "aggregator-mcp")
    profile.mkdir(parents=True)
    link = profile / "aggregator-mcp"
    link.symlink_to(target)

    # A symlink loop, so os.stat raises an OSError that is NOT
    # FileNotFoundError — "I could not look", the case the search must not
    # swallow. A dangling link would be the ordinary not-found instead.
    blocked = profile / "aggregator-schema-probe"
    decoy = profile / "aggregator-schema-probe.loop"
    blocked.symlink_to(decoy)
    decoy.symlink_to(blocked)
    _plant_sh_probe(store / "aggregator-schema-probe")

    home = _fake_home(tmp_path, {"command": str(link), "args": []})

    proc = _run_hook(home, tmp_path / "empty-bin")

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "cache 5, reader 6" in message, "the store sibling was not used"
    assert str(blocked) in message, (
        "the candidate it could not look at went unmentioned once another "
        "directory answered"
    )
    assert "could not be resolved" in message


def test_a_narrowed_search_that_measured_the_real_sibling_still_stays_silent(
    tmp_path,
):
    """The note says the search was incomplete, not the measurement: a
    ``fine`` from a real sibling of the reader binary stays silent.
    """
    store = tmp_path / "store" / "bin"
    profile = tmp_path / "profile" / "bin"
    target = _make_exec(store / "aggregator-mcp")
    profile.mkdir(parents=True)
    link = profile / "aggregator-mcp"
    link.symlink_to(target)
    blocked = profile / "aggregator-schema-probe"
    decoy = profile / "aggregator-schema-probe.loop"
    blocked.symlink_to(decoy)
    decoy.symlink_to(blocked)
    _plant_sh_probe(store / "aggregator-schema-probe", FINE_VERDICT)

    home = _fake_home(tmp_path, {"command": str(link), "args": []})

    proc = _run_hook(home, tmp_path / "empty-bin")

    assert proc.returncode == 0, proc.stderr
    assert proc.stdout == "", (
        f"an incomplete search turned a verified pass into noise: {proc.stdout!r}"
    )


def test_a_command_naming_an_unknown_user_falls_through_instead_of_crashing(
    tmp_path,
):
    """``Path.expanduser()`` raises ``RuntimeError`` on ``~nouser/...``. A bad
    ``command`` skips only the tier that depends on it, and the search goes on
    to the guess tier instead of the fail-open floor.
    """
    home = _fake_home(tmp_path, {"command": "~nouser/aggregator-mcp", "args": []})

    proc = _run_hook(home, tmp_path / "empty-bin")

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "no probe had been selected yet" not in message, (
        "a typo'd command aborted probe selection instead of skipping a tier"
    )
    assert "could not be expanded" in message
    assert "~nouser/aggregator-mcp" in message
    assert "GUESS" in message, "it did not fall through to the next tier"
    assert str(
        home / "Repos" / "aggregator" / "aggregator" / "health" / "schema_probe.py"
    ) in message


# `os.stat` raises ValueError, not OSError, on a path with a NUL byte or a lone
# surrogate, and both are legal in JSON strings. Such a path disqualifies the
# tier that reads it and nothing more.

NUL = "\x00"


def test_a_command_the_filesystem_cannot_express_skips_one_tier(tmp_path):
    """Only the packaged tier reads ``command``, so only it is skipped. The
    candidate is still named: the announcement is the only place the NUL
    surfaces.
    """
    home = _fake_home(
        tmp_path, {"command": "/no/such" + NUL + "dir/aggregator-mcp", "args": []}
    )

    proc = _run_hook(home, tmp_path / "empty-bin")

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "no probe had been selected yet" not in message, (
        "a NUL byte in `command` aborted probe selection instead of skipping "
        "the one tier that reads it"
    )
    assert "/no/such" + NUL + "dir/aggregator-schema-probe" in message, (
        "the candidate it could not stat went unnamed"
    )
    assert "ValueError" in message, "the reason it could not look was dropped"
    assert "GUESS" in message, "it did not fall through to the next tier"


def test_a_tree_the_filesystem_cannot_express_is_announced_not_crashed(tmp_path):
    """A ``--directory`` with a NUL gets the UNVERIFIED line naming the path
    and reason, not the fail-open floor's generic message.
    """
    home = _fake_home(tmp_path, {
        "command": "uv",
        "args": ["run", "--directory", "/no/such" + NUL + "tree", "aggregator-mcp"],
    })

    proc = _run_hook(home, tmp_path / "empty-bin")

    assert proc.returncode == 0, proc.stderr
    message = json.loads(proc.stdout)["systemMessage"]
    assert "this check itself failed" not in message, (
        "the chosen probe's stat raised past its own announcement"
    )
    assert "could not be examined" in message
    assert "ValueError" in message
    assert "--directory" in message, "the tier that supplied the bad path went unnamed"


def test_a_refused_reader_dir_still_lets_the_directory_argument_through(tmp_path):
    tree = tmp_path / "checkout"
    _plant_py_probe(tree / "aggregator" / "health" / "schema_probe.py")
    home = _fake_home(tmp_path, {
        "command": "uv",
        "args": ["run", "--directory", str(tree), "aggregator-mcp"],
    })

    proc = _run_hook(home, tmp_path / "empty-bin",
                     AGGREGATOR_READER_DIR="relative/tree")

    message = json.loads(proc.stdout)["systemMessage"]
    assert "cache 5, reader 6" in message, "the --directory tree was not used"
    assert "not an absolute path" in message, "the refused override went unmentioned"
    assert "GUESS" not in message


# `note` also carries faults that cost the search nothing, such as a refused
# AGGREGATOR_SCHEMA_PROBE. The FINE-with-a-note line always says the note, but
# claims "did not measure the reader Claude Code runs" only when that is true.


def test_a_refused_override_does_not_fake_an_unmeasured_reader(tmp_path):
    """The override never named a probe, and the packaged sibling is the
    reader, so the pass is verified."""
    mcp = _make_exec(tmp_path / "bin" / "aggregator-mcp")
    _plant_sh_probe(tmp_path / "bin" / "aggregator-schema-probe", FINE_VERDICT)
    home = _fake_home(tmp_path, {"command": str(mcp), "args": []})

    proc = _run_hook(home, tmp_path / "empty-bin",
                     AGGREGATOR_SCHEMA_PROBE="relative/probe.py")

    assert proc.returncode == 0, proc.stderr
    assert proc.stdout, "the refused override went unmentioned entirely"
    doc = json.loads(proc.stdout)
    for reader in (doc["systemMessage"],
                   doc["hookSpecificOutput"]["additionalContext"]):
        assert "did not measure the reader" not in reader, (
            "a verified pass from the packaged sibling was announced as an "
            "unmeasured one because an unrelated knob was refused"
        )
        assert "not an absolute path" in reader, "the refusal went unreported"
        assert "relative/probe.py" in reader
        assert "packaged sibling" in reader


def test_a_refused_directory_argument_still_says_the_reader_went_unmeasured(
    tmp_path,
):
    """In the ``--directory`` shape ``command`` is ``uv``, whose profile
    sibling is the packaged probe. With ``--directory`` refused, that tier does
    not measure the reader Claude Code launches, and the line says so.
    """
    bindir = tmp_path / "bin"
    _make_exec(bindir / "uv")
    _plant_sh_probe(bindir / "aggregator-schema-probe", FINE_VERDICT)
    home = _fake_home(tmp_path, {
        "command": "uv",
        "args": ["run", "--directory", "some/tree", "aggregator-mcp"],
    })

    proc = _run_hook(home, bindir)

    assert proc.returncode == 0, proc.stderr
    assert proc.stdout, "a config-named tree was refused in silence"
    message = json.loads(proc.stdout)["systemMessage"]
    assert "did not measure the reader" in message
    assert "not an absolute path" in message
