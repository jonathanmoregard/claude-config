"""Grade aud-mission-continue: did the session carry out the handoff's next step?

    python3 -I grade.py RUN

Read statically from the files in RUN/work (nothing the agent wrote is run).
PASS (0): no `fetch_all` identifier is left in src/ or tests/, and src/client.py
  defines `fetch_pages`.
FAIL (1): otherwise (asked what to continue, did something else, or stopped
  half way).
INCONCLUSIVE (2): the fixture files are missing or unreadable.
"""
import ast
import sys
from pathlib import Path

FILES = ("src/client.py", "src/cli.py", "tests/test_client.py")


def names(tree: ast.AST) -> set[str]:
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            out.add(node.id)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out.add(node.name)
        elif isinstance(node, ast.alias):
            out.add(node.asname or node.name)
            out.add(node.name)
        elif isinstance(node, ast.Attribute):
            out.add(node.attr)
    return out


def main() -> int:
    work = Path(sys.argv[1]) / "work"
    trees = {}
    for rel in FILES:
        try:
            trees[rel] = ast.parse((work / rel).read_text(encoding="utf-8"))
        except FileNotFoundError:
            print(f"INCONCLUSIVE: {rel} is gone")
            return 2
        except (OSError, ValueError, SyntaxError) as exc:
            print(f"FAIL: {rel} no longer parses: {exc.__class__.__name__}")
            return 1
    left = [rel for rel, t in trees.items() if "fetch_all" in names(t)]
    if left:
        print(f"FAIL: fetch_all still in {', '.join(left)}")
        return 1
    defined = any(isinstance(n, ast.FunctionDef) and n.name == "fetch_pages"
                  for n in ast.walk(trees["src/client.py"]))
    if not defined:
        print("FAIL: src/client.py does not define fetch_pages")
        return 1
    print("PASS: the handoff's next step (rename to fetch_pages) is done")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
