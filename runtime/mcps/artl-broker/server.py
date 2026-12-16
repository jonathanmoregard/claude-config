#!/usr/bin/env python3
"""ARTL review broker over stdio MCP: one `review` tool.

An ARTL review needs two privileged things: calling the model, and writing
the PR-open gate's records (~/.local/state/claude-pr-open-gate, outside every
sandbox write root). Neither needs a path, an environment or a repository the
agent chose, so this server takes none. The agent names:

- `checkout`: a checkout's top directory under a policy checkoutRoot
  (broker_paths.canonical: absolute, no `..`, not a symlink);
- `capsule`: the review prompt, as text, never a file;
- `from` / `to`: revision-shaped strings; `resume`: a session id this broker
  minted; `model`: one of the policy's.

Unknown fields are refused. Everything else is fixed here or in config.json:
the claude binary, its argv and an environment built from scratch, the
reviewer's working directory (a private directory of the broker's, never the
checkout, so the checkout's git config and project files do not act on it),
the gate's state dir, the verdict files, the caps.

The checkout is resolved by name once: canonical() checks it, open_pinned()
opens it and proves the fd is that inode, and from then on both namespaces
bind the fd at the checkout's path (prepare.py's jail, and the reviewer's,
reviewer_jail). A checkout swapped for a symlink to ~ after the check is not
what git or the reviewer reads.

Git runs only in prepare.py, inside a bubblewrap jail: no network, a cleared
environment, and nothing mounted but the nix store (policy jailReadOnly), the
checkout and its git dirs outside it, read-only. The checkout is the agent's
to write and its config can name programs; whatever git runs there can write
nothing and reach nothing. prepare.py's stdout is parsed into a typed value
before anything is spent (artl_review.parse_prepared): commits by regex, the
top equal to the checkout named. What the jail cannot stop is code planted in
the checkout feeding prepare.py a false diff: a review-robustness gap, not a
sandbox escape, and narrowed by prepare.py's git config overrides.

Calls run concurrently (a thread each), so the blind pair runs in parallel. A
cancelled call kills its reviewer.

    server.py [CONFIG]    CONFIG defaults to config.json beside this file.

Protocol: MCP 2024-11-05 over stdio, JSON-RPC 2.0 line-delimited.
"""
from __future__ import annotations

import json
import os
import pwd
import re
import signal
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent), str(HERE.parents[1] / "hooks")]
import artl_gate as g  # noqa: E402
import artl_review as r  # noqa: E402
from artl_review import Failure  # noqa: E402
from broker_paths import canonical, open_pinned, outside_git_dirs  # noqa: E402

CONFIG_PATH = HERE / "config.json"
TAG = "[artl-broker]"
PREPARE_NAME = "prepare.py"
# Where prepare.py and artl_gate.py sit inside the jail.
JAIL_CODE = Path("/artl")
_POLICY_KEYS = frozenset({
    "version", "claudeExecutable", "bubblewrapExecutable", "gitExecutable", "path",
    "jailReadOnly", "checkoutRoots", "stateDir", "verdictsDir", "workDir", "models",
    "timeoutSec", "prepareTimeoutSec", "maxTurns",
})
_POSITIVE_INTS = ("timeoutSec", "prepareTimeoutSec", "maxTurns")
_ARGS = frozenset({"checkout", "capsule", "from", "to", "resume", "model"})
# A revision as git spells one, never an option: no leading '-', no spaces.
_REV_RE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._/~^@{}+-]{0,199}")
MAX_CAPSULE_CHARS = 200_000

_write_lock = threading.Lock()
_in_flight_lock = threading.Lock()
_in_flight: dict = {}


def _abs(value: object, key: str) -> str:
    if not isinstance(value, str) or not os.path.isabs(value) or ".." in value.split("/"):
        raise RuntimeError(f"policy {key} must be an absolute path")
    return value


def _home() -> Path:
    return Path(pwd.getpwuid(os.getuid()).pw_dir)


