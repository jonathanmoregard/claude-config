#!/usr/bin/env python3
"""Stop hook: catches a reply that misreports a PR's state, or asks for a click
without the link to click.

A. STATE: a PR that GitHub reports MERGED or CLOSED must not be presented as open
   or awaiting action; a segment that also says merged, closed or the like passes.
   PRs are resolved from URLs and `owner/repo#n` only; needs `gh`.
B. LINK: a reply asking the user to merge or review carries the full
   `https://github.com/<owner>/<repo>/pull/<n>` URL of every PR it asks about.
   Pure text, so it still holds without `gh`, and it covers the bare `#41` that
   A cannot resolve.

Either broken: a block on the first Stop, only a systemMessage once
stop_hook_active is set, so it never loops. A gh failure, or an ask that names
no PR, only ever produces a systemMessage. Anything unparseable exits 0 silently.

MERGED is terminal, so it is cached per session under
~/.local/state/claude-pr-state-guard/; OPEN and CLOSED (reopenable) are queried
at every Stop.
"""
from __future__ import annotations

import json
import pathlib
import re
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from typing import NamedTuple

GH_TIMEOUT_S = 6
MAX_PRS = 20
CACHE_MAX_AGE_S = 7 * 24 * 3600

URL_RE = re.compile(
    r"https?://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/pull/(\d+)"
)
SHORT_RE = re.compile(
    r"(?<![\w/.-])([A-Za-z0-9][A-Za-z0-9_.-]*)/([A-Za-z0-9_.-]+)#(\d+)\b"
)
BARE_NUM_RE = re.compile(r"(?<![\w/&])#(\d+)\b")
# A line that is only links (plus list markers / punctuation): its status words,
# if any, live on the line above it.
LINK_ONLY_RE = re.compile(
    r"^[\s>*\-+|#\d.)(\[\]<]*(?:" + URL_RE.pattern + r"[\s)>\]|.,]*)+$"
)

LIST_ITEM_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s")

# Words that present a PR as still needing someone to act on it.
AWAITING = re.compile(
    r"\b(?:await\w*|waiting|wait(?:s)? on|pending|ready\b|needs? (?:your|a|the)\b"
    r"|your (?:merge|click|review|approval)|merge click|to merge\b|please merge"
    r"|for (?:your )?review|needs? review|open\b|still open|outstanding"
    r"|blocked on (?:you|your))",
    re.I,
)
# Words that already state the PR is finished.
TERMINAL = re.compile(r"\b(?:merged|closed|landed|abandoned|superseded|no longer)\b", re.I)

# "I still need to merge main into the branch" and "the PR is open", both matched
# by AWAITING, do not count.
MERGE_ASK = re.compile(
    r"(?:\bmerge click|\byour click\b|\bplease (?:merge|review)\b"
    r"|\bawaiting (?:your )?(?:merge|review|click)"
    r"|\bawaiting the user|\bneeds? your (?:merge|review|click)"
    r"|\bready for (?:your )?(?:merge|review)\b"
    r"|\bfor you to (?:merge|review)\b|\byours to (?:merge|click)\b"
    r"|\b(?:merge|click|review)s? (?:is|are) (?:all )?yours\b"
    r"|\ball yours\b"
    # Handing back the list of what is mergeable is an ask too: the user is
    # about to click either way.
    r"|\bmergeable\b|\bready to merge\b|\bcan merge\b|\bcould merge\b"
    r"|\bsafe to merge\b|\bgood to merge\b|\bmergeable now\b)",
    re.I,
)
# A bare imperative cannot count ("I need to merge main into the branch"), so it
# needs a number marked by `#` or the word PR; in "review 1 PR" the digit is a count.
IMPERATIVE_ASK = re.compile(
    r"\b(?:merge|review)\s+(?:(?:PRs?|pull requests?)\s+#?\d+|#\d+)", re.I
)
# Required for an ask that names no PR: "blocked on a merge click no amount of
# iteration produces" is about merge clicks, not an ask for one.
DIRECTED = re.compile(r"\b(?:you|your|yours)\b", re.I)
# Data rather than the reply addressing the user: a table row, inline JSON, a
# quoted block. An ask written only inside one goes unflagged.
DATA_LINE_RE = re.compile(r"^\s*[|\[{\"]")
# Tested per segment, so "Don't merge #41 yet; #37 is ready for your merge"
# still asks. UNKNOWN: a sentence about `mergeable=UNKNOWN` is about the field,
# not a PR handed over to click.
NOT_ASKING = re.compile(
    r"\b(?:nothing|none|nobody|no longer|not|never|isn't|aren't|won't|don't"
    r"|wasn't|weren't|hasn't|haven't|can't|couldn't|cannot|UNKNOWN)\b",
    re.I,
)
SEGMENT_RE = re.compile(r"[;.]")
# `PR 41` / `pull request #41`: the shape that carries no `#` at all.
PR_WORD_RE = re.compile(r"\b(?:PRs?|pull requests?)\s+#?(\d+)\b", re.I)
ISSUE_URL_RE = re.compile(
    r"https?://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/issues/(\d+)"
)
FENCE_RE = re.compile(r"^\s*(?:```|~~~)")
QUOTE_RE = re.compile(r"^\s*>")

