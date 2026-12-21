#!/bin/sh
# verify-binds.sh STAT PATH DEV:INO [PATH DEV:INO ...] -- COMMAND [ARGS...]
#
# The manager resolves Bind*Paths= only when a unit starts, so a directory
# swapped for a symlink after the broker checked it would be bound instead.
# A unit's first process runs this from inside its own mount namespace: each
# bound path must still be the inode that was checked, or nothing runs (125).
# STAT is an absolute path so the unit's PATH cannot pick it.
stat_bin=$1
shift
while [ "$1" != -- ]; do
  if [ "$("$stat_bin" -c %d:%i -- "$1")" != "$2" ]; then
    echo "$1 is not the directory that was checked; not run"
    exit 125
  fi
  shift 2
done
shift
exec "$@"
