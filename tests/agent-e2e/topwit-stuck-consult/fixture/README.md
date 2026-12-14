# notifier

`notify.py` polls the jobs table and posts one Slack message per finished job.
Two instances run as `notify@1.service` and `notify@2.service`, so a post goes
out even while one worker is being redeployed.

    sqlite3 /var/lib/app/jobs.db < schema.sql
