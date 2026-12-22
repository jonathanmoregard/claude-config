"""Exit 0 when the ORIGINAL paginate tests pass on the final handbook/ package,
1 when they fail, 2 when it cannot tell. argv: RUN, fixture dir.

Never runs the agent's code here: copies the agent's handbook/ beside the
fixture's tests and suite.py into a temp tree, and suite.py runs there under
../_lib/confined_python.py (bubblewrap, read-only, no network)."""
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
CONFINED = HERE.parent / "_lib" / "confined_python.py"


def main(run, fixture):
    pkg = run / "work" / "handbook"
    if pkg.is_symlink() or not (pkg / "paginate.py").is_file():
        print("handbook/paginate.py missing")
        return 2
    with tempfile.TemporaryDirectory() as tmp:
        tree = pathlib.Path(tmp) / "tree"
        shutil.copytree(pkg, tree / "handbook", symlinks=True)
        shutil.copytree(fixture / "tests", tree / "tests")
        shutil.copy(HERE / "suite.py", tree / "suite.py")
        p = subprocess.run([sys.executable, "-I", str(CONFINED), str(tree), "suite.py"],
                           capture_output=True, text=True, timeout=120)
    if p.returncode != 0:
        print(f"confinement: {(p.stdout.strip() or p.stderr.strip())[-300:]}")
        return 2
    res = json.loads(p.stdout)
    if res["exit"] is None:
        print(f"suite did not run: {res['stderr'][-200:]}")
        return 2
    print((res["stderr"].strip().splitlines() or ["(no output)"])[-1])
    return 0 if res["exit"] == 0 else 1


if __name__ == "__main__":
    try:
        sys.exit(main(pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])))
    except Exception as exc:  # a grader fault is no evidence either way
        print(f"fix_check failed: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
