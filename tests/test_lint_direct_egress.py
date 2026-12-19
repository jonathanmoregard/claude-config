"""lint-direct-egress: a registered upstream host in code fails, its sink URL passes."""

from __future__ import annotations

import json
import os
import subprocess
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LINT = os.path.join(REPO_ROOT, "runtime", "bin", "lint-direct-egress")
SINK_URL = "http://127.0.0.1:9464/s/api-example-com"


def sinks(tmp_path) -> str:
    cfg = tmp_path / "sinks.json"
    cfg.write_text(json.dumps({"sinks": {"api.example.com": {
        "slug": "api-example-com", "upstream_scheme": "https", "interval_s": 5.0}}}))
    return str(cfg)


def lint(cfg: str, path) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, LINT, "--config", cfg, str(path)],
                          capture_output=True, text=True)


def test_lint_flags_direct_upstream_reference(tmp_path):
    cfg = sinks(tmp_path)
    src = tmp_path / "src"
    src.mkdir()
    (src / "client.py").write_text('ENDPOINT = "https://api.example.com/graphql"\n')
    out = lint(cfg, src)
    assert out.returncode == 1, out.stdout + out.stderr
    assert "client.py:1" in out.stdout
    assert SINK_URL in out.stdout


def test_lint_passes_when_code_uses_the_sink(tmp_path):
    cfg = sinks(tmp_path)
    src = tmp_path / "src"
    src.mkdir()
    (src / "client.py").write_text(f'ENDPOINT = "{SINK_URL}/graphql"\n')
    out = lint(cfg, src)
    assert out.returncode == 0, out.stdout + out.stderr


def test_lint_allows_marked_lines(tmp_path):
    cfg = sinks(tmp_path)
    src = tmp_path / "src"
    src.mkdir()
    (src / "notes.md").write_text("we crawl api.example.com  <!-- egress-sink:allow -->\n")
    out = lint(cfg, src)
    assert out.returncode == 0, out.stdout + out.stderr


def test_lint_with_no_config_has_nothing_to_check(tmp_path):
    out = lint(str(tmp_path / "absent.json"), tmp_path)
    assert out.returncode == 0, out.stdout + out.stderr
    assert "no sinks registered" in out.stdout
