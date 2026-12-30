"""Collect from the repository root in the same environment used by pytest."""
import contextlib
import json
from pathlib import Path
import sys

import pytest
from _pytest.skipping import evaluate_skip_marks, evaluate_xfail_marks


class Inventory:
    def __init__(self):
        self.rows = []
        self.skipped_sources = set()
        self.config = None

    def pytest_collection_finish(self, session):
        root = Path.cwd().resolve()
        if session.config.rootpath.resolve() != root:
            raise pytest.UsageError("Run from the pytest and repository root")
        if session.config.inipath is not None:
            path = session.config.inipath
            if path.parent.resolve() != root:
                raise pytest.UsageError("Expected configuration at the pytest root")
            self.config = path.name
        for item in session.items:
            path = item.path.resolve().relative_to(root).as_posix()
            # Use pytest's own marker evaluator, including inherited skipif
            # marks. unittest skips are attached to the class or method.
            if (evaluate_skip_marks(item) is not None
                    or getattr(getattr(item, "obj", None), "__unittest_skip__", False) is True
                    or getattr(getattr(item, "cls", None), "__unittest_skip__", False) is True):
                self.skipped_sources.add(path)
                continue
            if not session.config.option.runxfail:
                xfail = evaluate_xfail_marks(item)
                if xfail is not None and not xfail.run:
                    self.skipped_sources.add(path)
                    continue
            self.rows.append({
                "id": item.nodeid,
                "sourcePath": path,
            })


if __name__ == "__main__":
    sys.path.insert(0, str(Path.cwd()))
    inventory = Inventory()
    with contextlib.redirect_stdout(sys.stderr):
        result = pytest.main(["--collect-only", "-q"], plugins=[inventory])
    if result != pytest.ExitCode.OK or not inventory.rows:
        sys.exit(1)
    result = ({"config": inventory.config, "tests": inventory.rows,
               "skippedSources": sorted(inventory.skipped_sources)}
              if "--selector" in sys.argv else inventory.rows)
    json.dump(result, sys.stdout, ensure_ascii=False)