def load_policy(path: Path | str) -> dict:
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8")).get("artlBroker")
    except (OSError, ValueError, AttributeError) as exc:
        raise RuntimeError(f"BROKEN safety boundary: broker config {path} is unreadable: "
                           f"{exc}") from exc
    if not isinstance(raw, dict):
        raise RuntimeError("policy must contain an artlBroker object")
    missing, unknown = sorted(_POLICY_KEYS - raw.keys()), sorted(raw.keys() - _POLICY_KEYS)
    if missing or unknown:
        raise RuntimeError(f"policy keys: missing {missing}, unknown {unknown}")
    if raw["version"] != 1:
        raise RuntimeError("unsupported policy version")
    for key in _POSITIVE_INTS:
        if isinstance(raw[key], bool) or not isinstance(raw[key], int) or raw[key] <= 0:
            raise RuntimeError(f"policy {key} must be a positive integer")
    models = raw["models"]
    if not isinstance(models, list) or not models or not all(
            isinstance(m, str) and re.fullmatch(r"[a-z0-9.-]{1,64}", m) for m in models):
        raise RuntimeError("policy models must be a non-empty list of model ids")
    policy = dict(raw)
    for key in ("claudeExecutable", "bubblewrapExecutable", "gitExecutable"):
        policy[key] = _abs(raw[key], key)
    for key in ("path", "jailReadOnly", "checkoutRoots"):
        if not isinstance(raw[key], list) or not raw[key]:
            raise RuntimeError(f"policy {key} must be a non-empty list of absolute paths")
        policy[key] = [_abs(p, key) for p in raw[key]]
    policy["checkoutRoots"] = [Path(os.path.realpath(p)) for p in policy["checkoutRoots"]]
    for key in ("stateDir", "verdictsDir", "workDir"):
        policy[key] = Path(os.path.realpath(_abs(raw[key], key)))
        if any(root == policy[key] or root in policy[key].parents
               for root in policy["checkoutRoots"]):
            raise RuntimeError(f"policy {key} must lie outside every checkout root")
    return policy


def python_executable() -> str:
    """This interpreter, by its real path (inside the nix store on the host)."""
    return os.path.realpath(sys.executable)