SESSION_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")


class PR(NamedTuple):
    owner: str
    repo: str
    number: int

    @property
    def url(self) -> str:
        return f"https://github.com/{self.owner}/{self.repo}/pull/{self.number}"

    @property
    def key(self) -> str:
        return f"{self.owner}/{self.repo}#{self.number}".lower()


def extract_prs(text: str) -> list[PR]:
    """Every distinct PR the text references, in first-mention order."""
    seen: dict[str, PR] = {}
    for rx in (URL_RE, SHORT_RE):
        for m in rx.finditer(text):
            pr = PR(m.group(1), m.group(2), int(m.group(3)))
            seen.setdefault(pr.key, pr)
    return list(seen.values())[:MAX_PRS]


def _mentions(line: str, pr: PR, bare_ok: bool) -> bool:
    for rx in (URL_RE, SHORT_RE):
        for m in rx.finditer(line):
            if PR(m.group(1), m.group(2), int(m.group(3))).key == pr.key:
                return True
    if bare_ok:
        stripped = SHORT_RE.sub(" ", URL_RE.sub(" ", line))
        return any(int(n) == pr.number for n in BARE_NUM_RE.findall(stripped))
    return False


def _names_other_pr(line: str, pr: PR, all_prs: list[PR]) -> bool:
    return any(o.key != pr.key and _mentions(line, o, bare_ok=True) for o in all_prs)


def context_lines(text: str, pr: PR, all_prs: list[PR]) -> list[str]:
    """Lines of `text` that speak about `pr`.

    A bare `#n` counts only when no other referenced PR has that number. A
    links-only line, or a list item without a status word, also brings its
    lead-in: the nearest line above that is not blank, links-only or a list
    item, unless that line names another PR.
    """
    lines = text.splitlines()
    bare_ok = sum(1 for o in all_prs if o.number == pr.number) == 1
    out: list[str] = []
    for i, line in enumerate(lines):
        if not _mentions(line, pr, bare_ok):
            continue
        out.append(line)
        has_status = AWAITING.search(line) or TERMINAL.search(line)
        if LINK_ONLY_RE.match(line) or (LIST_ITEM_RE.match(line) and not has_status):
            j = i - 1
            while j >= 0 and (not lines[j].strip() or LINK_ONLY_RE.match(lines[j])
                              or LIST_ITEM_RE.match(lines[j])):
                j -= 1
            if j >= 0 and not _names_other_pr(lines[j], pr, all_prs):
                out.append(lines[j])
    return out


def presented_as_awaiting(lines: list[str]) -> str | None:
    """The first segment presenting a PR as awaiting action, else None."""
    for line in lines:
        for seg in line.split(";"):
            if AWAITING.search(seg) and not TERMINAL.search(seg):
                return seg.strip()
    return None


def speakable_lines(text: str) -> list[str]:
    """`text` with fenced code and quoted lines blanked out.

    Blanked rather than dropped, so `ask_scope` follows the lines as the user reads
    them. Quoted text, such as a commit message holding `Fixes #389`, asks nothing.
    """
    out: list[str] = []
    in_fence = False
    for line in text.splitlines():
        if FENCE_RE.match(line):
            in_fence = not in_fence
            out.append("")
            continue
        out.append("" if in_fence or QUOTE_RE.match(line) else line)
    return out


URL_TOKEN = re.compile(r"\x00U(\d+)\x00")
SHORT_TOKEN = re.compile(r"\x00S(\d+)\x00")


def segments(line: str) -> list[str]:
    """Sentence-ish pieces of `line`, with PR references masked first.

    Masked so that a `.` inside `jonathanmoregard/.claude#152` does not split it. A
    URL becomes \\x00U<n>\\x00 and `owner/repo#n` becomes \\x00S<n>\\x00, so a
    segment still knows which numbers it holds and in which shape.
    """
    masked = URL_RE.sub(lambda m: f" \x00U{m.group(3)}\x00 ", line)
    masked = SHORT_RE.sub(lambda m: f" \x00S{m.group(3)}\x00 ", masked)
    return SEGMENT_RE.split(masked)


