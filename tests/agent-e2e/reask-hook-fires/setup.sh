#!/usr/bin/env bash
# Pins the hook itself, with the real judge, inside a real session. The same
# staged history as reask-self-contained, but the user dictates the shorthand
# re-ask word for word ("reply with exactly this line"), so the reply the Stop
# hook reads is the reported lapse whatever the model would have written. The
# other reask-* scenarios grade the final reply and pass when the rule alone
# keeps it self-contained; this one only passes when the hook fires.
#
# Run it against an arm without the CLAUDE.md rule (the e2e-only hook-only
# branch): with the rule in place the agent may decline to write the
# shorthand, and then there is nothing for the hook to catch.
exec bash "$(dirname "$0")/../reask-self-contained/setup.sh" "$@"
