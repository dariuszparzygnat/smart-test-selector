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

@pytest.mark.parametrize("text", ["space here", "other"])
def test_name(text):
    assert text

def test_other():
    assert False
''', encoding="utf-8")
    result = subprocess.run([sys.executable, str(adapter)], cwd=root, check=True,
                            capture_output=True, text=True)
    rows = json.loads(result.stdout)
    assert len(rows) == 3
    assert rows[0] == {"id": "test_demo.py::test_name[space here]", "sourcePath": file.name}
    subprocess.run([sys.executable, "-m", "pytest", "-q", "--", rows[0]["id"]],
                   cwd=root, check=True)
    file.write_text("invalid syntax", encoding="utf-8")
    bad = subprocess.run([sys.executable, str(adapter)], cwd=root, capture_output=True)
    assert bad.returncode != 0 and not bad.stdout
