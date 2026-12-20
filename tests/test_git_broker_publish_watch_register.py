"""MCP registration for the git-broker-publish-watch scenario."""

from __future__ import annotations

import importlib.util
import json
import pathlib

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "tests/agent-e2e/git-broker-publish-watch/register_mcp.py"

spec = importlib.util.spec_from_file_location("register_mcp", SCRIPT)
reg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reg)

BIN = "/etc/profiles/per-user/jonathan/bin"
ARM = {
    "github": {"type": "stdio", "command": f"{BIN}/github-mux", "args": [], "env": {}, "timeout": 600000},
    "git_broker": {"type": "stdio", "command": f"{BIN}/git-broker-mcp", "args": [], "env": {}, "timeout": 600000},
}
POLICY = {
    "github": {"type": "stdio", "command": "/nix/store/x-github-mux/bin/github-mux", "args": [],
               "env": {"A": "1"}, "timeout": 300000},
    "git_broker": {"type": "stdio", "command": "/nix/store/y-git-broker/bin/git-broker-mcp", "args": [],
                   "env": {}, "timeout": 600000},
}


@pytest.mark.parametrize("name", reg.SERVERS)
def test_policy_entry_is_registered_verbatim_with_the_live_home(tmp_path, name):
    policy = tmp_path / "mcp-servers.json"
    policy.write_text(json.dumps(POLICY))
    out = reg.served_entry(name, ARM, tmp_path / "home", policy)
    assert out == {**POLICY[name], "env": {**POLICY[name]["env"], "HOME": "/home/jonathan"}}


def test_no_policy_file_uses_the_arm_entry_with_projection_paths_under_the_arm_home(tmp_path):
    arm = {"git_broker": {"command": "/run/current-system/sw/bin/python3",
                          "args": ["/home/jonathan/.claude/mcps/git-broker/server.py", "--x"]}}
    out = reg.served_entry("git_broker", arm, tmp_path / "home", tmp_path / "absent")
    assert out["command"] == "/run/current-system/sw/bin/python3"
    assert out["args"] == [f"{tmp_path}/home/.claude/mcps/git-broker/server.py", "--x"]
    assert out["env"]["HOME"] == "/home/jonathan"


def test_a_server_the_arm_lacks_is_not_registered_even_when_the_policy_has_it(tmp_path):
    policy = tmp_path / "mcp-servers.json"
    policy.write_text(json.dumps(POLICY))
    assert reg.served_entry("git_broker", {}, tmp_path / "home", policy) is None
    assert reg.served_entry("github", {}, tmp_path, tmp_path / "absent") is None


def test_policy_lacking_the_server_fails_setup_when_the_arm_wants_it(tmp_path, capsys):
    policy = tmp_path / "mcp-servers.json"
    policy.write_text(json.dumps({"github": POLICY["github"]}))
    with pytest.raises(SystemExit) as exc:
        reg.served_entry("git_broker", ARM, tmp_path / "home", policy)
    assert exc.value.code == 2
    assert f"{policy} has no git_broker entry" in capsys.readouterr().err


def test_main_registers_both_servers_and_names_the_agents_home(tmp_path, monkeypatch):
    """setup.sh hands main() the staged dir it can read; the servers in
    mcp.json are spawned inside the sandbox, where that dir is hidden and the
    agent's HOME (E2E_HOME, the real HOME's path) holds the same files."""
    staged = tmp_path / "run/home"
    (staged / ".claude").mkdir(parents=True)
    arm = {**ARM, "git_broker": {"command": "/home/jonathan/.claude/bin/broker"}}
    (staged / ".claude/mcp-servers.json").write_text(json.dumps(arm))
    monkeypatch.setattr(reg, "POLICY_SERVERS", tmp_path / "absent")
    monkeypatch.setenv("E2E_HOME", "/home/agent")
    reg.main(tmp_path / "run", staged)
    servers = json.loads((tmp_path / "run/mcp.json").read_text())["mcpServers"]
    assert set(servers) == {"github", "git_broker"}
    assert servers["github"]["command"] == f"{BIN}/github-mux"
    assert servers["git_broker"]["command"] == "/home/agent/.claude/bin/broker"


def test_main_writes_nothing_for_an_arm_with_neither_server(tmp_path, monkeypatch):
    staged = tmp_path / "run/home"
    (staged / ".claude").mkdir(parents=True)
    (staged / ".claude/mcp-servers.json").write_text(json.dumps({"other": {"command": "x"}}))
    monkeypatch.setattr(reg, "POLICY_SERVERS", tmp_path / "absent")
    reg.main(tmp_path / "run", staged)
    assert not (tmp_path / "run/mcp.json").exists()
