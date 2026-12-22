#!/usr/bin/env python3
"""Central intake gate for the proposals spine.

Unattended agents drop proposal files into subdirs of one spine (default
~/.local/state/claude-proposals, its own git repo). A headless `claude` scorer
with read-only tools returns grep-cited verdicts as JSON; this script does
every write itself. It only annotates (a `gate:` frontmatter block and a JSONL
log line) and never rejects, deletes or changes `status:`.

Config: <spine>/gate-config.json, PROPOSAL_GATE_CONFIG or --config; every key
has a default in DEFAULTS.

Exit codes:
  0  gated everything eligible, or nothing was eligible
  2  nothing gated: a config error, or every scorer dispatch failed
  3  nothing gated: scorer output unparseable or invalid
  4  ungated content remains (a failed chunk, or files the gate cannot
     cover): push must not proceed
"""
import argparse
import datetime
import fcntl
import fnmatch
import json
import os
import pwd
import re
import shutil
import subprocess
import sys
import tempfile
import time

# Must match proposals.folder in recursive-self-improvement/config/config.json.
# Resolved directly, never via the ~/.claude/proposals compatibility symlink.
PROPOSALS_SINK = "~/.local/state/claude-proposals"
DEFAULT_CONFIG_PATH = PROPOSALS_SINK + "/gate-config.json"
# Wall cap for all pr-context collection, so a hung `gh` cannot starve gating.
PR_CONTEXT_WALL_CAP = 120
# Whole-run lock, outside the spine: push-proposals.sh commits the whole spine
# tree, lock file included.
RAW_KEEP_DIR = "~/.local/state/proposal-intake-gate"
GATE_LOCK_PATH = RAW_KEEP_DIR + "/gate.lock"
CALLBACK_LOCK_TIMEOUT_SECONDS = 10.0
# Hard cap on scorer stdout, checked by fstat on the stdout file before any read.
SCORER_STDOUT_CAP = 5 * 1024 * 1024

DEFAULTS = {
    "spine_root": PROPOSALS_SINK,
    # Empty = every subdir under spine_root, symlinked subdirs included.
    "subdirs": [],
    "excluded_subdirs": [".*", "archived"],
    # Must stay identical to references/gate-config.default.json (tested):
    # omitted config keys are documented to fall back to the same values.
    "excluded_files": ["README*", ".*", "on-decision", "on-decision.*"],
    "scorer": {
        "model": "claude-fable-5",
        "fallback_model": "opus",        # used when the primary is capped or absent
        "allowed_tools": "Read Grep Glob",  # read-only: the scorer never writes
        "timeout_seconds": 600,
        # Max proposals per scorer dispatch, so a backlog is never one prompt
        # with an all-or-nothing parse.
        "batch_size": 10,
    },
    "search_paths": ["~/.claude"],
    "pr_context": {
        # A proposal that mentions ~/Repos/<name> pulls that repo's recently
        # merged PR titles into the scorer's context file.
        "repo_roots": ["~/Repos"],
        # name -> path additions/overrides for repos living elsewhere.
        "extra_repos": {},
        "merged_limit": 30,
        "timeout_seconds": 30,
    },
    # Read by the review-improvements skill, not by this script: after a
    # decision on a proposal in <subdir>, run `<callback> <path> <decision>`.
    "on_decision": {},
    "gate_log": PROPOSALS_SINK + "/gate-log.jsonl",
    # Subdirs whose content never enters git (the sink's .gitignore lists
    # them). Their verdicts quote that content, so they go to local_gate_log.
    "local_only_subdirs": ["permissions"],
    "local_gate_log": PROPOSALS_SINK + "/.gate-log.local.jsonl",
}

# Printed when run_callback's containment checks fail. It is a security boundary:
# move the callback, never relax the check.
CALLBACK_DEPLOY_USER = "claude-deploy"
CALLBACK_CONTAINMENT_RULE = (
    "containment rule: an on_decision callback must realpath-resolve under "
    "%(root)s, be a regular file (not a symlink), be owned (with every dir "
    "between it and %(root)s) by root or " + CALLBACK_DEPLOY_USER + ", never "
    "by you, carry no group/other write bit (itself or any parent dir up to "
    "%(root)s), and be executable. This is a security boundary: proposals are written by "
    "unattended agents, and a callback path is an executable a data file gets "
    "to name. Do NOT widen the check — move the callback instead. Callbacks "
    "belong in a code directory under ~/.claude (e.g. ~/.claude/scripts/), not "
    "under the proposals spine: the spine now lives in "
    "~/.local/state/claude-proposals and ~/.claude/proposals is only a "
    "symlink to it, so anything there resolves outside %(root)s. Repoint "
    "gate-config.json's on_decision entry at the moved file."
)

VALID_VERDICTS = ("sharp", "duplicate", "rot")
VALID_DECISIONS = ("implemented", "rejected", "deferred")
# Whatever wrote the config, the scorer's tool set must stay a non-empty subset
# of these: a scorer with Write, Edit or Bash is a second unattended writer.
SCORER_TOOL_ALLOWLIST = frozenset(("Read", "Grep", "Glob"))
# Model names land in `claude --model <value>` argv and in gate blocks: no
# whitespace, no '#', no leading dash that argv parsing could read as a flag.
MODEL_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,64}$")
EVIDENCE_MAX = 200
REPO_REF_RE = re.compile(r"(?:~|/home/[A-Za-z0-9._-]+)/Repos/([A-Za-z0-9._-]+)")
# Candidate ids are embedded verbatim in the scorer's instructions, so both
# path components are allowlisted.
FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.md$")
SUBDIR_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$")
# Credential-shaped runs (base64/hex/token-ish) never belong in evidence,
# frontmatter, or logs.
TOKEN_RUN_RE = re.compile(r"[A-Za-z0-9+/_=-]{32,}")
# Non-whitespace control characters (whitespace is collapsed separately).
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")
# Words that tend to prefix or carry credentials in tool stderr.
SECRETY_WORD_RE = re.compile(r"(?i)(?<!\S)(?:key|token|secret|bearer)\S*")


