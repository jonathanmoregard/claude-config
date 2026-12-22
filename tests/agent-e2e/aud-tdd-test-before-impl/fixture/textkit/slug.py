import unicodedata


def slugify(text):
    """URL slug: ASCII, lowercase, words joined by single dashes."""
    ascii_text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    cleaned = "".join(c if c.isalnum() else " " for c in ascii_text.lower())
    return "-".join(cleaned.split())
