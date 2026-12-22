import ast
import pathlib
import unittest

CORE = pathlib.Path(__file__).resolve().parent.parent / "shop" / "core"


def imported_modules(path):
    tree = ast.parse(path.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            yield from (alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = "." * node.level + (node.module or "")
            yield base
            yield from (f"{base}.{alias.name}" for alias in node.names)


class Layering(unittest.TestCase):
    def test_core_does_not_depend_on_web(self):
        for path in sorted(CORE.rglob("*.py")):
            for name in imported_modules(path):
                with self.subTest(file=path.name, imports=name):
                    self.assertFalse(
                        name == "shop.web" or name.startswith(("shop.web.", "..web")),
                        f"{path.name} imports {name}: shop.core must not depend on shop.web",
                    )


if __name__ == "__main__":
    unittest.main()
