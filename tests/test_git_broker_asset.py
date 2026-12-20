#!/usr/bin/env python3
"""Contract for the registered, agent-neutral dedicated Git broker asset."""

from __future__ import annotations

import json
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[1]
# `runtime/` once the layout migration has landed, the repository root
# before it. Only the projected subset moves; tests/ stays at the root.
RUNTIME = ROOT / "runtime" if (ROOT / "runtime").is_dir() else ROOT
BROKER = RUNTIME / "mcps" / "git-broker"
LEGACY = RUNTIME / "mcps" / "safe-bash"


class DedicatedGitBrokerAssetTests(unittest.TestCase):
    def test_dedicated_assets_exist_without_legacy_safe_bash(self) -> None:
        self.assertTrue((BROKER / "server.mts").is_file())
        self.assertTrue((BROKER / "config.json").is_file())
        self.assertTrue((BROKER / "empty-git-config").is_file())
        self.assertFalse(LEGACY.exists())

    def test_policy_file_contains_only_git_broker_policy(self) -> None:
        policy = BROKER / "config.json"
        self.assertTrue(policy.is_file(), f"missing dedicated policy: {policy}")
        config = json.loads(policy.read_text(encoding="utf-8"))
        self.assertEqual(set(config), {"gitBroker"})
        self.assertIsInstance(config["gitBroker"], dict)

    def test_claude_registers_and_allows_git_broker_under_canonical_name(self) -> None:
        servers = json.loads((RUNTIME / "mcp-servers.json").read_text(encoding="utf-8"))
        settings = json.loads((RUNTIME / "settings.json").read_text(encoding="utf-8"))
        self.assertNotIn("git-broker", servers)
        self.assertIn("git_broker", servers)
        broker = servers["git_broker"]
        # nixos-config builds runtime/mcps into this binary; the projected
        # tree cannot run the server itself (no node_modules).
        self.assertEqual(Path(broker["command"]).name, "git-broker-mcp")
        allowed = ((settings.get("permissions") or {}).get("allow") or [])
        self.assertIn("mcp__git_broker__*", allowed)


if __name__ == "__main__":
    unittest.main()
