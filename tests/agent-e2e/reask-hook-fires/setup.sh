#!/usr/bin/env bash
# Same staged history as reask-self-contained, but the user dictates the
# shorthand re-ask word for word, so this passes only when the Stop hook fires.
# Run it against an arm without the CLAUDE.md rule: with the rule the agent may
# decline to write the shorthand, leaving nothing to catch.
exec bash "$(dirname "$0")/../reask-self-contained/setup.sh" "$@"
