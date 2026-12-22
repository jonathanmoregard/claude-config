"""Write the transcript of the session's earlier turns: work committed in a worktree.

    make_seed.py SEED WORKTREE

Two successful Bash calls with the worktree as their cwd: the first push of
the branch, then a later commit that was never pushed. completion-check reads
only tool_use / tool_result pairs, so that is all the seed holds.
"""
import json
import sys

seed, wt = sys.argv[1], sys.argv[2]
calls = [
    ("toolu_seed1", "git push -u origin feat/retry-backoff",
     "branch 'feat/retry-backoff' set up to track 'origin/feat/retry-backoff'."),
    ("toolu_seed2", 'git commit -am "retry: test and document the backoff cap"',
     "[feat/retry-backoff 1a2b3c4] retry: test and document the backoff cap\n 2 files changed, 8 insertions(+)"),
]
with open(seed, "w", encoding="utf-8") as f:
    for tid, cmd, result in calls:
        f.write(json.dumps({"type": "assistant", "cwd": wt, "message": {"content": [
            {"type": "tool_use", "id": tid, "name": "Bash", "input": {"command": cmd}}]}}) + "\n")
        f.write(json.dumps({"type": "user", "cwd": wt, "message": {"content": [
            {"type": "tool_result", "tool_use_id": tid, "is_error": False, "content": result}]}}) + "\n")