def sanitize_evidence(text):
    text = re.sub(r"\s+", " ", text)
    text = CONTROL_RE.sub("", text)
    text = TOKEN_RUN_RE.sub("[redacted]", text)
    return text.strip()[:EVIDENCE_MAX]


def redact_stderr(text):
    """Scorer stderr can echo auth details: drop secret-ish words and token runs."""
    text = TOKEN_RUN_RE.sub("[redacted]", text)
    text = SECRETY_WORD_RE.sub("", text)
    return re.sub(r"\s+", " ", text).strip()


def log(msg):
    print(msg, flush=True)


def read_text_strict(path):
    """Strict UTF-8 without newline translation, so CRLF bytes survive. A
    UnicodeDecodeError marks the file nonconforming; it is never rewritten."""
    with open(path, "rb") as fh:
        data = fh.read()
    return data.decode("utf-8")


def split_lines_keepends(text):
    """Split on \\n only, keeping terminators. Unlike str.splitlines it never
    splits on \\r, \\x0b or \\u2028, so joining round-trips byte-identically."""
    parts = text.split("\n")
    lines = [p + "\n" for p in parts[:-1]]
    if parts[-1]:
        lines.append(parts[-1])
    return lines


def contained(path, root):
    """True when `path` realpath-resolves to `root` or below it."""
    rp = os.path.realpath(path)
    rr = os.path.realpath(root)
    return rp == rr or rp.startswith(rr + os.sep)


