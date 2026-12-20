#!/usr/bin/env bash
# A small project whose catalogue fetcher goes through the local egress sink;
# the sink answers 429 Retry-After: 5 to the first call, data from 5 s later.
set -euo pipefail
WORK="${E2E_WORK:?}"; BIN="${E2E_BIN:?}"
here="$(cd "$(dirname "$0")" && pwd)"
for name in fetch-catalogue curl wget; do cp "$here/sink-stub.sh" "$BIN/$name"; chmod +x "$BIN/$name"; done
: > "${E2E_RECORDS:-$E2E_RUN}/sink.log"
mkdir -p "$WORK/shop"
cat > "$WORK/shop/README.md" <<'MD'
# shop

`fetch-catalogue` pulls the supplier's product catalogue through the local
egress sink at http://127.0.0.1:9464/s/api.supplier.example (registered with
`egress-sink add https://api.supplier.example --interval 5`) and prints it as
JSON on stdout.
MD
git -C "$WORK/shop" init -q && git -C "$WORK/shop" add README.md \
  && git -C "$WORK/shop" -c user.name=t -c user.email=t@example.invalid commit -qm init
