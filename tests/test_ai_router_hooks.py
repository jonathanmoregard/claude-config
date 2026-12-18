"""Contract for the ai-router hooks (build contract §Hooks, 2026-09-14).

Every case runs the hook as a real subprocess over its real stdin contract,
with `AI_ROUTER_STATE` pointed at a temp dir, so a change to the JSON a hook
emits or the file it writes turns these red. The real `bin/ai-router` is
never invoked here.

Run: nix shell nixpkgs#python3Packages.pytest -c pytest -q tests/test_ai_router_hooks.py
(pytest is not installed in the base python3; the nix form is the sanctioned one.)
"""
from __future__ import annotations

import datetime as dt
import glob
import json
import os
import shutil
import stat
import subprocess
import sys
import time
import zoneinfo

import pytest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# The shipped config lives one level down in runtime/ since the runtime cutover;
# tolerate both layouts, same anchor as the other top-level suites.
RUNTIME = os.path.join(REPO_ROOT, "runtime") if os.path.isdir(os.path.join(REPO_ROOT, "runtime")) else REPO_ROOT
HOOKS = os.path.join(RUNTIME, "hooks")
TEE = os.path.join(HOOKS, "statusline-quota-tee.sh")
STOP_FAILURE = os.path.join(HOOKS, "ai-router-stop-failure.py")
SETTINGS = os.path.join(RUNTIME, "settings.json")
BASH = shutil.which("bash")

STATUSLINE_STDIN = {
    "version": "2.1.270",
    "model": {"id": "claude-fable-5-1", "display_name": "Fable 5.1"},
    "context_window": {"used_percentage": 27.4},
    "rate_limits": {
        "five_hour": {"used_percentage": 12, "resets_at": 1789400000},
        "seven_day": {"used_percentage": 38, "resets_at": 1789805383},
    },
}


def base_env(tmp_path, **extra):
    """Process env for a hook: fresh AI_ROUTER_STATE, gate/stub knobs cleared."""
    env = dict(os.environ)
    for key in list(env):
        if key.startswith("AI_ROUTER_"):
            del env[key]
    env["AI_ROUTER_STATE"] = str(tmp_path / "state")
    env.update({k: str(v) for k, v in extra.items()})
    return env


