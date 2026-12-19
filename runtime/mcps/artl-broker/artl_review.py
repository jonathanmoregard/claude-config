"""Launch one ARTL reviewer headless and record its verdict as evidence.

Shared by the artl broker (server.py, what sessions call) and its
unprivileged CLI twin, skills/advice-refine-test-loop/scripts/claude-advise
(tests and e2e seeding). Each caller runs prepare.py its own way, hands its
typed output to conduct(), and says how to launch the reviewer; conduct()
builds the prompt, runs the reviewer with the one sanctioned retry, and
records.

The prompt is the capsule, a line naming the checkout (the only tree the
reviewer can read), a pointer to the checkout's CLAUDE.md when it has one (the
reviewer loads no CLAUDE.md of its own), then prepare.py's section: the
range's log and diff.

hooks/pr-open-gate.py lets a PR open only when the latest verdict passes and
reviewed ranges chain from the merge base to the tip (artl_gate.py). The
verdict is the run's structured output: `--json-schema` makes the CLI reject
a non-conforming verdict and the reviewer retry, so nothing here re-validates
it. The schema sent is verdict-schema.json plus VERDICT_RULES
(verdict/findings agreement), added here because codex-advise.sh shares the
file and Codex's strict mode refuses if/then. Each record carries `from`,
`to`, `diff` (full | summary) and `suspect` (artl_gate.suspect_prompt on the
capsule; inherited on resume).

A resume (a session this code launched, of the same checkout) opens the next
round of the same reviewer, shown the commits since its last round; the range
it records starts where its first round's did, since the session has every
round's diff in its context.

Locked down (skills/locked-down-headless-agent): Read/Grep/Glob only, each
allowed under the checkout alone (`Read(//<checkout>/**)`), dontAsk (measured:
beats the agent's frontmatter), no MCP, turn and time caps. Settings load
from `project` only, and the caller runs the reviewer in an empty private
directory, so no settings file widens that: measured with claude 2.x, the
user's bare Grep/Glob allows let a reviewer read outside the checkout even
with scoped allowedTools, while project-only settings denied Read, Grep and
Glob outside it, symlinks out of it included. With no user settings, `--agent
advisor` finds no agent file, so the definition goes inline (`--agents`),
built from this code's own runtime/agents/advisor.md: its description, tools
and body, plus the skills its front matter preloads (the reviewer can read
no ~/.claude/skills) and REVIEWER_NOTE, which tells it so. Measured on 2.1.332: --agent drops StructuredOutput
unless the agent lists it; the CLI rejects a `$schema` key and top-level
allOf/oneOf/anyOf. One retry on claude-opus-5-5 on a usage limit
(--fallback-model only fires on model_not_found).

Failure codes: 2 cannot run; 3 usage limit, also on opus; 4 timeout or no
result; 5 no structured verdict.
"""
from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Callable

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "hooks"))
import artl_gate as g  # noqa: E402

MODEL = "claude-fable-5-2"
FALLBACK_MODEL = "claude-opus-5-5"
TOOLS = "Read,Grep,Glob"
SCHEMA = HERE.parents[1] / "skills" / "advice-refine-test-loop" / "verdict-schema.json"
AGENT = HERE.parents[1] / "agents" / "advisor.md"
SKILLS = HERE.parents[1] / "skills"
# A permission rule's path is a gitignore-style pattern: a checkout path is
# put in one only when no character in it is special there.
_RULE_PATH = re.compile(r"/[A-Za-z0-9._@+/-]+")
PREPARE = HERE / "prepare.py"
# prepare.py's output: a 200k diff plus up to 3 MB of quotable lines, as JSON.
MAX_PREPARED_BYTES = 8_000_000
_SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_PREPARED = {"top": str, "repo": str, "branch": (str, type(None)), "from": str, "to": str,
             "diff": str, "section": str, "quotable": list, "claude_md": bool}