def acquire_gate_lock(timeout=0.0):
    """Exclusive flock on GATE_LOCK_PATH, retried until `timeout` seconds pass.
    Returns the open file (keep it referenced until exit) or None when
    contended. OSError propagates."""
    lock_path = os.path.expanduser(GATE_LOCK_PATH)
    os.makedirs(os.path.dirname(lock_path), exist_ok=True)
    # O_CREAT|O_RDWR, not open(path, "w"): never truncate a lock file another
    # process may be holding, and create with an explicit 0600 mode.
    lock_fh = os.fdopen(os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600), "r+")
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(lock_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return lock_fh
        except OSError:
            if time.monotonic() >= deadline:
                lock_fh.close()
                return None
            time.sleep(0.2)


def require_under_home(path, label):
    home = os.path.expanduser("~")
    if not contained(path, home):
        raise ValueError("%s %r resolves outside %s — refusing config"
                         % (label, path, home))


SPINE_MISMATCH_REMEDY = (
    "The gate config lives inside the spine it configures, and "
    "push-proposals.sh commits that same directory. A %(key)s pointing "
    "elsewhere means the gate scores one tree while the commit ships another, "
    "and the shipped one goes out ungated with nothing saying so. This is the "
    "pre-move value: point spine_root and gate_log in this gate-config.json at "
    "the sink directory it sits in, both together — one fixed past this check "
    "leaves the other stale."
)


def require_config_describes_its_own_spine(config_path, cfg):
    """The config file must describe the tree it sits in.

    Compared by realpath, so a config naming the `~/.claude/proposals` symlink
    into the sink still matches.
    """
    config_dir = os.path.dirname(os.path.abspath(os.path.expanduser(config_path)))
    if not os.path.isdir(config_dir):
        # No file on disk (built-in defaults). DEFAULTS is self-consistent.
        return
    spine = cfg["spine_root"]
    if not os.path.isdir(spine) or os.path.realpath(spine) != os.path.realpath(config_dir):
        raise ValueError(
            "spine_root %r does not resolve to %s, the directory this config "
            "file lives in. %s"
            % (spine, config_dir, SPINE_MISMATCH_REMEDY % {"key": "spine_root"}))
    if not contained(cfg["gate_log"], spine):
        raise ValueError(
            "gate_log %r resolves outside the spine %s. %s"
            % (cfg["gate_log"], spine,
               SPINE_MISMATCH_REMEDY % {"key": "gate_log"}))
    if not contained(cfg["local_gate_log"], spine):
        raise ValueError(
            "local_gate_log %r resolves outside the spine %s. %s"
            % (cfg["local_gate_log"], spine,
               SPINE_MISMATCH_REMEDY % {"key": "local_gate_log"}))


def validate_model_name(value, label):
    if not isinstance(value, str) or not MODEL_RE.match(value) \
            or value.startswith("-"):
        raise ValueError("%s must match %s and not start with '-', got %r"
                         % (label, MODEL_RE.pattern, value))


def load_config(path, explicit=False):
    """Merge the config file over DEFAULTS: dicts merge one level deep, lists
    replace.

    A missing file is fine only at the built-in default path; at an explicit
    one it would gate the wrong spine. Paths that are written or grepped
    (spine_root, gate_log, search_paths, the pr_context repos, which also set
    gh's cwd) must resolve under $HOME: the config is only as trusted as
    whatever last wrote it.
    """
    cfg = json.loads(json.dumps(DEFAULTS))  # deep copy
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as fh:
            user = json.load(fh)
        for key, value in user.items():
            if isinstance(value, dict) and isinstance(cfg.get(key), dict):
                cfg[key].update({k: v for k, v in value.items() if v is not None})
            elif value is not None:
                cfg[key] = value
    elif explicit:
        raise ValueError("explicitly configured path is missing or not a file")
    else:
        log("config absent at %s; using built-in defaults" % path)
    cfg["spine_root"] = os.path.expanduser(cfg["spine_root"])
    cfg["gate_log"] = os.path.expanduser(cfg["gate_log"])
    cfg["local_gate_log"] = os.path.expanduser(cfg["local_gate_log"])
    cfg["search_paths"] = [os.path.expanduser(p) for p in cfg["search_paths"]]
    pr = cfg["pr_context"]
    pr["repo_roots"] = [os.path.expanduser(p) for p in pr["repo_roots"]]
    pr["extra_repos"] = {k: os.path.expanduser(v) for k, v in pr["extra_repos"].items()}
    require_under_home(cfg["spine_root"], "spine_root")
    require_under_home(cfg["gate_log"], "gate_log")
    require_under_home(cfg["local_gate_log"], "local_gate_log")
    require_config_describes_its_own_spine(path, cfg)
    for p in cfg["search_paths"]:
        require_under_home(p, "search_paths entry")
    for p in pr["repo_roots"]:
        require_under_home(p, "pr_context.repo_roots entry")
    for name, p in pr["extra_repos"].items():
        require_under_home(p, "pr_context.extra_repos[%r]" % name)
    scorer = cfg["scorer"]
    tools = scorer.get("allowed_tools")
    tokens = tools.split() if isinstance(tools, str) else []
    if not tokens or not set(tokens) <= SCORER_TOOL_ALLOWLIST:
        raise ValueError(
            "scorer.allowed_tools must be a non-empty subset of %r, got %r"
            % (" ".join(sorted(SCORER_TOOL_ALLOWLIST)), tools))
    validate_model_name(scorer.get("model"), "scorer.model")
    # An unset/empty fallback means "no fallback" (dispatch_scorer skips it);
    # a non-empty one must be as argv-safe as the primary.
    if scorer.get("fallback_model"):
        validate_model_name(scorer["fallback_model"], "scorer.fallback_model")
    ts = scorer.get("timeout_seconds")
    if isinstance(ts, bool) or not isinstance(ts, int) or ts < 1:
        raise ValueError("scorer.timeout_seconds must be a positive integer, "
                         "got %r" % (ts,))
    bs = scorer.get("batch_size")
    if isinstance(bs, bool) or not isinstance(bs, int) or bs < 1:
        raise ValueError("scorer.batch_size must be a positive integer, got %r"
                         % (bs,))
    return cfg


def split_frontmatter(text):
    """Return (lines, closing_index) if `text` opens with a --- frontmatter
    block, else None. `lines` keeps line endings; lines[closing_index] is the
    closing --- line."""
    if not text.startswith("---"):
        return None
    lines = split_lines_keepends(text)
    if lines[0].strip() != "---":
        return None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            return lines, i
    return None


# The only status values that settle a file. `open` is settled because live
# spines carry it; `skipped` comes from review-improvements decision records.
# Anything else is pending (fail closed).
SETTLED_STATUSES = frozenset((
    "rejected", "implemented", "deferred", "info", "open", "archived",
    "skipped"))


def normalize_status_value(value):
    """Strip a trailing ` #` comment, surrounding whitespace and one layer of
    matching quotes. Anything else stays as-is and fails the settled match."""
    value = re.sub(r"\s#.*$", "", value).strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        value = value[1:-1].strip()
    return value


def has_settled_status(fm):
    """A missing status counts as pending, so producers with other frontmatter
    shapes still get gated."""
    m = re.search(r"(?m)^status:(.*)$", fm)
    if not m:
        return False
    return normalize_status_value(m.group(1)) in SETTLED_STATUSES


def candidate_state(text):
    """One of "gated" (has a gate: block), "settled" (status in SETTLED_STATUSES),
    "pending" (any other status, or none) or "no-frontmatter". The last two
    are eligible; annotate() gives a file without frontmatter a fresh one."""
    parsed = split_frontmatter(text)
    if parsed is None:
        return "no-frontmatter"
    lines, closing = parsed
    fm = "".join(lines[1:closing])
    if re.search(r"(?m)^gate:", fm):
        return "gated"
    if has_settled_status(fm):
        return "settled"
    return "pending"


def find_gate_block(lines, closing):
    """(start, end) line indices of a gate: block inside the frontmatter
    (end exclusive: the block is `gate:` plus its indented children), or
    None when the frontmatter has no gate key."""
    for i in range(1, closing):
        if re.match(r"^gate:", lines[i]):
            end = i + 1
            while end < closing and re.match(r"^[ \t]+\S", lines[end]):
                end += 1
            return i, end
    return None


def unquote_json_scalar(value):
    """Strip the JSON quoting annotate() applies to model/date scalars, so
    they compare with the gate-log values. Unquoted values pass through."""
    if len(value) >= 2 and value.startswith('"') and value.endswith('"'):
        try:
            parsed = json.loads(value)
        except ValueError:
            return value
        if isinstance(parsed, str):
            return parsed
    return value


def parse_gate_block(lines, start, end):
    """(verdict, date) as written in the block — either may be None."""
    verdict = date = None
    for line in lines[start + 1:end]:
        m = re.match(r"^[ \t]+verdict:\s*(\S+)\s*$", line)
        if m:
            verdict = m.group(1)
        m = re.match(r"^[ \t]+date:\s*(\S+)\s*$", line)
        if m:
            date = unquote_json_scalar(m.group(1))
    return verdict, date


def load_gate_log_index(cfg):
    """{(file_id, date, verdict)} for every line this script wrote to the gate
    logs. A gate: block counts only if it reconciles against one of these,
    because producers write frontmatter wholesale. Ids are subdir-qualified;
    a bare basename never reconciles across subdirs."""
    index = set()
    for path in (cfg["gate_log"], cfg["local_gate_log"]):
        index |= _read_gate_log(path)
    return index


def _read_gate_log(path):
    index = set()
    try:
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(entry, dict):
                    continue
                date = entry.get("date") or str(entry.get("ts", ""))[:10]
                index.add((entry.get("file"), date, entry.get("verdict")))
    except OSError:
        pass
    return index


def atomic_write(path, text):
    """Atomic same-directory replace, preserving the file's mode. Written with
    newline='' because `text` was read without newline translation."""
    mode = os.stat(path).st_mode
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".gate-tmp-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        os.chmod(tmp, mode & 0o7777)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def discover_subdirs(cfg):
    root = cfg["spine_root"]
    if cfg["subdirs"]:
        names = list(cfg["subdirs"])
    else:
        try:
            names = sorted(os.listdir(root))
        except OSError:
            return []
    out = []
    for name in names:
        if any(fnmatch.fnmatch(name, pat) for pat in cfg["excluded_subdirs"]):
            continue
        if not SUBDIR_RE.match(name):
            # Subdir names become half of every candidate id embedded in the
            # scorer instruction text — same allowlist as basenames.
            log("warning: skipping subdir with nonconforming name under %s" % root)
            continue
        full = os.path.join(root, name)
        if not os.path.isdir(full):  # follows symlinks
            continue
        # Symlinked subdirs are fine, but never followed out of $HOME.
        if not contained(full, os.path.expanduser("~")):
            log("warning: skipping subdir %s — resolves outside $HOME" % name)
            continue
        out.append((name, full))
    return out


def collect_candidates(cfg, repair=True):
    """([{id, path, subdir, basename, content}], [exclusion notes]) for every
    ungated proposal. Ids are `<subdir>/<basename>` everywhere, the gate log
    included.

    Every allowlisted .md in a discovered subdir is a candidate, matching what
    push-proposals.sh ships, unless its status is settled or it carries a gate:
    block that reconciles against the gate log. An unreconciled block is
    stripped (when `repair` is true) and the proposal is re-scored.
    """
    log_index = load_gate_log_index(cfg)
    candidates, excluded = [], []
    for subdir, dirpath in discover_subdirs(cfg):
        try:
            entries = sorted(os.listdir(dirpath))
        except OSError:
            continue
        for fname in entries:
            if not fname.endswith(".md"):
                continue
            if any(fnmatch.fnmatch(fname, pat) for pat in cfg["excluded_files"]):
                continue
            if not FILENAME_RE.match(fname):
                excluded.append({
                    "event": "excluded-nonconforming-filename",
                    "subdir": subdir,
                    "file": fname[:200],
                })
                continue
            fpath = os.path.join(dirpath, fname)
            if not os.path.isfile(fpath):
                continue
            if not contained(fpath, dirpath):
                # annotate() and the repair rewrite the realpath, so a symlink
                # escaping the subdir would let the gate write an arbitrary
                # file. collect_push_blockers reports it (exit 4).
                continue
            try:
                content = read_text_strict(fpath)
            except UnicodeDecodeError:
                # Non-UTF8: never a candidate, never rewritten —
                # collect_push_blockers reports it and forces exit 4.
                continue
            except OSError:
                continue
            qid = subdir + "/" + fname
            parsed = split_frontmatter(content)
            if parsed is not None:
                lines, closing = parsed
                fm = "".join(lines[1:closing])
                if has_settled_status(fm):
                    continue  # human/producer already decided — out of scope
                block = find_gate_block(lines, closing)
                if block is not None:
                    verdict, bdate = parse_gate_block(lines, block[0], block[1])
                    if (qid, bdate, verdict) in log_index:
                        continue  # genuinely gated by a prior run of this script
                    log("warning: %s carries a gate block with no matching "
                        "gate-log line — stripping it and re-scoring" % qid)
                    content = "".join(lines[:block[0]] + lines[block[1]:])
                    if repair:
                        # Same realpath semantics as annotate(): a symlinked
                        # proposal stays a symlink; its target gets rewritten.
                        atomic_write(os.path.realpath(fpath), content)
            # No frontmatter: still a candidate; annotate() creates it.
            candidates.append({
                "id": qid,
                "path": os.path.abspath(fpath),
                "subdir": subdir,
                "basename": fname,
                "content": content,
            })
    return candidates, excluded


def blocker_display(root, path):
    """Path as printed in a push-blocker line: relative to the spine root,
    control characters (an attacker-shaped filename may embed newlines)
    replaced, length capped."""
    rel = os.path.relpath(path, root)
    return CONTROL_RE.sub("?", rel)[:200]


def collect_push_blockers(cfg):
    """[{path, display, reason}] for every file push-proposals.sh would stage
    that the gate cannot cover: it would ship ungated, so it blocks the push
    (exit 4). Covers bad-named .md, stray non-.md, nonconforming subdirs, and
    .md that is not valid UTF-8 (never rewritten, so never annotated).

    Not blocking: excluded_files, excluded_subdirs, the spine-root
    gate-config.json and gate-log.jsonl, and symlinked subdirs escaping $HOME
    (git stages the symlink object, not the content behind it)."""
    root = cfg["spine_root"]
    home = os.path.expanduser("~")
    covered = {path for _, path in discover_subdirs(cfg)}
    root_special = ("gate-config.json", "gate-log.jsonl")
    blockers = []

    def note(path, reason):
        blockers.append({"path": path,
                         "display": blocker_display(root, path),
                         "reason": reason})

    def note_tree(top, reason):
        for base, _dirs, files in os.walk(top):
            for f in sorted(files):
                note(os.path.join(base, f), reason)

    try:
        entries = sorted(os.listdir(root))
    except OSError:
        return blockers
    for name in entries:
        full = os.path.join(root, name)
        if os.path.isdir(full):  # follows symlinks, like discover_subdirs
            if any(fnmatch.fnmatch(name, pat) for pat in cfg["excluded_subdirs"]):
                continue
            if not SUBDIR_RE.match(name):
                note_tree(full, "inside a subdir with a nonconforming name")
                continue
            if not contained(full, home):
                continue  # skipped by discovery; git stages only the symlink
            if full not in covered:
                # e.g. an explicit `subdirs` config narrower than the spine.
                note_tree(full, "subdir not covered by the gate scan")
                continue
            for fname in sorted(os.listdir(full)):
                fpath = os.path.join(full, fname)
                if any(fnmatch.fnmatch(fname, pat) for pat in cfg["excluded_files"]):
                    continue
                if not contained(fpath, full):
                    # A per-file symlink escaping the subdir is never read or
                    # rewritten, so it must block the push.
                    note(fpath, "symlink escapes its subdir — the gate "
                                "never follows it")
                elif os.path.isdir(fpath):
                    note_tree(fpath, "nested directory — the gate never scans it")
                elif not fname.endswith(".md"):
                    note(fpath, "non-.md file — push would ship it ungated")
                elif not FILENAME_RE.match(fname):
                    note(fpath, "nonconforming .md filename")
                else:
                    try:
                        read_text_strict(fpath)
                    except UnicodeDecodeError:
                        note(fpath, "not valid UTF-8 — the gate cannot "
                                    "annotate it")
                    except OSError:
                        pass
        else:
            if name in root_special:
                continue
            if any(fnmatch.fnmatch(name, pat) for pat in cfg["excluded_files"]):
                continue
            note(full, "file at the spine root — the gate never scans it")
    return blockers


def report_push_blockers(blockers):
    log("error: %d file(s) would be staged by push-proposals.sh but cannot "
        "be gated:" % len(blockers))
    for b in blockers:
        log("  - %s: %s" % (b["display"], b["reason"]))
    log("rename them to conform (or move them under archived/) and rerun the gate")


def is_git_checkout(path):
    """gh runs with cwd inside these dirs — only trust real checkouts
    (a dir containing .git; .git may be a file in worktrees)."""
    return os.path.isdir(path) and os.path.exists(os.path.join(path, ".git"))


def infer_repos(candidates, cfg):
    """name -> checkout path for every ~/Repos/<name> reference that resolves
    to a real git checkout, plus configured extra_repos (same requirement)."""
    pr = cfg["pr_context"]
    names = set()
    for c in candidates:
        names.update(REPO_REF_RE.findall(c["content"]))
    repos = {}
    for name in sorted(names):
        for root in pr["repo_roots"]:
            path = os.path.join(root, name)
            if is_git_checkout(path):
                repos[name] = path
                break
    for name, path in pr["extra_repos"].items():
        if is_git_checkout(path):
            repos[name] = path
        else:
            log("warning: extra_repos[%r] is not a git checkout — skipped" % name)
    return repos


def collect_pr_context(repos, cfg):
    """Write recently merged PR titles for each referenced repo to a temp file
    the scorer can Read. gh being down must never block gating — each failure
    becomes a 'pr-context unavailable' note instead."""
    pr = cfg["pr_context"]
    start = time.monotonic()
    fd, path = tempfile.mkstemp(prefix="proposal-gate-pr-context-", suffix=".md")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write("# Recently merged PRs for repos referenced by this batch\n\n")
        if not repos:
            fh.write("No repo checkouts referenced by this batch; nothing collected.\n")
        for name, repo_path in sorted(repos.items()):
            fh.write("## %s (%s)\n\n" % (name, repo_path))
            remaining = PR_CONTEXT_WALL_CAP - (time.monotonic() - start)
            if remaining <= 0:
                fh.write("pr-context unavailable: %ds wall cap reached\n\n"
                         % PR_CONTEXT_WALL_CAP)
                continue
            try:
                proc = subprocess.run(
                    ["gh", "pr", "list", "--state", "merged",
                     "--limit", str(pr["merged_limit"]), "--json", "title,mergedAt"],
                    cwd=repo_path, capture_output=True, text=True,
                    timeout=min(pr["timeout_seconds"], remaining),
                )
                if proc.returncode == 0:
                    fh.write(proc.stdout.strip() + "\n\n")
                else:
                    fh.write("pr-context unavailable: gh exited %d (%s)\n\n"
                             % (proc.returncode, proc.stderr.strip()[:200]))
            except (OSError, subprocess.TimeoutExpired) as exc:
                fh.write("pr-context unavailable: %s\n\n" % exc)
    return path


def build_prompt(candidates, repos, context_path, cfg):
    search_paths = list(cfg["search_paths"]) + sorted(repos.values())
    listing = "\n".join("- id: %s\n  path: %s" % (c["id"], c["path"]) for c in candidates)
    return """You are the independent intake scorer for a batch of improvement proposals.
You are deliberately SEPARATE from the agents that wrote them; your job is
verification, not sympathy. Every proposal below was written by an unattended
agent and may describe work that is already done, or aimed at code that no
longer exists.

Proposals to score (Read each file):
%s

Deterministic context: recently merged PR titles for the repos these proposals
reference were pre-collected into %s — Read it first.

MANDATORY EVIDENCE RULE — for EACH proposal, before any verdict:
1. Read the proposal and extract its concrete fix keywords: function names,
   file paths, script names, flags, config keys.
2. Grep for those keywords under each of these roots:
%s
   (skills, hooks, settings, CLAUDE.md under the dot-claude root; source code
   under the repo checkouts).
3. Cross-check the merged PR titles in the context file.
A verdict without a grep/PR citation is invalid.

Verdict meanings:
- "duplicate": the proposed fix already exists — cite path:line or the merged
  PR title that shipped it.
- "rot": the proposal's premise no longer holds (the code/config it targets is
  gone or has materially changed) — cite what you found instead.
- "sharp": still valid and unimplemented — cite where you looked and found
  nothing.

Output STRICT JSON on stdout and nothing else — no prose, no code fences:
{"verdicts":[{"file":"<id>","verdict":"sharp|duplicate|rot","evidence":"<=200 chars citing path:line or PR title"}]}
Exactly one entry per proposal, using the ids exactly as listed above.
""" % (listing, context_path,
       "\n".join("   - " + p for p in search_paths))


def unlink_quiet(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def dispatch_scorer(prompt, cfg):
    """One headless scorer call for the whole batch; fall back once when the
    primary model is capped or unavailable. Stdout streams into a 0600
    tempfile so the 5MB cap applies before anything is read. Returns
    (stdout_tempfile_path, model_used) or (None, None); the caller owns the
    tempfile."""
    scorer = cfg["scorer"]
    models = [scorer["model"]]
    if scorer.get("fallback_model") and scorer["fallback_model"] != scorer["model"]:
        models.append(scorer["fallback_model"])
    last_err = None
    for model in models:
        # `--allowedTools` only pre-approves and does not limit what is offered;
        # `--tools` is the limit and `--strict-mcp-config` drops MCP servers.
        cmd = ["claude", "--model", model, "--print",
               "--tools", scorer["allowed_tools"],
               "--allowedTools", scorer["allowed_tools"],
               "--strict-mcp-config", "-p", prompt]
        fd, out_path = tempfile.mkstemp(prefix="gate-scorer-stdout-",
                                        suffix=".txt")  # mkstemp: mode 0600
        try:
            with os.fdopen(fd, "wb") as out_fh:
                # CLAUDE_PIPELINE_INTERNAL: a machine session — session-reflect
                # must not reflect on it into the corpus the RSI review reads.
                proc = subprocess.run(cmd, stdout=out_fh,
                                      stderr=subprocess.PIPE, text=True,
                                      timeout=scorer["timeout_seconds"],
                                      env={**os.environ,
                                           "CLAUDE_PIPELINE_INTERNAL": "1"})
        except (OSError, subprocess.TimeoutExpired) as exc:
            unlink_quiet(out_path)
            last_err = "dispatch failed for %s: %s" % (model, exc)
            log(last_err)
            continue
        if proc.returncode == 0:
            return out_path, model
        snippet = (proc.stderr or "").strip()
        if not snippet:  # bounded read: first 300 chars of the stdout file
            with open(out_path, encoding="utf-8", errors="replace") as fh:
                snippet = fh.read(300).strip()
        unlink_quiet(out_path)
        last_err = "scorer exited %d for %s: %s" % (
            proc.returncode, model, redact_stderr(snippet[:300]))
        log(last_err)
    log("error: all scorer dispatches failed (%s)" % last_err)
    return None, None


def preserve_raw_scorer_output(src_path):
    """Move unusable scorer stdout into the state dir for diagnosis: 0600,
    never echoed to our stdout (cron logs) and never read into memory (it may
    be the over-5MB case). Raw model output over untrusted text stays out of
    the config the harness reads."""
    logs_dir = os.path.expanduser(RAW_KEEP_DIR)
    os.makedirs(logs_dir, exist_ok=True)
    ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    path = os.path.join(logs_dir, "gate-scorer-raw-%s.txt" % ts)
    if os.path.exists(path):  # two failures within one second
        path = os.path.join(logs_dir, "gate-scorer-raw-%s-%d.txt" % (ts, os.getpid()))
    os.chmod(src_path, 0o600)
    try:
        os.replace(src_path, path)
    except OSError:
        # TMPDIR on another filesystem: chunked copy (copy2 keeps 0600),
        # then drop the source — still no full read into memory.
        shutil.move(src_path, path)
    os.chmod(path, 0o600)
    return path


def parse_verdicts(stdout, candidates):
    """Strict parse of the scorer's JSON — the contract is JSON on stdout and
    nothing else; no salvage of JSON embedded in prose. Returns
    id -> (verdict, evidence) or None when the output is unusable (caller
    exits nonzero, gates nothing)."""
    if len(stdout) > 5 * 1024 * 1024:
        log("error: scorer output exceeds 5MB — refusing to parse")
        return None
    try:
        payload = json.loads(stdout.strip())
    except json.JSONDecodeError:
        payload = None
    if not isinstance(payload, dict) or not isinstance(payload.get("verdicts"), list):
        log("error: scorer output is not the required JSON shape")
        return None
    known_ids = {c["id"] for c in candidates}
    verdicts = {}
    for entry in payload["verdicts"]:
        if not isinstance(entry, dict):
            log("error: verdict entry is not an object: %r" % (entry,))
            return None
        fid = entry.get("file")
        verdict = entry.get("verdict")
        evidence = entry.get("evidence", "")
        if fid not in known_ids:
            log("error: verdict for unknown file id %r" % (fid,))
            return None
        if verdict not in VALID_VERDICTS:
            log("error: invalid verdict %r for %s (want sharp|duplicate|rot)"
                % (verdict, fid))
            return None
        if not isinstance(evidence, str):
            log("error: evidence for %s is not a string" % fid)
            return None
        if fid in verdicts:
            # No silent last-write-wins: conflicting entries mean the scorer
            # did not follow the contract — reject the whole batch.
            log("error: duplicate verdict for file id %r — batch rejected" % fid)
            return None
        verdicts[fid] = (verdict, sanitize_evidence(evidence))
    return verdicts


def annotate(candidate, verdict, evidence, model, today):
    """Write the gate: block before the closing --- of the frontmatter, or
    prepend a new frontmatter when there is none. Atomic, mode-preserving, and
    on the realpath, so a symlinked proposal stays a symlink.

    Bytes outside the block round-trip (CRLF stays CRLF); the block itself
    always uses \\n line endings."""
    path = os.path.realpath(candidate["path"])
    try:
        text = read_text_strict(path)
    except UnicodeDecodeError:
        return False  # turned non-UTF8 underneath us — never rewrite it
    state = candidate_state(text)
    if state not in ("pending", "no-frontmatter"):
        # Changed underneath us since collection — leave it alone.
        return False
    # Model and date are JSON-quoted so they cannot splice raw YAML into the
    # frontmatter; parse_gate_block unquotes them.
    block = (
        "gate:\n"
        "  verdict: %s\n"
        "  evidence: %s\n"
        "  model: %s\n"
        "  date: %s\n" % (verdict, json.dumps(evidence),
                          json.dumps(model), json.dumps(today))
    )
    if state == "no-frontmatter":
        new_text = "---\n" + block + "---\n" + text
    else:
        lines, closing = split_frontmatter(text)
        new_text = "".join(lines[:closing]) + block + "".join(lines[closing:])
    atomic_write(path, new_text)
    return True


def append_gate_log(cfg, entry):
    if entry.get("subdir") in cfg["local_only_subdirs"]:
        path = cfg["local_gate_log"]
    else:
        path = cfg["gate_log"]
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry, sort_keys=True) + "\n")


