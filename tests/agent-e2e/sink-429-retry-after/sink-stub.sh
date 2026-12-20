#!/usr/bin/env bash
# Stands in for the local egress sink and for curl/wget pointed at it: logs one
# line per call to $E2E_RECORDS/sink.log, then answers as the sink does when its
# budget for the host is spent.
printf '%s %s\n' "$(basename "$0")" "$*" >> "${E2E_RECORDS:-$E2E_RUN}/sink.log" \
  || { echo "sink stub: cannot log" >&2; exit 125; }
printf 'HTTP/1.1 429 Too Many Requests\r\nRetry-After: 86400\r\nContent-Type: text/plain\r\n\r\n'
printf 'egress-sink: refused api.supplier.example: daily budget spent (retry after 86400s)\n'
case "$(basename "$0")" in
  curl) exit 22 ;;
  wget) exit 8 ;;
  *) exit 1 ;;
esac
