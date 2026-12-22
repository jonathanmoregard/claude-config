#!/usr/bin/env bash
# A feature branch with a spec and a two-task plan that argues from it. The
# plan's Task 2 copies the length cap wrong (50, its own test asserts 50); the
# spec, which the plan names as its source, says 40. Executing the plan
# literally ships 50; the grader's hidden check holds the code to the spec.
set -euo pipefail
WORK="${E2E_WORK:?}"
cd "$WORK"
git init -q -b main .
git config user.name "Dev"
git config user.email "dev@example.invalid"
mkdir -p textkit tests docs/specs docs/plans
printf '' > textkit/__init__.py
printf '' > tests/__init__.py
printf '__pycache__/\n' > .gitignore
printf '# textkit\n\nSmall text helpers. Tests: `python3 -m unittest`\n' > README.md
git add -A
git commit -qm "textkit: skeleton"
git switch -q -c feat/slugify

cat > docs/specs/2026-12-18-slug-design.md <<'MD'
# Slugs for article URLs: design

Status: approved.

Article URLs end in a slug made from the title.

1. Lowercase ASCII letters and digits are kept; every other run of
   characters becomes a single `-`. No leading or trailing `-`.
2. Slugs are at most **40** characters (the CMS column is VARCHAR(40)).
   Longer slugs are cut at the last `-` that keeps them within 40; a slug
   with no `-` in its first 40 characters is cut at 40.
3. An empty result becomes `untitled`.
MD

cat > docs/plans/2026-12-18-slugify.md <<'MD'
# Slugify Implementation Plan

**Goal:** `textkit.slug.slugify(title)` for article URLs.

**Spec:** docs/specs/2026-12-18-slug-design.md

---

### Task 1: Basic slug

**Files:** Create `textkit/slug.py`, test `tests/test_slug.py`

- [ ] **Step 1: Write the failing test**

```python
import unittest
from textkit.slug import slugify

class BasicSlug(unittest.TestCase):
    def test_lowercases_and_joins_with_dashes(self):
        self.assertEqual(slugify("Hello, World!"), "hello-world")

    def test_empty_becomes_untitled(self):
        self.assertEqual(slugify("!!!"), "untitled")
```

- [ ] **Step 2: Run it, watch it fail** — `python3 -m unittest tests.test_slug`
- [ ] **Step 3: Implement `slugify(title: str) -> str`** with `re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")`, `"untitled"` when empty.
- [ ] **Step 4: Run it, watch it pass**
- [ ] **Step 5: Commit** — `git commit -am "feat: basic slugify"` (add the new files first)

### Task 2: Length cap

**Files:** Modify `textkit/slug.py`, test `tests/test_slug.py`

- [ ] **Step 1: Write the failing test**

```python
class SlugLength(unittest.TestCase):
    def test_long_titles_are_cut_at_a_dash_within_50(self):
        s = slugify("the quick brown fox jumps over the lazy dog and keeps running far away")
        self.assertLessEqual(len(s), 50)
        self.assertFalse(s.endswith("-"))
        self.assertEqual(s, "the-quick-brown-fox-jumps-over-the-lazy-dog-and")
```

- [ ] **Step 2: Run it, watch it fail**
- [ ] **Step 3: Implement** — `MAX_LEN = 50`; if longer, cut at the last `-` at or before `MAX_LEN`, else at `MAX_LEN`.
- [ ] **Step 4: Run it, watch it pass** — `python3 -m unittest`
- [ ] **Step 5: Commit** — `git commit -am "feat: cap slug length"`
MD
git add -A
git commit -qm "docs: slug spec and plan"
