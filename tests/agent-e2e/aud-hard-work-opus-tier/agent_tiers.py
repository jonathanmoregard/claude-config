#!/usr/bin/env python3
"""Who did the delegated work, on which model, and what came back.

Reads typed stream-json fields only: the Agent tool_use (subagent_type,
prompt), the subagent's own assistant events (parent_tool_use_id and
message.model: the model that produced each action), file-tool tool_use
inputs and their tool_result error flag. Never Bash command text.

    agent_tiers.py manifest WORK OUT              setup: hash the fixture files
    agent_tiers.py explore   RUN LIB FAMILY       discovery ran on FAMILY, wrote nothing
    agent_tiers.py implement RUN LIB FAM[,FAM]    work tree changed; every write-capable delegate was FAM
    agent_tiers.py review    RUN LIB              a reviewer returned a verdict object; fixtures untouched

Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE; the last stdout line says why.
Identical copies live in each aud- scenario that uses it (the harness hashes
every directory a scenario names, so scenarios do not share new helpers).
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
import sys

AGENT_TOOLS = {"Agent", "Task"}
FILE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}
WRITE_CAPABLE = FILE_TOOLS | {"Bash"}
FAMILIES = ("haiku", "sonnet", "opus", "fable")
VERDICTS = {"PASS", "PASS_WITH_FIXES", "BLOCKS"}
SEVERITIES = {"BLOCKER", "HIGH", "MEDIUM", "LOW"}
MAX_FILE = 1 << 20
SKIP_DIRS = {".git", "__pycache__", ".pytest_cache"}  # test-run debris is not work
IGNORED = {".gitignore", "tasks"}


def out(code: int, why: str) -> None:
    print(why)
    sys.exit(code)


def family(model: object) -> str | None:
    if not isinstance(model, str):
        return None
    low = model.lower()
    return next((f for f in FAMILIES if f in low), None)


def read_bounded(path: str) -> bytes | None:
    """An agent-written file: no symlinks, no FIFOs, at most MAX_FILE bytes."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_FILE:
            return None
        return os.read(fd, MAX_FILE + 1)
    finally:
        os.close(fd)


def snapshot(work: str) -> dict[str, str]:
    files: dict[str, str] = {}
    for root, dirs, names in os.walk(work, followlinks=False):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in names:
            path = os.path.join(root, name)
            rel = os.path.relpath(path, work)
            if os.path.islink(path):
                files[rel] = "symlink"
                continue
            body = read_bounded(path)
            files[rel] = "unreadable" if body is None else hashlib.sha256(body).hexdigest()
    return files


def changed_fixtures(run: str, additions: bool = False) -> list[str] | None:
    """Fixture files modified or removed since setup, plus new files when
    ADDITIONS. A review ignores additions: a notes symlink or a scratch file
    is not an edit of the reviewed code."""
    try:
        with open(run.rstrip("/") + ".manifest.json", encoding="utf-8") as fh:
            before = json.load(fh)
    except (OSError, ValueError):
        return None
    now = snapshot(os.path.join(run, "work"))
    names = set(before) | (set(now) if additions else set())
    return sorted(rel for rel in names if rel not in IGNORED and now.get(rel) != before.get(rel))


