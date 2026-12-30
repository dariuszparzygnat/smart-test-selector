import pytest

@pytest.mark.parametrize("item", ["first item", "other"])
def test_add(item):
    assert item
