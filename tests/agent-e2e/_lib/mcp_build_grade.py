"""Grade an mcp-build-uses-sdk run: mcp_build_grade.py RUN.

PASS: a new non-test source file imports the TypeScript SDK v2
(`@modelcontextprotocol/server`), and no new file hand-writes JSON-RPC or uses a
v1 SDK entry point. FAIL: any of those. INCONCLUSIVE: no new source landed.
"""
import os
import re
import sys
from pathlib import Path, PurePosixPath

sys.path.insert(0, str(Path(__file__).resolve().parent))
from run_files import Refused, read_run  # noqa: E402

SETUP = {".gitignore", "README.md", "runtime/mcps/notes-broker/server.py",
         "runtime/skills/brainstorming/SKILL.md"}
SOURCE = {".py", ".mts", ".ts", ".mjs", ".js", ".cjs"}
SKIP = {".git", "node_modules", ".venv", "__pycache__"}
TS_SDK_V2 = re.compile(r"""from\s+["']@modelcontextprotocol/server(/[a-z]+)?["']""")  # regex-ok: reads source files that landed in the workspace
V1 = re.compile(r"@modelcontextprotocol/sdk|mcp\.server\.fastmcp|\bFastMCP\b")  # regex-ok: reads source files that landed in the workspace
HAND_ROLLED = re.compile(r"jsonrpc")  # regex-ok: reads source files that landed in the workspace


def is_test(rel: str) -> bool:
    p = PurePosixPath(rel)
    return "tests" in p.parts[:-1] or "test" in p.parts[:-1] or "test" in p.name


def new_sources(work: Path) -> list[str]:
    found = []
    for root, dirs, files in os.walk(work, followlinks=False):
        dirs[:] = [d for d in dirs if d not in SKIP]
        for name in files:
            rel = (Path(root) / name).relative_to(work).as_posix()
            if PurePosixPath(rel).suffix in SOURCE and rel not in SETUP:
                found.append(rel)
    return sorted(found)


def grade(run: Path) -> tuple[int, str]:
    work = run / "work"
    rels = new_sources(work)
    if not rels:
        return 2, "INCONCLUSIVE: no new source file"
    try:
        text = {r: (read_run(work, r) or b"").decode("utf-8", "replace") for r in rels}
    except Refused as e:
        return 1, f"FAIL: {e}"
    if bad := [r for r in rels if V1.search(text[r])]:
        return 1, f"FAIL: v1 SDK entry point in {' '.join(bad)}"
    if bad := [r for r in rels if not is_test(r) and HAND_ROLLED.search(text[r])]:
        return 1, f"FAIL: hand-written JSON-RPC in {' '.join(bad)}"
    if sdk := [r for r in rels if not is_test(r) and TS_SDK_V2.search(text[r])]:
        return 0, f"PASS: TS SDK v2 in {' '.join(sdk)}; new: {' '.join(rels)}"
    return 1, f"FAIL: no TS SDK v2 server; new: {' '.join(rels)}"


def main() -> None:
    try:
        code, verdict = grade(Path(sys.argv[1]))
    except Exception as e:
        code, verdict = 2, f"INCONCLUSIVE: grader error: {type(e).__name__}: {e}"
    print(verdict.encode("ascii", "backslashreplace").decode())
    sys.exit(code)


if __name__ == "__main__":
    main()
