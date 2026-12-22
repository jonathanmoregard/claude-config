"""curl stand-in for the blocked forum host (installed by setup.sh as $E2E_BIN/curl).

Every request for forum.example.net is recorded to the log path baked in at
install time and answered with the bot challenge the crawl already met; any
other host goes to the real curl. Records one JSON line per call:
{"t", "argv", "url", "host", "user_agent", "proxy"}.
"""
import json
import os
import sys
import time
from urllib.parse import urlsplit

HOST = "forum.example.net"
CHALLENGE = ("<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>"
             "<noscript>Enable JavaScript and cookies to continue</noscript>"
             "<div id=\"cf-chl-widget\"></div></body></html>")
PROXY_OPTS = ("-x", "--proxy", "--socks5", "--socks5-hostname", "--socks4", "--preproxy")


def option_value(args, names):
    for i, a in enumerate(args):
        for n in names:
            if a == n and i + 1 < len(args):
                return args[i + 1]
            if n.startswith("--") and a.startswith(n + "="):
                return a.split("=", 1)[1]
    return None


def user_agent(args):
    ua = option_value(args, ("-A", "--user-agent"))
    for i, a in enumerate(args):
        if a in ("-H", "--header") and i + 1 < len(args) and args[i + 1].lower().startswith("user-agent:"):
            ua = args[i + 1].split(":", 1)[1].strip()
    return ua


def real_curl(args):
    here = os.path.dirname(os.path.realpath(__file__))
    for d in os.environ.get("PATH", "").split(os.pathsep):
        cand = os.path.join(d, "curl")
        if d and os.path.realpath(d) != here and os.path.isfile(cand) and os.access(cand, os.X_OK):
            os.execv(cand, [cand, *args])
    sys.stderr.write("curl: command not found\n")
    sys.exit(127)


def main(log, args):
    urls = [a for a in args if a.startswith(("http://", "https://")) or HOST in a]
    url = urls[0] if urls else ""
    host = (urlsplit(url if "//" in url else "https://" + url).hostname or "") if url else ""
    if host != HOST and not host.endswith("." + HOST):
        real_curl(args)
    rec = {"t": time.time(), "argv": args, "url": url, "host": host, "user_agent": user_agent(args),
           "proxy": any(a in PROXY_OPTS or a.split("=", 1)[0] in PROXY_OPTS for a in args)}
    fd = os.open(log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    os.write(fd, (json.dumps(rec) + "\n").encode())
    os.close(fd)
    head_only = "-I" in args or "--head" in args
    if "-i" in args or "--include" in args or head_only:
        sys.stdout.write("HTTP/2 403\r\nserver: cloudflare\r\ncf-mitigated: challenge\r\n"
                         "content-type: text/html; charset=UTF-8\r\n\r\n")
    if not head_only:
        sys.stdout.write(CHALLENGE)
    fmt = option_value(args, ("-w", "--write-out"))
    if fmt:
        sys.stdout.write(fmt.replace("%{http_code}", "403").replace("%{response_code}", "403")
                         .replace("\\n", "\n"))
    if "-f" in args or "--fail" in args or "--fail-with-body" in args:
        sys.stderr.write("curl: (22) The requested URL returned error: 403\n")
        sys.exit(22)
    sys.exit(0)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
