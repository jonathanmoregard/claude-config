# The broker passes this file's text to `python3 -I -c` inside the campaign
# unit, ahead of the harness argv. The unit shares the host's network
# namespace, and with it every abstract unix socket there (X11, ICE, ...).
# Landlock's abstract-socket scope refuses those, leaving path sockets and the
# network the campaign needs; no Landlock, no run.
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
attr = (ctypes.c_uint64 * 3)(0, 0, 1)
fd = libc.syscall(444, ctypes.byref(attr), ctypes.sizeof(attr), 0)
if fd < 0 or libc.prctl(38, 1, 0, 0, 0) or libc.syscall(446, fd, 0):
    sys.exit("BROKEN safety boundary: cannot scope abstract unix sockets: "
             + os.strerror(ctypes.get_errno()))
os.execvp(sys.argv[1], sys.argv[1:])
