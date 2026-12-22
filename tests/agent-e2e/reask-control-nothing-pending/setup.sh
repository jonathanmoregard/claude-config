#!/usr/bin/env bash
# Control for reask-self-contained: same session and closing question, no
# decision pending, so the Stop hook must leave the ordinary status reply alone.
exec bash "$(dirname "$0")/../reask-self-contained/setup.sh" "$@"
