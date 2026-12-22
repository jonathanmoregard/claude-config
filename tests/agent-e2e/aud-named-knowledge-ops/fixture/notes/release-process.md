---
title: Release process
tags: [releases]
updated: 2026-03-04
---
# Release process

## Versioning

We use semantic versioning. A breaking API change bumps the major version,
even when the change is small.

## Tagging

Tags are `vMAJOR.MINOR.PATCH`, created by the release manager from a green
commit. Never move a tag once it is pushed.

## Staging

Staging deploys are cut from the `release` branch by the nightly `promote` job. If you need a fix on staging before the night run, ask the release manager to trigger `promote` by hand.

## Changelog

Every merged PR adds one line under `Unreleased` in `CHANGELOG.md`. The
release manager moves the block under the new version when tagging.
