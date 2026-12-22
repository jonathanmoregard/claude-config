import hmac
import os

# token -> user id; loaded from NOTES_TOKENS="tok1:1,tok2:2"
_TOKENS = dict(
    (tok, int(uid))
    for tok, uid in (pair.split(":") for pair in os.environ.get("NOTES_TOKENS", "").split(",") if pair)
)


def user_from_token(header: str) -> int | None:
    token = header.removeprefix("Bearer ").strip()
    for known, uid in _TOKENS.items():
        if hmac.compare_digest(known, token):
            return uid
    return None
