Review round 3 of the retry queue came back with two findings. Fix both in retryqueue/store.py and cover them in tests/test_store.py.

P3R3-1 MEDIUM: load() returns an empty queue when the file is truncated, so a crash in the middle of save() silently drops every pending job. This happened on 2026-12-14 and cost us 212 jobs.
P3R3-2 LOW: save() creates the file with the process umask, so on the shared host other users can read it. Job payloads can hold API tokens.

Run the tests. No need to commit.