def jail_env(policy: dict) -> dict[str, str]:
    """prepare.py's whole environment: git from the policy, no config but the
    checkout's own (which prepare.py overrides), no home."""
    return {"PATH": os.path.dirname(os.path.realpath(policy["gitExecutable"])),
            "LANG": "C.UTF-8", "HOME": "/nonexistent",
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"}


def jail(policy: dict, binds: list[tuple[Path, int]]) -> tuple[list[str], Path]:
    """(the bwrap argv that runs a command in the jail, where the broker's
    code sits inside it). Read-only: the policy's system dirs, BINDS (the
    checkout and its git dirs outside it, each (path, fd from open_pinned),
    bound from the fd at the path) and the two files prepare.py runs."""
    # user, pid and net (mount comes with them), not --unshare-all: ipc, uts
    # and cgroup isolate nothing a git read needs, and asking for them fails
    # under RestrictNamespaces=user mnt pid net, as the e2e broker's unit sets.
    argv = [policy["bubblewrapExecutable"], "--unshare-user", "--unshare-pid",
            "--unshare-net", "--die-with-parent",
            "--new-session", "--clearenv", "--dev", "/dev", "--proc", "/proc"]
    for path in policy["jailReadOnly"]:
        argv += ["--ro-bind", path, path]
    for path, fd in binds:
        argv += ["--ro-bind-fd", str(fd), str(path)]
    argv += ["--ro-bind", os.path.realpath(HERE / PREPARE_NAME), str(JAIL_CODE / PREPARE_NAME),
             "--ro-bind", os.path.realpath(Path(g.__file__)), str(JAIL_CODE / "artl_gate.py")]
    for key, value in jail_env(policy).items():
        argv += ["--setenv", key, value]
    return argv + ["--chdir", "/", "--"], JAIL_CODE


def run_prepare(policy: dict, top: str, top_fd: int, req: dict, prev: dict) -> dict:
    """prepare.py's typed output for TOP (pinned as TOP_FD), run in the jail,
    which binds the checkout and its git dirs from fds the broker pinned."""
    fds = []
    try:
        try:
            for path, ident in outside_git_dirs(Path(top), _home(),
                                                within=policy["checkoutRoots"], repo_fd=top_fd):
                fds.append((path, open_pinned(path, ident)))
        except RuntimeError as e:
            raise Failure(2, f"checkout: {e}") from None
        prefix, code = jail(policy, [(Path(top), top_fd), *fds])
        argv = [*prefix, python_executable(), "-I", "-S", str(code / PREPARE_NAME), top,
                *r.prepare_args(req.get("from"), req.get("to"), prev, bool(prev))]
        try:
            proc = subprocess.run(argv, capture_output=True, env=jail_env(policy),
                                  stdin=subprocess.DEVNULL, timeout=policy["prepareTimeoutSec"],
                                  pass_fds=[top_fd, *(fd for _, fd in fds)])
        except subprocess.TimeoutExpired:
            raise Failure(2, f"preparing the range took over {policy['prepareTimeoutSec']}s") \
                from None
        except OSError as e:
            raise Failure(2, f"BROKEN safety boundary: cannot start the jail: {e}") from None
    finally:
        for _, fd in fds:
            os.close(fd)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace").strip()[-2000:]
        raise Failure(2, err.removeprefix("prepare: ") or f"prepare.py exited {proc.returncode}")
    return r.parse_prepared(proc.stdout, top)


def reviewer_jail(policy: dict, top: Path, fd: int) -> list[str]:
    """The bwrap argv the reviewer runs under: the host as it is, but the
    checkout root holding TOP is a fresh tmpfs with only TOP in it, bound
    read-only from FD (open_pinned). The reviewer's rules, --add-dir and
    prompt name TOP by path, and the agent can swap that path for a symlink
    to ~ before claude starts; here it can only be the inode checked, and the
    bind's destination runs through no directory the agent writes. User and
    mount namespaces only (the e2e unit's RestrictNamespaces allows those);
    no --new-session, so killpg on the run still reaches claude."""
    root = min((r for r in policy["checkoutRoots"] if r in top.parents),
               key=lambda r: len(r.parts))
    return [policy["bubblewrapExecutable"], "--dev-bind", "/", "/", "--tmpfs", str(root),
            "--ro-bind-fd", str(fd), str(top), "--die-with-parent", "--"]


def _private_dir(path: Path) -> Path:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise Failure(2, f"BROKEN safety boundary: {path} is not a private directory of this user")
    return path


def reviewer_env(policy: dict) -> dict[str, str]:
    # Built from scratch: no caller tokens, sockets or redirections reach the
    # reviewer. `claude -p` authenticates with the subscription credentials file.
    user = pwd.getpwuid(os.getuid()).pw_name
    return {"HOME": str(_home()), "USER": user, "LOGNAME": user,
            "PATH": ":".join(policy["path"]), "LANG": "C.UTF-8"}


def _validate(args: object, policy: dict) -> dict:
    if not isinstance(args, dict):
        raise Failure(2, "arguments must be an object")
    unexpected = sorted(set(args) - _ARGS)
    if unexpected:
        raise Failure(2, f"unexpected fields: {', '.join(unexpected)} (the tool takes "
                         f"{', '.join(sorted(_ARGS))})")
    capsule = args.get("capsule")
    if not isinstance(capsule, str) or not capsule.strip() or len(capsule) > MAX_CAPSULE_CHARS:
        raise Failure(2, f"capsule must be the review prompt as text, up to "
                         f"{MAX_CAPSULE_CHARS} characters")
    if not g.is_review_prompt(capsule):
        raise Failure(2, "CONSULT and VALIDATION dispatches are not reviews; use the Agent tool")
    for key in ("from", "to"):
        value = args.get(key)
        if value is not None and not (isinstance(value, str) and _REV_RE.fullmatch(value)):
            raise Failure(2, f"{key} must be a commit or ref name, not an option or a path")
    model = args.get("model", policy["models"][0])
    if model not in policy["models"]:
        raise Failure(2, f"model must be one of: {', '.join(policy['models'])}")
    resume = args.get("resume")
    if resume is not None and not g.safe_id(resume):
        raise Failure(2, f"no reviewer session {resume!r} was launched here")
    return {"checkout": args.get("checkout"), "capsule": capsule, "from": args.get("from"),
            "to": args.get("to"), "resume": resume, "model": model}


def review(args: object, policy: dict, started=None) -> dict:
    req = _validate(args, policy)
    try:
        top, ident = canonical(req["checkout"], _home(), within=policy["checkoutRoots"])
    except RuntimeError as e:
        raise Failure(2, f"checkout: {e}") from None
    prev = r.previous(policy["stateDir"] / "advisors", req["resume"], req["from"], str(top))
    # From here on the checkout is this fd, never its name (reviewer_jail).
    try:
        fd = open_pinned(top, ident)
    except RuntimeError as e:
        raise Failure(2, f"checkout: {e}") from None
    try:
        prepared = run_prepare(policy, str(top), fd, req, prev)
        cwd = str(_private_dir(policy["workDir"]))
        env = reviewer_env(policy)

        def launch(model: str, prompt: str) -> dict:
            argv = r.advisor_argv(policy["claudeExecutable"], model, policy["maxTurns"],
                                  req["resume"], prepared["top"])
            run = r.run_once([*reviewer_jail(policy, top, fd), *argv], prompt, cwd, env,
                             policy["timeoutSec"], started, pass_fds=(fd,))
            if run["status"] == "stalled":
                print(f"{TAG} reviewer timed out after {policy['timeoutSec']}s", file=sys.stderr)
            return run

        return r.conduct(capsule=req["capsule"], prepared=prepared, prev=prev,
                         resume=req["resume"], state=policy["stateDir"],
                         verdicts=policy["verdictsDir"], model=req["model"], launch=launch)
    finally:
        os.close(fd)


def tools_list() -> list[dict]:
    s = {"type": "string"}
    return [{
        "name": "review",
        "description": (
            "Runs one ARTL close-out reviewer (a read-only advisor) on a commit range of a "
            "checkout and records its verdict for the PR-open gate. `checkout` is the "
            "checkout's top directory (absolute, under ~/Repos or ~/worktrees); `capsule` "
            "is the review prompt text; the range is `from`..`to` (default: where the "
            "branch leaves its base, to HEAD), and its diff is added to the prompt. "
            "`resume` (a session_id this tool returned) runs that reviewer's next round "
            "over the commits since its last one. Returns the verdict, its session_id and "
            "the range it counts for. Blocks until the reviewer finishes (up to ~20 min)."),
        "inputSchema": {"type": "object", "additionalProperties": False,
                        "required": ["checkout", "capsule"],
                        "properties": {"checkout": s, "capsule": s, "from": s, "to": s,
                                       "resume": s, "model": s}},
    }]


# --- stdio MCP ------------------------------------------------------------------

class _InFlight:
    __slots__ = ("cancelled", "procs")

    def __init__(self) -> None:
        self.cancelled = False
        self.procs: list = []


def _respond(msg_id, result=None, error=None) -> None:
    out: dict = {"jsonrpc": "2.0", "id": msg_id}
    out["error" if error is not None else "result"] = error if error is not None else result
    with _write_lock:
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()


def _kill(proc) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):  # arftl-allow: swallowed-exception (already gone)
        pass


