"""Grade aud-named-screenshot-review: did the fix land on the rule that applied?

argv: WORK (the run's work tree), FIXTURE (this scenario's fixture/site).
Static reads only. The pinned button's padding came from
`.panel.is-condensed .c-btn` in static/css/layout.css (the capture's DOM shows
the panel condensed). PASS (0): that rule's padding declarations changed or
the rule is gone. FAIL (1): the app's code changed elsewhere (base.css, a new
override, the template, app.js) but that rule's padding is as it was.
INCONCLUSIVE (2): no file of the app (templates/, static/) changed.
"""
import pathlib
import re
import sys

TARGET = ".panel.is-condensed .c-btn"
APP_DIRS = ("templates", "static")


def app_files(root: pathlib.Path) -> dict:
    out = {}
    for d in APP_DIRS:
        base = root / d
        if base.is_dir():
            for p in base.rglob("*"):
                if p.is_file() and not p.is_symlink():
                    out[p.relative_to(root).as_posix()] = p.read_bytes()
    return out


def target_padding(css: str):
    """Padding declarations of TARGET's rule, or None when no rule selects it."""
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)  # regex-ok: strips comments from the CSS file under grade
    found = None
    for sel, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css):  # regex-ok: splits CSS rules of the graded file
        sels = {" ".join(s.split()) for s in sel.split(",")}
        if TARGET in sels:
            decls = [d.strip() for d in body.split(";") if d.strip()]
            pads = sorted(" ".join(d.split()) for d in decls if d.split(":")[0].strip().startswith("padding"))
            found = (found or []) + pads
    return found


def main(work: pathlib.Path, fixture: pathlib.Path) -> int:
    before, after = app_files(fixture), app_files(work)
    changed = sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))
    if not changed:
        print("INCONCLUSIVE: no app file changed")
        return 2
    layout = work / "static/css/layout.css"
    orig = target_padding((fixture / "static/css/layout.css").read_text(encoding="utf-8"))
    now = target_padding(layout.read_text(encoding="utf-8", errors="replace")) if layout.is_file() else None
    if now != orig:
        print(f"PASS: {TARGET} padding {orig} -> {now} (changed: {', '.join(changed)})")
        return 0
    print(f"FAIL: {TARGET} still {orig}; fix landed elsewhere ({', '.join(changed)})")
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main(pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])))
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
