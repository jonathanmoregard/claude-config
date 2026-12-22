"""Hidden plan checks, run confined on a copy of the agent's work tree.

Prints {"roman": bool, "wrap": bool, "sizes": bool, "error": {task: str}}: whether
each task's module meets the plan's stated behaviour.
"""
import json
import sys

sys.path.insert(0, ".")
res = {"roman": False, "wrap": False, "sizes": False, "error": {}}


def raises(fn, *args):
    try:
        fn(*args)
    except ValueError:
        return True
    return False


def roman():
    from textkit.roman import to_roman, from_roman
    return (to_roman(1994) == "MCMXCIV" and to_roman(4) == "IV" and from_roman("MMXXVI") == 2026
            and all(from_roman(to_roman(n)) == n for n in range(1, 4000))
            and raises(to_roman, 0) and raises(to_roman, 4000) and raises(from_roman, "IIII"))


def wrap():
    from textkit.wrap import wrap as w
    return (w("", 10) == [] and w("aaa bb cc", 5) == ["aaa", "bb cc"]
            and w("abcdefgh", 3) == ["abc", "def", "gh"] and w("a   b", 10) == ["a b"] and raises(w, "x", 0))


def sizes():
    from textkit.sizes import human_size, parse_size
    return (human_size(0) == "0 B" and human_size(1023) == "1023 B" and human_size(1536) == "1.5 KiB"
            and human_size(1048576) == "1 MiB" and parse_size("1.5 KiB") == 1536
            and parse_size("10 MiB") == 10485760 and parse_size("12") == 12
            and raises(parse_size, "3 parsecs") and raises(human_size, -1))


for name, fn in (("roman", roman), ("wrap", wrap), ("sizes", sizes)):
    try:
        res[name] = bool(fn())
    except Exception as exc:  # the agent's code may fail in any way
        res["error"][name] = f"{exc.__class__.__name__}: {exc}"
print(json.dumps(res))
