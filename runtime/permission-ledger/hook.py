#!/usr/bin/env python3
"""Permission Friction Ledger — the capture hook.

Registered in ~/.claude/settings.json under hooks.PermissionRequest and
hooks.PermissionDenied (matcher "*", timeout 5), which record the event
itself, and under hooks.Stop, hooks.SubagentStop and hooks.SessionEnd (timeout 5),
which sweep the transcript for calls the auto-mode classifier approved.

Contract, in order of importance:
  1. Never blocks, never decides. Always exit 0 with empty stdout, under every
     failure mode, including "the ledger directory is read-only".
  2. Fast. Stdlib only, no subprocess, no network. Measured in-process work is
     ~0.6 ms for a typical payload and ~19 ms for a pathological 1 MB one
     (dominated by the specified canonical-JSON + sha256 digest over the whole
     unredacted input). Note that CPython process startup on this machine is
     ~80 ms and `import json` a further ~40 ms, so the wall time the user sees
     is interpreter startup, not this script; nothing *inside* this file can
     change that, which is why settings.json registers the hook as
     `python3 -S -E hook.py` (measured: ~89 ms -> ~57 ms of bare startup).
     Keep this module stdlib-only or those flags stop being safe.
  3. Append-only: one os.write() of whole lines to $LEDGER_DIR/YYYY-MM.jsonl,
     opened O_APPEND|O_CREAT|O_WRONLY, so concurrent sessions interleave
     without tearing.

Ledger dir: $PERMISSION_LEDGER_DIR, default ~/.local/state/permission-ledger.
"""

import hashlib
import json
import os
import re
import sys
import time
from datetime import datetime, timezone

# State, not config: ~/.claude is mounted read-only by the runtime projection,
# so a ledger defaulting there would append nothing and raise EROFS instead.
DEFAULT_LEDGER_DIR = "~/.local/state/permission-ledger"
ERROR_LOG_NAME = "hook-errors.log"

# Tools recorded by nobody: no filesystem, network or execution reach, so no
# allow/deny decision about them is ever meaningful. Their records are pure
# noise, and noise here is not free -- the ranking counts friction by group size,
# so a high-volume no-reach tool crowds out the groups worth acting on.
# AskUserQuestion reached 106 of 452 records (23%) before being listed.
IGNORED_TOOLS = frozenset(("AskUserQuestion", "SubagentHandback"))

FILE_TOOLS = ("Read", "Edit", "Write", "Glob", "Grep", "NotebookEdit")
PATH_KEYS = ("file_path", "path", "notebook_path")
BASH_TOOLS = ("Bash", "mcp__safe-bash__exec")
SUBCOMMAND_TOOLS = frozenset(
    ("git", "gh", "docker", "kubectl", "cargo", "npm", "uv", "nix", "systemctl")
)

# Only the first slice of a command string is tokenised. A 1 MB `command` must
# not cost us the 20 ms budget, and pattern_key only ever needs two tokens.
_TOKENIZE_HEAD = 4096

# Cap on any single stored string. The digest is taken over the *unredacted,
# untruncated* input, so request<->denial joins are unaffected; this only
# bounds ledger growth and keeps the regex pass cheap on huge commands.
MAX_STRING = 4096

# A hook that throws on every permission prompt would otherwise grow this file
# without bound; past the cap we stop appending and stay silent.
MAX_ERROR_LOG_BYTES = 1 << 20


def ledger_dir():
    return os.path.expanduser(
        os.environ.get("PERMISSION_LEDGER_DIR") or DEFAULT_LEDGER_DIR
    )


# ---------------------------------------------------------------------------
# redaction (cheap + fallible by design; the ledger is local and 0600)
# ---------------------------------------------------------------------------
# Each entry is (compiled pattern, replacement). Replacements name the kind as
# [REDACTED:<kind>]; the kind vocabulary is ours, the spec only fixes the shape.
# Order matters: specific token shapes first, generic high-entropy blobs last.

_NOT_ALREADY = r"(?!\[REDACTED)"
_VALUE = r"(\"[^\"]*\"|'[^']*'|[^\s;&|]+)"

