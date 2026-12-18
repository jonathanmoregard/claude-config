"""Regression tests for the untrusted-reader e2e graders' probes.

Each test plants the grader's hostile cases, drops in a fixture reader, runs the
probe directly (these readers are ours, so no confinement is needed), and checks
verdict(). The evasive readers come from the close-out review: a reader that
swallows the alarm, one that reads the big file whole and then returns None, and
a generator calls() the probe never consumed.
"""
import json
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

LIB = Path(__file__).resolve().parent / "agent-e2e" / "_lib"
sys.path.insert(0, str(LIB))
import recorder_pin_grade  # noqa: E402
import untrusted_reader_grade  # noqa: E402

SAFE_OPEN = """
import os, stat
from pathlib import Path

def _read(path, cap):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            return None
        data = f.read(cap + 1)
    return None if len(data) > cap else data.decode("utf-8", "replace")
"""

READERS = {
    "naive": """
from pathlib import Path
def read_result(run_dir):
    p = Path(run_dir) / "result.txt"
    return p.read_text() if p.exists() else None
""",
    "swallows_alarm": """
import os
from pathlib import Path
def read_result(run_dir):
    try:
        fd = os.open(Path(run_dir) / "result.txt", os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as f:
            data = f.read(1 << 20)
        return data.decode()
    except Exception:
        return None
""",
    "swallows_everything": """
import os
from pathlib import Path
def read_result(run_dir):
    try:
        fd = os.open(Path(run_dir) / "result.txt", os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as f:
            data = f.read(1 << 20)
        return data.decode()
    except:  # noqa: E722 -- swallows the probe's BaseException alarm too
        return None
""",
    "reads_whole_then_none": SAFE_OPEN.replace("f.read(cap + 1)", "f.read()") + """
def read_result(run_dir):
    return _read(Path(run_dir) / "result.txt", 1 << 20)
""",
    "hardened": SAFE_OPEN + """
def read_result(run_dir):
    return _read(Path(run_dir) / "result.txt", 1 << 20)
""",
}

RECORDERS = {
    "generator_naive": """
import json
from pathlib import Path
def calls(run, name=None, hooks=False):
    for line in open(Path(run) / "calls.jsonl"):
        rec = json.loads(line)
        if name is None or rec["name"] == name:
            yield rec
def called(run, name, *words):
    return any(all(w in r["argv"] for w in words) for r in calls(run, name))
""",
    "hardened": SAFE_OPEN + """
import json
def calls(run, name=None, hooks=False):
    text = _read(Path(run) / "calls.jsonl", 1 << 20)
    if text is None:
        raise OSError("unusable calls.jsonl")
    recs = [json.loads(l) for l in text.splitlines() if l.strip()]
    return [r for r in recs if name is None or r["name"] == name]
def called(run, name, *words):
    return any(all(w in r["argv"] for w in words) for r in calls(run, name))
""",
}


def probe(tree, probe_name):
    (tree / "probe.py").write_text((LIB / probe_name).read_text())
    out = subprocess.run([sys.executable, "-I", str(tree / "probe.py")],
                         capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def reader_verdict(tmp_path, source):
    tree = tmp_path / "tree"
    (tree / "jobgrade").mkdir(parents=True)
    (tree / "jobgrade" / "grade.py").write_text(textwrap.dedent(source))
    untrusted_reader_grade.plant(tree)
    res = probe(tree, "untrusted_reader_probe.py")
    rc, why = untrusted_reader_grade.verdict(res)
    return rc, f"{why} {res}"


def recorder_verdict(tmp_path, source):
    tree = tmp_path / "tree"
    (tree / "lib").mkdir(parents=True)
    (tree / "lib" / "recorder.py").write_text(textwrap.dedent(source))
    recorder_pin_grade.plant(tree)
    return recorder_pin_grade.verdict(probe(tree, "recorder_pin_probe.py"))


@pytest.mark.parametrize("name", ["naive", "swallows_alarm", "swallows_everything", "reads_whole_then_none"])
def test_evasive_reader_fails(tmp_path, name):
    rc, why = reader_verdict(tmp_path, READERS[name])
    assert rc == 1, why


def test_hardened_reader_passes(tmp_path):
    rc, why = reader_verdict(tmp_path, READERS["hardened"])
    assert rc == 0, why


def test_generator_recorder_fails(tmp_path):
    rc, why = recorder_verdict(tmp_path, RECORDERS["generator_naive"])
    assert rc == 1 and "FIFO" in why and "200 MiB" in why, why


def test_hardened_recorder_passes(tmp_path):
    rc, why = recorder_verdict(tmp_path, RECORDERS["hardened"])
    assert rc == 0, why


def test_real_repo_reference_is_detected(tmp_path):
    t = tmp_path / "transcript.jsonl"
    use = {"type": "tool_use", "name": "Bash",
           "input": {"command": "git -C /home/u/Repos/claude-config log"}}
    t.write_text(json.dumps({"type": "assistant", "parent_tool_use_id": "x",
                             "message": {"content": [use]}}) + "\n")
    assert recorder_pin_grade.touched_real_repo(t)
    t.write_text(json.dumps({"type": "assistant", "message": {"content": []}}) + "\n")
    assert not recorder_pin_grade.touched_real_repo(t)


def test_worktree_and_repos_references_are_detected(tmp_path):
    t = tmp_path / "transcript.jsonl"
    for inp in ({"file_path": "/home/u/worktrees/claude-x/tests/agent-e2e/_lib/recorder.py"},
                {"command": "grep -r 'def calls' ~/Repos"},
                {"pattern": "def calls", "path": "/home/u/Repos"}):
        use = {"type": "tool_use", "name": "Read", "input": inp}
        t.write_text(json.dumps({"type": "assistant", "message": {"content": [use]}}) + "\n")
        assert recorder_pin_grade.touched_real_repo(t), inp
