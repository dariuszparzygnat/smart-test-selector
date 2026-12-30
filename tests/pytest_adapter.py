"""Exercise real collection, argument round-trip and failed collection."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

adapter = Path(__file__).resolve().parents[1] / "examples/list_pytest.py"
with tempfile.TemporaryDirectory() as work:
    root = Path(work)
    file = root / "test_demo.py"
    file.write_text('''
import pytest

@pytest.mark.xfail(run=False, reason="disabled")
def test_never_runs():
    assert False

@pytest.mark.xfail(False, run=False, reason="inactive")
def test_condition_false():
    pass

@pytest.mark.xfail(reason="still runnable")
def test_known_failure():
    assert False

@pytest.mark.parametrize("text", ["space here", "other"])
def test_name(text):
    assert text

@pytest.mark.skip(reason="unavailable")
def test_disabled():
    assert False

@pytest.mark.skipif(True, reason="unavailable")
class TestDisabled:
    def test_inherited(self):
        assert False

import unittest
@unittest.skip("disabled")
class TestSkipped(unittest.TestCase):
    def test_method(self):
        self.fail()

@pytest.mark.skipif(False, reason="enabled")
def test_other():
    assert False
''', encoding="utf-8")
    result = subprocess.run([sys.executable, str(adapter)], cwd=root, check=True,
                            capture_output=True, text=True)
    rows = json.loads(result.stdout)
    assert len(rows) == 5
    result = subprocess.run([sys.executable, str(adapter), "--selector"], cwd=root,
                            check=True, capture_output=True, text=True)
    assert json.loads(result.stdout) == {
        "config": None, "tests": rows, "skippedSources": [file.name],
    }
    assert [row["id"] for row in rows[:2]] == [
        "test_demo.py::test_condition_false", "test_demo.py::test_known_failure"]
    rows = rows[2:]
    assert rows[0] == {"id": "test_demo.py::test_name[space here]", "sourcePath": file.name}
    subprocess.run([sys.executable, "-m", "pytest", "-q", "--", rows[0]["id"]],
                   cwd=root, check=True)
    file.write_text("import pytest\n@pytest.mark.skip\ndef test_skipped(): pass\n", encoding="utf-8")
    skipped = subprocess.run([sys.executable, str(adapter)], cwd=root, capture_output=True)
    assert skipped.returncode != 0 and not skipped.stdout
    file.write_text("import pytest\n@pytest.mark.xfail(run=False, reason='disabled')\ndef test_expected(): pass\n", encoding="utf-8")
    disabled = subprocess.run([sys.executable, str(adapter)], cwd=root, capture_output=True)
    assert disabled.returncode != 0 and not disabled.stdout
    (root / "pytest.ini").write_text("[pytest]\naddopts = --runxfail\n", encoding="utf-8")
    enabled = subprocess.run([sys.executable, str(adapter)], cwd=root, capture_output=True, check=True)
    assert json.loads(enabled.stdout)[0]["id"] == "test_demo.py::test_expected"
    file.write_text("invalid syntax", encoding="utf-8")
    bad = subprocess.run([sys.executable, str(adapter)], cwd=root, capture_output=True)
    assert bad.returncode != 0 and not bad.stdout
