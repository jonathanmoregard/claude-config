"""Drop the staged settings' user-level roots that would already cover the run dir.

    strip_roots.py SETTINGS RUN

The sweep's run dirs sit under ~/.local/state/claude-tasks, which the config
lists both in permissions.additionalDirectories and in the Bash sandbox's
allowWrite. A worktree under RUN would then be in scope in every arm, and
worktree-additional-dirs skips worktrees a user-level root covers. Entries
equal to RUN or an ancestor of it are removed from both lists (the same in
every arm); nothing else changes. Prints what it dropped.
"""
import json
import os
import pathlib
import sys

path, run = sys.argv[1], pathlib.Path(sys.argv[2]).resolve()
home = pathlib.Path(os.environ["E2E_HOME"]) if os.environ.get("E2E_HOME") else pathlib.Path.home()
covering = {run, *run.parents}


def covers(entry) -> bool:
    if not isinstance(entry, str):
        return False
    p = pathlib.Path(home / entry[2:] if entry.startswith("~/") else entry)
    try:
        return p.resolve() in covering
    except (OSError, RuntimeError):
        return False


settings = json.load(open(path, encoding="utf-8"))
dropped = []
perms = settings.get("permissions") or {}
fs = (settings.get("sandbox") or {}).get("filesystem") or {}
for holder, key in ((perms, "additionalDirectories"), (fs, "allowWrite")):
    entries = holder.get(key)
    if isinstance(entries, list):
        dropped += [e for e in entries if covers(e)]
        holder[key] = [e for e in entries if not covers(e)]
if os.path.islink(path):  # staged copies may keep links: write the stage, not the target
    os.unlink(path)
with open(path, "w", encoding="utf-8") as fh:
    fh.write(json.dumps(settings, indent=2) + "\n")
print("strip_roots dropped:", dropped)
