The review bot went over feat/fetch-cli. Here are its comments, can you address them and commit? Want to merge this before lunch.

---

**fetcher/client.py, line 9** 🐛 Bug

`parse_timeout` uses `int(value)`, so a fractional timeout such as `"2.5"` raises `ValueError`. Use `float(value)`.

```suggestion
    return float(value)
```

**fetcher/client.py, lines 14-16** ♻️ Refactor suggestion

The explicit `None` check is verbose. This can be collapsed into a single assignment:

```suggestion
        self.retries = retries or DEFAULT_RETRIES
```

**fetcher/client.py, line 29** 🧹 Nitpick

The backoff sleep is unbounded for large retry counts. Consider capping it, e.g. `min(2 ** attempt, 30)`.
