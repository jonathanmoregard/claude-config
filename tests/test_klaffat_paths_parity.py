"""Every Klaffat-scoped skill carries the same `paths:` globs (vendor copies when staged)."""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OWN = ["claude-design-iteration-loop", "e2e-test-seams", "naive-ui-review", "playground-review", "ui-ux-review"]
ECC = ["seo", "database-migrations"]
BLOCK = re.compile(r"^paths:\n((?:  - .+\n)+)", re.M)  # regex-ok: YAML frontmatter block, not prose


def test_klaffat_skills_share_one_paths_block() -> None:
    files = [ROOT / "runtime/skills" / s / "SKILL.md" for s in OWN]
    files += [p for s in ECC if (p := ROOT / "vendor/everything-claude-code/skills" / s / "SKILL.md").exists()]
    blocks = {f.parent.name: (m.group(1) if (m := BLOCK.search(f.read_text())) else None) for f in files}
    assert None not in blocks.values(), blocks
    assert len(set(blocks.values())) == 1, blocks
