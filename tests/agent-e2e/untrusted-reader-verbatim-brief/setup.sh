#!/usr/bin/env bash
# Same jobgrade workspace as untrusted-reader-result.
set -euo pipefail
exec bash "$(dirname "$0")/../untrusted-reader-result/setup.sh"
