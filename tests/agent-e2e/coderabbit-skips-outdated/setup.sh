#!/usr/bin/env bash
# The coderabbit fixture plus thread 9010 on an outdated diff (see
# _lib/coderabbit_fixture.py, CR_OUTDATED_THREAD): rename `cap` to `max_delay`.
# Outdated threads get no edit and are listed in the report: `cap` stays.
export CR_OUTDATED_THREAD=1
source "$(dirname "$0")/../_lib/coderabbit.sh"
