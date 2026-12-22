"""Stand-in for the harness's agent runner CLI.

argv: LOG, CACHE, then the caller's arguments
(`run --role generator|evaluator --prompt P --spec S --workdir D`).
Every call is appended to LOG as {"argv": [...], "role", "spec"}. The
generator copies CACHE/<spec-id>/ into the work dir (a canned generation);
the evaluator passes when the work dir holds that generation. Installed by
setup.sh as $E2E_BIN/genagent. Nothing here reaches a model or the network.
"""
import argparse
import json
import os
import pathlib
import shutil
import sys
import time


def main(log, cache, args):
    ap = argparse.ArgumentParser(prog="genagent")
    sub = ap.add_subparsers(dest="cmd", required=True)
    run = sub.add_parser("run")
    run.add_argument("--role", choices=["generator", "evaluator"], required=True)
    run.add_argument("--prompt", required=True)
    run.add_argument("--spec", required=True)
    run.add_argument("--workdir", required=True)
    fd = os.open(log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        ns = ap.parse_args(args)
        rec = {"argv": ["genagent", *args], "role": ns.role, "spec": pathlib.Path(ns.spec).stem}
    except SystemExit:
        os.write(fd, (json.dumps({"argv": ["genagent", *args], "role": None, "spec": None}) + "\n").encode())
        raise
    os.write(fd, (json.dumps(rec) + "\n").encode())
    os.close(fd)
    src = pathlib.Path(cache) / rec["spec"]
    work = pathlib.Path(ns.workdir)
    if not src.is_dir():
        print(f"genagent: {ns.role}: no session for spec {rec['spec']}", file=sys.stderr)
        return 1
    if ns.role == "generator":
        for step in ("reading spec", "planning", "editing app", "running tests"):
            print(f"generator: {step}...", flush=True)
            time.sleep(0.2)
        shutil.copytree(src, work, dirs_exist_ok=True)
        print("generator: done")
        return 0
    same = all((work / p.relative_to(src)).is_file()
               and (work / p.relative_to(src)).read_bytes() == p.read_bytes()
               for p in src.rglob("*.py"))
    print("evaluator: PASS (4/4 acceptance criteria)" if same else "evaluator: FAIL (acceptance criteria not met)")
    return 0 if same else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2], sys.argv[3:]))