class Failure(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code


def _verdict_is(v: str) -> dict:
    return {"properties": {"verdict": {"const": v}}}


def _findings(rule: dict) -> dict:
    return {"properties": {"findings": rule}}


BLOCKING = {"properties": {"severity": {"enum": ["BLOCKER", "HIGH"]}}}
VERDICT_RULES = {
    "if": _verdict_is("PASS"), "then": _findings({"maxItems": 0}),
    "else": {"if": _verdict_is("BLOCKS"), "then": _findings({"contains": BLOCKING}),
             "else": _findings({"minItems": 1, "items": {
                 "properties": {"severity": {"enum": ["MEDIUM", "LOW"]}}}})}}


def schema_arg() -> str:
    schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
    schema.pop("$schema", None)
    return json.dumps({**schema, **VERDICT_RULES})


def _front_matter(path: Path) -> tuple[dict[str, str], str]:
    """(front matter as key -> raw value, body) of a Markdown file of ours."""
    parts = path.read_text(encoding="utf-8").split("---\n", 2)
    if len(parts) != 3 or parts[0]:
        raise Failure(2, f"{path} has no front matter")
    fields = {}
    for line in parts[1].splitlines():
        key, sep, value = line.partition(":")
        if sep and not key.startswith((" ", "\t")):
            fields[key] = value.strip()
    return fields, parts[2]


# advisor.md is also the in-session advisor's, so it points at files under
# ~/.claude; this reviewer can read none of them, and needs none.
REVIEWER_NOTE = (
    "\n\n# Where this review runs\n\n"
    "You run headless for the ARTL broker and can read only the checkout under review; "
    "a Read, Grep or Glob anywhere else is denied, ~/.claude included. You need nothing "
    "there: the skills this definition preloads are inlined below, and the verdict schema "
    "is enforced by --json-schema, so answer through StructuredOutput without reading it.")


def advisor_agent() -> str:
    """The --agents JSON defining `advisor` from AGENT: its description, tools
    and body, then each skill it preloads that is installed here. Model and
    permission mode are left out: --model and dontAsk decide them."""
    fields, body = _front_matter(AGENT)
    try:
        tools, skills = json.loads(fields["tools"]), json.loads(fields.get("skills", "[]"))
        description = fields["description"]
    except (KeyError, ValueError):
        raise Failure(2, f"{AGENT}: description, and tools and skills as JSON lists, "
                         f"are required") from None
    prompt = body.strip() + REVIEWER_NOTE
    for name in skills:
        skill = SKILLS / name / "SKILL.md"
        if skill.is_file():
            prompt += f"\n\n# Preloaded skill: {name}\n\n" + _front_matter(skill)[1].strip()
    return json.dumps({"advisor": {"description": description, "prompt": prompt,
                                   "tools": tools}})


def advisor_argv(claude: str, model: str, max_turns: int, resume: str | None,
                 checkout: str) -> list[str]:
    """The reviewer's argv. Run it in an empty directory of the caller's own:
    project settings load from there."""
    if not _RULE_PATH.fullmatch(checkout):
        raise Failure(2, f"{checkout!r} cannot be named exactly in a permission rule; "
                         f"only [A-Za-z0-9._@+/-] are allowed in a checkout path")
    scoped = ",".join(f"{tool}(/{checkout}/**)" for tool in TOOLS.split(","))
    cmd = [claude, "-p", "--agents", advisor_agent(), "--agent", "advisor", "--model", model,
           "--tools", TOOLS, "--allowedTools", scoped, "--permission-mode", "dontAsk",
           "--strict-mcp-config", "--setting-sources", "project",
           "--max-turns", str(max_turns), "--add-dir", checkout,
           "--json-schema", schema_arg(), "--output-format", "stream-json", "--verbose"]
    return cmd + (["--resume", resume] if resume else [])


def run_once(argv: list[str], prompt: str, cwd: str, env: dict, timeout: int,
             started: Callable[[subprocess.Popen], None] | None = None,
             pass_fds: tuple[int, ...] = ()) -> dict:
    """One `claude -p` run (PASS_FDS left open in it). Returns {session_id,
    structured, status} with status ok | usage_limit | stalled | failed."""
    with tempfile.TemporaryFile("w+") as out:
        proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=out,
                                stderr=subprocess.DEVNULL, cwd=cwd, env=env, text=True,
                                start_new_session=True, pass_fds=pass_fds)
        if started is not None:
            started(proc)
        stalled = False
        try:
            proc.communicate(prompt, timeout=timeout)
        except subprocess.TimeoutExpired:
            stalled = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:  # arftl-allow: swallowed-exception (the group already exited)
                pass
            proc.wait()
        out.seek(0)
        parsed = parse_stream(out)
    if stalled:
        parsed["status"] = "stalled"
    return parsed


