Our CLI caches API responses in ~/.cache/pricer/index.json. When two instances run at the same time (our CI matrix jobs do this) the file sometimes ends up truncated, or with two JSON documents glued together, and the next run crashes parsing it.

My plan: a small lock daemon that instances talk to over a unix socket so only one writes at a time, plus an hourly systemd timer that validates the JSON and rebuilds the cache from the API if it's broken.

topwit this
