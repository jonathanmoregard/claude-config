#!/usr/bin/env python3
"""MCP servers under runtime/mcps/ speak the protocol through an SDK, never hand-written JSON-RPC.

LEGACY lists the servers that predate the rule. Porting one to the SDK removes
its entry; a new entry is a decision to defend in review.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCANNED = (ROOT / "runtime" / "mcps", ROOT / "runtime" / "skills" / "building-mcp-servers")
HAND_ROLLED = re.compile(r"jsonrpc")
SUFFIXES = {".py", ".mts", ".ts", ".mjs", ".js"}

LEGACY = {
    "runtime/mcps/agent-e2e-broker/server.py",
    "runtime/mcps/egress-guard/server.py",
    "runtime/mcps/flash-broker/server.mts",
    "runtime/mcps/git-broker/server.py",
    "runtime/mcps/jobs-broker/server.py",
    "runtime/mcps/klaffat-app-runner/server.py",
    "runtime/mcps/smarthome-ssh/server.py",
    "runtime/mcps/xed-draft/server.mts",
}


def hand_rolled() -> set[str]:
    found = set()
    for path in (p for d in SCANNED for p in d.rglob("*")):
        if path.suffix in SUFFIXES and path.is_file() and "node_modules" not in path.parts:
            if HAND_ROLLED.search(path.read_text(encoding="utf-8", errors="replace")):
                found.add(path.relative_to(ROOT).as_posix())
    return found


class McpServersUseSdk(unittest.TestCase):
    def test_no_new_hand_rolled_protocol(self) -> None:
        new = sorted(hand_rolled() - LEGACY)
        self.assertEqual(new, [], "hand-written JSON-RPC; use the MCP SDK (skill building-mcp-servers)")

    def test_legacy_list_shrinks_with_each_port(self) -> None:
        stale = sorted(LEGACY - hand_rolled())
        self.assertEqual(stale, [], "ported or removed: delete these entries from LEGACY")


if __name__ == "__main__":
    unittest.main()
