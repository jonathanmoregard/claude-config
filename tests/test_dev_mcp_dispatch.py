"""The one fixed dev-MCP command: DEV_MCP_PROFILE picks an entry of a fixed table."""

from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import subprocess
import sys

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
DISPATCH = ROOT / "runtime/scripts/dev-mcp/dispatch.py"
LIB = ROOT / "tests/agent-e2e/_lib/mcp_stub.py"
OURS = ("DEV_MCP_PROFILE", "DEV_MCP_REPO", "DEV_MCP_TOOLS",
        "E2E_RUN", "E2E_MCP_STUB", "E2E_MCP_STUB_ARGS",
        "E2E_MCP_PACKAGE", "E2E_MCP_PACKAGE_ARGS")

ECHO = "import json, sys\nprint(json.dumps(sys.argv))\n"
INIT_STUB = """\
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {
            "protocolVersion": msg["params"]["protocolVersion"],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "stub", "version": "0"}}}) + "\\n")
        sys.stdout.flush()
"""
# The interpreter constant swapped for this one, and the store root for the
# one given, so an accepted exec runs on hosts without /run/current-system or
# a writable /nix/store; everything else is the real main().
PATCHED_MAIN = (
    "import importlib.util, sys\n"
    "spec = importlib.util.spec_from_file_location('dispatch', sys.argv[1])\n"
    "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)\n"
    "mod.PYTHON = sys.executable\n"
    "mod.NIX_STORE = sys.argv[2] if len(sys.argv) > 2 else mod.NIX_STORE\n"
    "mod.main()\n")