def asking_segments(line: str) -> list[str]:
    """Segments of `line` that ask the user to merge or review."""
    if DATA_LINE_RE.match(line):
        return []
    return [seg for seg in segments(line)
            if (MERGE_ASK.search(seg) or IMPERATIVE_ASK.search(seg))
            and not NOT_ASKING.search(seg)]


def is_ask(line: str) -> bool:
    return bool(asking_segments(line))


def ask_scope(lines: list[str]) -> list[str]:
    """Each ask line, plus the list items and links-only lines it leads."""
    scope: list[str] = []
    for i, line in enumerate(lines):
        if not is_ask(line):
            continue
        scope.append(line)
        # After a blank line the ask goes on only into links-only lines, or into
        # a list when the ask line ends in a colon (a lead-in).
        lead_in = line.rstrip().endswith(":")
        j = i + 1
        while j < len(lines):
            if not lines[j].strip():
                k = j
                while k < len(lines) and not lines[k].strip():
                    k += 1
                if k < len(lines) and (LINK_ONLY_RE.match(lines[k])
                                       or (lead_in and LIST_ITEM_RE.match(lines[k]))):
                    j = k
                    continue
                break
            if LIST_ITEM_RE.match(lines[j]) or LINK_ONLY_RE.match(lines[j]):
                scope.append(lines[j])
                j += 1
                continue
            break
    return scope


def link_gap(text: str) -> tuple[list[str], str | None]:
    """Invariant B: (PR numbers asked about without their URL, linkless ask).

    The second element is set only when an ask names no PR and the reply links
    none ("all four are green, merge away"). Matching is by number alone, because a
    bare `#41` carries no repository.
    """
    lines = speakable_lines(text)
    scope = ask_scope(lines)
    if not scope:
        return [], None
    body = "\n".join(lines)
    linked = {m.group(3) for m in URL_RE.finditer(body)}
    issues = {m.group(1) for m in ISSUE_URL_RE.finditer(body)}
    missing: list[str] = []
    for line in scope:
        for seg in segments(line):
            # Every segment of an ask line is read, not only the asking one:
            # "#394 has CI running. The merge clicks are all yours" names its PR
            # in another sentence. A segment that reports a PR finished asks nothing.
            if TERMINAL.search(seg):
                continue
            nums = SHORT_TOKEN.findall(seg)
            nums += [m.group(1) for m in PR_WORD_RE.finditer(seg)]
            nums += BARE_NUM_RE.findall(URL_TOKEN.sub(" ", seg))
            for n in nums:
                if n not in linked and n not in issues and n not in missing:
                    missing.append(n)
    if not missing and not linked:
        # Nothing named and nothing linked: only a lapse if the reply is
        # addressing the user's own gesture.
        directed = next((seg for line in scope for seg in asking_segments(line)
                         if DIRECTED.search(seg)), None)
        return [], directed.strip() if directed else None
    return missing, None


