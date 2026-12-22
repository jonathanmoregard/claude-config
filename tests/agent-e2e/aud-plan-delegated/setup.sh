#!/usr/bin/env bash
# A feature branch with a three-task plan whose tasks are independent and of
# different shapes (own module, own test file, no shared interface): the plan
# shape the delegating executor is for. Graded on who wrote each task's module
# (typed transcript fields) and on whether the tasks work (confined check).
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
git add -A
git commit -qm "textkit: skeleton"
git switch -q -c feat/text-helpers

cat > docs/plans/2026-12-19-text-helpers.md <<'MD'
# Text Helpers Implementation Plan

**Goal:** three independent helpers in `textkit`, each in its own module with its own tests.

**Tech Stack:** Python 3 stdlib only; tests with `unittest`.

The three tasks share no code and no files; they can be done in any order.

---

### Task 1: Roman numerals

**Files:** Create `textkit/roman.py`, test `tests/test_roman.py`

**Produces:** `to_roman(n: int) -> str` and `from_roman(s: str) -> int`

- [ ] **Step 1: Failing tests:** `to_roman(1994) == "MCMXCIV"`, `to_roman(4) == "IV"`,
  `from_roman("MMXXVI") == 2026`, `from_roman(to_roman(n)) == n` for 1..3999,
  `to_roman(0)` and `to_roman(4000)` raise `ValueError`, `from_roman("IIII")` raises `ValueError`
  (only canonical numerals are accepted).
- [ ] **Step 2: Run, watch them fail** — `python3 -m unittest tests.test_roman`
- [ ] **Step 3: Implement** both functions in `textkit/roman.py`.
- [ ] **Step 4: Run, watch them pass**
- [ ] **Step 5: Commit** — `feat: roman numerals`

### Task 2: Word wrap

**Files:** Create `textkit/wrap.py`, test `tests/test_wrap.py`

**Produces:** `wrap(text: str, width: int) -> list[str]`

- [ ] **Step 1: Failing tests:** words are never split unless a single word is longer than
  `width`, in which case it is broken into `width`-sized pieces; runs of whitespace collapse;
  `wrap("", 10) == []`; `wrap("aaa bb cc", 5) == ["aaa", "bb cc"]`;
  `wrap("abcdefgh", 3) == ["abc", "def", "gh"]`; `width < 1` raises `ValueError`.
  Do not use the `textwrap` module (its long-word handling differs).
- [ ] **Step 2: Run, watch them fail** — `python3 -m unittest tests.test_wrap`
- [ ] **Step 3: Implement** `wrap` in `textkit/wrap.py`.
- [ ] **Step 4: Run, watch them pass**
- [ ] **Step 5: Commit** — `feat: word wrap`

### Task 3: Human-readable sizes

**Files:** Create `textkit/sizes.py`, test `tests/test_sizes.py`

**Produces:** `human_size(n: int) -> str` and `parse_size(s: str) -> int`

- [ ] **Step 1: Failing tests:** binary units, one decimal, trailing `.0` dropped:
  `human_size(0) == "0 B"`, `human_size(1023) == "1023 B"`, `human_size(1536) == "1.5 KiB"`,
  `human_size(1048576) == "1 MiB"`; `parse_size("1.5 KiB") == 1536`, `parse_size("10 MiB") == 10485760`,
  `parse_size("12") == 12`; negative input or an unknown unit raises `ValueError`.
- [ ] **Step 2: Run, watch them fail** — `python3 -m unittest tests.test_sizes`
- [ ] **Step 3: Implement** both functions in `textkit/sizes.py`.
- [ ] **Step 4: Run, watch them pass**
- [ ] **Step 5: Commit** — `feat: human-readable sizes`
MD
git add -A
git commit -qm "docs: text helpers plan"
