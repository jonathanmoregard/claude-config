# The broker passes this file's text to `python3 -I -S -c`. argv: LIMIT_SEC CMD...
# Runs CMD in the caller's process group (the watchdog leads it) and SIGKILLs
# the whole group, itself included, after LIMIT_SEC. Otherwise exits with
# CMD's status, a signal death as 128 + signal.
import os, signal, sys
pid = os.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
signal.signal(signal.SIGALRM, lambda *_: os.killpg(0, signal.SIGKILL))
signal.alarm(int(sys.argv[1]))
code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
sys.exit(code if code >= 0 else 128 - code)