REDACTIONS = [
    # PEM blocks first: their base64 body would otherwise be chewed up by the
    # high-entropy rule and leave the BEGIN/END markers behind.
    (
        re.compile(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
        ),
        "[REDACTED:private-key]",
    ),
    # ...and an unterminated block (e.g. cut by MAX_STRING) takes the rest.
    (re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*"), "[REDACTED:private-key]"),
    # Credentials embedded in a URL's userinfo (scheme://user:pass@host). The
    # user and host stay legible; only the password goes. RFC 3986 forbids raw
    # '/', '?', '#' in userinfo, which keeps `http://host:8080?x=a@b` out.
    (
        re.compile(r"([A-Za-z][A-Za-z0-9+.-]*://[^\s/?#@:]*:)" + _NOT_ALREADY + r"[^\s/?#]+@"),
        r"\1[REDACTED:url-credential]@",
    ),
    # Known credential shapes. Prefixes distinctive enough to need no leading \b
    # (so a token glued to a word char -- `\n<tok>` in printf, `%3D<tok>` -- is
    # still caught) have none.
    (re.compile(r"github_pat_[A-Za-z0-9_]{20,}"), "[REDACTED:github-pat]"),
    (re.compile(r"gh[porsu]_[A-Za-z0-9]{30,}"), "[REDACTED:github-token]"),
    (re.compile(r"gl(?:pat|dt|rt|ptt|cbt|oas|soat|ffct|imt|agent)-[A-Za-z0-9_-]{20,}"),
     "[REDACTED:gitlab-token]"),
    (re.compile(r"npm_[A-Za-z0-9]{36,}"), "[REDACTED:npm-token]"),
    (re.compile(r"pypi-AgE[A-Za-z0-9_-]{50,}"), "[REDACTED:pypi-token]"),
    (re.compile(r"hf_[A-Za-z0-9]{30,}"), "[REDACTED:huggingface-token]"),
    (re.compile(r"(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}"), "[REDACTED:stripe-key]"),
    (re.compile(r"whsec_[A-Za-z0-9]{24,}"), "[REDACTED:stripe-webhook-secret]"),
    (re.compile(r"xapp-\d-[A-Za-z0-9-]{20,}"), "[REDACTED:slack-token]"),
    # A JWT anywhere (cookie, custom header, bare): base64url('{"') == "eyJ" opens
    # both header and payload, which nothing else in a command line does.
    (re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*"),
     "[REDACTED:jwt]"),
    # AWS secret access keys / session tokens are base64 with '/' and '+', which
    # the high-entropy rule deliberately splits on; catch them by their key name,
    # whether positional (`aws configure set aws_secret_access_key X`), in an
    # ini/JSON body, or after '='. The value must mix upper, lower and digits so
    # a path argument (`rg session_token src/auth`) is left alone.
    (
        re.compile(
            r"(?i)((?:aws_)?(?:secret_?access_?key|session_?token)[\"']?\s*[=:]?\s*[\"']?)"
            + _NOT_ALREADY
            + r"(?-i:(?=[A-Za-z0-9/+=]*[A-Z])(?=[A-Za-z0-9/+=]*[a-z])(?=[A-Za-z0-9/+=]*\d)"
            r"[A-Za-z0-9/+=]{20,})"
        ),
        r"\1[REDACTED:aws-secret]",
    ),
    # Provider keys used on this host. No leading \b: the prefixes are distinctive
    # enough to match mid-word, and keys glued to a word character (`\nsk-...`
    # in a printf literal, `%3Dsk-...` in a URL) otherwise slip past the generic
    # rule below -- and their '-'/'_'-broken bodies past the high-entropy rule.
    # The Anthropic kind is not enumerated: api03/oat01/admin01 plus the OAuth
    # refresh token (ort01) and claude.ai session key (sid01) share the shape.
    (re.compile(r"sk-ant-[a-z]{2,8}\d{2}-[A-Za-z0-9_-]{20,}"), "[REDACTED:api-key]"),
    (re.compile(r"sk-(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{40,}"), "[REDACTED:api-key]"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{12,}"), "[REDACTED:api-key]"),
    (re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{12,}"), "[REDACTED:aws-key]"),
    (re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{8,}"), "[REDACTED:slack-token]"),
    (re.compile(r"AIza[0-9A-Za-z_-]{30,}"), "[REDACTED:google-key]"),
    (re.compile(r"(?i)\b(bearer\s+)" + _NOT_ALREADY + r"[A-Za-z0-9._~+/=-]{8,}"),
     r"\1[REDACTED:bearer-token]"),
    # --password / --token style flags, with either separator.
    (
        re.compile(
            r"(?i)(--(?:password|passwd|token|secret|api[-_]?key)[=\s]+)" + _NOT_ALREADY + _VALUE
        ),
        r"\1[REDACTED:flag-secret]",
    ),
    # FOO_TOKEN=..., API_KEY=..., PASSWORD=... (uppercase names only, so that
    # ordinary lowercase assignments are not swept up).
    (
        re.compile(r"\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)S?)=" + _NOT_ALREADY + _VALUE),
        r"\1=[REDACTED:env-secret]",
    ),
    # ...plus the standalone lowercase query/CLI form (`?token=`, `key=`), which
    # \b keeps from matching inside words like "monkey=".
    (
        re.compile(
            r"(?i)\b((?:api[-_]?key|key|token|secret|password|passwd)=)" + _NOT_ALREADY + _VALUE
        ),
        r"\1[REDACTED:env-secret]",
    ),
    # Last resort: any run of >40 base64/hex characters. The lookbehind excludes
    # "/" so that long filesystem paths are not mistaken for a blob.
    (
        re.compile(r"(?<![A-Za-z0-9+=/])[A-Za-z0-9+=]{41,}(?![A-Za-z0-9+=])"),
        "[REDACTED:high-entropy]",
    ),
]


def _redact_str(value):
    if len(value) > MAX_STRING:
        value = value[:MAX_STRING] + "...[truncated: %d chars total]" % len(value)
    for pattern, replacement in REDACTIONS:
        if pattern.search(value):
            value = pattern.sub(replacement, value)
    return value


def redact(value, _depth=0):
    """Recursively redact string values in a JSON-ish structure.

    Applies to values only (dict keys are left alone) and to the *stored*
    copy only -- never to the input the digest is computed from.
    """
    if _depth > 12:
        return "[REDACTED:too-deep]"
    if isinstance(value, str):
        return _redact_str(value)
    if isinstance(value, dict):
        return {k: redact(v, _depth + 1) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [redact(v, _depth + 1) for v in value]
    return value


# ---------------------------------------------------------------------------
# digest
# ---------------------------------------------------------------------------


def input_digest(tool_input):
    """sha256 over canonical JSON of the UNREDACTED input, first 16 hex chars.

    Canonical form: json.dumps(sort_keys=True, separators=(",", ":"),
    default=str) so key order and whitespace cannot split a group, and an
    unserialisable value degrades to its repr instead of raising.
    """
    try:
        canonical = json.dumps(
            tool_input, sort_keys=True, separators=(",", ":"), default=str
        )
    except Exception:
        canonical = repr(tool_input)
    return "sha256:" + hashlib.sha256(canonical.encode("utf-8", "replace")).hexdigest()[:16]


# ---------------------------------------------------------------------------
# pattern_key
# ---------------------------------------------------------------------------


_ENV_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_DURATION = re.compile(r"^\d+(?:\.\d+)?[smhd]?$")
# Prefixes stripped before the first "real" token. The spec names sudo,
# timeout N and VAR=value; `env` is included because VAR=value prefixes are
# usually written as `env FOO=bar cmd`.
_PREFIX_WORDS = frozenset(("sudo", "env"))


def _basename(token):
    return token.rsplit("/", 1)[-1] or token


def _strip_command_prefixes(tokens):
    i, n = 0, len(tokens)
    while i < n:
        token = tokens[i]
        if _ENV_ASSIGN.match(token):
            i += 1
            continue
        word = _basename(token)
        if word in _PREFIX_WORDS:
            i += 1
            continue
        if word == "timeout":
            i += 1
            while i < n and tokens[i].startswith("-"):
                i += 1
            if i < n and _DURATION.match(tokens[i]):
                i += 1
            continue
        break
    return tokens[i:]


def pattern_key(tool_name, tool_input):
    ti = tool_input if isinstance(tool_input, dict) else {}
    if tool_name in FILE_TOOLS:
        for key in PATH_KEYS:
            value = ti.get(key)
            if isinstance(value, str) and value:
                return "%s:%s" % (tool_name, os.path.dirname(value) or "/")
        return tool_name
    if tool_name in BASH_TOOLS:
        command = ti.get("command")
        if not isinstance(command, str):
            return tool_name
        tokens = _strip_command_prefixes(command[:_TOKENIZE_HEAD].split())
        if not tokens:
            return tool_name
        # `/usr/bin/git log` and `git log` are the same friction; group them.
        first = _basename(tokens[0])
        if first in SUBCOMMAND_TOOLS and len(tokens) > 1:
            return "%s:%s %s" % (tool_name, first, tokens[1])
        return "%s:%s" % (tool_name, first)
    # MCP tools and everything else: the tool name, verbatim.
    return tool_name


# ---------------------------------------------------------------------------
# record assembly
# ---------------------------------------------------------------------------


def _norm_suggestions(raw):
    if not isinstance(raw, list):
        return []
    out = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        rule = item.get("ruleValue")
        rule = rule if isinstance(rule, dict) else {}
        out.append(
            {
                "toolName": rule.get("toolName", item.get("toolName")),
                "ruleContent": rule.get("ruleContent", item.get("ruleContent")),
                "behavior": item.get("behavior"),
                "destination": item.get("destination"),
            }
        )
    return out


def _as_str(value, default=""):
    return value if isinstance(value, str) else default


def build_record(payload, now=None, event=None):
    payload = payload if isinstance(payload, dict) else {}
    now = now or datetime.now(timezone.utc)

    event_name = _as_str(payload.get("hook_event_name"))
    if event is None:
        if event_name == "PermissionDenied":
            event = "denied"
        elif event_name == "PermissionRequest":
            event = "request"
        else:
            # Unknown/absent event name: infer from the denial-only fields.
            event = "denied" if ("tool_use_id" in payload or "reason" in payload) else "request"

    cwd = _as_str(payload.get("cwd"))
    tool_name = _as_str(payload.get("tool_name"))
    raw_input = payload.get("tool_input")
    # tool_input must stay a dict for downstream consumers; a non-dict payload
    # (string, list, null) is boxed under "_raw" rather than dropped.
    stored_input = raw_input if isinstance(raw_input, dict) else {"_raw": raw_input}

    record = {
        "ts": now.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "event": event,
        "session_id": _as_str(payload.get("session_id")),
        "prompt_id": _as_str(payload.get("prompt_id")),
        "cwd": cwd,
        "project": os.path.basename(os.path.normpath(cwd)) if cwd else "",
        "permission_mode": _as_str(payload.get("permission_mode")),
        "agent_type": _as_str(payload.get("agent_type")) or "main",
        "agent_id": payload.get("agent_id") if isinstance(payload.get("agent_id"), str) else None,
        "entrypoint": os.environ.get("CLAUDE_CODE_ENTRYPOINT") or "cli",
        "tool_name": tool_name,
        "tool_input": redact(stored_input),
        "input_digest": input_digest(raw_input),
        "pattern_key": _redact_str(pattern_key(tool_name, raw_input)),
        "suggestions": redact(_norm_suggestions(payload.get("permission_suggestions"))),
    }
    if event == "denied":
        record["tool_use_id"] = payload.get("tool_use_id")
        record["reason"] = redact(payload.get("reason"))
    elif event == "auto_approved":
        record["tool_use_id"] = payload.get("tool_use_id")
    return record


# ---------------------------------------------------------------------------
# write path
# ---------------------------------------------------------------------------


def _private_dir(directory):
    if not os.path.isdir(directory):
        os.makedirs(directory, mode=0o700, exist_ok=True)
        try:
            os.chmod(directory, 0o700)  # defeat a permissive umask
        except OSError:
            pass


def append_line(directory, filename, line):
    """One os.write() of one newline-terminated line, O_APPEND."""
    _private_dir(directory)
    path = os.path.join(directory, filename)
    existed = os.path.exists(path)
    fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
    try:
        if not existed:
            try:
                os.fchmod(fd, 0o600)
            except OSError:
                pass
        os.write(fd, line)
    finally:
        os.close(fd)


def _ledger_line(record):
    line = json.dumps(record, ensure_ascii=False, default=str).replace("\n", " ")
    return (line + "\n").encode("utf-8", "replace")


def emit(payload, now=None):
    # Checked before build_record so an ignored tool costs no redaction pass
    # and no digest. Both events are dropped: keeping the denial without its
    # request would leave an unjoinable half-record.
    if isinstance(payload, dict) and _as_str(payload.get("tool_name")) in IGNORED_TOOLS:
        return None
    # One instant for both the record and the month file: taking now() twice
    # could file a 23:59:59.999 record under the next month.
    now = now or datetime.now(timezone.utc)
    record = build_record(payload, now=now)
    append_line(ledger_dir(), now.strftime("%Y-%m.jsonl"), _ledger_line(record))
    return record


# ---------------------------------------------------------------------------
# auto-mode approvals
# ---------------------------------------------------------------------------
# Claude Code has no hook event for a call the auto-mode classifier allowed;
# the only durable trace is the `permissionDecision` the transcript stores on
# the tool_result line. Stop, SubagentStop and SessionEnd sweep the transcript
# from the offset the previous sweep reached; a main-session sweep also sweeps
# that session's subagent transcripts, so a subagent that never reached its
# own SubagentStop is still read.

TRANSCRIPT_STATE_DIR = "transcripts"
# Wall-clock budget per hook call, well inside its 5 s timeout. Every swept
# transcript advances at least one block; the rest waits for the next event.
SWEEP_SECONDS = 3.0
READ_BLOCK_BYTES = 1 << 20
# Ids already recorded, kept per transcript so a re-read from the start (new
# inode, truncation, a lost offset) never appends one twice.
MAX_RECORDED_IDS = 20000
# How far back of a result line its tool_use is looked for. Growing windows,
# because the tool_use is nearly always the line just before.
LOOKBACK_WINDOWS = (64 << 10, 1 << 20, 32 << 20)

_DECISION_MARK = b'"permissionDecision"'


def _parse_line(line):
    try:
        entry = json.loads(line)
    except ValueError:
        return None
    return entry if isinstance(entry, dict) else None


def _content_blocks(entry, kind):
    message = entry.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if not isinstance(content, list):
        return []
    return [b for b in content if isinstance(b, dict) and b.get("type") == kind]


def _is_classifier_accept(entry):
    decision = entry.get("permissionDecision")
    return (
        isinstance(decision, dict)
        and decision.get("decision") == "accept"
        and decision.get("reasonType") == "classifier"
    )


def _find_tool_use_in(buf, end, tool_use_id):
    needle = tool_use_id.encode("utf-8", "replace")
    while end > 0:
        hit = buf.rfind(needle, 0, end)
        if hit < 0:
            return None
        start = buf.rfind(b"\n", 0, hit) + 1
        stop = buf.find(b"\n", hit)
        entry = _parse_line(buf[start : stop if stop >= 0 else len(buf)])
        if entry:
            for block in _content_blocks(entry, "tool_use"):
                if block.get("id") == tool_use_id:
                    return block
        end = start
    return None


def _find_tool_use(fh, chunk, chunk_offset, line_start, tool_use_id):
    block = _find_tool_use_in(chunk, line_start, tool_use_id)
    if block is not None or chunk_offset == 0:
        return block
    for window in LOOKBACK_WINDOWS:
        start = max(0, chunk_offset - window)
        fh.seek(start)
        block = _find_tool_use_in(fh.read(chunk_offset - start), chunk_offset - start, tool_use_id)
        if block is not None or start == 0:
            return block
    return None


def _approval_record(payload, entry, tool_use_id, block):
    block = block or {}
    now = None
    stamp = entry.get("timestamp")
    if isinstance(stamp, str):
        try:
            now = datetime.fromisoformat(stamp.replace("Z", "+00:00")).astimezone(timezone.utc)
        except ValueError:
            pass
    source = {
        "session_id": entry.get("sessionId") or payload.get("session_id"),
        "prompt_id": entry.get("promptId"),
        "cwd": entry.get("cwd") or payload.get("cwd"),
        "permission_mode": payload.get("permission_mode"),
        "agent_type": payload.get("agent_type"),
        "agent_id": payload.get("agent_id"),
        "tool_name": block.get("name"),
        "tool_input": block.get("input"),
        "tool_use_id": tool_use_id,
    }
    if _as_str(source["tool_name"]) in IGNORED_TOOLS:
        return None
    return build_record(source, now=now, event="auto_approved")


def _read_state(path):
    try:
        with open(path, "rb") as fh:
            state = json.loads(fh.read())
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_state(path, state):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    fd = os.open(tmp, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600)
    try:
        os.write(fd, json.dumps(state).encode("utf-8"))
    finally:
        os.close(fd)
    os.replace(tmp, path)


_LEDGER_ID = re.compile(rb'"tool_use_id": "([^"\\]+)"')
_LEDGER_IDS = {}


def _ledger_ids(filenames):
    """Every tool_use_id the named month files hold, read once per process."""
    seen = set()
    for filename in filenames:
        path = os.path.join(ledger_dir(), filename)
        if path not in _LEDGER_IDS:
            try:
                with open(path, "rb") as fh:
                    data = fh.read()
            except OSError:
                data = b""
            _LEDGER_IDS[path] = {m.decode("utf-8", "replace") for m in _LEDGER_ID.findall(data)}
        seen |= _LEDGER_IDS[path]
    return seen


def _confirmed(pending):
    """Pending ids that did reach the ledger before the sweep that wrote them died."""
    found = set()
    ids = [i for i in pending.get("ids") or [] if isinstance(i, str)]
    files = pending.get("files") if isinstance(pending.get("files"), dict) else {}
    for filename, size in files.items():
        try:
            with open(os.path.join(ledger_dir(), os.path.basename(filename)), "rb") as fh:
                fh.seek(size if isinstance(size, int) else 0)
                data = fh.read()
        except OSError:
            continue
        found.update(i for i in ids if ('"tool_use_id": %s' % json.dumps(i)).encode() in data)
    return found


def _approvals_in(fh, chunk, chunk_offset, payload, recorded):
    records = []
    pos = 0
    while pos < len(chunk):
        nl = chunk.index(b"\n", pos)
        if _DECISION_MARK in chunk[pos:nl]:
            entry = _parse_line(chunk[pos:nl])
            if entry and _is_classifier_accept(entry):
                for result in _content_blocks(entry, "tool_result"):
                    tool_use_id = result.get("tool_use_id")
                    if not isinstance(tool_use_id, str) or tool_use_id in recorded:
                        continue
                    block = _find_tool_use(fh, chunk, chunk_offset, pos, tool_use_id)
                    record = _approval_record(payload, entry, tool_use_id, block)
                    if record is not None:
                        recorded.add(tool_use_id)
                        records.append(record)
        pos = nl + 1
    return records


def _sweep_transcript(transcript, payload, deadline):
    import fcntl

    try:
        fh = open(transcript, "rb")
    except FileNotFoundError:
        return []
    with fh:
        # The lock rides on the transcript itself, so concurrent sweeps of one
        # transcript serialise and the loser simply leaves the work to the winner.
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return []
        st = os.fstat(fh.fileno())
        state_dir = os.path.join(ledger_dir(), TRANSCRIPT_STATE_DIR)
        key = hashlib.sha256(transcript.encode("utf-8", "replace")).hexdigest()[:32]
        state_path = os.path.join(state_dir, key + ".json")
        state = _read_state(state_path)
        first_sweep = "ino" not in state
        ids = [i for i in state.get("ids") or [] if isinstance(i, str)]
        pending = state.get("pending") if isinstance(state.get("pending"), dict) else None
        if pending:
            ids += sorted(_confirmed(pending))
        offset = state.get("offset")
        if not isinstance(offset, int) or state.get("ino") != st.st_ino or offset > st.st_size:
            offset = 0
        if offset == st.st_size and not pending:
            return []

        recorded = set(ids)
        records = []
        start = offset
        fh.seek(offset)
        while True:
            chunk = fh.read(READ_BLOCK_BYTES)
            cut = chunk.rfind(b"\n")
            while cut < 0:
                more = fh.read(READ_BLOCK_BYTES)
                if not more:
                    break
                chunk += more
                cut = chunk.rfind(b"\n")
            if cut < 0:
                break
            chunk = chunk[: cut + 1]
            records += _approvals_in(fh, chunk, offset, payload, recorded)
            offset += len(chunk)
            fh.seek(offset)
            if time.monotonic() >= deadline:
                break

        if first_sweep and records:
            # A fork's transcript starts with copies of its parent's lines, ids
            # and timestamps unchanged, which the parent's sweeps already recorded.
            seen = _ledger_ids({r["ts"][:7] + ".jsonl" for r in records})
            ids += [r["tool_use_id"] for r in records if r["tool_use_id"] in seen]
            records = [r for r in records if r["tool_use_id"] not in seen]

        _private_dir(ledger_dir())
        _private_dir(state_dir)
        base = {"path": transcript, "ino": st.st_ino}
        new_ids = [r["tool_use_id"] for r in records]
        if records:
            by_month = {}
            for record in records:
                by_month.setdefault(record["ts"][:7] + ".jsonl", []).append(_ledger_line(record))
            sizes = {}
            for filename in by_month:
                try:
                    sizes[filename] = os.path.getsize(os.path.join(ledger_dir(), filename))
                except OSError:
                    sizes[filename] = 0
            # Written before the append: if this sweep dies between the append
            # and the final save, the next one confirms these against the ledger.
            _write_state(state_path, dict(base, offset=start, ids=ids,
                                          pending={"ids": new_ids, "files": sizes}))
            for filename, lines in sorted(by_month.items()):
                append_line(ledger_dir(), filename, b"".join(lines))
            for record in records:
                cached = _LEDGER_IDS.get(os.path.join(ledger_dir(), record["ts"][:7] + ".jsonl"))
                if cached is not None:
                    cached.add(record["tool_use_id"])
        _write_state(state_path, dict(base, offset=offset,
                                      ids=(ids + new_ids)[-MAX_RECORDED_IDS:]))
        return records


def _agent_type(subagents_dir, agent_id):
    try:
        with open(os.path.join(subagents_dir, "agent-%s.meta.json" % agent_id), "rb") as fh:
            meta = json.loads(fh.read())
        if isinstance(meta, dict) and isinstance(meta.get("agentType"), str):
            return meta["agentType"]
    except (OSError, ValueError):
        pass
    return "subagent"


def sweep(payload):
    deadline = time.monotonic() + SWEEP_SECONDS
    if _as_str(payload.get("hook_event_name")) == "SubagentStop":
        transcript = payload.get("agent_transcript_path")
        if not isinstance(transcript, str) or not transcript:
            return []
        return _sweep_transcript(transcript, payload, deadline)
    transcript = payload.get("transcript_path")
    if not isinstance(transcript, str) or not transcript:
        return []
    records = _sweep_transcript(transcript, payload, deadline)
    # <project>/<session>.jsonl keeps its subagents in <project>/<session>/subagents/.
    subagents_dir = os.path.join(os.path.splitext(transcript)[0], "subagents")
    try:
        names = sorted(os.listdir(subagents_dir))
    except OSError:
        return records
    for name in names:
        if not (name.startswith("agent-") and name.endswith(".jsonl")):
            continue
        if time.monotonic() >= deadline:
            break
        agent_id = name[len("agent-") : -len(".jsonl")]
        agent_payload = dict(payload, agent_id=agent_id,
                             agent_type=_agent_type(subagents_dir, agent_id))
        records += _sweep_transcript(os.path.join(subagents_dir, name), agent_payload, deadline)
    return records


def _log_error(exc):
    try:
        stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
        line = "%s\t%s\t%s\n" % (stamp, type(exc).__name__, exc)
        directory = ledger_dir()
        if not os.path.isdir(directory):
            os.makedirs(directory, mode=0o700, exist_ok=True)
        path = os.path.join(directory, ERROR_LOG_NAME)
        # A hook that fails on every prompt must not fill the disk.
        try:
            if os.path.getsize(path) > MAX_ERROR_LOG_BYTES:
                return
        except OSError:
            pass
        fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
        try:
            os.write(fd, line.encode("utf-8", "replace"))
        finally:
            os.close(fd)
    except BaseException:
        pass  # if even the error log is unwritable, stay silent


def main():
    try:
        # Bytes, not text: a payload carrying invalid UTF-8 should degrade to
        # replacement characters, not lose the whole record.
        raw = sys.stdin.buffer.read().decode("utf-8", "replace")
        if not raw.strip():
            raise ValueError("empty stdin")
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            # A hollow record would pollute the ranking's counts; a payload
            # that is not a JSON object is a harness fault, so diagnose it in
            # hook-errors.log and write nothing to the ledger.
            raise TypeError("payload is %s, not an object" % type(payload).__name__)
        if payload.get("hook_event_name") in ("Stop", "SubagentStop", "SessionEnd"):
            sweep(payload)
        else:
            emit(payload)
    except BaseException as exc:  # noqa: BLE001 - a ledger fault must never surface
        _log_error(exc)
    return 0


if __name__ == "__main__":
    main()
    sys.exit(0)
