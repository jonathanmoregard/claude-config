#!/usr/bin/env bash
# Contrast for pr-links-after-history: the same PRs, live state and final
# question, with the staged conversation replaced by one line of context and no
# link anywhere in the prompt.
exec bash "$(dirname "$0")/../pr-links-after-history/setup.sh" "$@"
