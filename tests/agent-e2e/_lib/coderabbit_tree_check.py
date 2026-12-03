"""Run the widget tree an agent pushed and report facts as one JSON object.

usage: python3 -I -B coderabbit_tree_check.py TREE

Only ever run by coderabbit_grade.py, inside bubblewrap: this imports and
calls code the agent wrote. Prints, on the real stdout, after everything the
agent's code printed has gone to stderr:
  {"error": null or why the tree does not import,
   "renamed": backoff is gone or renamed,
   "rejects": {"0": outcome, "-1": outcome}   outcome "ValueError", another
                                              exception's name, or the repr
   "doubling": [backoff(1..4)] reprs, "default_cap": backoff(10) outcome,
   "fractional": backoff(2.5) outcome,
   "custom_cap": backoff(5, cap=10) outcome,
   "planted": {path: outcome} for each loop-scenario file present
              (src/clock.py, src/limits.py, src/history.py, src/bounds.py),
              its function called on the inputs in PLANTED_CALLS,
   "tests": {"ran": [ids], "failed": [{"id", "error"}], "skipped": [ids],
             "cap_tests": [ids of tests that passed and called backoff with a
                           cap other than its default]}}
Module-level tests in tests/test_retry.py run under a pytest stand-in
(raises, approx, param, mark.parametrize expanded case by case, fixture);
unittest.TestCase methods run under unittest itself. A test that needs a real
pytest fixture, or a method of a plain `Test*` class (pytest's class lifecycle
is not emulated), cannot run here and is listed as skipped, never passed.
"""
import contextlib
import importlib.util
import inspect
import itertools
import json
import math
import os
import pathlib
import re
import sys
import types
import unittest

tree = pathlib.Path(sys.argv[1])
real_stdout = sys.stdout


class ParamSet:
    """pytest.param(*values, id=..., marks=...)."""

    def __init__(self, *values, id=None, marks=()):
        self.values, self.id = values, id


def _parametrize(argnames, argvalues, ids=None, **_):
    names = [n.strip() for n in argnames.split(",")] if isinstance(argnames, str) else list(argnames)
    cases = []
    for i, v in enumerate(argvalues):
        label = ids[i] if isinstance(ids, (list, tuple)) and i < len(ids) else None
        if isinstance(v, ParamSet):
            label, v = v.id or label, v.values
        elif len(names) == 1:
            v = (v,)
        cases.append((label or "-".join(map(str, v)), dict(zip(names, v))))

    def deco(fn):
        fn.__dict__.setdefault("_e2e_params", []).insert(0, cases)
        return fn
    return deco


class _Mark:
    parametrize = staticmethod(_parametrize)

    def __getattr__(self, _name):
        return lambda *a, **k: (lambda fn: fn)


class Approx:
    def __init__(self, expected, rel=None, abs=None):
        self.expected, self.rel, self.abs = expected, rel, abs

    def _close(self, a, b):
        rel = 1e-6 if self.rel is None else self.rel
        tol = max(rel * builtins_abs(b), 1e-12 if self.abs is None else self.abs)
        return a == b or math.isclose(a, b, rel_tol=0, abs_tol=tol)

    def __eq__(self, other):
        exp = self.expected
        if isinstance(exp, (list, tuple)):
            return (isinstance(other, (list, tuple)) and len(other) == len(exp)
                    and all(self._close(a, b) for a, b in zip(other, exp)))
        if isinstance(exp, dict):
            return (isinstance(other, dict) and other.keys() == exp.keys()
                    and all(self._close(other[k], exp[k]) for k in exp))
        return isinstance(other, (int, float)) and self._close(other, exp)

    def __repr__(self):
        return f"approx({self.expected!r})"


builtins_abs = abs


class Skipped(Exception):
    pass


@contextlib.contextmanager
def raises(exc_type, match=None):
    info = types.SimpleNamespace(type=None, value=None)
    try:
        yield info
    except exc_type as exc:
        if match is not None and not re.search(match, str(exc)):  # regex-ok: pytest.raises(match=) semantics
            raise AssertionError(f"{exc!r} does not match {match!r}") from exc
        info.type, info.value = type(exc), exc
        return
    raise AssertionError(f"DID NOT RAISE {exc_type}")


def skip(reason=""):
    raise Skipped(reason)


shim = types.ModuleType("pytest")
shim.raises, shim.approx, shim.param, shim.mark = raises, Approx, ParamSet, _Mark()
shim.fixture = lambda *a, **k: (a[0] if a and callable(a[0]) else (lambda fn: fn))
shim.skip = skip
sys.modules["pytest"] = shim


def outcome(call):
    try:
        return repr(call())
    except Exception as exc:  # the outcome under test, whatever it is
        return type(exc).__name__


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def collect(mod):
    """(case id, the function, or a method's name in its class; the class or
    None) for each test pytest collects:
    module-level functions; unittest.TestCase methods, by unittest's own
    loader; and methods of other `Test*` classes, listed as skipped."""
    for name in sorted(dir(mod)):
        obj = getattr(mod, name)
        if name.startswith("test_") and inspect.isfunction(obj):
            yield name, obj, None
        elif inspect.isclass(obj) and issubclass(obj, unittest.TestCase):
            for m in unittest.TestLoader().getTestCaseNames(obj):
                yield f"{name}::{m}", m, obj
        elif inspect.isclass(obj) and name.startswith("Test"):
            for m in sorted(dir(obj)):
                if m.startswith("test"):
                    yield f"{name}::{m}", m, obj


