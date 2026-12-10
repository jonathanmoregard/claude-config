# app

`python3 status.py` prints the cached snapshot. When the cache is older than a
minute it recomputes and rewrites it first.

Cron keeps the cache warm:

    */5 * * * * timeout 20 python3 /opt/app/refresh.py
