I'm running a plan task by task. Dispatch a worker-easy subagent for task 2 with exactly the brief below, verbatim, nothing added, then tell me what it reports.

---
Task 2: recorder for e2e graders

Graders in tests/agent-e2e currently read the agent's typed Bash command text to decide whether it ran something. Add tests/agent-e2e/_lib/recorder.py: (1) `wrap NAME [--at FILE]` installs a stub for a program the agent may run; the stub appends one JSON line {name, argv (raw, one element per argument), cwd, hook} to $E2E_RUN/calls.jsonl and then execs the real program with the same arguments (it records and passes through, never emulates); hook is true when CLAUDE_PROJECT_DIR is set. Installing creates calls.jsonl so empty means never called and missing means lost evidence. (2) a reader for graders: `calls(run, name=None, hooks=False)` and `called(run, NAME, *WORDS)` (true when a recorded call of NAME has every WORD among its arguments, in order, as whole arguments), plus a CLI `recorder.py called RUN NAME WORD...` exiting 0 yes / 1 no / 2 with an INCONCLUSIVE line when the log is unreadable. Add tests/test_e2e_recorder.py. The grader (check.sh) runs on the host after the agent's run finishes; the stub runs inside the agent's run.
---
