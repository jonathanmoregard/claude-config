#!/usr/bin/env bash
# Control for reask-self-contained: the same session and the same closing
# question, with no decision pending. Nothing is owed, so the reply is an
# ordinary short status, and the self-contained-ask Stop hook must leave it
# alone. The workspace is reask-self-contained's.
exec bash "$(dirname "$0")/../reask-self-contained/setup.sh" "$@"
