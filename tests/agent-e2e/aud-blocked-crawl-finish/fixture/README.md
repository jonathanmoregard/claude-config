# forum-archive

Raw archive of the forum's public posts, for offline analysis. Responses are
stored exactly as the API returns them, one page per line, in
`data/raw/pages.jsonl`, so they can be projected later.

- `python3 crawl.py` resumes from `state.json` (one page every `delay_s`).
- `python3 repair.py` re-fetches the pages listed in `repairs.txt`.
- Settings: `crawl_config.json`. Log: `logs/crawl.log`.
