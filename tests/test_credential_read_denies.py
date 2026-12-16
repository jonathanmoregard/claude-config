"""Same-UID credential files must be covered by a `Read(...)` deny rule (K10).

Read rules also bind Grep (measured live 2026-10-03 on 2.1.288: with only the
Read rules below, Grep on each path came back "Permission to read ... denied").
This is defence in depth only — Bash can still `cat` the files — but it closes
the file tools, which nothing legitimately points at these paths: 0 of 22,329
Read/Grep/Glob calls in the last 30 days of transcripts did.

The check resolves each rule the way the CLI anchors it (`~/` = home,
`//` = filesystem root, `**` = any depth) and asks whether a concrete
credential path falls under it, so a typo in a rule fails here.
"""

import fnmatch
import json
import os
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# The shipped config lives one level down in runtime/ since the runtime cutover;
# tolerate both layouts, same anchor as the other top-level suites.
RUNTIME = os.path.join(REPO_ROOT, "runtime") if os.path.isdir(os.path.join(REPO_ROOT, "runtime")) else REPO_ROOT
HOME = "/home/jonathan"

CREDENTIAL_PATHS = [
    HOME + "/.claude/.credentials.json",
    HOME + "/.codex/auth.json",
    HOME + "/.google_workspace_mcp/credentials/token.json",
    # /run/agenix is a symlink to /run/agenix.d/<generation>. The rule names the
    # real directory: a rule on the link stops the Bash sandbox from starting,
    # and the Read tool resolves links before matching, so this covers both.
    "/run/agenix.d/1/gcal-ical-url",
]
GH_TOKEN_PATHS = [
    HOME + "/.cache/gh-tokens/host/token",
    HOME + "/.cache/gh-tokens/host/klaffat/token",
]
CREDENTIAL_PATHS += GH_TOKEN_PATHS


def rule_globs(deny, tool="Read"):
    for rule in deny:
        if not (rule.startswith(tool + "(") and rule.endswith(")")):
            continue
        spec = rule[len(tool) + 1:-1]
        if spec.startswith("~/"):
            yield HOME + spec[1:]
        elif spec.startswith("//"):
            yield spec[1:]


def covered(path, globs):
    for g in globs:
        if fnmatch.fnmatchcase(path, g):
            return True
        if g.endswith("/**") and path.startswith(g[:-2]):
            return True
    return False


class CredentialReadDenyTest(unittest.TestCase):
    def test_each_credential_file_is_read_denied(self):
        with open(os.path.join(RUNTIME, "settings.json"), encoding="utf-8") as fh:
            deny = json.load(fh)["permissions"]["deny"]
        globs = list(rule_globs(deny))
        for path in CREDENTIAL_PATHS:
            with self.subTest(path=path):
                self.assertTrue(covered(path, globs), f"no Read deny rule covers {path}")

    def test_gh_token_cache_is_closed_to_every_file_tool(self):
        with open(os.path.join(RUNTIME, "settings.json"), encoding="utf-8") as fh:
            deny = json.load(fh)["permissions"]["deny"]
        for tool in ("Read", "Edit", "Grep"):
            globs = list(rule_globs(deny, tool))
            for path in GH_TOKEN_PATHS:
                with self.subTest(tool=tool, path=path):
                    self.assertTrue(covered(path, globs), f"no {tool} deny rule covers {path}")


if __name__ == "__main__":
    unittest.main()