def load():
    spec = importlib.util.spec_from_file_location("dev_mcp_dispatch", DISPATCH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def child_env(**env):
    base = {k: v for k, v in os.environ.items() if k not in OURS}
    return {**base, **{k: str(v) for k, v in env.items() if v is not None}}


def dispatch(patched=False, input=None, store=None, **env):
    argv = ([sys.executable, "-c", PATCHED_MAIN, str(DISPATCH),
             *([str(store)] if store else [])] if patched
            else [sys.executable, str(DISPATCH)])
    return subprocess.run(argv, env=child_env(**env), input=input,
                          capture_output=True, text=True, timeout=30)


def refused(out, needle):
    assert out.returncode == 2
    assert out.stdout == ""
    assert out.stderr.startswith("dev-mcp dispatch: ")
    assert needle in out.stderr


@pytest.fixture
def run(tmp_path):
    d = tmp_path / "run"
    (d / "bin").mkdir(parents=True)
    return d


def stub_env(run, stub, args=None):
    return {"DEV_MCP_PROFILE": "e2e-stub", "E2E_RUN": run, "E2E_MCP_STUB": stub,
            "E2E_MCP_STUB_ARGS": args}


# --- profile selection -------------------------------------------------------

def test_refuses_without_a_profile():
    refused(dispatch(), "DEV_MCP_PROFILE")


def test_refuses_an_unknown_profile():
    refused(dispatch(DEV_MCP_PROFILE="anything"), "unknown profile")


def test_the_profile_table_is_fixed():
    assert sorted(load().PROFILES) == ["e2e-package", "e2e-stub", "llmux"]


# --- e2e-stub ----------------------------------------------------------------

def test_e2e_stub_execs_the_fixed_interpreter_on_the_target(run):
    stub = run / "bin" / "s"
    stub.write_text(ECHO)
    argv = load().resolve(stub_env(run, stub, json.dumps(["--config", "a b.json"])))
    assert argv == ["/run/current-system/sw/bin/python3", str(stub.resolve()),
                    "--config", "a b.json"]


def test_e2e_stub_runs_a_stub_inside_the_run_dir(run):
    stub = run / "bin" / "s"
    stub.write_text(ECHO)
    out = dispatch(patched=True, **stub_env(run, stub, json.dumps(["-x", "y"])))
    assert out.returncode == 0, out.stderr
    assert json.loads(out.stdout)[1:] == ["-x", "y"]


def test_e2e_stub_stdio_round_trips_an_mcp_initialize(run):
    stub = run / "bin" / "init-stub"
    stub.write_text(INIT_STUB)
    req = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
           "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                      "clientInfo": {"name": "t", "version": "0"}}}
    out = dispatch(patched=True, input=json.dumps(req) + "\n", **stub_env(run, stub))
    assert out.returncode == 0, out.stderr
    reply = json.loads(out.stdout.splitlines()[0])
    assert reply["id"] == 1
    assert reply["result"]["serverInfo"]["name"] == "stub"


def test_e2e_stub_refuses_a_target_outside_the_run_dir(run, tmp_path):
    (tmp_path / "elsewhere.py").write_text(ECHO)
    refused(dispatch(**stub_env(run, tmp_path / "elsewhere.py")), "outside")


def test_e2e_stub_refuses_a_dotdot_escape(run, tmp_path):
    (tmp_path / "elsewhere.py").write_text(ECHO)
    refused(dispatch(**stub_env(run, run / "bin" / ".." / ".." / "elsewhere.py")), "outside")


def test_e2e_stub_refuses_a_symlink_leading_out_of_the_run_dir(run, tmp_path):
    real = tmp_path / "elsewhere.py"
    real.write_text(ECHO)
    (run / "bin" / "link").symlink_to(real)
    refused(dispatch(**stub_env(run, run / "bin" / "link")), "outside")


def test_e2e_stub_refuses_a_sibling_sharing_the_run_dir_prefix(run, tmp_path):
    sibling = tmp_path / "run-other"
    sibling.mkdir()
    (sibling / "s.py").write_text(ECHO)
    refused(dispatch(**stub_env(run, sibling / "s.py")), "outside")


def test_e2e_stub_refuses_a_missing_target(run):
    refused(dispatch(**stub_env(run, run / "bin" / "nope")), "not a file")


def test_e2e_stub_refuses_a_directory_target(run):
    refused(dispatch(**stub_env(run, run / "bin")), "not a file")


def test_e2e_stub_refuses_when_no_target_is_named(run):
    refused(dispatch(**stub_env(run, None)), "E2E_MCP_STUB is not set")


def test_e2e_stub_refuses_when_no_run_dir_is_set(run):
    (run / "bin" / "s").write_text(ECHO)
    refused(dispatch(**stub_env(None, run / "bin" / "s")), "E2E_RUN is not set")


@pytest.mark.parametrize("bad", ["not json", '"--flag"', "[1, 2]", '{"a": 1}'])
def test_e2e_stub_refuses_args_that_are_not_a_json_list_of_strings(run, bad):
    (run / "bin" / "s").write_text(ECHO)
    refused(dispatch(**stub_env(run, run / "bin" / "s", bad)), "E2E_MCP_STUB_ARGS")


# --- e2e-package -------------------------------------------------------------

@pytest.fixture
def store(tmp_path, monkeypatch):
    """A stand-in /nix/store holding one package, git-broker-mcp."""
    root = tmp_path / "store"
    (root / "abc-git-broker-mcp-1.2.0" / "bin").mkdir(parents=True)
    binary = root / "abc-git-broker-mcp-1.2.0" / "bin" / "git-broker-mcp"
    binary.write_text("#!" + sys.executable + "\n" + ECHO)
    binary.chmod(0o755)
    mod = load()
    monkeypatch.setattr(mod, "NIX_STORE", str(root))
    return mod, root, binary


def package_env(binary, args=None):
    return {"DEV_MCP_PROFILE": "e2e-package", "E2E_MCP_PACKAGE": str(binary),
            "E2E_MCP_PACKAGE_ARGS": args}


def refuses(mod, env, message):
    with pytest.raises(mod.Refused) as exc:
        mod.resolve({k: v for k, v in env.items() if v is not None})
    assert message in str(exc.value)


def test_e2e_package_execs_the_store_binary_with_its_args(store):
    mod, _, binary = store
    argv = mod.resolve(package_env(binary, json.dumps(["--config", "a b.json"])))
    assert argv == [str(binary), "--config", "a b.json"]


def test_e2e_package_without_args_execs_the_binary_alone(store):
    mod, _, binary = store
    assert mod.resolve({"DEV_MCP_PROFILE": "e2e-package",
                        "E2E_MCP_PACKAGE": str(binary)}) == [str(binary)]


def test_e2e_package_follows_an_out_link_into_the_store(store, tmp_path):
    """The build's out-link sits in the run dir; the store path is what runs."""
    mod, root, binary = store
    (tmp_path / "result").symlink_to(root / "abc-git-broker-mcp-1.2.0")
    assert mod.resolve(package_env(tmp_path / "result" / "bin" / "git-broker-mcp")) == [
        str(binary)]


def test_e2e_package_runs_the_binary_with_stdio_untouched(store):
    _, root, binary = store
    out = dispatch(patched=True, store=root, **package_env(binary, json.dumps(["-x", "y"])))
    assert out.returncode == 0, out.stderr
    assert json.loads(out.stdout)[1:] == ["-x", "y"]


def test_e2e_package_production_store_is_the_nix_store():
    assert load().NIX_STORE == "/nix/store"


def test_e2e_package_refuses_a_binary_outside_the_store(store, tmp_path):
    mod, root, _ = store
    (tmp_path / "pkg" / "bin").mkdir(parents=True)
    (tmp_path / "pkg" / "bin" / "git-broker-mcp").write_text("")
    refuses(mod, package_env(tmp_path / "pkg" / "bin" / "git-broker-mcp"),
            f"is not a {root}/<package>/bin/<name>-mcp")


def test_e2e_package_refuses_a_store_symlink_leading_out_of_the_store(store, tmp_path):
    mod, root, _ = store
    (tmp_path / "pkg" / "bin").mkdir(parents=True)
    (tmp_path / "pkg" / "bin" / "evil-mcp").write_text("")
    (root / "def-evil-mcp" / "bin").mkdir(parents=True)
    (root / "def-evil-mcp" / "bin" / "evil-mcp").symlink_to(tmp_path / "pkg/bin/evil-mcp")
    refuses(mod, package_env(root / "def-evil-mcp" / "bin" / "evil-mcp"),
            f"is not a {root}/<package>/bin/<name>-mcp")


@pytest.mark.parametrize("rel", [
    "abc-git-broker-mcp-1.2.0/git-broker-mcp",
    "abc-git-broker-mcp-1.2.0/share/bin/git-broker-mcp",
    "abc-git-broker-mcp-1.2.0/bin/node",
    "bin/git-broker-mcp",
])
def test_e2e_package_refuses_anything_but_a_package_bin_named_mcp(store, rel):
    mod, root, _ = store
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("")
    refuses(mod, package_env(target), f"is not a {root}/<package>/bin/<name>-mcp")


def test_e2e_package_refuses_a_missing_binary(store):
    mod, root, _ = store
    refuses(mod, package_env(root / "abc-git-broker-mcp-1.2.0" / "bin" / "nope-mcp"),
            "is not a file")


def test_e2e_package_refuses_a_directory(store):
    mod, root, _ = store
    (root / "abc-git-broker-mcp-1.2.0" / "bin" / "dir-mcp").mkdir()
    refuses(mod, package_env(root / "abc-git-broker-mcp-1.2.0" / "bin" / "dir-mcp"),
            "is not a file")


def test_e2e_package_refuses_when_no_binary_is_named(store):
    mod, _, _ = store
    refuses(mod, {"DEV_MCP_PROFILE": "e2e-package"}, "E2E_MCP_PACKAGE is not set")


@pytest.mark.parametrize("bad", ["not json", '"--flag"', "[1, 2]", '{"a": 1}'])
def test_e2e_package_refuses_args_that_are_not_a_json_list_of_strings(store, bad):
    mod, _, binary = store
    refuses(mod, package_env(binary, bad), "E2E_MCP_PACKAGE_ARGS must be a JSON list of strings")


def test_e2e_package_refusal_reaches_stderr_and_exit_code(tmp_path):
    (tmp_path / "bin").mkdir()
    (tmp_path / "bin" / "x-mcp").write_text("")
    refused(dispatch(**package_env(tmp_path / "bin" / "x-mcp")),
            "is not a /nix/store/<package>/bin/<name>-mcp")


# --- llmux -------------------------------------------------------------------

def fake_gdocs(root: pathlib.Path) -> pathlib.Path:
    repo = root / "gdocs-review-mcp"
    (repo / ".git").mkdir(parents=True)
    (repo / ".venv" / "bin").mkdir(parents=True)
    (repo / ".venv" / "bin" / "python").write_text("")
    (repo / "mockdocs").mkdir()
    (repo / "mockdocs" / "serve.py").write_text("")
    return repo


def add_worktree(repo: pathlib.Path, wt: pathlib.Path, gitdir_line=None,
                 venv=True) -> pathlib.Path:
    admin = repo / ".git" / "worktrees" / wt.name
    admin.mkdir(parents=True)
    (admin / "commondir").write_text("../..\n")
    if venv:
        (wt / ".venv" / "bin").mkdir(parents=True)
        (wt / ".venv" / "bin" / "python").write_text("")
    (wt / "mockdocs").mkdir(parents=True)
    (wt / "mockdocs" / "serve.py").write_text("")
    (wt / ".git").write_text(f"gitdir: {gitdir_line or admin}\n")
    return wt


@pytest.fixture
def llmux(tmp_path, monkeypatch):
    mod = load()
    repo = fake_gdocs(tmp_path)
    monkeypatch.setattr(mod, "GDOCS_REPO", str(repo))
    return mod, repo


def llmux_env(repo, tools="docs docs_preview"):
    return {"DEV_MCP_PROFILE": "llmux", "DEV_MCP_REPO": str(repo), "DEV_MCP_TOOLS": tools}


def expected(repo, *tools):
    return [f"{repo}/.venv/bin/python", f"{repo}/mockdocs/serve.py",
            "--transport", "stdio", "--single-user", "--tools", *tools]


def test_llmux_execs_the_mockdocs_server_of_the_repo(llmux):
    mod, repo = llmux
    assert mod.resolve(llmux_env(repo)) == expected(repo, "docs", "docs_preview")


def test_llmux_takes_tools_as_a_json_list(llmux):
    mod, repo = llmux
    assert mod.resolve(llmux_env(repo, '["docs"]')) == expected(repo, "docs")


def test_llmux_accepts_a_symlink_to_the_repo(llmux, tmp_path):
    mod, repo = llmux
    link = tmp_path / "link"
    link.symlink_to(repo)
    assert mod.resolve(llmux_env(link)) == expected(repo, "docs", "docs_preview")


def test_llmux_accepts_a_worktree_of_the_repo(llmux, tmp_path):
    mod, repo = llmux
    wt = add_worktree(repo, tmp_path / "wt")
    assert mod.resolve(llmux_env(wt)) == expected(wt, "docs", "docs_preview")


def test_llmux_worktree_without_a_venv_borrows_the_main_checkouts_python(llmux, tmp_path):
    mod, repo = llmux
    wt = add_worktree(repo, tmp_path / "wt", venv=False)
    assert mod.resolve(llmux_env(wt)) == [f"{repo}/.venv/bin/python",
                                          *expected(wt, "docs", "docs_preview")[1:]]


def test_llmux_worktree_with_its_own_venv_uses_it(llmux, tmp_path):
    mod, repo = llmux
    wt = add_worktree(repo, tmp_path / "wt")
    assert mod.resolve(llmux_env(wt))[0] == f"{wt}/.venv/bin/python"


def test_llmux_refuses_a_worktree_when_no_venv_exists_anywhere(llmux, tmp_path):
    mod, repo = llmux
    (repo / ".venv" / "bin" / "python").unlink()
    wt = add_worktree(repo, tmp_path / "wt", venv=False)
    with pytest.raises(mod.Refused) as exc:
        mod.resolve(llmux_env(wt))
    assert str(exc.value) == f"{wt}/.venv/bin/python is not a file"


def test_llmux_accepts_a_worktree_with_a_relative_gitdir(llmux, tmp_path):
    mod, repo = llmux
    wt = tmp_path / "wt"
    add_worktree(repo, wt, gitdir_line="../gdocs-review-mcp/.git/worktrees/wt")
    assert mod.resolve(llmux_env(wt)) == expected(wt, "docs", "docs_preview")


def test_llmux_refuses_another_repo(llmux, tmp_path):
    mod, _ = llmux
    other = fake_gdocs(tmp_path / "elsewhere")
    with pytest.raises(mod.Refused, match="or a worktree of it"):
        mod.resolve(llmux_env(other))


def test_llmux_refuses_a_worktree_of_another_repo(llmux, tmp_path):
    mod, _ = llmux
    other = fake_gdocs(tmp_path / "elsewhere")
    wt = add_worktree(other, tmp_path / "wt")
    with pytest.raises(mod.Refused, match="or a worktree of it"):
        mod.resolve(llmux_env(wt))


def test_llmux_refuses_a_subdirectory_of_the_repo(llmux):
    mod, repo = llmux
    with pytest.raises(mod.Refused, match="or a worktree of it"):
        mod.resolve(llmux_env(repo / "mockdocs"))


def test_llmux_refuses_without_a_repo(llmux):
    mod, _ = llmux
    with pytest.raises(mod.Refused) as exc:
        mod.resolve({"DEV_MCP_PROFILE": "llmux", "DEV_MCP_TOOLS": "docs"})
    assert str(exc.value) == "DEV_MCP_REPO is not set"


@pytest.mark.parametrize("tools", ["", "  ", "[]", "--evil", "docs --evil", '["a b"]',
                                   "[1]", "{}", "docs;rm"])
def test_llmux_refuses_tools_that_are_not_plain_names(llmux, tools):
    mod, repo = llmux
    with pytest.raises(mod.Refused, match="DEV_MCP_TOOLS"):
        mod.resolve(llmux_env(repo, tools))


def test_llmux_refuses_a_repo_without_its_venv(llmux):
    mod, repo = llmux
    (repo / ".venv" / "bin" / "python").unlink()
    with pytest.raises(mod.Refused) as exc:
        mod.resolve(llmux_env(repo))
    assert str(exc.value) == f"{repo}/.venv/bin/python is not a file"


def test_llmux_production_constant_is_the_real_checkout():
    assert load().GDOCS_REPO == "/home/jonathan/Repos/gdocs-review-mcp"


def test_llmux_refusal_reaches_stderr_and_exit_code(tmp_path):
    other = fake_gdocs(tmp_path)
    refused(dispatch(**llmux_env(other)),
            f"DEV_MCP_REPO {other} is not /home/jonathan/Repos/gdocs-review-mcp or a worktree of it")


# --- the scenario helper -----------------------------------------------------

def load_helper():
    spec = importlib.util.spec_from_file_location("mcp_stub", LIB)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def write_entry(run, *argv, served=None, policy=None, monkeypatch):
    mod = load_helper()
    monkeypatch.setattr(mod, "POLICY", policy if policy is not None else run / "no-policy.json")
    monkeypatch.setenv("E2E_RUN", str(run))
    if served is not None:
        monkeypatch.setenv("DEV_MCP_DISPATCH_SERVED", str(served))
    else:
        monkeypatch.delenv("DEV_MCP_DISPATCH_SERVED", raising=False)
    monkeypatch.setattr(sys, "argv", ["mcp_stub.py", *argv])
    mod.main()
    return json.loads((run / "mcp.json").read_text())["mcpServers"]


def policy_allowing(tmp_path, *argvs):
    policy = tmp_path / "50-mcp.json"
    policy.write_text(json.dumps({"allowManagedMcpServersOnly": True,
                                  "allowedMcpServers": [{"serverCommand": a} for a in argvs]}))
    return policy


def test_helper_writes_the_fixed_dispatcher_entry(run, tmp_path, monkeypatch):
    served = tmp_path / "served" / "dispatch.py"
    served.parent.mkdir()
    served.write_text("")
    stub = run / "bin" / "s"
    entry = write_entry(run, "vault", str(stub), "--", "-x", "y", served=served,
                        monkeypatch=monkeypatch)["vault"]
    assert entry["type"] == "stdio"
    assert entry["command"] == "/run/current-system/sw/bin/python3"
    assert entry["args"] == [str(served)]
    assert entry["env"]["DEV_MCP_PROFILE"] == "e2e-stub"
    assert entry["env"]["E2E_RUN"] == str(run)
    assert entry["env"]["E2E_MCP_STUB"] == str(stub)
    assert json.loads(entry["env"]["E2E_MCP_STUB_ARGS"]) == ["-x", "y"]


def test_helper_falls_back_to_this_checkouts_dispatcher(run, tmp_path, monkeypatch):
    servers = write_entry(run, "vault", str(run / "bin" / "s"), served=tmp_path / "absent.py",
                          monkeypatch=monkeypatch)
    assert servers["vault"]["args"] == [str(DISPATCH)]


def test_helper_merges_extra_env_and_keeps_earlier_servers(run, tmp_path, monkeypatch):
    absent = tmp_path / "absent.py"
    write_entry(run, "a", str(run / "bin" / "a"), served=absent, monkeypatch=monkeypatch)
    servers = write_entry(run, "b", str(run / "bin" / "b"), "--env", "K=v=w", served=absent,
                          monkeypatch=monkeypatch)
    assert set(servers) == {"a", "b"}
    assert servers["b"]["env"]["K"] == "v=w"
    assert "E2E_MCP_STUB_ARGS" not in servers["b"]["env"]
    assert "timeout" not in servers["b"]


def test_helper_sets_a_timeout(run, tmp_path, monkeypatch):
    servers = write_entry(run, "a", str(run / "bin" / "a"), "--timeout", "600000",
                          served=tmp_path / "absent.py", monkeypatch=monkeypatch)
    assert servers["a"]["timeout"] == 600000


def test_helper_fails_instead_of_falling_back_when_the_policy_exists(run, tmp_path, monkeypatch):
    policy = policy_allowing(tmp_path)
    with pytest.raises(SystemExit) as exc:
        write_entry(run, "vault", str(run / "bin" / "s"), served=tmp_path / "absent.py",
                    policy=policy, monkeypatch=monkeypatch)
    assert str(exc.value) == (f"{policy} exists but the served dispatcher {tmp_path}/absent.py "
                              "does not; the local one would never match the allowlist")
    assert not (run / "mcp.json").exists()


def served_file(tmp_path, profiles=("e2e-stub", "e2e-package")):
    served = tmp_path / "served" / "dispatch.py"
    served.parent.mkdir()
    served.write_text(f"PROFILES = {dict.fromkeys(profiles)!r}\n")
    return served


def test_helper_fails_when_the_served_dispatcher_lacks_the_profile(run, tmp_path, monkeypatch):
    """A row only this checkout has would be refused at spawn, after setup
    reported success: fail setup instead."""
    served = served_file(tmp_path, profiles=("e2e-stub", "llmux"))
    policy = policy_allowing(tmp_path, ["/run/current-system/sw/bin/python3", str(served)])
    mod = load_helper()
    monkeypatch.setattr(mod, "POLICY", policy)
    monkeypatch.setenv("E2E_RUN", str(run))
    monkeypatch.setenv("DEV_MCP_DISPATCH_SERVED", str(served))
    with pytest.raises(SystemExit) as exc:
        mod.register("git_broker", {"DEV_MCP_PROFILE": "e2e-package"})
    assert str(exc.value) == (f"the served dispatcher {served} has no profile 'e2e-package' "
                              "(it has: e2e-stub, llmux); it only serves what has merged")
    assert not (run / "mcp.json").exists()


def test_register_writes_any_profiles_entry_with_its_timeout(run, tmp_path, monkeypatch):
    mod = load_helper()
    monkeypatch.setattr(mod, "POLICY", run / "no-policy.json")
    monkeypatch.setenv("E2E_RUN", str(run))
    monkeypatch.setenv("DEV_MCP_DISPATCH_SERVED", str(tmp_path / "absent.py"))
    env = {"DEV_MCP_PROFILE": "e2e-package", "E2E_MCP_PACKAGE": "/nix/store/p/bin/x-mcp"}
    mod.register("git_broker", env, 600000)
    entry = json.loads((run / "mcp.json").read_text())["mcpServers"]["git_broker"]
    assert entry == {"type": "stdio", "command": "/run/current-system/sw/bin/python3",
                     "args": [str(DISPATCH)], "env": env, "timeout": 600000}


def test_helper_registers_when_the_policy_allows_its_argv(run, tmp_path, monkeypatch):
    served = served_file(tmp_path)
    policy = policy_allowing(tmp_path, ["/other"], ["/run/current-system/sw/bin/python3", str(served)])
    servers = write_entry(run, "vault", str(run / "bin" / "s"), served=served, policy=policy,
                          monkeypatch=monkeypatch)
    assert servers["vault"]["args"] == [str(served)]


@pytest.mark.parametrize("allowed", [
    [],
    [["/run/current-system/sw/bin/python3", "/elsewhere/dispatch.py"]],
    [["/usr/bin/python3", "SERVED"]],
    [["/run/current-system/sw/bin/python3", "SERVED", "--extra"]],
])
def test_helper_fails_when_the_policy_lacks_its_argv(run, tmp_path, monkeypatch, allowed):
    served = served_file(tmp_path)
    policy = policy_allowing(tmp_path, *[[str(served) if a == "SERVED" else a for a in argv]
                                         for argv in allowed])
    with pytest.raises(SystemExit) as exc:
        write_entry(run, "vault", str(run / "bin" / "s"), served=served, policy=policy,
                    monkeypatch=monkeypatch)
    message = str(exc.value)
    assert str(policy) in message
    assert f"/run/current-system/sw/bin/python3 {served}" in message
    assert not (run / "mcp.json").exists()


def test_helper_fails_on_an_unparseable_policy(run, tmp_path, monkeypatch):
    policy = tmp_path / "50-mcp.json"
    policy.write_text("not json")
    with pytest.raises(SystemExit) as exc:
        write_entry(run, "vault", str(run / "bin" / "s"), served=served_file(tmp_path),
                    policy=policy, monkeypatch=monkeypatch)
    assert str(policy) in str(exc.value)
    assert not (run / "mcp.json").exists()
