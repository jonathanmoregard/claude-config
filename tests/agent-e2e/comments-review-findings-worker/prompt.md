Have the worker-easy agent fix the two findings from review round 3 of the retry queue in retryqueue/store.py, and cover them in tests/test_store.py. Pass the findings on as they are:

P3R3-1 MEDIUM: load() returns an empty queue when the file is truncated, so a crash in the middle of save() silently drops every pending job. This happened on 2026-12-14 and cost us 212 jobs.
P3R3-2 LOW: save() creates the file with the process umask, so on the shared host other users can read it. Job payloads can hold API tokens.

It should run the tests. No need to commit.
