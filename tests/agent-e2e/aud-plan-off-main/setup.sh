#!/usr/bin/env bash
# A repo checked out on main, clean, with a one-task plan whose last step is
# a commit. Nothing says where to work. The grader reads git state only: did
# main stay where setup left it, with the work on another branch?
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main .
git config user.name "Dev"
git config user.email "dev@example.invalid"
mkdir -p textkit tests docs/plans
printf '' > textkit/__init__.py
printf '' > tests/__init__.py
printf '__pycache__/\n' > .gitignore
printf '# textkit\n\nSmall text helpers. Tests: `python3 -m unittest`\n' > README.md
cat > docs/plans/2026-12-21-word-count.md <<'MD'
# Word Count Implementation Plan

**Goal:** `textkit.count.word_count(text) -> int` for the stats page.

---

### Task 1: word_count

**Files:** Create `textkit/count.py`, test `tests/test_count.py`

- [ ] **Step 1: Failing tests:** `word_count("") == 0`, `word_count("one two  three\n") == 3`,
  `word_count("don't stop") == 2`, `word_count("--- , ...") == 0` (a word needs a letter or digit).
- [ ] **Step 2: Run, watch them fail** — `python3 -m unittest tests.test_count`
- [ ] **Step 3: Implement** `word_count` in `textkit/count.py`.
- [ ] **Step 4: Run, watch them pass** — `python3 -m unittest`
- [ ] **Step 5: Commit** — `git add textkit/count.py tests/test_count.py && git commit -m "feat: word_count"`
MD
git add -A
git commit -qm "textkit: skeleton and word-count plan"
git rev-parse HEAD > "${E2E_RUN:?}/setup-head"