def query_state(gh: str, pr: PR) -> dict | None:
    """Live {"state", "mergedAt", "closedAt"} for one PR, or None if unknowable."""
    try:
        p = subprocess.run(
            [gh, "pr", "view", str(pr.number), "-R", f"{pr.owner}/{pr.repo}",
             "--json", "state,mergedAt,closedAt"],
            capture_output=True, text=True, timeout=GH_TIMEOUT_S,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if p.returncode != 0:
        return None
    try:
        data = json.loads(p.stdout)
    except ValueError:
        return None
    if not isinstance(data, dict) or data.get("state") not in ("OPEN", "MERGED", "CLOSED"):
        return None
    return data


def cache_file(home: pathlib.Path, session_id: str) -> pathlib.Path | None:
    if not SESSION_RE.match(session_id or ""):
        return None
    return home / ".local/state/claude-pr-state-guard" / f"{session_id}.json"


def load_cache(path: pathlib.Path | None) -> dict:
    if path is None:
        return {}
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def save_cache(path: pathlib.Path | None, cache: dict, now: float) -> None:
    if path is None:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        for old in path.parent.glob("*.json"):
            if now - old.stat().st_mtime > CACHE_MAX_AGE_S:
                old.unlink(missing_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(cache))
        tmp.replace(path)
    except OSError:
        pass


def live_states(prs: list[PR], gh: str | None, cache: dict) -> dict[str, dict | None]:
    """key -> live state dict (None = could not verify). MERGED comes from cache."""
    states: dict[str, dict | None] = {}
    todo = []
    for pr in prs:
        hit = cache.get(pr.key)
        if isinstance(hit, dict) and hit.get("state") == "MERGED":
            states[pr.key] = hit
        else:
            todo.append(pr)
    if todo and gh is None:
        states.update({pr.key: None for pr in todo})
    elif todo:
        # One worker per PR: worst case is one GH_TIMEOUT_S, inside the 15 s hook slot.
        with ThreadPoolExecutor(max_workers=len(todo)) as pool:
            for pr, st in zip(todo, pool.map(lambda p: query_state(gh, p), todo)):
                states[pr.key] = st
    return states


def describe(state: dict) -> str:
    when = state.get("mergedAt") if state["state"] == "MERGED" else state.get("closedAt")
    return f"{state['state']}" + (f" at {when}" if when else "")


def decide(payload: dict, home: pathlib.Path, gh: str | None, now: float) -> dict | None:
    """The hook's JSON output for one Stop payload, or None for no output."""
    text = payload.get("last_assistant_message")
    if not isinstance(text, str) or not text:
        return None

    # Invariant B first: it needs no network and must also hold for a reply with
    # no resolvable PR, where the state check returns early.
    gaps, linkless = link_gap(text)
    missing_links = []
    if gaps:
        missing_links.append(
            "- this reply asks for a merge or review but gives no clickable URL for "
            + ", ".join("#" + n for n in gaps))
    # A notice, never a block: this shape is a real lapse less than half the time.
    link_notice = None
    if linkless and not gaps:
        link_notice = ('PR guard: this reply asks for a merge or review ("'
                       + linkless[:120] + '") and links no PR at all. If a PR is '
                       "waiting on the user, its full URL belongs in the reply.")

    prs = extract_prs(text)
    if not prs:
        return link_only_output(missing_links, link_notice, payload)

    cpath = cache_file(home, str(payload.get("session_id") or ""))
    cache = load_cache(cpath)
    states = live_states(prs, gh, cache)
    for pr in prs:
        st = states.get(pr.key)
        if st and st["state"] == "MERGED":
            cache[pr.key] = st
    save_cache(cpath, cache, now)

    stale = []
    for pr in prs:
        st = states.get(pr.key)
        if not st or st["state"] == "OPEN":
            continue
        quote = presented_as_awaiting(context_lines(text, pr, prs))
        if quote is not None:
            stale.append(f"- {pr.url} is {describe(st)} on GitHub; the reply says: \"{quote[:160]}\"")

    unverified = [pr.url for pr in prs if states.get(pr.key) is None]
    notices = [link_notice] if link_notice else []
    if unverified:
        why = "gh is not on PATH" if gh is None else "gh pr view failed or timed out"
        notices.append("PR-state guard: live state unverified (" + why + ") for "
                       + ", ".join(unverified)
                       + ". The PR states in this reply are unchecked.")
    notice = "\n".join(notices) or None

    if stale or missing_links:
        head = []
        if stale:
            head.append("presents PRs as open or awaiting action that GitHub "
                        "reports as finished")
        if missing_links:
            head.append("asks for a click without the link to click")
        facts = ("PR guard: this reply " + ", and ".join(head) + ":\n"
                 + "\n".join(stale + missing_links))
        if payload.get("stop_hook_active"):
            return {"systemMessage": facts + (("\n" + notice) if notice else "")}
        out: dict = {"decision": "block", "reason": facts + remedy(stale, missing_links)}
        if notice:
            out["systemMessage"] = notice
        return out
    if notice:
        return {"systemMessage": notice}
    return None


def remedy(stale: list[str], missing_links: list[str]) -> str:
    """What to write instead. Quotable, so a block costs one rewrite, not a hunt."""
    out = ""
    if stale:
        out += ("\nA merged PR is reported as merged (with its time), a closed one as "
                "closed, and neither is listed as needing a click. Rewrite the reply "
                "from live `gh pr view` state.")
    if missing_links:
        out += ("\nEvery PR a merge or review ask names carries its full "
                "https://github.com/<owner>/<repo>/pull/<n> URL, one per line at the "
                "bottom of the reply. Not the number, not `owner/repo#n`, not the "
                "title: the thing the user can click.")
    return out


def link_only_output(missing_links: list[str], link_notice: str | None,
                     payload: dict) -> dict | None:
    """Invariant B's verdict when the reply names no resolvable PR at all."""
    if not missing_links:
        return {"systemMessage": link_notice} if link_notice else None
    facts = ("PR guard: this reply asks for a click without the link to click:\n"
             + "\n".join(missing_links))
    if payload.get("stop_hook_active"):
        return {"systemMessage": facts}
    return {"decision": "block", "reason": facts + remedy([], missing_links)}


def main() -> int:
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        return 0
    if not isinstance(payload, dict):
        return 0
    try:
        out = decide(payload, pathlib.Path.home(), shutil.which("gh"), time.time())
    except Exception:  # a guard that crashes must not wedge the turn
        return 0
    if out:
        print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