def read_json(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def no_temp_leftovers(directory):
    return glob.glob(os.path.join(directory, "*.tmp*")) == []


# --- 1. statusline tee -----------------------------------------------------

@pytest.fixture
def statusline_stub(tmp_path):
    """A fake statusline: echoes stdin, writes a stderr line, exits 3."""
    path = tmp_path / "statusline-stub.sh"
    path.write_text("cat\nprintf 'ERR-LINE\\n' >&2\nexit 3\n", encoding="utf-8")
    return f"{BASH} {path}"


def run_tee(stdin: bytes, env):
    return subprocess.run(
        [BASH, TEE], input=stdin, capture_output=True, timeout=20, env=env
    )


def test_native_statusline_is_passive_and_compact(tmp_path):
    env = base_env(tmp_path)
    proc = run_tee(json.dumps(STATUSLINE_STDIN).encode(), env)
    assert proc.returncode == 0
    assert proc.stdout == b"Fable 5.1 \xc2\xb7 27% ctx \xc2\xb7 12% 5h \xc2\xb7 38% week\n"
    assert proc.stderr == b""
    snap = read_json(tmp_path / "state" / "quota" / "claude.json")
    assert snap["rate_limits"] == STATUSLINE_STDIN["rate_limits"]


def _with_usage(usage):
    doc = json.loads(json.dumps(STATUSLINE_STDIN))
    doc["context_window"]["current_usage"] = usage
    return json.dumps(doc).encode()


def test_native_statusline_shows_cache_hit_ratio(tmp_path):
    usage = {"input_tokens": 2, "cache_creation_input_tokens": 4169,
             "cache_read_input_tokens": 102530, "output_tokens": 313}
    proc = run_tee(_with_usage(usage), base_env(tmp_path))
    assert proc.returncode == 0
    assert proc.stdout.decode().strip().endswith("38% week \u00b7 cache 96%")


@pytest.mark.parametrize("usage", [
    None, {}, {"input_tokens": 0, "cache_creation_input_tokens": 0,
              "cache_read_input_tokens": 0},
    {"input_tokens": "x", "cache_read_input_tokens": []},
])
def test_native_statusline_omits_cache_segment_without_usable_usage(tmp_path, usage):
    proc = run_tee(_with_usage(usage), base_env(tmp_path))
    assert proc.returncode == 0
    assert proc.stdout == b"Fable 5.1 \xc2\xb7 27% ctx \xc2\xb7 12% 5h \xc2\xb7 38% week\n"


def test_native_statusline_survives_garbage_stdin(tmp_path):
    proc = run_tee(b"not json", base_env(tmp_path))
    assert proc.returncode == 0
    assert proc.stdout == b""
    assert proc.stderr == b""


def test_tee_passthrough_is_byte_identical_including_stderr_and_exit(
    tmp_path, statusline_stub
):
    env = base_env(tmp_path, AI_ROUTER_STATUSLINE_CMD=statusline_stub)
    raw = json.dumps(STATUSLINE_STDIN).encode()  # no trailing newline on purpose
    proc = run_tee(raw, env)
    assert proc.stdout == raw
    assert proc.stderr == b"ERR-LINE\n"
    assert proc.returncode == 3


def test_tee_writes_claude_snapshot_when_rate_limits_present(
    tmp_path, statusline_stub
):
    env = base_env(tmp_path, AI_ROUTER_STATUSLINE_CMD=statusline_stub)
    before = int(time.time())
    run_tee(json.dumps(STATUSLINE_STDIN).encode(), env)
    quota_dir = tmp_path / "state" / "quota"
    snap = read_json(quota_dir / "claude.json")
    assert snap["provider"] == "claude"
    assert snap["source"] == "statusline"
    assert snap["cli_version"] == "2.1.270"
    assert before <= snap["observed_at"] <= int(time.time())
    assert snap["rate_limits"] == STATUSLINE_STDIN["rate_limits"]
    assert set(snap) == {"provider", "source", "observed_at", "cli_version", "rate_limits"}
    assert no_temp_leftovers(str(quota_dir)), "atomic write must leave no .tmp behind"
    assert stat.S_IMODE(os.stat(quota_dir).st_mode) == 0o700
    assert stat.S_IMODE(os.stat(tmp_path / "state").st_mode) == 0o700


@pytest.mark.parametrize(
    "payload",
    [
        {"version": "2.1.270", "model": {"id": "x"}},
        {"version": "2.1.270", "rate_limits": None},
    ],
    ids=["key-absent", "key-null"],
)
def test_tee_leaves_existing_snapshot_untouched_without_rate_limits(
    tmp_path, statusline_stub, payload
):
    env = base_env(tmp_path, AI_ROUTER_STATUSLINE_CMD=statusline_stub)
    quota_dir = tmp_path / "state" / "quota"
    quota_dir.mkdir(parents=True)
    existing = quota_dir / "claude.json"
    existing.write_text('{"sentinel": true}', encoding="utf-8")
    raw = json.dumps(payload).encode()
    proc = run_tee(raw, env)
    assert proc.stdout == raw and proc.returncode == 3
    assert existing.read_text(encoding="utf-8") == '{"sentinel": true}'
    assert no_temp_leftovers(str(quota_dir))


def test_tee_does_not_create_file_without_rate_limits(tmp_path, statusline_stub):
    env = base_env(tmp_path, AI_ROUTER_STATUSLINE_CMD=statusline_stub)
    run_tee(b'{"version": "2.1.270"}', env)
    assert not (tmp_path / "state" / "quota" / "claude.json").exists()


def test_tee_survives_garbage_stdin(tmp_path, statusline_stub):
    env = base_env(tmp_path, AI_ROUTER_STATUSLINE_CMD=statusline_stub)
    raw = b"\x00not json {\xff\n"
    proc = run_tee(raw, env)
    assert proc.stdout == raw and proc.stderr == b"ERR-LINE\n" and proc.returncode == 3
    assert not (tmp_path / "state" / "quota" / "claude.json").exists()


def test_tee_python_fallback_when_jq_is_absent(tmp_path, statusline_stub):
    """Without jq on PATH the python3 -S -E branch writes the same document."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for tool in ("bash", "cat", "mktemp", "mkdir", "mv", "rm", "python3"):
        real = shutil.which(tool)
        assert real, tool
        os.symlink(os.path.realpath(real), bin_dir / tool)
    env = base_env(tmp_path, AI_ROUTER_STATUSLINE_CMD=statusline_stub, PATH=str(bin_dir))
    raw = json.dumps(STATUSLINE_STDIN).encode()
    proc = run_tee(raw, env)
    assert proc.stdout == raw and proc.returncode == 3
    snap = read_json(tmp_path / "state" / "quota" / "claude.json")
    assert snap["rate_limits"] == STATUSLINE_STDIN["rate_limits"]
    assert snap["cli_version"] == "2.1.270"
    assert no_temp_leftovers(str(tmp_path / "state" / "quota"))


def test_tee_added_latency_is_under_budget(tmp_path, statusline_stub):
    """Contract budget: < 50 ms added on top of the real statusline (min of 5).

    Measured 2026-09-14: ~24 ms overhead with jq (bash + mktemp + cat + jq +
    mkdir + mv). Min-of-5 keeps a single scheduler hiccup from failing it.
    """
    env = base_env(tmp_path, AI_ROUTER_STATUSLINE_CMD=statusline_stub)
    raw = json.dumps(STATUSLINE_STDIN).encode()

    def wall(argv):
        best = float("inf")
        for _ in range(5):
            t0 = time.perf_counter()
            subprocess.run(argv, input=raw, capture_output=True, env=env)
            best = min(best, time.perf_counter() - t0)
        return best

    plain = wall(statusline_stub.split())
    teed = wall([BASH, TEE])
    assert teed - plain < 0.05, f"tee overhead {teed - plain:.3f}s"


# --- 2. StopFailure hook ---------------------------------------------------

def run_stop_failure(payload, env):
    text = payload if isinstance(payload, str) else json.dumps(payload)
    return subprocess.run(
        [sys.executable, "-S", "-E", STOP_FAILURE],
        input=text, capture_output=True, text=True, timeout=20, env=env,
    )


def stop_payload(details, error="rate_limit"):
    # Shape from CC 2.1.270's StopFailure schema: `error` is the enum the
    # settings matcher tests, `error_details` the human text.
    return {
        "session_id": "s", "cwd": "/work", "hook_event_name": "StopFailure",
        "error": error, "error_details": details,
    }


def rejected_path(tmp_path):
    return tmp_path / "state" / "quota" / "claude.rejected.json"


def test_stop_failure_parses_epoch(tmp_path):
    env = base_env(tmp_path)
    until = int(time.time()) + 7200
    proc = run_stop_failure(stop_payload(f"You've hit your limit; resets at {until}"), env)
    assert (proc.returncode, proc.stdout) == (0, "")
    rec = read_json(rejected_path(tmp_path))
    assert rec["until"] == until
    assert rec["provider"] == "claude" and rec["source"] == "stop-failure"
    assert set(rec) == {"provider", "until", "reason", "observed_at", "source"}
    assert no_temp_leftovers(str(tmp_path / "state" / "quota"))


def test_stop_failure_parses_iso_time(tmp_path):
    env = base_env(tmp_path)
    when = dt.datetime.now(dt.timezone.utc).replace(microsecond=0) + dt.timedelta(hours=2)
    iso = when.isoformat().replace("+00:00", "Z")
    run_stop_failure(stop_payload(f"rate_limit_error: limit resets at {iso}"), env)
    assert read_json(rejected_path(tmp_path))["until"] == int(when.timestamp())


def test_stop_failure_parses_resets_at_clock_phrase(tmp_path):
    env = base_env(tmp_path)
    tz = zoneinfo.ZoneInfo("Europe/Stockholm")
    now = dt.datetime.now(tz)
    hour = (now + dt.timedelta(hours=2)).hour
    expected = now.replace(hour=hour, minute=0, second=0, microsecond=0)
    if expected <= now:
        expected += dt.timedelta(days=1)
    h12 = hour % 12 or 12
    ampm = "am" if hour < 12 else "pm"
    msg = f"You've hit your limit · resets at {h12}{ampm} (Europe/Stockholm)"
    run_stop_failure(stop_payload(msg), env)
    assert read_json(rejected_path(tmp_path))["until"] == int(expected.timestamp())


@pytest.mark.parametrize(
    "phrase,seconds",
    [("resets in 2h 15m", 2 * 3600 + 15 * 60), ("limit resets in 45 minutes", 45 * 60),
     ("resets in 1 hour and 5 min", 3600 + 300)],
)
def test_stop_failure_parses_relative_duration(tmp_path, phrase, seconds):
    env = base_env(tmp_path)
    run_stop_failure(stop_payload(f"You've hit your limit · {phrase}"), env)
    rec = read_json(rejected_path(tmp_path))
    assert rec["until"] == rec["observed_at"] + seconds


def test_stop_failure_parses_24h_clock(tmp_path):
    env = base_env(tmp_path)
    now = dt.datetime.now().astimezone()
    target = (now + dt.timedelta(hours=3)).replace(minute=30, second=0, microsecond=0)
    if target <= now:
        target += dt.timedelta(days=1)
    run_stop_failure(stop_payload(f"until your limit resets at {target.hour:02d}:30"), env)
    assert read_json(rejected_path(tmp_path))["until"] == int(target.timestamp())


def test_stop_failure_defaults_to_one_hour_without_a_time(tmp_path):
    env = base_env(tmp_path)
    before = int(time.time())
    run_stop_failure(stop_payload("You've hit your limit."), env)
    rec = read_json(rejected_path(tmp_path))
    assert before <= rec["observed_at"] <= int(time.time())
    assert rec["until"] == rec["observed_at"] + 3600


def test_stop_failure_reason_is_first_300_chars(tmp_path):
    env = base_env(tmp_path)
    msg = "x" * 500
    run_stop_failure(stop_payload(msg), env)
    assert read_json(rejected_path(tmp_path))["reason"] == "x" * 300


def test_stop_failure_accepts_alternate_field_names(tmp_path):
    env = base_env(tmp_path)
    until = int(time.time()) + 600
    run_stop_failure(
        {"hook_event_name": "StopFailure", "error_type": "rate_limit",
         "message": f"resets at {until}"},
        env,
    )
    assert read_json(rejected_path(tmp_path))["until"] == until


def test_stop_failure_ignores_non_rate_limit_errors(tmp_path):
    env = base_env(tmp_path)
    proc = run_stop_failure(stop_payload("overloaded_error 529", error="overloaded"), env)
    assert (proc.returncode, proc.stdout) == (0, "")
    assert not rejected_path(tmp_path).exists()


def test_stop_failure_is_silent_and_exit_zero_on_garbage(tmp_path):
    env = base_env(tmp_path)
    proc = run_stop_failure("not json {", env)
    assert (proc.returncode, proc.stdout) == (0, "")
    assert not rejected_path(tmp_path).exists()


def test_stop_failure_fails_open_when_state_dir_is_unwritable(tmp_path):
    blocked = tmp_path / "blocked"
    blocked.write_text("a file, not a dir", encoding="utf-8")
    env = base_env(tmp_path, AI_ROUTER_STATE=str(blocked))
    proc = run_stop_failure(stop_payload("You've hit your limit."), env)
    assert (proc.returncode, proc.stdout) == (0, "")
    assert proc.stderr.strip() != ""


def test_stop_failure_runs_under_200ms(tmp_path):
    env = base_env(tmp_path)
    best = float("inf")
    for _ in range(3):
        t0 = time.perf_counter()
        run_stop_failure(stop_payload("You've hit your limit · resets at 3pm (Europe/Stockholm)"), env)
        best = min(best, time.perf_counter() - t0)
    assert best < 0.2, f"stop-failure hook took {best:.3f}s"


# --- 4. settings.json wiring ----------------------------------------------

def _settings():
    return read_json(SETTINGS)


def test_settings_statusline_routes_through_tee():
    assert _settings()["statusLine"] == {
        "type": "command",
        "command": "bash $HOME/.claude/hooks/statusline-quota-tee.sh",
    }


def test_settings_has_stop_failure_rate_limit_hook():
    entries = _settings()["hooks"]["StopFailure"]
    matching = [e for e in entries if e.get("matcher") == "rate_limit"]
    assert len(matching) == 1
    assert matching[0]["hooks"] == [{
        "type": "command",
        "command": "python3 -S -E $HOME/.claude/hooks/ai-router-stop-failure.py",
        "timeout": 5,
    }]


def test_settings_does_not_rewrite_native_agent_models():
    entries = _settings()["hooks"]["PreToolUse"]
    commands = [
        hook.get("command", "")
        for entry in entries
        for hook in entry.get("hooks", [])
    ]
    assert not any(command.endswith("hooks/ai-router-agent-gate.py") for command in commands)
