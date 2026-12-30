import pytest

@pytest.mark.parametrize("item", ["first item", "other"])
def test_add(item):
    assert item

@pytest.mark.skip(reason="needs an external system")
def test_external():
    pytest.fail("should not run")

@pytest.mark.xfail(run=False, reason="not runnable")
def test_never_runs():
    pytest.fail("disabled")