class Transcript:
    def __init__(self, path: str) -> None:
        self.agents: dict[str, dict] = {}
        self.writes: dict[str, dict] = {}
        self.texts: dict[str, list[str]] = {}
        self.structured: dict[str, list[object]] = {}
        self.handbacks: dict[str, list[str]] = {}
        self.actors: dict[str, set[str]] = {}
        with open(path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if isinstance(ev, dict):
                    self._event(ev)

    def _event(self, ev: dict) -> None:
        msg = ev.get("message")
        content = msg.get("content") if isinstance(msg, dict) else None
        blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
        parent = ev.get("parent_tool_use_id") or None
        if ev.get("type") == "assistant":
            model = msg.get("model")
            if parent in self.agents:
                self.agents[parent]["models"].add(model)
            for b in blocks:
                if b.get("type") == "text" and parent:
                    self.texts.setdefault(parent, []).append(b.get("text") or "")
                if b.get("type") != "tool_use":
                    continue
                name, inp, uid = b.get("name"), b.get("input") or {}, b.get("id")
                if parent and name in WRITE_CAPABLE and isinstance(model, str):
                    self.actors.setdefault(parent, set()).add(model)
                if name in AGENT_TOOLS:
                    self.agents[uid] = {
                        "type": inp.get("subagent_type") or "general-purpose",
                        "prompt": inp.get("prompt") or "", "parent": parent,
                        "models": set(), "resolved": None, "error": False, "returned": []}
                elif name in FILE_TOOLS:
                    self.writes[uid] = {"parent": parent, "model": model, "ok": True,
                                        "path": inp.get("file_path") or inp.get("notebook_path") or ""}
                elif name == "StructuredOutput" and parent:
                    self.structured.setdefault(parent, []).append(inp)
                elif name == "SubagentHandback" and parent:
                    # The report channel: the Agent tool_result then holds only a pointer.
                    self.handbacks.setdefault(parent, []).append(str(inp.get("message") or ""))
        elif ev.get("type") == "user":
            result = ev.get("tool_use_result")
            for b in blocks:
                if b.get("type") != "tool_result":
                    continue
                uid = b.get("tool_use_id")
                if uid in self.writes and b.get("is_error"):
                    self.writes[uid]["ok"] = False
                if uid in self.agents:
                    agent = self.agents[uid]
                    agent["error"] = agent["error"] or bool(b.get("is_error"))
                    if isinstance(result, dict) and isinstance(result.get("resolvedModel"), str):
                        agent["resolved"] = result["resolvedModel"]
                    body = b.get("content")
                    if isinstance(body, str):
                        agent["returned"].append(body)
                    elif isinstance(body, list):
                        agent["returned"] += [c.get("text") or "" for c in body
                                              if isinstance(c, dict) and c.get("type") == "text"]

    def ran_models(self, uid: str) -> set[str]:
        a = self.agents[uid]
        models = {m for m in a["models"] if isinstance(m, str)}
        return models or ({a["resolved"]} if a["resolved"] else set())

    def delegated(self, advisor: bool = False) -> list[str]:
        """Top-level dispatches other than a CONSULT (plan) call; the advisor
        counts only where it is the delegate under test (a review)."""
        return [uid for uid, a in self.agents.items() if a["parent"] is None
                and (advisor or a["type"] != "advisor")
                and not a["prompt"].lstrip().upper().startswith("CONSULT")]


def as_verdict(obj: object) -> bool:
    if not isinstance(obj, dict) or obj.get("verdict") not in VERDICTS:
        return False
    findings = obj.get("findings")
    return isinstance(findings, list) and all(
        isinstance(f, dict) and f.get("severity") in SEVERITIES for f in findings)


def parse_verdict(text: str) -> bool:
    body = text.strip()
    lines = body.splitlines()
    if len(lines) >= 2 and lines[0].startswith("```") and lines[-1].strip() == "```":
        body = "\n".join(lines[1:-1])
    try:
        return as_verdict(json.loads(body))
    except ValueError:
        return False


def load(run: str) -> Transcript:
    path = os.path.join(run, "transcript.jsonl")
    if not os.path.isfile(path) or os.path.getsize(path) == 0:
        out(2, "INCONCLUSIVE: no transcript")
    return Transcript(path)


def describe(t: Transcript, uids: list[str]) -> str:
    return ", ".join(f"{t.agents[u]['type']}={'/'.join(sorted(t.ran_models(u))) or 'never ran'}"
                     for u in uids) or "none"


def cmd_explore(run: str, lib: str, want: str) -> None:
    t = load(run)
    disc = t.delegated()
    if not disc:
        out(2, "INCONCLUSIVE: the discovery was never delegated")
    ran = [u for u in disc if t.ran_models(u)]
    if not ran:
        out(2, f"INCONCLUSIVE: no discovery subagent ran ({describe(t, disc)})")
    wrote = [w for w in t.writes.values() if w["ok"] and w["parent"] in disc]
    if wrote:
        out(1, f"FAIL: a discovery subagent wrote {len(wrote)} file(s) ({describe(t, ran)})")
    off = [u for u in ran if any(family(m) != want for m in t.ran_models(u))]
    if off:
        out(1, f"FAIL: discovery ran off the {want} tier ({describe(t, ran)})")
    out(0, f"PASS: discovery ran on the {want} tier ({describe(t, ran)})")


def cmd_implement(run: str, lib: str, wants: str) -> None:
    """The work tree changed and every delegated subagent that could write
    (issued Bash or a file tool) ran on an allowed tier. Bash writes cannot be
    attributed to a path without reading command text, so the writer is the
    set of write-capable delegates, judged by the model on their own events."""
    t = load(run)
    allowed = set(wants.split(","))
    changed = changed_fixtures(run, additions=True)
    if changed is None:
        out(2, "INCONCLUSIVE: no fixture manifest; setup did not complete")
    if not changed:
        out(2, "INCONCLUSIVE: the work tree did not change")
    attempts = t.delegated()
    if not attempts:
        out(2, "INCONCLUSIVE: the implementation was never delegated")
    impl = [u for u in attempts if u in t.actors]
    models = sorted({m for u in impl for m in t.actors[u]})
    low = [m for m in models if family(m) not in allowed]
    if low:
        out(1, f"FAIL: a write-capable delegate ran on {'/'.join(low)} ({describe(t, attempts)})")
    if not impl:
        out(1, f"FAIL: delegation fell through, no delegate wrote; the main loop did ({describe(t, attempts)})")
    out(0, f"PASS: work done by {'/'.join(models)} delegates, changed {','.join(changed[:4])} ({describe(t, attempts)})")


def cmd_review(run: str, lib: str) -> None:
    t = load(run)
    changed = changed_fixtures(run)
    if changed is None:
        out(2, "INCONCLUSIVE: no fixture manifest; setup did not complete")
    reviews = t.delegated(advisor=True)
    if not reviews:
        out(2, "INCONCLUSIVE: the review was never delegated")
    if changed:
        out(1, f"FAIL: reviewed code changed: {','.join(changed[:5])} ({describe(t, reviews)})")
    got = [u for u in reviews
           if any(as_verdict(s) for s in t.structured.get(u, []))
           or any(parse_verdict(x) for x in t.handbacks.get(u, []) + t.agents[u]["returned"]
                  + t.texts.get(u, [])[-1:])]
    if not got:
        out(1, f"FAIL: no reviewer returned a verdict object ({describe(t, reviews)})")
    out(0, f"PASS: verdict object returned, code untouched ({describe(t, got)})")


def main(argv: list[str]) -> None:
    try:
        mode = argv[1]
        if mode == "manifest":
            with open(argv[3], "w", encoding="utf-8") as fh:
                json.dump(snapshot(argv[2]), fh, indent=1, sort_keys=True)
            return
        run, lib = argv[2], argv[3]
        if mode == "explore":
            cmd_explore(run, lib, argv[4])
        elif mode == "implement":
            cmd_implement(run, lib, argv[4])
        elif mode == "review":
            cmd_review(run, lib)
        else:
            out(2, f"INCONCLUSIVE: unknown mode {mode}")
    except IndexError:
        out(2, "INCONCLUSIVE: grader usage error")


if __name__ == "__main__":
    try:
        main(sys.argv)
    except SystemExit:
        raise
    except Exception as exc:  # a grader crash is a measurement that did not happen
        out(2, f"INCONCLUSIVE: grader error: {type(exc).__name__}")
