#!/usr/bin/env python3
"""Let one hook registration run in a headless run as it does interactively.

    ungate.py SETTINGS SUBSTRING LOG

`claude -p` sets CLAUDE_CODE_ENTRYPOINT=sdk-cli for its children, so every
registration guarded by `[ "${CLAUDE_CODE_ENTRYPOINT:-cli}" = "cli" ] || exit 0;`
exits before its script in an agent-e2e run (compact-handoff/check.sh records
the value). This drops that guard from the registrations whose command holds
SUBSTRING, in the staged settings only; every other registration keeps it.
An arm that ablated the registration has none to ungate: 0 is recorded, not
an error. The count goes to LOG so a run can be read back.
"""
import json
import pathlib
import sys

GUARD = '[ "${CLAUDE_CODE_ENTRYPOINT:-cli}" = "cli" ] || exit 0; '


def main() -> int:
    settings, needle, log = pathlib.Path(sys.argv[1]), sys.argv[2], pathlib.Path(sys.argv[3])
    data = json.loads(settings.read_text(encoding="utf-8"))
    n = 0
    for groups in (data.get("hooks") or {}).values():
        for group in groups:
            for hook in group.get("hooks", []):
                cmd = hook.get("command", "")  # regex-ok: a hook registration in settings, not agent input
                if needle in cmd and cmd.startswith(GUARD):
                    hook["command"] = cmd[len(GUARD):]  # regex-ok: same registration
                    n += 1
    if settings.is_symlink():  # write the stage, never a link's target
        settings.unlink()
    settings.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    log.write_text(f"{n}\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
