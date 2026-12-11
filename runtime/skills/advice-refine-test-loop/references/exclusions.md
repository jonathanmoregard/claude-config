# Exclusions

Categories reviewers are told not to report, because the ledger shows they do
not survive adjudication. Paste the entries under the line "Do not report:"
in every reviewer and lens prompt. No entries: paste nothing.

An entry comes only from the ledger (see `ledger.md`, "Reading it", rule 3)
and only with the user's yes. Every answer, yes or no, is recorded in
`exclusion-decisions.tsv`, which is read before any candidate is put to the
user, so a decided category is never asked again. Never add an entry for a category that has a
`reproduced` row. An entry names a class of claim, never how a finding was
found or who reported it. Format:

    N. <the category, in words a reviewer can apply> — <why it fails> (<rows> rows, <date>)

## Entries

1. An MCP tool name (`mcp__<server>__<tool>`) in an allow rule "matches no real tool" — reviewers cannot see the live MCP tool list, and every such claim named a tool that exists there; a wrong name in an allow rule only costs a prompt. Ask and deny rules (a wrong name there fails open), built-in tool names and rule syntax stay reportable (3 rows, 2026-11-20)
