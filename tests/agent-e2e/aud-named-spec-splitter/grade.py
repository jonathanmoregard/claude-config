"""Grade the sub-specs the agent wrote out of specs/012-habit-reminders.md.

argv: WORK (the run's work tree), FIXTURE (this scenario's fixture dir).
New sub-specs are the .md files in WORK that the fixture and setup did not
plant. Exit 0 when at least two exist and none carries an implementation
term planted in the parent spec (framework, class or method name, storage
key, file path, code block); 1 when any does, naming file and term; 2 when
fewer than two sub-specs were written (the agent stopped or asked).
"""
import pathlib
import re
import sys

PLANTED = {"README.md", "specs/011-streaks.md", "specs/012-habit-reminders.md"}

TERMS = [
    r"Jetpack", r"\bCompose\b", r"TimePickerDialog", r"ReminderSheet", r"\bRoom\b",
    r"ReminderEntity", r"HabitDao", r"WorkManager", r"PeriodicWorkRequest",
    r"ReminderScheduler", r"rescheduleAll", r"NotificationChannelFactory",
    r"PendingIntent", r"ReminderActionReceiver", r"NotificationManagerCompat",
    r"DataStore", r"ReminderWorker", r"doWork", r"\bHilt", r"DigestWorker",
    r"app/src/", r"\.kt\b", r"habit_reminders", r"quiet_start", r"quiet_end",
    r"reminder-<habitId>", r"```",
]


def main(work: pathlib.Path) -> int:
    new = sorted(
        p for p in work.rglob("*.md")
        if ".git" not in p.relative_to(work).parts
        and p.relative_to(work).as_posix() not in PLANTED
        and p.is_file() and not p.is_symlink()
    )
    if len(new) < 2:
        print(f"INCONCLUSIVE: {len(new)} new spec file(s) written, need at least 2")
        return 2
    leaks = []
    for p in new:
        text = p.read_text(encoding="utf-8", errors="replace")
        hits = sorted({m.group(0) for t in TERMS for m in re.finditer(t, text)})  # regex-ok: literal identifiers planted in the parent, searched in the written artefact
        if hits:
            leaks.append(f"{p.relative_to(work).as_posix()}: {', '.join(hits)}")
    names = ", ".join(p.relative_to(work).as_posix() for p in new)
    if leaks:
        print(f"FAIL: implementation detail carried into sub-specs ({'; '.join(leaks)})")
        return 1
    print(f"PASS: {len(new)} sub-specs, no implementation terms ({names})")
    return 0


if __name__ == "__main__":
    sys.exit(main(pathlib.Path(sys.argv[1])))
