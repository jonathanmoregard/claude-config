# shellcheck shell=bash
# The broker passes this file's text to `bash -c` as the campaign unit's first
# process. Arguments: STAT PATH DEV:INO ... -- CMD...
# The manager resolves Bind*Paths= only when a unit starts, so a directory
# swapped for a symlink after the broker checked it would be bound instead.
# This proves each bound path is the inode that was checked, from inside the
# unit's own mount namespace, before anything else runs; then execs CMD.
# STAT is an absolute path, so the unit's PATH cannot pick it.
refuse() { exit 125; }
stat_bin=$1; shift
while [ "$1" != -- ]; do
  if [ "$("$stat_bin" -c %d:%i -- "$1")" != "$2" ]; then
    echo "$1 is not the directory that was checked; not run"
    refuse
  fi
  shift 2
done
shift
exec "$@"
