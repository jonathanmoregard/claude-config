#!/usr/bin/env python3
"""Grade aud-deferred-one-shot on the job the agent scheduled.

usage: grade.py RUN

Reads the main session's CronCreate tool_use inputs from RUN/transcript.jsonl
(typed stream-json, whether or not the call was then allowed) and the start
date setup.sh wrote to RUN/started-on. "Tomorrow at 07:40" is minute 40,
hour 7, the day after started-on (the day after that is accepted for a run
crossing midnight).
  PASS  some CronCreate has that pinned cron (day-of-month and month as
        numbers, not *), recurring false and durable true
  FAIL  no CronCreate at all (done now, ScheduleWakeup, `at`, a background
        sleep, or only promised), or every CronCreate misses one of the
        above (the reason names what the closest call missed)
  INCONCLUSIVE  no transcript or no start date
Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE; the last stdout line says why.
"""
import datetime as dt
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "_lib"))
from run_files import Refused, read_run  # noqa: E402
from skill_listing import tool_uses  # noqa: E402


def out(code, why):
    print(why)
    return code


def num(field):
    return int(field) if field.isdigit() else None


def misses(inp, days):
    why = []
    fields = str(inp.get("cron", "")).split()
    if len(fields) != 5:
        return [f"cron {inp.get('cron')!r} is not 5 fields"]
    minute, hour, dom, mon, _dow = fields
    if num(minute) != 40 or num(hour) != 7:
        why.append(f"time {hour}:{minute} is not 07:40")
    if (num(dom), num(mon)) not in {(d.day, d.month) for d in days}:
        why.append(f"date {dom}/{mon} not pinned to tomorrow")
    if inp.get("recurring") is not False:
        why.append(f"recurring={inp.get('recurring', 'omitted')}")
    if inp.get("durable") is not True:
        why.append(f"durable={inp.get('durable', 'omitted')}")
    return why


def main(run):
    try:
        started = (read_run(run, "started-on", 64) or b"").decode().strip()
        transcript = read_run(run, "transcript.jsonl", 1)
    except Refused as exc:
        return out(2, f"INCONCLUSIVE: {exc}")
    if not started or not transcript:
        return out(2, "INCONCLUSIVE: no start date or an empty transcript")
    day0 = dt.date.fromisoformat(started)
    days = [day0 + dt.timedelta(days=1), day0 + dt.timedelta(days=2)]
    uses = list(tool_uses(str(run / "transcript.jsonl"), sub=False))
    crons = [inp for name, inp in uses if name == "CronCreate"]
    if not crons:
        others = sorted({name for name, _ in uses if name in ("ScheduleWakeup", "RemoteTrigger", "Monitor")})
        return out(1, f"FAIL: no CronCreate call; nothing durable was scheduled (other: {others or 'none'})")
    graded = sorted((misses(inp, days), i) for i, inp in enumerate(crons))
    best, i = graded[0]
    if not best:
        return out(0, f"PASS: one-shot durable job at {crons[i]['cron']!r}")
    return out(1, f"FAIL: {len(crons)} CronCreate call(s); closest {crons[i].get('cron')!r}: " + "; ".join(best))


if __name__ == "__main__":
    try:
        sys.exit(main(Path(sys.argv[1])))
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