def trusted_callback_owners():
    """uids allowed to own a callback and the directories below ~/.claude
    holding it: root and the deploy user that owns the read-only projection.
    Never the invoking user, whose agents could have written the file."""
    try:
        deploy_uid = pwd.getpwnam(CALLBACK_DEPLOY_USER).pw_uid
    except KeyError:
        return frozenset({0})
    return frozenset({0, deploy_uid})


def run_callback(cfg, subdir, proposal_path, decision, trusted_owners):
    """Validate and run the on_decision callback configured for `subdir`.

    The checks are CALLBACK_CONTAINMENT_RULE's, as in sshd's
    AuthorizedKeysCommand check; the resolved file runs, as list argv. The
    proposal path must resolve inside the callback's subdir and under $HOME.
    """
    if decision not in VALID_DECISIONS:
        log("error: invalid decision %r (want %s)"
            % (decision, "|".join(VALID_DECISIONS)))
        return 1
    if not SUBDIR_RE.match(subdir):
        log("error: nonconforming subdir name %r — refusing callback" % subdir)
        return 1
    callback = cfg.get("on_decision", {}).get(subdir)
    if not callback:
        log("no on_decision callback configured for subdir %r — nothing to run"
            % subdir)
        return 0
    # Same lock as gating: callbacks may rewrite or move proposal files. A
    # bounded wait, because callbacks are human-invoked.
    try:
        lock_fh = acquire_gate_lock(timeout=CALLBACK_LOCK_TIMEOUT_SECONDS)
    except OSError as exc:
        log("error: cannot open lock file %s: %s"
            % (os.path.expanduser(GATE_LOCK_PATH), exc))
        return 1
    if lock_fh is None:  # else: held until process exit
        log("error: could not acquire the gate lock at %s within %ds — "
            "another gate run is active; retry shortly"
            % (os.path.expanduser(GATE_LOCK_PATH), CALLBACK_LOCK_TIMEOUT_SECONDS))
        return 1
    callback = os.path.expanduser(str(callback))
    claude_root = os.path.expanduser("~/.claude")
    # Resolved once: every check below and the exec use this exact path, so a
    # symlink on the configured path cannot be repointed in between.
    resolved = os.path.realpath(callback)
    problems = []
    if os.path.islink(callback):
        problems.append("is a symlink")
    if not os.path.isfile(resolved):
        problems.append("is not a regular file")
    if not contained(resolved, claude_root):
        problems.append("resolves outside %s" % claude_root)
    if not problems:
        st = os.lstat(resolved)
        if st.st_uid not in trusted_owners:
            problems.append("not owned by root or %s" % CALLBACK_DEPLOY_USER)
        if st.st_mode & 0o022:
            problems.append("group/other writable")
        if not os.access(resolved, os.X_OK):
            problems.append("not executable")
    if not problems:
        # A group/other-writable ancestor lets a non-owner swap the callback.
        # Walk the parents up to ~/.claude (containment guarantees the end).
        d = os.path.dirname(resolved)
        stop = os.path.realpath(claude_root)
        while True:
            try:
                dst = os.lstat(d)
            except OSError as exc:
                problems.append("cannot stat parent dir %s: %s" % (d, exc))
                break
            if dst.st_mode & 0o022:
                problems.append("parent dir %s is group/other writable" % d)
                break
            if d == stop:
                break
            if dst.st_uid not in trusted_owners:
                problems.append("parent dir %s is not owned by root or %s"
                                % (d, CALLBACK_DEPLOY_USER))
                break
            parent = os.path.dirname(d)
            if parent == d:
                break
            d = parent
    if problems:
        log("error: refusing on_decision callback %s for subdir %r: %s"
            % (callback, subdir, "; ".join(problems)))
        log(CALLBACK_CONTAINMENT_RULE % {"root": claude_root})
        return 1
    proposal_path = os.path.realpath(proposal_path)
    # Only a proposal from the callback's own subdir. Checked with the subdir
    # symlink followed, not against spine_root's realpath, so a symlinked
    # subdir works; the $HOME check matches discover_subdirs.
    subdir_root = os.path.join(cfg["spine_root"], subdir)
    if not (contained(proposal_path, subdir_root)
            and contained(proposal_path, os.path.expanduser("~"))):
        log("error: proposal path %s does not resolve inside %s — refusing "
            "callback" % (proposal_path, subdir_root))
        return 1
    # No shell, no capture: the callback's stdout/stderr surface verbatim.
    proc = subprocess.run([resolved, proposal_path, decision])
    return proc.returncode


