"""tests/agent-e2e/_lib/arm_mcp.py: an e2e arm runs its own TypeScript MCP servers,
built from its staged checkout and registered through the dispatcher's e2e-package row."""

from __future__ import annotations

import json
import os
import pathlib
import stat
import sys

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
LIB = ROOT / "tests/agent-e2e/_lib"
BIN = "/etc/profiles/per-user/jonathan/bin"
STORE = "/nix/store/abc-git-broker-mcp-1.2.0"

# Stands in for `nix build --print-out-paths`: records its argv, prints the
# store path named by FAKE_NIX_OUT and exits FAKE_NIX_EXIT.
FAKE_NIX = """\
import json, os, sys
with open(os.environ["FAKE_NIX_LOG"], "a") as log:
    log.write(json.dumps({"argv": sys.argv[1:], "cache": os.environ.get("XDG_CACHE_HOME")}) + "\\n")
print(os.environ["FAKE_NIX_OUT"])
sys.exit(int(os.environ.get("FAKE_NIX_EXIT", "0")))
"""


@pytest.fixture
def arm_mcp(monkeypatch):
    monkeypatch.syspath_prepend(str(LIB))
    for name in ("arm_mcp", "mcp_stub"):
        sys.modules.pop(name, None)
    import arm_mcp
    return arm_mcp


@pytest.fixture
def arm(tmp_path, monkeypatch, arm_mcp):
    """A staged arm (HOME/.claude with two TS server dirs), a run dir, a fake nix."""
    claude = tmp_path / "home" / ".claude"
    for d in ("git-broker", "github-mux", "jobs-broker"):
        (claude / "mcps" / d).mkdir(parents=True)
        (claude / "mcps" / d / "package.json").write_text('{"version": "1.2.0"}')
    run = tmp_path / "run"
    run.mkdir()
    bindir = tmp_path / "fakebin"
    bindir.mkdir()
    nix = bindir / "nix"
    nix.write_text(f"#!{sys.executable}\n{FAKE_NIX}")
    nix.chmod(nix.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("PATH", f"{bindir}:{os.environ['PATH']}")
    monkeypatch.setenv("FAKE_NIX_LOG", str(tmp_path / "nix.log"))
    monkeypatch.setenv("FAKE_NIX_OUT", STORE)
    monkeypatch.setenv("E2E_RUN", str(run))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("DEV_MCP_DISPATCH_SERVED", str(tmp_path / "absent.py"))
    monkeypatch.setattr(arm_mcp.mcp_stub, "POLICY", tmp_path / "no-policy.json")
    return claude, run, tmp_path / "nix.log"


def servers(claude: pathlib.Path, **entries) -> None:
    (claude / "mcp-servers.json").write_text(json.dumps(entries))


def registered(run: pathlib.Path) -> dict:
    return json.loads((run / "mcp.json").read_text())["mcpServers"]


# --- which entries are an arm's packaged servers ------------------------------

def test_a_profile_bin_named_dir_mcp_is_that_dirs_package(arm, arm_mcp):
    claude, _, _ = arm
    assert arm_mcp.package({"command": f"{BIN}/git-broker-mcp"}, claude) == \
        arm_mcp.Package("git-broker", [])


def test_github_mux_gets_the_config_its_overlay_wrapper_adds(arm, arm_mcp):
    claude, _, _ = arm
    assert arm_mcp.package({"command": f"{BIN}/github-mux"}, claude) == arm_mcp.Package(
        "github-mux", ["--config", "{out}/share/github-mux-mcp/config.json"])


@pytest.mark.parametrize("entry", [
    {"command": "/run/current-system/sw/bin/python3",
     "args": ["/home/jonathan/.claude/mcps/git-broker/server.py"]},
    {"command": "git-broker-mcp"},
    {"command": f"{BIN}/aggregator-mcp"},
    {"command": f"{BIN}/gh"},
    {"args": []},
])
def test_anything_else_is_not_a_packaged_server_of_this_arm(arm, arm_mcp, entry):
    claude, _, _ = arm
    assert arm_mcp.package(entry, claude) is None


def test_a_package_whose_overlay_ships_extra_files_is_refused(arm, arm_mcp):
    claude, _, _ = arm
    with pytest.raises(SystemExit) as exc:
        arm_mcp.package({"command": f"{BIN}/jobs-broker-mcp"}, claude)
    assert "jobs-broker" in str(exc.value)
    assert "postInstall" in str(exc.value)


# --- build and register ---------------------------------------------------------

def test_main_builds_the_arms_dir_and_registers_the_store_binary(arm, arm_mcp):
    claude, run, log = arm
    servers(claude, git_broker={"type": "stdio", "command": f"{BIN}/git-broker-mcp",
                                "args": [], "env": {"A": "1"}, "timeout": 600000})
    arm_mcp.main(["git_broker", "--env", "HOME=/home/jonathan"])
    call = json.loads(log.read_text())
    assert call["argv"] == ["build", "--impure", "--file", str(LIB / "arm_mcp.nix"),
                            "--argstr", "claude", str(claude), "--argstr", "dir", "git-broker",
                            "--out-link", str(run / "mcp-packages" / "git-broker"),
                            "--print-out-paths"]
    assert call["cache"] == str(run / "nix-cache")
    entry = registered(run)["git_broker"]
    assert entry["timeout"] == 600000
    assert entry["env"] == {"A": "1", "HOME": "/home/jonathan",
                            "DEV_MCP_PROFILE": "e2e-package",
                            "E2E_MCP_PACKAGE": f"{STORE}/bin/git-broker-mcp"}


def test_main_passes_wrapper_args_then_the_entrys_own(arm, arm_mcp, monkeypatch):
    claude, run, _ = arm
    monkeypatch.setenv("FAKE_NIX_OUT", "/nix/store/def-github-mux-mcp-1.0.0")
    servers(claude, github={"command": f"{BIN}/github-mux", "args": ["--x"]})
    arm_mcp.main(["github"])
    entry = registered(run)["github"]
    assert entry["env"]["E2E_MCP_PACKAGE"] == \
        "/nix/store/def-github-mux-mcp-1.0.0/bin/github-mux-mcp"
    assert json.loads(entry["env"]["E2E_MCP_PACKAGE_ARGS"]) == [
        "--config", "/nix/store/def-github-mux-mcp-1.0.0/share/github-mux-mcp/config.json",
        "--x"]
    assert "timeout" not in entry


def test_a_failed_build_fails_setup_and_registers_nothing(arm, arm_mcp, monkeypatch):
    claude, run, _ = arm
    monkeypatch.setenv("FAKE_NIX_EXIT", "1")
    servers(claude, git_broker={"command": f"{BIN}/git-broker-mcp"})
    with pytest.raises(SystemExit) as exc:
        arm_mcp.main(["git_broker"])
    assert "nix build of the arm's git-broker failed" in str(exc.value)
    assert not (run / "mcp.json").exists()


@pytest.mark.parametrize("entries", [
    {},
    {"git_broker": {"command": "/run/current-system/sw/bin/python3", "args": ["s.py"]}},
])
def test_main_refuses_a_name_that_is_no_packaged_server_of_the_arm(arm, arm_mcp, entries):
    claude, run, log = arm
    servers(claude, **entries)
    with pytest.raises(SystemExit) as exc:
        arm_mcp.main(["git_broker"])
    assert "git_broker" in str(exc.value)
    assert not log.exists()
    assert not (run / "mcp.json").exists()