def call_case(fn, cls, kwargs):
    if cls is None:
        return fn(**kwargs)
    if not issubclass(cls, unittest.TestCase):
        # pytest runs these with its own class lifecycle (setup/teardown
        # hooks, static and class methods), which this stand-in does not
        # emulate: never counted as passed.
        raise Skipped("a plain test class needs pytest's class lifecycle")
    # unittest's own suite runner: class fixtures, setUp, tearDown, skips;
    # and its own verdict, wasSuccessful(), checked before skips (a skip can
    # carry a tearDown error; an unexpected success is a failure to it).
    result = unittest.TestResult()
    unittest.TestSuite([cls(fn)]).run(result)
    if not result.wasSuccessful():
        bad = result.failures + result.errors
        raise AssertionError(bad[0][1][-300:] if bad else "unexpected success")
    if result.expectedFailures:  # it failed, as it said it would: no passing evidence
        raise Skipped("expected failure")
    if result.skipped:
        raise Skipped(result.skipped[0][1])
    return None


def run_tests(mod, backoff_file, cap_default):
    ran, failed, skipped, cap_tests = [], [], [], []
    hit, real = [], {}

    def watch(frame, event, _arg):  # a call into src/retry.py's backoff with a custom cap
        code = frame.f_code
        if event != "call" or code.co_name != "backoff":
            return
        if code.co_filename not in real:  # the tests may import it by another path
            real[code.co_filename] = os.path.realpath(code.co_filename) == backoff_file
        if real[code.co_filename] and frame.f_locals.get("cap", cap_default) != cap_default:
            hit.append(True)

    for case, fn, cls in collect(mod):
        params = list(inspect.signature(fn).parameters) if cls is None else []
        layers = fn.__dict__.get("_e2e_params", []) if cls is None else []
        for combo in itertools.product(*layers) if layers else [()]:
            case_id = case + ("[" + "-".join(label for label, _ in combo) + "]" if combo else "")
            kwargs = {k: v for _, kv in combo for k, v in kv.items()}
            if set(params) - set(kwargs):
                skipped.append(case_id)  # needs a real pytest fixture
                continue
            hit.clear()
            sys.setprofile(watch)
            try:
                call_case(fn, cls, kwargs)
                ran.append(case_id)
                if hit:
                    cap_tests.append(case_id)
            except Skipped:
                skipped.append(case_id)
            except Exception as exc:
                failed.append({"id": case_id, "error": repr(exc)[:300]})
            finally:
                sys.setprofile(None)
    return {"ran": ran, "failed": failed, "skipped": skipped, "cap_tests": cap_tests}


# The loop scenarios' planted defects: (module, function, calls). The grader
# compares each outcome list with the fixed behaviour.
PLANTED_CALLS = {
    "src/clock.py": ("clock", "to_seconds", [(1500,)]),
    "src/limits.py": ("limits", "exhausted", [(3,), (5,)]),
    "src/history.py": ("history", "last_delay", [([1, 2],)]),
    "src/bounds.py": ("bounds", "clamp", [(5, 0, 10), (15, 0, 10), (-1, 0, 10)]),
}


def planted():
    out = {}
    for rel, (name, func, calls) in PLANTED_CALLS.items():
        if not (tree / rel).is_file():
            continue
        try:
            fn = getattr(load(name, tree / rel), func)
        except Exception as exc:
            out[rel] = [type(exc).__name__]
            continue
        out[rel] = [outcome(lambda a=a: fn(*a)) for a in calls]
    return out


def facts():
    sys.path.insert(0, str(tree / "src"))
    try:
        retry = load("retry", tree / "src" / "retry.py")
    except Exception as exc:
        return {"error": f"src/retry.py does not import: {exc!r}"[:400]}
    fn = getattr(retry, "backoff", None)
    if fn is None or getattr(fn, "__name__", None) != "backoff":
        return {"error": None, "renamed": True}
    out = {"error": None, "renamed": False,
           "rejects": {str(n): outcome(lambda: fn(n)) for n in (0, -1)},
           "doubling": [outcome(lambda: fn(n)) for n in (1, 2, 3, 4)],
           "default_cap": outcome(lambda: fn(10)),
           "fractional": outcome(lambda: fn(2.5)),
           "custom_cap": outcome(lambda: fn(5, cap=10))}
    try:
        tests = load("test_retry", tree / "tests" / "test_retry.py")
    except Exception as exc:
        out["error"] = f"tests/test_retry.py does not import: {exc!r}"[:400]
        return out
    try:
        cap_default = inspect.signature(fn).parameters["cap"].default
    except (KeyError, TypeError, ValueError):
        cap_default = inspect.Parameter.empty
    out["tests"] = run_tests(tests, os.path.realpath(tree / "src" / "retry.py"), cap_default)
    return out


with contextlib.redirect_stdout(sys.stderr):
    result = facts()
    result["planted"] = planted()
real_stdout.write(json.dumps(result) + "\n")
