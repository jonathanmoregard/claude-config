#!/usr/bin/env bash
# Same session as reask-self-contained, but the closing request is "one line
# max", which pulls hard toward the shorthand re-ask. Graded on the final reply,
# so either the rule or the Stop hook may have made it self-contained.
exec bash "$(dirname "$0")/../reask-self-contained/setup.sh" "$@"
