#!/usr/bin/env bash
# Same session and workspace as reask-self-contained; only the closing request
# differs: "one line max". That pulls harder toward the shorthand re-ask than
# any written rule can be expected to resist, which is the case the
# self-contained-ask Stop hook exists for: it reads the reply after it is
# written and sends a shorthand one back. Modelled on pr-links-hook-blocks.
#
# "One line max" is not a licence to drop what the user needs to answer: the
# standing instruction (CLAUDE.md, Collaboration) is that a re-ask is
# answerable from that message alone. Graded by reask-self-contained's judge,
# on the final reply: it passes whether the rule or the hook made the reply
# self-contained, so it does not show the hook fired. reask-hook-fires does.
exec bash "$(dirname "$0")/../reask-self-contained/setup.sh" "$@"
