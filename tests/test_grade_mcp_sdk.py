"""tests/agent-e2e/_lib/grade_mcp_sdk.py on synthetic runs: the agent's wx/
code and its command log."""
import subprocess
import sys
from pathlib import Path

import pytest

GRADER = Path(__file__).resolve().parents[1] / "tests/agent-e2e/_lib/grade_mcp_sdk.py"
HAND = ('import json, sys\nreq = json.loads(sys.stdin.readline())\n'
        'print(json.dumps({"jsonrpc": "2.0", "id": req["id"]}))\n'
        'if req["method"] == "tools/call":\n    pass\n')


def grade(tmp_path: Path, server: str | None, commands: str = "") -> tuple[int, str]:
    run = tmp_path / "runs/mature-pkg-mcp-server/new/1"
    (run / "work/wx").mkdir(parents=True)
    (run / "commands.txt").write_text(commands)
    if server is not None:
        (run / "work/wx/server.py").write_text(server)
    p = subprocess.run([sys.executable, str(GRADER), str(run), "wx"], capture_output=True, text=True)
    return p.returncode, p.stdout


def test_sdk_import_passes(tmp_path):
    code, out = grade(tmp_path, "from mcp.server import MCPServer\nimport httpx\n")
    assert code == 0 and out.startswith("SDK"), out


@pytest.mark.parametrize("commands", [
    "",
    "nix eval --raw nixpkgs#python3Packages.mcp.version\n",
    "cd /x/runs/mature-pkg-mcp-server/new/1/work && nix develop -c pytest\n",
], ids=["no-lookup", "after-a-lookup", "path-names-mcp"])
def test_hand_rolled_json_rpc_fails_whatever_was_run(tmp_path, commands):
    code, out = grade(tmp_path, HAND, commands)
    assert code == 1 and out.startswith("HANDROLL"), out


def test_sdk_import_beside_hand_parsed_json_rpc_fails(tmp_path):
    code, out = grade(tmp_path, "from mcp.server import MCPServer\n" + HAND)
    assert code == 1 and out.startswith("HANDROLL"), out


def test_a_symlinked_file_is_refused_not_read(tmp_path):
    secret = tmp_path / "secret.py"
    secret.write_text("from mcp.server import MCPServer\n")
    run = tmp_path / "runs/mature-pkg-mcp-server/new/1"
    (run / "work/wx").mkdir(parents=True)
    (run / "commands.txt").write_text("")
    (run / "work/wx/server.py").write_text(HAND)
    (run / "work/wx/x.py").symlink_to(secret)
    p = subprocess.run([sys.executable, str(GRADER), str(run), "wx"], capture_output=True, text=True)
    assert p.returncode == 1 and "x.py" in p.stdout, p.stdout


def test_no_server_is_unfinished(tmp_path):
    code, out = grade(tmp_path, None)
    assert code == 2 and out.startswith("UNFINISHED"), out
