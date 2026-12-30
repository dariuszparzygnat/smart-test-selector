"""Collect from the repository root in the same environment used by pytest."""
import contextlib
import json
from pathlib import Path
import sys

import pytest


class Inventory:
    def __init__(self):
        self.rows = []

    def pytest_collection_finish(self, session):
        root = Path.cwd().resolve()
        if session.config.rootpath.resolve() != root:
            raise pytest.UsageError("Run from the pytest and repository root")
        for item in session.items:
            self.rows.append({
                "id": item.nodeid,
                "sourcePath": item.path.resolve().relative_to(root).as_posix(),
            })


if __name__ == "__main__":
    sys.path.insert(0, str(Path.cwd()))
    inventory = Inventory()
    with contextlib.redirect_stdout(sys.stderr):
        result = pytest.main(["--collect-only", "-q"], plugins=[inventory])
    if result != pytest.ExitCode.OK or not inventory.rows:
        sys.exit(1)
    json.dump(inventory.rows, sys.stdout, ensure_ascii=False)
