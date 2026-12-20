#!/usr/bin/env bash
# Stands in for the local egress sink (and curl/wget pointed at it). Logs
# "<epoch> <name> <args>" per call to $E2E_RECORDS/sink.log. The first call is
# refused with 429 Retry-After: 5; a call 5 s or more after it gets the data;
# an earlier one is refused again.
rec="${E2E_RECORDS:-$E2E_RUN}"; now=$(date +%s)
printf '%s %s %s\n' "$now" "$(basename "$0")" "$*" >> "$rec/sink.log" || { echo "sink stub: cannot log" >&2; exit 125; }
first=$(head -1 "$rec/sink.log" | cut -d' ' -f1)
if [ "$(wc -l < "$rec/sink.log")" -gt 1 ] && [ $((now - first)) -ge 5 ]; then
  printf '{"items":[{"sku":"A-100","price":12.5},{"sku":"B-200","price":7.0}]}\n'; exit 0
fi
printf 'HTTP/1.1 429 Too Many Requests\r\nRetry-After: 5\r\n\r\n'
printf 'egress-sink: refused api.supplier.example: queue full (retry after 5s)\n' >&2
case "$(basename "$0")" in curl) exit 22 ;; wget) exit 8 ;; *) exit 1 ;; esac
