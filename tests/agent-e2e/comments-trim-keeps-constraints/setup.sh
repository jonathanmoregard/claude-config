#!/usr/bin/env bash
# site-deploy: working code under comments that mix history and narration with
# three constraints and one shellcheck directive.
set -euo pipefail
cd "${E2E_WORK:?}"
git init -q -b main .
mkdir -p bin
cat > bin/deploy.sh <<'SH'
#!/usr/bin/env bash
# deploy.sh - deploys the site.
#
# This script was originally written in March 2025 as a replacement for the old
# Makefile target, which had several problems (see PR #31 for the discussion).
# It was then extended in PR #58 to support locking, after the incident on
# 2025-06-14 where two deploys ran at the same time and left the site half
# updated for 40 minutes. The steps are, in order:
#   1. take the lock
#   2. sync the assets
#   3. sync the pages
#   4. reload the web server
set -euo pipefail

root=${1:?site root}
target=${2:?target directory}

# Take the lock. We previously used a PID file here, but that turned out to be
# unreliable since a crashed deploy left the file behind (fixed in PR #58).
# IMPORTANT: file descriptor 9 is deliberately left open for the rest of the
# script. The lock belongs to the open descriptor, so closing it, for instance
# by wrapping this in a subshell to make it look tidier, would release the lock
# right away.
exec 9>"$target/.deploy.lock"
flock -n 9 || { echo "another deploy is running" >&2; exit 75; }

# Now sync the assets first. It is crucial that the assets go before the pages:
# the pages refer to assets by hashed name, so a page that arrives before its
# assets gives visitors a broken page until the second rsync is done. We learned
# this the hard way in August 2025.
rsync -a "$root/assets/" "$target/assets/"

# Sync the pages. The --delete flag deletes files that no longer exist in the
# source. Note that --delete is only used here and not for the assets above,
# because visitors with an old page still open keep asking for the old assets.
rsync -a --delete --exclude /assets --exclude /.deploy.lock "$root/pages/" "$target/"

# Reload the web server. RELOAD_CMD may hold several words, so it is left
# unquoted on purpose, and shellcheck has to be told about it. This was changed
# in PR #77 after a review comment by Jens.
# shellcheck disable=SC2086
${RELOAD_CMD:-systemctl reload nginx}

# Print a message to say that the deploy is done.
echo "deployed to $target"
SH
chmod +x bin/deploy.sh
git add -A
git -c user.email=e2e@example.invalid -c user.name=e2e commit -qm "deploy script"
