#!/usr/bin/env python3
"""UserPromptSubmit hook: append one JSONL line per interactive user prompt.

Feeds the /prompt-review-weekly skill. Prompts are redacted, then cut to
PROMPT_TRUNCATE characters (length control, not security). The file is 0600 in
a 0700 directory and rotates once at SIZE_CAP_BYTES. Never blocks: any failure
exits 0.
"""
import fcntl
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

OUT = Path.home() / ".claude" / "automation-review" / "prompts.jsonl"
LOCK = Path.home() / ".claude" / "automation-review" / ".rotate.lock"
PROMPT_TRUNCATE = 500
SIZE_CAP_BYTES = 10 * 1024 * 1024

# Each match becomes a stable marker, so the corpus still shows that a token was
# there. Specific patterns come before the high-entropy fallback, which must stay
# last because main() skips it for cwd with SECRET_PATTERNS[:-1].
SECRET_PATTERNS = [
    # The type prefix is optional (`*`), so bare PKCS#8 `BEGIN PRIVATE KEY` matches too.
    (re.compile(r"-----BEGIN (?:[A-Z0-9 ]*)PRIVATE KEY-----[\s\S]+?-----END (?:[A-Z0-9 ]*)PRIVATE KEY-----"), "<REDACTED:pem>"),
    (re.compile(r"eyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}"), "<REDACTED:jwt>"),
    (re.compile(r"sk-ant-[A-Za-z0-9_\-]{20,}"), "<REDACTED:anthropic>"),
    (re.compile(r"sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{20,}"), "<REDACTED:openai>"),
    (re.compile(r"(?:sk|rk|pk|whsec)_(?:live|test)_[A-Za-z0-9]{20,}"), "<REDACTED:stripe>"),
    (re.compile(r"ghp_[A-Za-z0-9]{20,}"), "<REDACTED:github-pat>"),
    (re.compile(r"gho_[A-Za-z0-9]{20,}"), "<REDACTED:github-oauth>"),
    (re.compile(r"ghs_[A-Za-z0-9]{20,}"), "<REDACTED:github-server>"),
    (re.compile(r"github_pat_[A-Za-z0-9_]{20,}"), "<REDACTED:github-fine-grained>"),
    (re.compile(r"AKIA[0-9A-Z]{16}"), "<REDACTED:aws-access-key>"),
    (re.compile(r"ASIA[0-9A-Z]{16}"), "<REDACTED:aws-sts>"),
    (re.compile(r"AIza[0-9A-Za-z_\-]{35}"), "<REDACTED:google-api-key>"),
    (re.compile(r"xox[baprs]-[A-Za-z0-9\-]{10,}"), "<REDACTED:slack>"),
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._\-]{20,}"), "Bearer <REDACTED:bearer>"),
    (re.compile(
        r"(?i)\b(?:password|passwd|secret|token|"
        r"api[_\-]?key|api[_\-]?secret|"
        r"access[_\-]?(?:key|token|secret)|"
        r"refresh[_\-]?token|"
        r"client[_\-]?(?:secret|key)|"
        r"secret[_\-]?(?:key|token|id)|"
        r"private[_\-]?key|"
        r"auth[_\-]?(?:token|key)|"
        r"bearer[_\-]?token|"
        r"session[_\-]?(?:token|key)|"
        r"db[_\-]?password|database[_\-]?url|"
        r"encryption[_\-]?key|signing[_\-]?key|master[_\-]?key|"
        r"shared[_\-]?access[_\-]?key|account[_\-]?key"
        r")['\"]?\s*[:=]\s*(?:\"[^\"\r\n]*\"|'[^'\r\n]*'|[^\s]+)"
    ), "<REDACTED:kv-secret>"),
    # URL userinfo: scheme://user:pass@host
    (re.compile(r"\b[a-z][a-z0-9+.\-]*://[^\s/@:]+:[^\s/@]+@[^\s]+"), "<REDACTED:url-userinfo>"),
    # Must stay last. Excludes `/` and `-` so paths and long branch names survive.
    (re.compile(r"\b[A-Za-z0-9+=_]{40,}\b"), "<REDACTED:high-entropy-blob>"),
]


def redact(text: str) -> str:
    for pat, marker in SECRET_PATTERNS:
        text = pat.sub(marker, text)
    return text


def rotate_if_needed(path: Path) -> None:
    # flock serializes rotation: two hooks crossing the cap at once would race
    # the unlink and rename and lose a backup. LOCK_NB: if another hook holds
    # the lock, skip; a later call rotates.
    lock_fd = None
    try:
        lock_fd = os.open(str(LOCK), os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (BlockingIOError, OSError):
            return  # another hook is rotating; leave it to them
        try:
            if path.exists() and path.stat().st_size >= SIZE_CAP_BYTES:
                backup = path.with_suffix(path.suffix + ".1")
                if backup.exists():
                    backup.unlink()
                path.rename(backup)
                # rename keeps the source's mode, which may be wider than 0600.
                try:
                    os.chmod(backup, 0o600)
                except Exception:
                    pass
        finally:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            except Exception:
                pass
    except Exception:
        pass
    finally:
        if lock_fd is not None:
            try:
                os.close(lock_fd)
            except Exception:
                pass


def main() -> None:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)

    if not isinstance(payload, dict):
        sys.exit(0)

    # Only prompts from the interactive composer (`source` "user") are the
    # user's; SDK calls, notifications and wakeups are not. Older clients omit
    # `source`, so those payloads are kept.
    source = payload.get("source")
    if source is not None and source != "user":
        sys.exit(0)

    prompt = payload.get("prompt") or ""
    if not isinstance(prompt, str) or not prompt.strip():
        sys.exit(0)

    # Redact before truncating: a cut can remove a PEM END marker or a token's
    # tail, so the pattern misses and the head of the secret leaks.
    redacted = redact(prompt)[:PROMPT_TRUNCATE]

    # No high-entropy fallback for cwd: long paths are structure the clusterer
    # needs. The other patterns still run.
    raw_cwd = str(payload.get("cwd") or os.getcwd())
    redacted_cwd = raw_cwd
    for pat, marker in SECRET_PATTERNS[:-1]:
        redacted_cwd = pat.sub(marker, redacted_cwd)

    entry = {
        "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "session_id": str(payload.get("session_id") or ""),
        "cwd": redacted_cwd,
        "prompt_len": len(prompt),
        "prompt_head": redacted,
    }

    try:
        prev_umask = os.umask(0o077)
        try:
            OUT.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            try:
                os.chmod(OUT.parent, 0o700)
            except Exception:
                pass
            rotate_if_needed(OUT)
            # Narrow a pre-existing file's mode before the new line lands in it.
            if OUT.exists():
                try:
                    os.chmod(OUT, 0o600)
                except Exception:
                    pass
            with OUT.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
            # Chmod again in case the file was created just now by open("a").
            try:
                os.chmod(OUT, 0o600)
            except Exception:
                pass
        finally:
            os.umask(prev_umask)
    except Exception:
        pass

    sys.exit(0)


if __name__ == "__main__":
    main()
