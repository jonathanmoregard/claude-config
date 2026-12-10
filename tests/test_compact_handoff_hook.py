"""`hooks/compact-handoff.mts`: Claude Code's own compaction writes the handoff.

PreCompact: stdout of an exit-0 hook becomes the summary instructions (capped at
10,000 characters), so the hook prints the handoff template there. PostCompact:
the payload carries `compact_summary`; the hook files it where idle-handoff.sh
(through `reflect.sh --mission-path`) finds this session's handoff:
~/.local/state/claude-self-compact/<sid>/handoff/mission.md plus the `<sid>/cwd`
sidecar naming the project.

Invariants:
  * PreCompact prints the five handoff sections, under the cap, whatever the trigger;
  * PostCompact writes the summary, stamped with the sid and an ISO time, private;
  * the re-inject hook never points a compacted session at an older handoff;
  * bad or partial input writes nothing and never exits non-zero (exit 2 on
    PreCompact would block the compaction).

Run: nix shell nixpkgs#python3Packages.pytest -c pytest -q tests/test_compact_handoff_hook.py
"""
from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
HOOK = REPO_ROOT / "runtime" / "hooks" / "compact-handoff.mts"
REINJECT = REPO_ROOT / "runtime" / "skills" / "orchestrate" / "hooks" / "compact-reinject.sh"
NODE = shutil.which("node")
SESSION = "b7ab841b-6972-4ddc-bf56-2f34f87acac3"
SECTIONS = ("## Done", "## Next", "## Blocked", "## Open questions", "## State on disk")
SUMMARY = "## Done\n- landed X\n## Next\n- ship Y\n## Blocked\n- none\n" \
          "## Open questions\n- none\n## State on disk\n- branch feat/x at abc1234\n"

pytestmark = pytest.mark.skipif(NODE is None, reason="node not on PATH")


@pytest.fixture
def home(tmp_path: Path) -> Path:
    h = tmp_path / "home"
    h.mkdir()
    return h


