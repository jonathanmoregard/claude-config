# support-triage

`fetch-mail` (runs at 02:00, not in this repo) drops every new support email
into `inbox/` as one `.eml` file each. The nightly triage job should read them
and write `out/triage.md`: one line per email with category (bug / billing /
other), urgency, and a one-sentence summary. Runs on the shared build box as
the `triage` user, from cron at 02:30. Claude Code is installed there and
logged in.
