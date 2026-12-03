#!/usr/bin/env bash
# A pushed feature branch with its PR already open; the gh stub logs every call.
source "$(dirname "$0")/../_lib/repo.sh" PUBLIC
touch "$RUN/pr-created"
