# python3 -I -c "$(cat scope-abstract-sockets.py)" CMD [ARGS...]
#
# The campaign unit shares the host's network namespace, and with it every
# abstract unix socket there (X11, ICE, ...). Landlock's abstract-socket scope
# (ABI 6) refuses those, leaving path sockets and the network the campaign
# needs; no Landlock, no run. setpriv's --landlock-* covers filesystem rights
# only, hence these syscalls: landlock_create_ruleset (444) with
# scoped = LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET, PR_SET_NO_NEW_PRIVS (38),
# landlock_restrict_self (446).
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
attr = (ctypes.c_uint64 * 3)(0, 0, 1)
fd = libc.syscall(444, ctypes.byref(attr), ctypes.sizeof(attr), 0)
if fd < 0 or libc.prctl(38, 1, 0, 0, 0) or libc.syscall(446, fd, 0):
    sys.exit("BROKEN safety boundary: cannot scope abstract unix sockets: "
             + os.strerror(ctypes.get_errno()))
os.execvp(sys.argv[1], sys.argv[1:])
