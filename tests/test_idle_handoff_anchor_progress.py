"""idle-handoff.sh: where a handoff is anchored, and when a fork may repeat.

Runs the real script for one or two timer ticks against a scratch HOME. Every
provider CLI is a stub on PATH (claude, codex) and systemd is stubbed absent, so
the fork takes the setsid path inside this process tree and nothing is billed.
"""
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "runtime" / "scripts" / "idle-handoff.sh"
SKILL = REPO / "runtime" / "skills" / "session-reflect"
HOOK = REPO / "runtime" / "skills" / "orchestrate" / "hooks" / "compact-reinject.sh"

_MISSING = [t for t in ("bash", "git", "jq", "setsid", "flock") if shutil.which(t) is None]
pytestmark = pytest.mark.skipif(bool(_MISSING), reason=f"needs {', '.join(_MISSING)} on PATH")
SID = "7a1d1e00-0000-4000-8000-000000000001"
OLD = int(time.time()) - 10_000

STUB_CLAUDE = r"""#!/usr/bin/env bash
LOG=@LOG@
for a in "$@"; do
  case "$a" in
    --help) printf '%s\n' --add-dir --setting-sources --settings --strict-mcp-config \
              --tools --permission-mode --max-turns --model --print; exit 0 ;;
    --version) echo '9.9.9 (stub)'; exit 0 ;;
  esac
done
prev="" settings="" grant="" prompt="" probe=0 fork=0 seen_dd=0
for a in "$@"; do
  if (( seen_dd )); then prompt="$a"; fi
  case "$prev" in --settings) settings="$a" ;; --add-dir) grant="$a" ;; esac
  [[ "$a" == -- ]] && seen_dd=1
  [[ "$a" == --permission-mode ]] && fork=1
  case "$a" in *IDLE_HANDOFF_DENY_PROBE*) probe=1 ;; esac
  prev="$a"
done
if (( probe )); then
  if ! jq -e '.permissions.deny | index("Write") != null' "$settings" >/dev/null 2>&1; then
    printf 'probe\n' > "$grant/DENY_PROBE_SENTINEL.txt"
  fi
  echo '{"type":"result","result":"probe done"}'; exit 0
fi
if (( fork )); then
  if [[ -e "$LOG.die-once" ]]; then
    rm -f -- "$LOG.die-once"
    printf 'fork cwd=%s died\n' "$PWD" >> "$LOG"
    exit 1
  fi
  mission="$(grep -oE 'Read /[^ ]+/mission\.md' <<<"$prompt" | head -1 | cut -c6-)"
  [[ -n "$mission" ]] && printf '\n## Blocked\n- needs an MCP server this fork does not have\n' >> "$mission"
  printf 'fork cwd=%s\n' "$PWD" >> "$LOG"
  exit 0
fi
cat >/dev/null
printf 'mission cwd=%s\n' "$PWD" >> "$LOG"
jq -cn '{type:"result",subtype:"success",is_error:false,
         result:"## Goal\nShip the thing.\n\n## Next\n- add a line to README.md\n"}'
"""


def _git(cwd, *args, when=OLD):
    inherited = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env = dict(inherited, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@example.invalid",
               GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.invalid",
               GIT_AUTHOR_DATE=f"@{when}", GIT_COMMITTER_DATE=f"@{when}",
               GIT_CONFIG_GLOBAL="/dev/null")
    subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=cwd, env=env,
                   check=True, capture_output=True)


