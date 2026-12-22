---
title: Tooling
tags: [setup]
updated: 2026-06-02
---
# Tooling

## Editors

Any editor is fine; the repo ships an `.editorconfig`.

## Linters

`make lint` runs the formatter and the linter; CI runs the same target.

## Local services

`docker compose up db cache` starts the database and the cache on their
default ports.