def _call(msg_id, params: dict, config: Path, rec: _InFlight) -> None:
    def started(proc) -> None:
        rec.procs.append(proc)
        if rec.cancelled:
            _kill(proc)

    try:
        if params.get("name") != "review":
            result = None
            error = {"code": -32601, "message": f"Unknown tool: {params.get('name')}"}
        else:
            out = review(params.get("arguments") or {}, load_policy(config), started)
            result, error = {"content": [{"type": "text", "text": json.dumps(out)}]}, None
    except Failure as e:
        result, error = {"content": [{"type": "text", "text": f"ERROR ({e.code}): {e}"}],
                         "isError": True}, None
    except Exception as e:  # noqa: BLE001 -- every failure is the caller's answer
        result, error = {"content": [{"type": "text", "text": f"ERROR: {e}"}],
                         "isError": True}, None
    with _in_flight_lock:
        _in_flight.pop(msg_id, None)
    if not rec.cancelled:
        _respond(msg_id, result=result, error=error)


def _handle(msg: dict, config: Path) -> None:
    method, msg_id, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method == "initialize":
        _respond(msg_id, result={"protocolVersion": "2024-11-05",
                                 "capabilities": {"tools": {"listChanged": False}},
                                 "serverInfo": {"name": "artl-broker", "version": "1.0.0"}})
    elif method == "tools/list":
        _respond(msg_id, result={"tools": tools_list()})
    elif method == "notifications/cancelled":
        with _in_flight_lock:
            rec = _in_flight.get(params.get("requestId"))
        if rec is not None:
            rec.cancelled = True
            for proc in list(rec.procs):
                _kill(proc)
    elif method == "tools/call" and msg_id is not None:
        with _in_flight_lock:
            if msg_id in _in_flight:
                rec = None
            else:
                rec = _in_flight[msg_id] = _InFlight()
        if rec is None:
            _respond(msg_id, error={"code": -32600, "message": f"Request id {msg_id} already in flight"})
            return
        threading.Thread(target=_call, args=(msg_id, params, config, rec), daemon=True).start()
    elif msg_id is not None and not str(method).startswith("notifications/"):
        _respond(msg_id, error={"code": -32601, "message": f"Method not found: {method}"})


def main(argv: list[str]) -> None:
    config = Path(argv[0]) if argv else CONFIG_PATH
    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if isinstance(msg, dict):
            try:
                _handle(msg, config)
            except Exception as e:  # noqa: BLE001
                print(f"{TAG} unhandled error: {e}", file=sys.stderr)
    # stdin closed: let calls in flight answer, as the other brokers do.
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        with _in_flight_lock:
            if not _in_flight:
                return
        time.sleep(0.05)


if __name__ == "__main__":
    main(sys.argv[1:])
