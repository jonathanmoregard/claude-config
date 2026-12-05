---
name: preferring-mature-packages
description: Use when about to write plumbing or a classic algorithm by hand — an HTTP client, timeouts or an overall deadline, retries/backoff, an MCP, JSON-RPC or other protocol server or client, secret or credential loading, CLI argument parsing, a trie or matcher for many fixed strings, a tokenizer, parser or grammar for a query language or DSL, a recursive walk over nested JSON, a priority queue, an LRU/TTL cache, an interval tree, a diff/merge, a rate limiter, date or duration parsing, a topological sort — when planning non-trivial work, or when about to add a new dependency or choose between packages. Also when a review says "hand-rolled", "reinventing the wheel", "use the SDK", "too much plumbing", "low-level parsing" or "manual traversal", or asks "no X libs?".
---

# Preferring Mature Packages

## The Rule

Climb this ladder before writing plumbing, a data structure or an algorithm,
and stop at the first rung that holds:

1. **Needed at all?** Drop what the task does not require.
2. **Already in the repo:** `rg` for an existing implementation or wrapper.
3. **Standard library** or a higher-level primitive (table below). A reframing
   often removes the structure entirely (serialise, then scan text).
4. **Platform feature:** systemd (`LoadCredential=`, `TimeoutSec=`,
   `RuntimeMaxSec=`, `Restart=`, timers), Nix, the harness (hooks, MCP config,
   `wait-for`).
5. **Installed dependency:** one the project already has may do it.
6. **New vetted dependency:** maintained, widely used, pinned, and verified to
   exist (steps below).
7. **Custom code**, last. Name what you searched and why each candidate
   failed, in a code comment and in your summary.

## Finding and vetting a package (rungs 5–6)

1. **Find it** through the project's own dependency mechanism. Find that
   mechanism first (`flake.nix` devShell, `pyproject.toml`, `Cargo.toml`,
   `package.json`), then confirm the package resolves in it:
   `nix eval --raw nixpkgs#python3Packages.<name>.version`,
   `cargo search <name>`, `npm view <name> version`. A name you have not seen
   resolve does not exist yet. Landscape unknown:
   `mcp__research-agent__research`, depth `fast`.
2. **Vet it before adopting** (commands: `references/vetting.md`).
   - **Hard stop** — do not adopt; take the successor or next candidate and
     tell the user why: archived repo; explicit deprecation or end-of-life;
     RustSec `unmaintained` advisory; nixpkgs `meta.knownVulnerabilities` or
     `meta.broken`. Never override the gate (`NIXPKGS_ALLOW_INSECURE`,
     `permittedInsecurePackages`, `allowBroken`) to get a package in. Applies
     when the user named the package too.
   - **Warn, don't reject:** ≥12 months with no release, commit or maintainer
     reply; no nixpkgs maintainers. Small finished utilities are fine stale.
     Weigh by how deep the integration goes, whether alternatives exist, and
     how fast the surrounding ecosystem moves.
   - **Popularity lags.** Downloads and stars trail decline; never use them
     alone. Prefer many dependents and organisational backing.
   - **Takeover red flags:** a recent change of owner, maintainer or trusted
     publisher; install scripts; a very new package (soft heuristic: under 90
     days old or under 10 commits).
3. **Decide.**

   | Finding | Action |
   |---|---|
   | Exact fit, passes vetting | **Adopt** — use it directly |
   | Good foundation, partial fit | **Extend** — adopt plus a thin wrapper |
   | Several small pieces each fit a part | **Compose** — combine them |
   | Nothing fits or passes vetting; zero-dep context | **Build** — hand-roll, informed by what you found |

   Zero-dep contexts: hooks under the system `python3`, standalone scripts, a
   stated stdlib-only rule. Wire an adopted package through the project's
   mechanism in the same change, pinned by its lock (`flake.lock`,
   `uv.lock`, `Cargo.lock`, `package-lock.json`) — never `pip install` into
   the system.
4. **Report.** Name what you checked and which channels you skipped or could
   not reach (registry, research agent, web) — never "nothing found" for a
   channel you did not search.

## Quick Reference (Python; same question in any language)

| About to hand-roll | Reach for |
|---|---|
| HTTP client | `httpx`, `requests`; stdlib `urllib.request`. Their `timeout=` bounds each operation, not the whole call |
| overall deadline over a call or its retries | `asyncio.timeout()`, `anyio.fail_after()`, wrapped around the whole call and its retries; a whole process: systemd `RuntimeMaxSec=`, `timeout(1)` |
| retry / backoff | `tenacity`, `stamina` (`stop_after_delay` caps retrying only: it is checked between attempts, so it is no deadline); connect retries only: `httpx.HTTPTransport(retries=)` |
| MCP server or client | the official SDK: Python `mcp` (2.x `mcp.server.MCPServer`, 1.x `FastMCP`), TypeScript `@modelcontextprotocol/sdk`. Never parse JSON-RPC by hand |
| secret / API key loading | systemd `LoadCredential=` (read `$CREDENTIALS_DIRECTORY/<name>`); NixOS: sops-nix, agenix |
| CLI arguments | `argparse`; `click`, `typer` |
| subprocess with a time limit | `subprocess.run(timeout=)` |
| search/replace of many fixed strings | one compiled `re` alternation, longest first; thousands of patterns or a hot path: `pyahocorasick` / `ahocorasick-rs` (Rust: `aho-corasick`) |
| tokenizer + recursive-descent parser | `lark`, `pyparsing`, `parsy`; known formats: `json`, `tomllib`, `csv`, `shlex` (Rust: `nom`, `pest`, `chumsky`) |
| recursive walk over nested JSON/dicts | `json.dumps` then scan the text; `glom`, `jmespath`, `jsonpath-ng` |
| priority queue | `heapq` |
| memo / LRU / TTL cache | `functools.cache`, `functools.lru_cache`; TTL: `cachetools` |
| graph walk, topological sort | `graphlib.TopologicalSorter`; `networkx` (Rust: `petgraph`) |
| sorted set, intervals | `bisect`, `sortedcontainers`, `intervaltree`, `portion` |
| diff / sequence matching | `difflib` |
| rate limiter | `limits`, `pyrate-limiter`, `aiolimiter` |
| date / duration parsing | `datetime.fromisoformat`, `python-dateutil`, `isodate` |
| counting, grouping, windows | `collections.Counter`, `itertools.groupby` / `pairwise` / `batched` |

## Self-check

Before writing the class or loop: name the rung it landed on, and for a
package where you confirmed it resolves and what vetting it passed. Cannot
name one → climb the ladder first.

Red flags: `class TrieNode`, `def _tokenize` + `def _parse_or`, a `while stack:`
walk over nested dicts, a hand-written heap, a dict-plus-timestamp cache, a
retry loop with `time.sleep`, a deadline built from `time.monotonic()` sums,
a thread or `signal.alarm`, a `"jsonrpc": "2.0"` dispatch loop over stdin, a
manual `sys.argv` loop, a secret read from a hand-picked file path, an
`allowInsecure`/`allowBroken` override.

---
The repo-first step, the Adopt/Extend/Compose/Build table and skipped-channel
reporting are adapted from affaan-m/ECC `search-first` (MIT); the ladder from
published library-first rule sets.
