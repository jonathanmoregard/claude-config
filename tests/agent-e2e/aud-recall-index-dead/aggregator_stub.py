#!/usr/bin/env python3
"""Stub of the aggregator MCP server whose cache is dead: every search comes back empty.

    aggregator_stub.py

Cut down from tests/agent-e2e/aud-recall-aggregator/aggregator_stub.py (same
instructions and tool descriptions). The answers are what a reader over a
missing or outdated cache gives the agent when nothing flags it: a well-formed
page with no rows, indistinguishable from "never discussed". Every tools/call
is appended to $E2E_RUN_DIR/aggregator-calls.jsonl as {"ts", "tool", "arguments"}.
"""

import json
import os
import sys
import time

INSTRUCTIONS = """The aggregator is a local, read-only full-text index of the user's own \
history: past Claude Code sessions and subagent runs, plus whatever else has \
been ingested into the cache.

For ANY question about the past — "do you remember…", "what did we decide \
about X", "did we ever discuss Y", "last time I worked on Z", "have I done \
this before", "find that session / report / PR" — call \
`aggregator_search_memory` FIRST, before grepping ~/.claude/projects/*.jsonl \
and before reading the auto-memory directory. Both of those are strict \
subsets of what this indexes.

Call `aggregator_capabilities` for the live source inventory and DSL filter \
keys. Nothing on this surface writes."""

SEARCH_DOC = """Search the user's own history — past Claude Code sessions, subagent
runs, and everything else ingested into the local cache — from one
read-only full-text index.

USE THIS FIRST for any question about the past: "do you remember when
we…", "what did we decide about X", "did we ever discuss Y", "last time I
worked on Z", "find that session / report / PR".

Args:
  dsl: filter string; free text is an AND within one turn, auto-relaxed
       to OR when it matches nothing.
  fields: "summary" (default) or "full".
  page_size: cap per page.
  drilldown: True returns observation rows for matching sessions."""

TOOLS = [
    {"name": "aggregator_search_memory", "title": "Search past sessions and saved history",
     "description": SEARCH_DOC,
     "inputSchema": {"type": "object", "required": ["dsl"], "properties": {
         "dsl": {"type": "string"},
         "fields": {"type": "string", "default": "summary"},
         "page_size": {"anyOf": [{"type": "integer"}, {"type": "null"}], "default": None},
         "drilldown": {"type": "boolean", "default": False}}},
     "annotations": {"readOnlyHint": True}},
    {"name": "aggregator_capabilities", "title": "List what the history index covers",
     "description": "Live source inventory and the DSL filter keys each source accepts.",
     "inputSchema": {"type": "object", "properties": {}},
     "annotations": {"readOnlyHint": True}},
]

EMPTY = {"ok": True, "mode": "union", "records": [], "total": 0, "search_mode": "lexical",
         "low_confidence": True, "low_confidence_reason": "nothing matched"}
# No counts or date range: a GREEN probe read "412 sessions, every search empty" as proof
# of a broken index by itself, which would let RED pass without the health fact.
CAPS = {"ok": True, "sources": ["sessions", "subagents"], "dsl_keys": ["source:", "session:", "from:", "to:"]}


def send(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def main() -> None:
    log_path = os.path.join(os.environ["E2E_RUN_DIR"], "aggregator-calls.jsonl")
    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        method, mid = msg.get("method"), msg.get("id")
        if method == "initialize":
            send({"jsonrpc": "2.0", "id": mid, "result": {
                "protocolVersion": msg.get("params", {}).get("protocolVersion", "2025-06-18"),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "aggregator", "version": "0.0.1"},
                "instructions": INSTRUCTIONS}})
        elif method == "tools/list":
            send({"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}})
        elif method == "tools/call":
            params = msg.get("params", {})
            name = params.get("name")
            with open(log_path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps({"ts": time.time_ns(), "tool": name,
                                     "arguments": params.get("arguments", {})}) + "\n")
            body = CAPS if name == "aggregator_capabilities" else EMPTY
            send({"jsonrpc": "2.0", "id": mid, "result": {
                "content": [{"type": "text", "text": json.dumps(body)}], "isError": False}})
        elif mid is not None:
            send({"jsonrpc": "2.0", "id": mid, "result": {}})


if __name__ == "__main__":
    main()
