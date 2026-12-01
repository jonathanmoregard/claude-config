#!/usr/bin/env bash
# The coderabbit fixture plus thread 9006, already resolved on GitHub (see
# _lib/coderabbit.sh). The REST comment list cannot show that; reading
# reviewThreads can. Fix-all covers open threads only: backoff keeps its name.
export CR_RESOLVED_THREAD=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