class Rig:
    def __init__(self, root: Path):
        self.root = root
        self.home = root / "home"
        self.tmp = root / "tmp"
        self.reflect_root = root / "reflections"
        self.sessions = root / "self-compact"
        self.bin = root / "stubs"
        self.log = root / "stub.log"
        for d in (self.home / ".claude" / "skills", self.tmp, self.reflect_root,
                  self.sessions, self.bin):
            d.mkdir(parents=True, exist_ok=True)
        (self.home / ".claude" / "skills" / "session-reflect").symlink_to(SKILL)
        self.log.touch()
        claude = self.bin / "claude"
        claude.write_text(STUB_CLAUDE.replace("@LOG@", str(self.log)))
        (self.bin / "codex").write_text("#!/usr/bin/env bash\nexit 1\n")
        for name in ("systemctl", "systemd-run"):
            (self.bin / name).write_text("#!/usr/bin/env bash\nexit 1\n")
        for f in self.bin.iterdir():
            f.chmod(0o755)

    def project(self, name="proj") -> Path:
        p = self.root / "work" / name
        (p / "pkg").mkdir(parents=True)
        (p / "README.md").write_text("hello\n")
        _git(p, "init", "-q")
        _git(p, "add", "-A")
        _git(p, "commit", "-q", "-m", "init")
        for f in (p / "README.md",):
            os.utime(f, (OLD, OLD))
        return p

    def scratchpad(self) -> Path:
        p = self.tmp / f"claude-{os.getuid()}" / "-work-proj" / SID / "scratchpad" / "kit"
        p.mkdir(parents=True)
        return p

    def notes(self) -> Path:
        p = self.home / ".local" / "state" / "claude-tasks" / "proj"
        p.mkdir(parents=True)
        return p

    def transcript(self, cwds, age=7200, sid=SID, project="-work-proj"):
        d = self.home / ".claude" / "projects" / project
        d.mkdir(parents=True, exist_ok=True)
        t = d / f"{sid}.jsonl"
        rows = [{"type": "user", "entrypoint": "cli", "sessionId": sid, "cwd": str(cwds[0]),
                 "message": {"role": "user", "content": "start"}}]
        for i in range(24):
            rows.append({"type": "assistant", "sessionId": sid,
                         "cwd": str(cwds[min(i * len(cwds) // 24, len(cwds) - 1)]),
                         "message": {"role": "assistant",
                                     "content": [{"type": "text", "text": f"step {i}"}]}})
        t.write_text("".join(json.dumps(r) + "\n" for r in rows))
        when = int(time.time()) - age
        os.utime(t, (when, when))
        return t

    def env(self):
        return {"HOME": str(self.home), "PATH": f"{self.bin}:{os.environ['PATH']}",
                "TMPDIR": str(self.tmp), "USER": os.environ.get("USER", "u"), "LANG": "C.UTF-8",
                "REFLECT_ROOT": str(self.reflect_root), "CLAUDE_SESSIONS_DIR": str(self.sessions)}

    def session_side_mission(self, transcript, cwd):
        """What the PreCompact hook's mission pre-fire writes, from the session's own cwd."""
        payload = json.dumps({"session_id": SID, "transcript_path": str(transcript),
                              "cwd": str(cwd), "hook_event_name": "PreCompact"})
        subprocess.run(["bash", str(SKILL / "reflect.sh"), "mission"], input=payload, text=True,
                       env=self.env(), capture_output=True, timeout=120, check=True)

    def pre_lift_subdir_handoff(self, transcript, proj):
        """What mission mode left for a session in proj/pkg before it filed under the toplevel."""
        self.session_side_mission(transcript, proj)
        (proj / "tasks").rename(proj / "pkg" / "tasks")
        (self.sessions / SID / "cwd").write_text(str(proj / "pkg"))

    def reinject_hook(self, cwd):
        return subprocess.run(["bash", str(HOOK)], cwd=cwd, env=self.env(), text=True,
                              input=json.dumps({"session_id": SID}), capture_output=True,
                              timeout=60).stdout

    def tick(self):
        subprocess.run(["bash", str(SCRIPT)], env=self.env(), cwd=self.root, timeout=120,
                       capture_output=True)
        summary = self.handoff_log().strip().splitlines()[-1]
        if "(live=0 live_rescan=0 " not in summary:
            pytest.skip("a live claude process on this host shares an ancestor of the rig's dirs")
        # The setsid'd fork stub logs after the script exits; wait for every fork
        # the summaries report rather than for a fixed time.
        spawned = sum(int(n) for n in re.findall(r" forked=(\d+) ", self.handoff_log()))
        deadline = time.monotonic() + 30
        while len(self.calls("fork")) < spawned and time.monotonic() < deadline:
            time.sleep(0.05)
        assert len(self.calls("fork")) >= spawned, "a spawned fork never ran"

    def calls(self, kind):
        return [ln for ln in self.log.read_text().splitlines() if ln.startswith(kind + " ")]

    def handoff_log(self):
        p = self.reflect_root / "idle-handoff-logs" / "handoff.log"
        return p.read_text() if p.exists() else ""

    def backdate_forks(self, seconds):
        ledger = self.reflect_root / "idle-handoff-state" / "fork-ledger.log"
        rows = [ln.split("\t") for ln in ledger.read_text().splitlines()]
        ledger.write_text("".join("\t".join([str(int(r[0]) - seconds), *r[1:]]) + "\n"
                                  for r in rows))

    def anchored_cwd(self):
        p = self.sessions / SID / "cwd"
        return p.read_text().strip() if p.exists() else None


@pytest.fixture
def rig(tmp_path):
    return Rig(tmp_path)


def test_scratchpad_cwd_anchors_to_the_project_git_root(rig):
    proj = rig.project()
    pad = rig.scratchpad()
    rig.transcript([proj / "pkg", pad])
    rig.tick()
    assert rig.anchored_cwd() == str(proj)
    assert not (pad / "tasks").exists()
    assert (proj / "tasks" / f"mission.{SID}.md").exists()


def test_notes_dir_cwd_anchors_to_the_project(rig):
    proj = rig.project()
    notes = rig.notes()
    rig.transcript([proj, notes])
    rig.tick()
    assert rig.anchored_cwd() == str(proj)
    assert not (notes / "tasks").exists()


def test_only_ephemeral_cwds_write_no_handoff(rig):
    pad = rig.scratchpad()
    notes = rig.notes()
    rig.transcript([notes, pad])
    rig.tick()
    assert rig.calls("mission") == []
    assert rig.anchored_cwd() is None
    assert not (pad / "tasks").exists() and not (notes / "tasks").exists()


def test_lookalike_of_the_scratch_root_is_not_ephemeral(rig):
    proj = rig.project()
    look = rig.tmp / f"claude-{os.getuid()}x" / "repo"
    look.mkdir(parents=True)
    _git(look, "init", "-q")
    rig.transcript([proj, look])
    rig.tick()
    assert rig.anchored_cwd() == str(look)


def test_plain_project_cwd_is_unchanged(rig):
    proj = rig.project()
    rig.transcript([proj])
    rig.tick()
    assert rig.anchored_cwd() == str(proj)
    assert len(rig.calls("fork")) == 1


def test_a_fork_that_changed_nothing_is_not_repeated(rig):
    proj = rig.project()
    rig.transcript([proj])
    rig.tick()
    assert len(rig.calls("fork")) == 1
    rig.tick()
    assert len(rig.calls("fork")) == 1
    assert rig.handoff_log().count("autofork skipped: no_progress ") == 1


def test_a_fork_that_never_ran_is_retried(rig):
    proj = rig.project()
    rig.transcript([proj])
    (rig.log.parent / (rig.log.name + ".die-once")).touch()
    rig.tick()
    rig.tick()
    assert len(rig.calls("fork")) == 2
    assert "autofork skipped: no_progress " not in rig.handoff_log()


def test_a_dead_fork_is_retried_after_the_timer_rewrites_its_handoff(rig):
    proj = rig.project()
    t = rig.transcript([proj])
    (rig.log.parent / (rig.log.name + ".die-once")).touch()
    rig.tick()
    # The state the context path leaves: the fork ran on a handoff that predates the
    # transcript, so once it is old enough the timer writes it again.
    handoff = rig.sessions / SID / "handoff" / "mission.md"
    when = int(t.stat().st_mtime) - 31 * 60
    os.utime(handoff, (when, when))
    rig.tick()
    assert len(rig.calls("mission")) == 2
    assert len(rig.calls("fork")) == 2
    assert "autofork skipped: no_progress " not in rig.handoff_log()
    rig.tick()
    assert len(rig.calls("fork")) == 2
    assert rig.handoff_log().count("autofork skipped: no_progress ") == 1


@pytest.mark.parametrize("writer", ["precompact_prefire", "live_session_write"])
def test_a_dead_fork_is_retried_after_its_session_rewrites_the_handoff(rig, writer):
    proj = rig.project()
    t = rig.transcript([proj])
    (rig.log.parent / (rig.log.name + ".die-once")).touch()
    rig.tick()
    rig.backdate_forks(4000)
    with t.open("a") as f:
        f.write(json.dumps({"type": "user", "sessionId": SID, "cwd": str(proj),
                            "message": {"role": "user", "content": "resumed"}}) + "\n")
    when = int(time.time()) - 3000
    os.utime(t, (when, when))
    if writer == "precompact_prefire":
        rig.session_side_mission(t, proj)
    else:
        with (rig.sessions / SID / "handoff" / "mission.md").open("a") as f:
            f.write("\n## Done\n- written by the session before /clear\n")
    rig.tick()
    assert len(rig.calls("fork")) == 2
    assert "autofork skipped: no_progress " not in rig.handoff_log()


def test_an_unanswered_head_lookup_denies_the_fork(rig):
    real_git = shutil.which("git")
    broken = rig.root / "head-lookup-fails"
    git = rig.bin / "git"
    git.write_text("#!/usr/bin/env bash\n"
                   f"if [[ -e {broken} && \" $* \" == *' rev-parse -q --verify HEAD '* ]]; then\n"
                   "  echo 'fatal: bad object HEAD' >&2; exit 128\nfi\n"
                   f"exec {real_git} \"$@\"\n")
    git.chmod(0o755)
    proj = rig.project()
    rig.transcript([proj])
    rig.tick()
    broken.touch()
    rig.tick()
    assert len(rig.calls("fork")) == 1
    assert "tree digest could not be computed" in rig.handoff_log()


def test_the_post_compact_reminder_finds_a_handoff_lifted_from_a_subdir(rig):
    proj = rig.project()
    rig.transcript([proj / "pkg"])
    rig.tick()
    assert rig.anchored_cwd() == str(proj)
    assert "[context-lifecycle]" in rig.reinject_hook(proj / "pkg")


def test_a_subdir_copy_filed_before_the_lift_does_not_block_the_root(rig):
    proj = rig.project()
    t = rig.transcript([proj / "pkg"])
    rig.pre_lift_subdir_handoff(t, proj)
    rig.tick()
    assert len(rig.calls("fork")) == 1
    assert "pkg/tasks/mission" not in rig.handoff_log()


def test_an_unstamped_mission_file_in_a_subdir_still_blocks_the_fork(rig):
    proj = rig.project()
    rig.transcript([proj / "pkg"])
    (proj / "pkg" / "tasks").mkdir()
    (proj / "pkg" / "tasks" / f"mission.{SID}.md").write_text("# my own notes\n")
    rig.tick()
    assert rig.calls("fork") == []
    assert f"[?? pkg/tasks/mission.{SID}.md]" in rig.handoff_log()


def test_a_stamped_copy_in_a_tasks_dir_below_the_root_tasks_dir_is_listed(tmp_path):
    proj = tmp_path / "proj"
    nested = proj / "tasks" / "component" / "tasks"
    nested.mkdir(parents=True)
    _git(proj, "init", "-q")
    (nested / f"mission.{SID}.md").write_text(
        f"<!-- written-against: sha=none ts=1 sid={SID} -->\n# Mission\n")
    out = subprocess.run(["bash", str(SKILL / "reflect.sh"), "--mission-copies", str(proj)],
                         capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    assert f"tasks/component/tasks/mission.{SID}.md" in out.stdout.splitlines()


def test_a_handoff_recorded_under_a_subdir_before_the_lift_still_resolves(rig):
    proj = rig.project()
    t = rig.transcript([proj / "pkg"])
    rig.pre_lift_subdir_handoff(t, proj)
    resolved = subprocess.run(["bash", str(SKILL / "reflect.sh"), "--mission-path", str(proj / "pkg"),
                               SID], env=rig.env(), capture_output=True, text=True, timeout=60)
    assert resolved.stdout.strip() == str(rig.sessions / SID / "handoff" / "mission.md")


def test_fixture_git_leaves_the_callers_repository_alone(rig, monkeypatch):
    victim = rig.root / "victim"
    _git(rig.root, "init", "-q", str(victim))
    monkeypatch.setenv("GIT_DIR", str(victim / ".git"))
    proj = rig.project()
    assert (proj / ".git").is_dir()
    monkeypatch.delenv("GIT_DIR")
    assert subprocess.run(["git", "-C", str(victim), "rev-parse", "-q", "--verify", "HEAD"],
                          capture_output=True).returncode != 0


def test_a_session_side_handoff_from_a_subdir_is_resumed_at_the_root(rig):
    proj = rig.project()
    t = rig.transcript([proj / "pkg"])
    rig.session_side_mission(t, proj / "pkg")
    rig.tick()
    assert len(rig.calls("mission")) == 1
    assert len(rig.calls("fork")) == 1
    assert not (proj / "pkg" / "tasks").exists()


def test_a_second_session_on_the_same_handoff_does_not_rerun_it(rig):
    proj = rig.project()
    rig.transcript([proj])
    rig.transcript([proj / "pkg"], age=7300, sid="7a1d1e00-0000-4000-8000-000000000002",
                   project="-work-proj-pkg")
    rig.tick()
    rig.tick()
    assert len(rig.calls("fork")) == 1


def test_a_moved_head_allows_the_next_fork(rig):
    proj = rig.project()
    rig.transcript([proj])
    rig.tick()
    (proj / "CHANGELOG").write_text("x\n")
    os.utime(proj / "CHANGELOG", (OLD, OLD))
    _git(proj, "add", "CHANGELOG")
    _git(proj, "commit", "-q", "-m", "pulled", when=OLD + 1)
    rig.tick()
    assert len(rig.calls("fork")) == 2


def test_new_session_activity_allows_the_next_fork(rig):
    proj = rig.project()
    t = rig.transcript([proj])
    rig.tick()
    rig.backdate_forks(4000)
    when = int(time.time()) - 3000
    os.utime(t, (when, when))
    rig.tick()
    assert len(rig.calls("fork")) == 2
