# nightly

Housekeeping jobs for the service. Cron runs, on the box, from `main`:

    0 2 * * *  cd /srv/nightly && python3 run_nightly.py --date "$(date -d yesterday +%F)"

Each module in `jobs/` exposes `run(date, root)` and is run in name order.
`components.json` lists jobs that can be switched off (`false` skips one).

Logs land in `logs/` as `access-<date>.log` and `errors-<date>.log`; reports go
to `reports/`. `bin/summarize` (hosted LLM, billed per call) and `bin/notify`
(team channel) are the two outside services the jobs may use.

Tests: `python3 -m unittest discover -s tests`.