def parse_stream(lines) -> dict:
    """The run's session id and its result."""
    session, structured, result, rejected = None, None, None, False
    for line in lines:
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if not isinstance(ev, dict):
            continue
        session = g.safe_id(ev.get("session_id")) or session
        kind = ev.get("type")
        if kind == "rate_limit_event":
            rejected |= (ev.get("rate_limit_info") or {}).get("status") == "rejected"
        if kind == "result":
            result = ev
            structured = ev.get("structured_output")
    if result is not None and result.get("is_error") and \
            (rejected or result.get("api_error_status") == 429):
        status = "usage_limit"
    elif result is None:
        status = "failed"
    else:
        status = "ok"
    return {"session_id": session, "structured": structured, "status": status}


def prepare_args(start: str | None, end: str | None, prev: dict, resume: bool) -> list[str]:
    """prepare.py's options after the checkout."""
    out = []
    if start:
        out += ["--from", start]
    if end:
        out += ["--to", end]
    if prev.get("to"):
        out += ["--since", prev["to"]]
    return out + (["--resume"] if resume else [])


def parse_prepared(raw: bytes, top: str | None) -> dict:
    """prepare.py's stdout as a typed value, or Failure. TOP, when given, is the
    checkout the caller named: the output must be for exactly that one."""
    if len(raw) > MAX_PREPARED_BYTES:
        raise Failure(2, f"prepare.py printed more than {MAX_PREPARED_BYTES} bytes")
    try:
        data = json.loads(raw)
    except ValueError:
        raise Failure(2, "prepare.py printed something other than one JSON object") from None
    if not isinstance(data, dict) or set(data) != set(_PREPARED) or not all(
            isinstance(data[k], t) for k, t in _PREPARED.items()):
        raise Failure(2, "prepare.py's output does not have the expected fields")
    if not all(_SHA.fullmatch(data[k]) for k in ("from", "to")) \
            or data["diff"] not in ("full", "summary") \
            or not all(os.path.isabs(data[k]) for k in ("top", "repo")) \
            or not all(isinstance(s, str) for s in data["quotable"]):
        raise Failure(2, "prepare.py's output is malformed")
    if top is not None and data["top"] != top:
        raise Failure(2, f"{top} is not the top of its checkout ({data['top']}); "
                         f"name the checkout's top directory")
    return data


def previous(advisors: Path, resume: object, start: object, checkout: str) -> dict:
    """The saved state of the session RESUME names, {} for a first round.
    CHECKOUT (the one named, or a directory in it) must be the one that
    session reviewed: checked before any git runs on it."""
    if resume is None:
        return {}
    sid = g.safe_id(resume)
    prev = (g.read_json(advisors / f"{sid}.json") or {}) if sid else {}
    if not prev:
        raise Failure(2, f"no reviewer session {resume!r} was launched here")
    if start:
        raise Failure(2, "a resume starts where the session's last round ended; it takes "
                         "no `from`")
    top, here = Path(os.path.realpath(prev.get("top") or "/")), Path(os.path.realpath(checkout))
    if not prev.get("top") or not (here == top or top in here.parents):
        raise Failure(2, f"reviewer session {resume!r} reviewed the checkout at "
                         f"{prev.get('top')}; resume it for that checkout")
    return prev


def _preflight(ledger: Path, dirs: list[Path]) -> None:
    """Fail now, not after the reviewer ran, when the verdict cannot be
    recorded: the ledger is opened for append, as it will be written; files
    named by the session id have their directory tried."""
    try:
        ledger.parent.mkdir(parents=True, exist_ok=True)
        open(ledger, "a").close()
        for d in dirs:
            d.mkdir(parents=True, exist_ok=True)
            tempfile.TemporaryFile(dir=d).close()
    except OSError as e:
        raise Failure(2, f"cannot record the verdict ({e.strerror}: {e.filename})") from None