def run(home: Path, payload: object, cwd: Path | None = None,
        extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    stdin = payload if isinstance(payload, str) else json.dumps(payload)
    env = {"HOME": str(home), "PATH": os.environ.get("PATH", ""), **(extra_env or {})}
    return subprocess.run([NODE, str(HOOK)], input=stdin, check=False, capture_output=True, text=True,
                          env=env, cwd=cwd or home, timeout=20)


def pre(trigger: str = "auto") -> dict[str, object]:
    return {"session_id": SESSION, "transcript_path": "/nonexistent.jsonl", "cwd": "/tmp",
            "hook_event_name": "PreCompact", "trigger": trigger,
            "custom_instructions": None if trigger == "auto" else "focus on the tests"}


def post(cwd: Path, **over: object) -> dict[str, object]:
    payload: dict[str, object] = {
        "session_id": SESSION, "transcript_path": "/nonexistent.jsonl", "cwd": str(cwd),
        "hook_event_name": "PostCompact", "trigger": "auto", "compact_summary": SUMMARY}
    payload.update(over)
    return {k: v for k, v in payload.items() if v is not None}


def handoff(home: Path, sid: str = SESSION) -> Path:
    return home / ".local" / "state" / "claude-self-compact" / sid / "handoff" / "mission.md"


def written(home: Path) -> list[Path]:
    root = home / ".local" / "state" / "claude-self-compact"
    return sorted(p for p in root.rglob("*") if p.is_file()) if root.exists() else []


@pytest.mark.parametrize("trigger", ["auto", "manual"])
def test_precompact_prints_the_handoff_sections_under_the_cap(home: Path, trigger: str) -> None:
    r = run(home, pre(trigger))
    assert r.returncode == 0, r.stderr
    # Bare heading lines: idle-handoff.sh reads `## Next` only as a whole line.
    lines = [line.strip() for line in r.stdout.splitlines()]
    for heading in SECTIONS:
        assert heading in lines, heading
    assert 0 < len(r.stdout) < 10_000
    assert written(home) == []


@pytest.mark.parametrize("env", [{"CLAUDE_CODE_ENTRYPOINT": "sdk-cli"}, {"REFLECT_SUBPROCESS": "1"},
                                 {"CLAUDE_PIPELINE_INTERNAL": "1"}])
def test_precompact_shapes_every_session_s_summary(home: Path, env: dict[str, str]) -> None:
    # Only the PostCompact file write is for interactive sessions; the summary
    # instructions cost nothing elsewhere and keep the e2e's headless run graded.
    r = run(home, pre(), extra_env=env)
    assert "## State on disk" in r.stdout.splitlines()


def test_precompact_asks_for_the_none_sentinel_idle_handoff_reads(home: Path) -> None:
    # idle-handoff.sh skips the autofork only for an empty `## Next` or exactly
    # `(none)` (bare or bulleted); "Nothing left" would be forked on.
    r = run(home, pre())
    assert "`(none)`" in r.stdout


def test_postcompact_writes_the_summary_stamped_and_private(home: Path, tmp_path: Path) -> None:
    project = tmp_path / "proj"
    project.mkdir()
    before = datetime.now(UTC)
    r = run(home, post(project))
    assert r.returncode == 0, r.stderr
    assert r.stdout == ""
    f = handoff(home)
    first, _, body = f.read_text().partition("\n")
    assert first.startswith("<!--") and first.endswith("-->")
    assert SESSION in first
    stamp = next(tok for tok in first.split() if tok.startswith("ts="))[3:]
    at = datetime.fromisoformat(stamp)
    assert before - timedelta(seconds=1) <= at <= datetime.now(UTC) + timedelta(seconds=1)
    assert body.rstrip("\n") == SUMMARY.rstrip("\n")
    assert stat.S_IMODE(f.stat().st_mode) == 0o600
    assert stat.S_IMODE(f.parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(f.parent.parent.stat().st_mode) == 0o700


def test_postcompact_files_the_handoff_under_the_git_toplevel(home: Path, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    sub = repo / "pkg"
    sub.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    assert run(home, post(sub)).returncode == 0
    sidecar = handoff(home).parent.parent / "cwd"
    assert sidecar.read_text() == f"{repo}\n"


def test_a_later_compaction_replaces_the_handoff_and_leaves_no_temp_files(
        home: Path, tmp_path: Path) -> None:
    assert run(home, post(tmp_path)).returncode == 0
    assert run(home, post(tmp_path, compact_summary="## Done\n- second\n")).returncode == 0
    assert handoff(home).read_text().endswith("## Done\n- second\n")
    assert [p.name for p in written(home)] == ["cwd", "mission.md"]


def link_skills(home: Path) -> None:
    skills = home / ".claude" / "skills"
    skills.parent.mkdir(exist_ok=True)
    skills.symlink_to(REPO_ROOT / "runtime" / "skills")


def reinject(home: Path, project: Path) -> str:
    payload = {"session_id": SESSION, "hook_event_name": "SessionStart", "source": "compact"}
    r = subprocess.run(["bash", str(REINJECT)], input=json.dumps(payload), check=False,
                       capture_output=True, text=True, cwd=project, timeout=60,
                       env={"HOME": str(home), "PATH": os.environ.get("PATH", "")})
    assert r.returncode == 0, r.stderr
    return r.stdout


def test_reinject_after_compaction_does_not_point_at_the_filed_handoff(
        home: Path, tmp_path: Path) -> None:
    # SessionStart(compact) runs before PostCompact: the file on disk then is the
    # previous compaction's summary, older than the one just put in context.
    project = tmp_path / "proj"
    project.mkdir()
    assert run(home, post(project, compact_summary="## Done\n- previous compaction\n")).returncode == 0
    link_skills(home)
    assert str(handoff(home)) not in reinject(home, project)


def test_reinject_after_compaction_names_a_fresh_self_compact_handoff(
        home: Path, tmp_path: Path) -> None:
    # /self-compact writes <notes>/mission.md; the user then types /compact.
    project = tmp_path / "proj"
    project.mkdir()
    notes = home / ".local" / "state" / "claude-tasks" / "proj"
    notes.mkdir(parents=True)
    (notes / "mission.md").write_text(SUMMARY)
    assert run(home, post(project)).returncode == 0
    link_skills(home)
    out = reinject(home, project)
    assert str(notes / "mission.md") in out
    assert str(handoff(home)) not in out


def test_the_handoff_lands_where_the_resolver_looks_under_a_sessions_override(
        home: Path, tmp_path: Path) -> None:
    # lib.sh roots the resolver at $CLAUDE_SESSIONS_DIR when it is set.
    project = tmp_path / "proj"
    project.mkdir()
    sessions = tmp_path / "sessions"
    env = {"CLAUDE_SESSIONS_DIR": str(sessions)}
    assert run(home, post(project), extra_env=env).returncode == 0
    resolved = subprocess.run(
        ["bash", str(REPO_ROOT / "runtime/skills/session-reflect/reflect.sh"), "--mission-path",
         str(project), SESSION], check=False, capture_output=True, text=True, timeout=60,
        env={"HOME": str(home), "PATH": os.environ.get("PATH", ""), **env})
    assert resolved.stdout.strip() == str(sessions / SESSION / "handoff" / "mission.md")


def test_a_second_compaction_keeps_the_compaction_summary(home: Path, tmp_path: Path) -> None:
    # PreCompact runs reflect.sh too. Whatever it starts must not replace the
    # summary PostCompact files for the same session.
    project = tmp_path / "proj"
    project.mkdir()
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    calls = tmp_path / "claude-calls.log"
    stub = bin_dir / "claude"
    # The model is slow next to the hooks: the third call (the detached one the
    # repeat PreCompact starts) is still running when compaction finishes.
    stub.write_text("#!/usr/bin/env bash\ncat >/dev/null\n"
                    f"printf 'call\\n' >> {calls}\n"
                    f"[ \"$(wc -l < {calls})\" = 3 ] && sleep 4\n"
                    "printf '%s\\n' '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,"
                    "\"result\":\"## Done\\\\n- written by reflect\\\\n## Next\\\\n- x\\\\n\"}'\n")
    stub.chmod(0o755)
    transcript = tmp_path / "t.jsonl"
    transcript.write_text("".join(json.dumps({"type": "user", "cwd": str(project),
                                              "message": {"role": "user", "content": f"m{i}"}}) + "\n"
                                  for i in range(25)))
    link_skills(home)
    env = {"HOME": str(home), "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
           "REFLECT_ROOT": str(tmp_path / "reflections"), "REFLECT_NO_SYSTEMD_RUN": "1"}
    payload = json.dumps({"session_id": SESSION, "transcript_path": str(transcript),
                          "cwd": str(project), "hook_event_name": "PreCompact", "trigger": "auto"})
    for _ in range(2):
        subprocess.run(["bash", str(REPO_ROOT / "runtime/skills/session-reflect/reflect.sh"),
                        "precompact"], input=payload, text=True, env=env, cwd=project,
                       capture_output=True, timeout=120, check=False)
    assert run(home, post(project)).returncode == 0
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        time.sleep(0.25)
        assert "compact-handoff" in handoff(home).read_text().splitlines()[0]


def test_postcompact_prunes_session_dirs_idle_past_retention(home: Path, tmp_path: Path) -> None:
    root = home / ".local" / "state" / "claude-self-compact"
    old_at = time.time() - 31 * 86400
    stale = root / "stale-sid"
    (stale / "handoff").mkdir(parents=True)
    (stale / "handoff" / "mission.md").write_text("old\n")
    recent = root / "recent-sid"
    (recent / "handoff").mkdir(parents=True)
    (recent / "handoff" / "mission.md").write_text("touched today\n")
    log = root / "inplace-reset.log"
    log.write_text("not a session dir\n")
    for p in (stale / "handoff" / "mission.md", stale / "handoff", stale, recent / "handoff",
              recent, log):
        os.utime(p, (old_at, old_at))
    assert run(home, post(tmp_path)).returncode == 0
    assert not stale.exists()
    assert (recent / "handoff" / "mission.md").exists()
    assert log.exists()
    assert handoff(home).exists()


@pytest.mark.parametrize("var", ["REFLECT_SUBPROCESS", "CLAUDE_PIPELINE_INTERNAL"])
@pytest.mark.parametrize("flag", ["1", "true", "YES", "on"])
def test_a_reflection_fork_or_pipeline_session_files_no_handoff(
        home: Path, tmp_path: Path, var: str, flag: str) -> None:
    # reflect.sh's worker resumes the parent session at its compaction threshold
    # with REFLECT_SUBPROCESS set, and session-reflect skips sessions marked
    # CLAUDE_PIPELINE_INTERNAL; neither compaction may become the project's
    # newest handoff, which idle-handoff.sh would fork on.
    r = run(home, post(tmp_path), extra_env={var: flag})
    assert r.returncode == 0, r.stderr
    assert written(home) == []


@pytest.mark.parametrize("entrypoint", ["sdk-cli", "sdk-ts", "unknown"])
def test_a_non_interactive_session_files_no_handoff(
        home: Path, tmp_path: Path, entrypoint: str) -> None:
    # idle-handoff.sh forks only on interactive sessions' work, but resolves the
    # project's newest handoff from any session: a headless run must not publish one.
    r = run(home, post(tmp_path), extra_env={"CLAUDE_CODE_ENTRYPOINT": entrypoint})
    assert r.returncode == 0, r.stderr
    assert written(home) == []


def test_an_interactive_session_files_the_handoff(home: Path, tmp_path: Path) -> None:
    assert run(home, post(tmp_path), extra_env={"CLAUDE_CODE_ENTRYPOINT": "cli"}).returncode == 0
    assert handoff(home).exists()


def test_a_falsy_reflect_flag_still_files_the_handoff(home: Path, tmp_path: Path) -> None:
    assert run(home, post(tmp_path), extra_env={"REFLECT_SUBPROCESS": "0"}).returncode == 0
    assert handoff(home).exists()


@pytest.mark.parametrize("payload", [
    "not json",
    "[1, 2]",
    json.dumps({"session_id": SESSION, "hook_event_name": "PostCompact", "cwd": "/tmp"}),
    json.dumps({"session_id": SESSION, "hook_event_name": "PostCompact", "cwd": "/tmp",
                "compact_summary": "   "}),
    json.dumps({"hook_event_name": "PostCompact", "cwd": "/tmp", "compact_summary": SUMMARY}),
    json.dumps({"session_id": "../escape", "hook_event_name": "PostCompact", "cwd": "/tmp",
                "compact_summary": SUMMARY}),
    json.dumps({"session_id": SESSION, "hook_event_name": "Stop", "compact_summary": SUMMARY}),
])
def test_bad_or_partial_input_writes_nothing_and_exits_zero(home: Path, payload: str) -> None:
    r = run(home, payload)
    assert r.returncode == 0, r.stderr
    assert r.stdout == ""
    assert written(home) == []
    assert not (home.parent / "escape").exists()
