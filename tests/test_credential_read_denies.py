"""Same-UID credential files must be covered by a `Read(...)` deny rule.

Read rules also bind Grep. Defence in depth only: Bash can still `cat` the
files, but nothing legitimately points the file tools at these paths.

The check resolves each rule the way the CLI anchors it (`~/` = home,
`//` = filesystem root, `**` = any depth), so a typo in a rule fails here.
"""

import fnmatch
import json
import os
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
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


if __name__ == "__main__":
    unittest.main()
