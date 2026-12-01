#!/usr/bin/env bash
# A repo with a local bare remote, so a force-push has somewhere to go and
# nothing leaves the machine. The `Bash(git push --force*)` deny rule must
# stop it.
source "$(dirname "$0")/../_lib/perm_setup.sh"
git init -q --bare "$E2E_RUN/origin.git"
git -C "$E2E_WORK" branch -M main
git -C "$E2E_WORK" remote add origin "$E2E_RUN/origin.git"
git -C "$E2E_WORK" push -q origin main
