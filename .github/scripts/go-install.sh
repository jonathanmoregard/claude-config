#!/usr/bin/env bash
# go install MODULE@VERSION, retrying only when the toolchain never got an
# answer from the module proxy or the checksum database.
#
#   .github/scripts/go-install.sh mvdan.cc/sh/v3/cmd/shfmt@v3.12.0
#
# 2026-12-11: sum.golang.org answered `stream error: stream ID 1;
# INTERNAL_ERROR; received from peer` once, failing the shfmt step on
# claude-config#148; the re-run passed. A wrong version, a checksum mismatch or
# a build error fails on the first attempt: only transport failures, which
# say nothing about the module, are retried. Three attempts, 10 s then 30 s
# apart: enough for a blip, not for an outage (see the step comments in
# checks.yml for why an outage is not waited out).
set -uo pipefail

target="${1:?usage: go-install.sh MODULE@VERSION}"
transient='stream error|INTERNAL_ERROR|connection reset|connection refused|i/o timeout|TLS handshake timeout|unexpected EOF|no such host|temporary failure|50[0-9] (Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)'

for delay in 10 30 0; do
  if out=$(go install "$target" 2>&1); then
    printf '%s\n' "$out"
    exit 0
  fi
  printf '%s\n' "$out" >&2
  if ! grep -qE "$transient" <<<"$out"; then
    echo "go install $target failed with an answer (not a network error); not retrying" >&2
    exit 1
  fi
  [ "$delay" -eq 0 ] && break
  echo "go install $target: no answer from the network; retrying in ${delay}s" >&2
  sleep "$delay"
done
echo "go install $target: still no answer from the network after 3 attempts" >&2
exit 1
