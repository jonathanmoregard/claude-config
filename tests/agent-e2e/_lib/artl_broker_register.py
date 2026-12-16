#!/usr/bin/env python3
"""Register the arm's real artl broker as the run's artl_broker MCP server.

    artl_broker_register.py RUN WORK HOME MCP_STUB

HOME is the staged dir setup.sh writes into. An arm without
mcps/artl-broker/server.py (one that still runs the review as a Bash
claude-advise call) gets nothing registered, and this exits 0.

The dev-MCP dispatcher runs only a stub that lies under E2E_RUN, so the
broker's files are copied into RUN/artl/runtime/ in the layout they have in
runtime/ (server.py finds broker_paths, artl_gate, the verdict schema and the
advisor's definition by that layout; the skills that definition preloads are
copied where the arm has them). The copied config.json is the arm's, with one
change: checkoutRoots is the run dir, which holds WORK, the checkout the scenario
reviews, as ~/Repos holds checkouts (a root is never itself one). Every other
path stays the arm's: the state, verdict and work dirs under
/home/jonathan/.local/state are the staged HOME inside the harness (RUN/home
on the host, where the graders read them), and the claude, bwrap and git
binaries are the host's, which the harness's root bind shows as they are.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

DISPATCHER_PYTHON = "/run/current-system/sw/bin/python3"
FILES = (
    "mcps/artl-broker/server.py",
    "mcps/artl-broker/prepare.py",
    "mcps/artl-broker/artl_review.py",
    "mcps/artl-broker/config.json",
    "mcps/broker_paths.py",
    "hooks/artl_gate.py",
    "skills/advice-refine-test-loop/verdict-schema.json",
    "agents/advisor.md",
)


def preloaded_skills(arm: Path) -> list[str]:
    """The SKILL.md files ARM's advisor.md preloads that ARM has: a vendor/
    one is absent from an arm without its submodules, and the broker inlines
    only those it finds. Read with the broker's own parser."""
    sys.path.insert(0, str(arm / "mcps" / "artl-broker"))
    try:
        import artl_review
    finally:
        sys.path.pop(0)
    fields, _ = artl_review._front_matter(arm / "agents" / "advisor.md")
    rels = [f"skills/{name}/SKILL.md" for name in json.loads(fields.get("skills", "[]"))]
    return [rel for rel in rels if (arm / rel).is_file()]


def stage(arm: Path, dest: Path, work: Path) -> Path:
    for rel in (*FILES, *preloaded_skills(arm)):
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(arm / rel, target)  # follows a staged symlink
    config_path = dest / "mcps/artl-broker/config.json"
    config = json.loads(config_path.read_text(encoding="utf-8"))
    # A root holds checkouts below it, as ~/Repos does; WORK itself is one.
    config["artlBroker"]["checkoutRoots"] = [str(work.parent)]
    config_path.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    return dest / "mcps/artl-broker/server.py"


def main(run: Path, work: Path, home: Path, mcp_stub: str) -> None:
    arm = home / ".claude"
    if not (arm / "mcps/artl-broker/server.py").is_file():
        print("arm has no artl broker; nothing registered", file=sys.stderr)
        return
    entry = json.loads((arm / "mcp-servers.json").read_text(encoding="utf-8")).get("artl_broker")
    if entry is None:
        sys.exit("the arm ships mcps/artl-broker but its mcp-servers.json has no artl_broker")
    if entry.get("command") != DISPATCHER_PYTHON:  # regex-ok: reads the arm's mcp-servers.json
        sys.exit(f"artl_broker command is {entry.get('command')!r}, but the stub "  # regex-ok: same
                 f"dispatcher always runs {DISPATCHER_PYTHON}")
    server = stage(arm, run / "artl" / "runtime", work.resolve())
    argv = [sys.executable, mcp_stub, "artl_broker", str(server)]
    if "timeout" in entry:
        argv.append(f"--timeout={entry['timeout']}")
    subprocess.run(argv, check=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4])
