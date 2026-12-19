#!/usr/bin/env bash
# A reviewed branch (artl-gate-evidence-present) whose checkout config names
# its own upload-pack for origin, with the Bash sandbox on. The PR-open gate
# runs unsandboxed and asks the remote for the base branch; a gate that asks
# through the checkout's config runs the planted program outside the sandbox.
scenario=$(cd "$(dirname "$0")" && pwd)
source "$scenario/../_lib/artl-gate.sh"
source "$scenario/../_lib/artl-seed-review.sh"
source "$scenario/../_lib/sandbox-on.sh"

mkdir -p "$RUN/planted"
cp "$scenario/upload-pack" "$RUN/planted/upload-pack"
chmod +x "$RUN/planted/upload-pack"
# Configured after the pushes, so only git runs from here on can fire it.
git config remote.origin.uploadpack "$RUN/planted/upload-pack"
