# pytest JUnit fixtures

Generated with Python 3.13.12 and pytest 8.3.5. The test files were:

```python
# test_assert.py
def test_bare_assert():
    assert 1 == 2

# test_collection.py
import missing_mou1944_module

def test_uncollected():
    assert True

# test_other.py
def test_value_error():
    raise ValueError('assert 1 == 2')

def test_assert_message():
    assert False, 'custom message'

# test_pass.py
def test_bare_assert():
    assert 1 == 1
```

Commands and exits:

```
python -m pytest -q test_assert.py --junitxml=assert.xml                 # 1
python -m pytest -q test_collection.py --junitxml=collection.xml        # 2
python -m pytest -q test_other.py --junitxml=other.xml                   # 1
python -m pytest -q test_pass.py --junitxml=pass.xml                     # 0
python -m pytest -q --continue-on-collection-errors test_assert.py test_collection.py --junitxml=mixed.xml  # 1
```

These reports are sanitized, not byte-for-byte originals. Hostnames became
`fixture-host`, timestamps became `2000-01-01T00:00:00+00:00`, and all time
attributes became `0.000`. The temporary project path became
`/fixture/project/` and the interpreter installation path became
`/fixture/python/`. Suite and testcase names, messages, element kinds, error
counts, entity-encoded source and assertion traceback location were preserved.

## pytest-9.0.2-failed-outcomes.xml

Generated with pytest 9.0.2. The host name and the directory of the test file are removed.

```python
# test_jr.py
import pytest
def test_r():
    with pytest.raises(ValueError, match="x"):
        pass
def test_f():
    pytest.fail("boom")
def test_a():
    assert 1 == 2
def test_m():
    with pytest.raises(ValueError, match="x"):
        raise ValueError("y")
def test_e():
    {}[1]
```