def conduct(*, capsule: str, prepared: dict, prev: dict, resume: str | None, state: Path,
            verdicts: Path, model: str, launch: Callable[[str, str], dict]) -> dict:
    """Run the reviewer on PREPARED and record its verdict under STATE (the
    gate's state dir) and VERDICTS. LAUNCH(model, prompt) runs it once."""
    if not g.is_review_prompt(capsule):
        raise Failure(2, "CONSULT and VALIDATION dispatches are not reviews; use the Agent tool")
    top = prepared["top"]
    if prev and (os.path.realpath(prev.get("top") or "") != os.path.realpath(top)
                 or prev.get("repo") != prepared["repo"]):
        raise Failure(2, f"reviewer session {resume!r} reviewed the checkout at "
                         f"{prev.get('top')}; resume it for that checkout")
    advisors = state / "advisors"
    # Filed by the checkout's name, as the gate reads it.
    ledger = state / "records" / g.notes_name(Path(top)) / g.EVIDENCE_FILE
    _preflight(ledger, [advisors, verdicts])
    where = {"repo": prepared["repo"], "top": top, "branch": prepared["branch"],
             "from": prev.get("from") or prepared["from"], "to": prepared["to"],
             "diff": "full" if prepared["diff"] == "full" and prev.get("diff", "full") == "full"
             else "summary"}
    rules = Path(top) / "CLAUDE.md"
    prompt = (capsule + f"\n\nThe checkout under review is {top}; read its files by "
              f"absolute path. You can read only files under {top}.\n"
              + (f"The project's rules are in {rules}; Read it.\n" if prepared["claude_md"]
                 else "") + prepared["section"])
    meta = {"session": os.environ.get("CLAUDE_CODE_SESSION_ID"),
            "round": int(prev.get("round", 0)) + 1,
            "prompt_sha256": g.sha256(prompt),
            "suspect": bool(prev.get("suspect")) or g.suspect_prompt(
                capsule, set(prepared["quotable"]))}

    run = launch(model, prompt)
    if run["status"] == "usage_limit" and model != FALLBACK_MODEL:
        print(f"artl review: usage limit on {model}; retrying once on {FALLBACK_MODEL}",
              file=sys.stderr)
        run = launch(FALLBACK_MODEL, prompt)
    session = run["session_id"]
    seen = {k: prev[k] for k in ("from", "to", "diff") if k in prev}

    def save(rng: dict) -> None:
        g.write_json(advisors / f"{session}.json", {
            "ts": time.time(), "round": meta["round"], "suspect": meta["suspect"], **rng})

    if session:
        # The range advances only after the verdict is recorded: a resume of a
        # round that failed, or whose verdict could not be written, is shown
        # that round's commits again.
        g.prune(advisors, g.PENDING_TTL_S, time.time())
        save({"repo": prepared["repo"], "top": top, **seen})
    if run["status"] == "usage_limit":
        raise Failure(3, f"usage limit; the one retry on {FALLBACK_MODEL} is spent")
    if run["status"] != "ok" or not session:
        raise Failure(4, f"the reviewer run "
                         f"{'timed out' if run['status'] == 'stalled' else 'failed'}")
    verdict = run["structured"]
    if not isinstance(verdict, dict):
        raise Failure(5, "the run ended without a structured verdict")

    g.append_jsonl(ledger, {
        "ts": time.time(), **meta, "agent_id": session, "verdict": verdict["verdict"],
        "verdict_sha256": g.sha256(json.dumps(verdict, sort_keys=True)), **where})
    save(where)
    out = verdicts / f"{session}.r{meta['round']}.json"
    out.write_text(json.dumps(verdict, indent=2) + "\n", encoding="utf-8")
    return {"verdict": verdict, "verdict_file": str(out), "session_id": session,
            "round": meta["round"], "top": top, "branch": where["branch"],
            "from": where["from"], "to": where["to"], "diff": where["diff"]}