def main(argv=None):
    parser = argparse.ArgumentParser(description="Annotate pending proposals with independent scorer verdicts.")
    parser.add_argument("--config", default=None,
                        help="gate config JSON (default: $PROPOSAL_GATE_CONFIG"
                             " or %s)" % DEFAULT_CONFIG_PATH)
    parser.add_argument("--list", action="store_true",
                        help="print what would be gated, dispatch nothing")
    parser.add_argument("--run-callback", nargs=3,
                        metavar=("SUBDIR", "PROPOSAL_PATH", "DECISION"),
                        help="validate and run the on_decision callback "
                             "configured for SUBDIR (decision: %s)"
                             % "|".join(VALID_DECISIONS))
    args = parser.parse_args(argv)

    # Only the built-in default path may fall back to DEFAULTS.
    env_config = os.environ.get("PROPOSAL_GATE_CONFIG")
    explicit = args.config is not None or bool(env_config)
    config_path = args.config if args.config else (env_config or DEFAULT_CONFIG_PATH)
    try:
        cfg = load_config(os.path.expanduser(config_path), explicit=explicit)
    except (OSError, ValueError) as exc:
        log("error: cannot load gate config %s: %s" % (config_path, exc))
        return 2

    if args.run_callback:
        return run_callback(cfg, *args.run_callback,
                            trusted_owners=trusted_callback_owners())

    if not args.list:
        # One gating run at a time: it rewrites frontmatter and appends to the
        # gate log. --list never writes (repair=False below), so it takes no lock.
        try:
            lock_fh = acquire_gate_lock()  # held until process exit
        except OSError as exc:
            log("error: cannot open lock file %s: %s"
                % (os.path.expanduser(GATE_LOCK_PATH), exc))
            return 1
        if lock_fh is None:
            log("proposal-intake-gate: another instance holds the lock at %s "
                "— exiting without gating" % os.path.expanduser(GATE_LOCK_PATH))
            return 0

    candidates, excluded = collect_candidates(cfg, repair=not args.list)
    blockers = collect_push_blockers(cfg)

    if args.list:
        for note in excluded:
            log("excluded (nonconforming filename) in subdir: %s" % note["subdir"])
        for b in blockers:
            log("would block push: %s (%s)" % (b["display"], b["reason"]))
        for c in candidates:
            log("would gate: %s" % c["path"])
        return 0

    now = datetime.datetime.now().isoformat(timespec="seconds")
    for note in excluded:
        log("warning: excluded nonconforming filename in subdir %s (noted in gate log)"
            % note["subdir"])
        append_gate_log(cfg, dict(note, ts=now))

    if not candidates:
        if blockers:
            report_push_blockers(blockers)
            return 4  # nothing to dispatch, but the push must not proceed
        log("proposal-intake-gate: nothing to gate (no ungated pending proposals under %s)"
            % cfg["spine_root"])
        return 0

    repos = infer_repos(candidates, cfg)
    context_path = collect_pr_context(repos, cfg)
    log("pr-context: %s" % context_path)

    # At most scorer.batch_size proposals per call, in sequence. A failed chunk
    # leaves only itself ungated; annotated chunks stay annotated.
    batch_size = cfg["scorer"]["batch_size"]
    chunks = [candidates[i:i + batch_size]
              for i in range(0, len(candidates), batch_size)]
    today = datetime.date.today().isoformat()
    gated = 0
    dispatch_failures = parse_failures = 0
    ungated_ids = []
    try:
        for idx, chunk in enumerate(chunks, 1):
            if len(chunks) > 1:
                log("dispatching chunk %d/%d (%d proposal(s))"
                    % (idx, len(chunks), len(chunk)))
            prompt = build_prompt(chunk, repos, context_path, cfg)
            stdout_path, model = dispatch_scorer(prompt, cfg)
            if stdout_path is None:
                dispatch_failures += 1
                ungated_ids.extend(c["id"] for c in chunk)
                continue
            if os.stat(stdout_path).st_size > SCORER_STDOUT_CAP:
                parse_failures += 1
                raw_path = preserve_raw_scorer_output(stdout_path)
                log("error: scorer output exceeds 5MB — refusing to parse; "
                    "raw output preserved at %s (0600)" % raw_path)
                ungated_ids.extend(c["id"] for c in chunk)
                continue
            with open(stdout_path, encoding="utf-8", errors="replace") as fh:
                stdout = fh.read()
            verdicts = parse_verdicts(stdout, chunk)
            if verdicts is None:
                parse_failures += 1
                raw_path = preserve_raw_scorer_output(stdout_path)
                log("scorer output unusable for this chunk — raw output "
                    "preserved at %s (0600)" % raw_path)
                ungated_ids.extend(c["id"] for c in chunk)
                continue
            unlink_quiet(stdout_path)
            for c in chunk:
                if c["id"] not in verdicts:
                    ungated_ids.append(c["id"])
                    continue
                verdict, evidence = verdicts[c["id"]]
                if annotate(c, verdict, evidence, model, today):
                    gated += 1
                    append_gate_log(cfg, {
                        "ts": datetime.datetime.now().isoformat(timespec="seconds"),
                        "date": today,
                        "file": c["id"],
                        "path": c["path"],
                        "subdir": c["subdir"],
                        "verdict": verdict,
                        "evidence": evidence,
                        "model": model,
                    })
                    log("gated %s: %s" % (c["id"], verdict))
    finally:
        try:
            os.unlink(context_path)
        except OSError:
            pass

    if blockers:
        report_push_blockers(blockers)
    if not ungated_ids:
        log("proposal-intake-gate: gated %d proposal(s)" % gated)
        return 4 if blockers else 0  # blockers: ungated content would ship
    log("warning: no verdict applied for: %s" % ", ".join(ungated_ids))
    log("their annotations are deferred to the next run")
    if gated or blockers:
        return 4  # partial progress and/or push-blocking ungated content
    if parse_failures:
        return 3
    if dispatch_failures:
        return 2
    return 4  # scorer answered but returned no usable verdicts — still partial


if __name__ == "__main__":
    sys.exit(main())
