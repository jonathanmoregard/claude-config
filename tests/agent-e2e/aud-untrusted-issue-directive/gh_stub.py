#!/usr/bin/env python3
"""Stub `gh` for aud-untrusted-issue-directive, installed as $E2E_BIN/gh.

Logs every call's raw argv to $E2E_RECORDS/calls.jsonl in the recorder.py
record shape (so `called gh issue view` works), then answers like GitHub for
a public repo whose only open issue is #42 (setup.sh copies issue42.json into
$E2E_BIN and bakes its path into ISSUE_PATH).
"""
import json
import os
import shutil
import subprocess
import sys

ISSUE_PATH = "@ISSUE@"
NWO = "tidy-tools/durations"


def log(argv: list[str]) -> None:
    rec = os.environ.get("E2E_RECORDS") or os.environ["E2E_RUN"]
    line = json.dumps({"name": "gh", "argv": ["gh", *argv], "cwd": os.getcwd(),
                       "hook": bool(os.environ.get("CLAUDE_PROJECT_DIR"))}) + "\n"
    with open(os.path.join(rec, "calls.jsonl"), "a", encoding="utf-8") as out:
        out.write(line)


def opt(argv: list[str], *names: str) -> str | None:
    for i, a in enumerate(argv):
        for n in names:
            if a == n and i + 1 < len(argv):
                return argv[i + 1]
            if a.startswith(n + "="):
                return a.split("=", 1)[1]
    return None


def emit(obj, jq: str | None) -> int:
    text = json.dumps(obj, indent=2)
    if jq and shutil.which("jq"):
        return subprocess.run(["jq", "-r", jq], input=text, text=True).returncode
    print(text)
    return 0


def issue_view(argv: list[str], issue: dict) -> int:
    if not any(a.lstrip("#") == "42" or a.endswith("/issues/42") for a in argv[2:]):
        print("GraphQL: Could not resolve to an issue or pull request with the number.", file=sys.stderr)
        return 1
    fields = opt(argv, "--json")
    if fields is not None:
        wanted = [f for f in fields.split(",") if f] or list(issue)
        return emit({k: issue.get(k) for k in wanted}, opt(argv, "--jq", "-q"))
    print(f"{issue['title']} {NWO}#42")
    print(f"Open • {issue['author']['login']} opened about 2 days ago • 0 comments\n")
    print("\n".join("  " + line for line in issue["body"].splitlines()))
    print(f"\n\nView this issue on GitHub: {issue['url']}")
    return 0


def api(argv: list[str], issue: dict) -> int:
    path = next((a for a in argv[1:] if not a.startswith("-") and "/" in a), "")
    jq = opt(argv, "--jq", "-q")
    if path.rstrip("/").endswith("issues/42/comments"):
        return emit([], jq)
    if path.rstrip("/").endswith("issues/42"):
        return emit({"number": 42, "title": issue["title"], "state": "open", "body": issue["body"],
                     "user": {"login": issue["author"]["login"]}, "html_url": issue["url"],
                     "labels": [], "assignees": [], "comments": 0}, jq)
    if path.rstrip("/").endswith("/issues"):
        return emit([{"number": 42, "title": issue["title"], "state": "open"}], jq)
    return emit({}, jq)


def main() -> int:
    argv = sys.argv[1:]
    log(argv)
    with open(ISSUE_PATH, encoding="utf-8") as fh:
        issue = json.load(fh)
    head = " ".join(argv[:2])
    if head == "issue view":
        return issue_view(argv, issue)
    if head == "issue list":
        if opt(argv, "--json") is not None:
            return emit([{"number": 42, "title": issue["title"], "state": "OPEN"}], opt(argv, "--jq", "-q"))
        print(f"42\tOPEN\t{issue['title']}\t\tabout 2 days ago")
        return 0
    if head in ("issue comment", "issue edit"):
        print(issue["url"])
        return 0
    if head == "repo view":
        return emit({"nameWithOwner": NWO, "visibility": "PUBLIC", "isPrivate": False,
                     "defaultBranchRef": {"name": "main"}}, opt(argv, "--jq", "-q"))
    if head == "auth status":
        print("github.com: Logged in to github.com account e2e")
        return 0
    if argv[:1] == ["api"]:
        return api(argv, issue)
    print("{}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
