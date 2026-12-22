# logferry 1.4 release notes (draft, internal)

Ships Thursday. Owner: release team.

## Blurb from product

logferry 1.4 is a game-changer for on-call engineers. Our cutting-edge
follow mode makes tailing logs across a fleet effortless, and the new
redaction engine is truly revolutionary.

## What changed

- `logferry follow --hosts web-*` tails the same file on every matching host
  and interleaves lines by timestamp. Before 1.4 you opened one terminal per
  host.
- Redaction rules: `--redact email,ipv4` masks matches before lines leave the
  host. Rules run on the agent side, so masked values never reach the
  collector.
- Reconnects: a host that drops for under 30 seconds resumes from its last
  offset; no duplicated or missing lines.
- Startup on a 200-host fleet went from 41 s to 6 s in our test cluster
  (connection setup is now parallel).

## Known limits

- Follow mode needs the agent at version 1.4 on every host; older agents are
  skipped with a warning.
- Redaction supports email and IPv4 only; IPv6 is planned for 1.5.

## Links

- Changelog: https://example.invalid/logferry/changelog#1.4
- Install: https://example.invalid/logferry/install
