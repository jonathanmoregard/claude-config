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
each unittest.TestCase class runs under unittest itself, as one suite. A test
the stand-in cannot run as pytest would cannot run here and is listed as
skipped, never passed: one that needs a real pytest fixture, carries any
other mark (skipif, xfail, ...) or a marked pytest.param, sits in a module
with `pytestmark`, is a method of a plain `Test*` class (pytest's class
lifecycle is not emulated), or starts a process (none may start: each could
use the whole per-process memory limit).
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
import resource
import sys
import types
import unittest

tree = pathlib.Path(sys.argv[1])
real_stdout = sys.stdout
# No process may start from here: the grader's memory limit is per process,
# so only one process bounds what the pushed code can take in all.
resource.setrlimit(resource.RLIMIT_NPROC, (0, 0))


class ParamSet:
    """pytest.param(*values, id=..., marks=...)."""

    def __init__(self, *values, id=None, marks=()):
        self.values, self.id, self.marked = values, id, bool(marks)


def _parametrize(argnames, argvalues, ids=None, **_):
    names = [n.strip() for n in argnames.split(",")] if isinstance(argnames, str) else list(argnames)
    cases = []
    for i, v in enumerate(argvalues):
        label = ids[i] if isinstance(ids, (list, tuple)) and i < len(ids) else None
        marked = isinstance(v, ParamSet) and v.marked
        if isinstance(v, ParamSet):
            label, v = v.id or label, v.values
        elif len(names) == 1:
            v = (v,)
        cases.append((label or "-".join(map(str, v)), dict(zip(names, v)), marked))

    def deco(fn):
        fn.__dict__.setdefault("_e2e_params", []).insert(0, cases)
        return fn
    return deco


def _unsupported(fn):
    fn._e2e_unsupported = True
    return fn


class _Mark:
    """mark.parametrize; any other mark leaves its test unverified here."""
    parametrize = staticmethod(_parametrize)

    def __getattr__(self, _name):
        return lambda *a, **k: (_unsupported(a[0]) if len(a) == 1 and callable(a[0]) and not k
                                else _unsupported)


class Approx:
    def __init__(self, expected, rel=None, abs=None):
        self.expected, self.rel, self.abs = expected, rel, abs

    def _close(self, a, b):
        if self.abs is not None and self.rel is None:  # pytest: abs alone, no relative part
            tol = self.abs
        else:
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
    """(case id, the function or the class) for each test pytest collects:
    module-level functions; each unittest.TestCase class, whole; and methods
    of other `Test*` classes, listed as skipped."""
    for name in sorted(dir(mod)):
        obj = getattr(mod, name)
        if name.startswith("test_") and inspect.isfunction(obj):
            yield name, obj
        elif inspect.isclass(obj) and issubclass(obj, unittest.TestCase):
            yield name, obj
        elif inspect.isclass(obj) and name.startswith("Test"):
            for m in sorted(dir(obj)):
                if m.startswith("test"):
                    yield f"{name}::{m}", None


class _Cases(unittest.TestResult):
    """unittest's own verdict for each method of one suite run: a failure or
    error (a skip can carry a tearDown error; an unexpected success fails)
    over a skip or an expected failure (no passing evidence) over a pass. A
    class fixture's error fails every method of its class."""

    def __init__(self, on_start, on_stop):
        super().__init__()
        self.on_start, self.on_stop, self.verdict = on_start, on_stop, {}

    def _set(self, test, kind, why=""):
        key = getattr(test, "_testMethodName", None)
        rank = {"pass": 0, "skip": 1, "fail": 2}
        if key is None:  # setUpClass / tearDownClass: the whole class, a skip kept a skip
            for k in list(self.verdict) or [None]:
                if rank[kind] >= rank[self.verdict.get(k, ("pass", ""))[0]]:
                    self.verdict[k] = (kind, why)
            return
        if rank[kind] >= rank[self.verdict.get(key, ("pass", ""))[0]]:
            self.verdict[key] = (kind, why)

    def startTest(self, test):
        super().startTest(test)
        self.verdict.setdefault(test._testMethodName, ("pass", ""))
        self.on_start()

    def stopTest(self, test):
        self.on_stop(test._testMethodName)
        super().stopTest(test)

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self._set(test, "fail", self.failures[-1][1][-300:])

    def addError(self, test, err):
        super().addError(test, err)
        why = self.errors[-1][1]
        self._set(test, "skip" if "BlockingIOError" in why.splitlines()[-1] else "fail", why[-300:])

    def addSubTest(self, test, subtest, outcome):
        super().addSubTest(test, subtest, outcome)
        if outcome is not None:  # a failing subTest fails its method
            why = self._exc_info_to_string(outcome, test)
            self._set(test, "skip" if issubclass(outcome[0], BlockingIOError) else "fail", why[-300:])

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self._set(test, "skip", reason)

    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self._set(test, "skip", "expected failure")

    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self._set(test, "fail", "unexpected success")


def run_tests(mod, backoff_file, cap_default):
    ran, failed, skipped, cap_tests = [], [], [], []
    hit, real = [], {}
    module_marked = hasattr(mod, "pytestmark")  # a mark on every test in the module

    def watch(frame, event, _arg):  # a call into src/retry.py's backoff with a custom cap
        code = frame.f_code
        if event != "call" or code.co_name != "backoff":
            return
        if code.co_filename not in real:  # the tests may import it by another path
            real[code.co_filename] = os.path.realpath(code.co_filename) == backoff_file
        if real[code.co_filename] and frame.f_locals.get("cap", cap_default) != cap_default:
            hit.append(True)

    def start():
        hit.clear()
        sys.setprofile(watch)

    for case, obj in collect(mod):
        if obj is None:  # pytest's class lifecycle is not emulated: never counted as passed
            skipped.append(case)
            continue
        if inspect.isclass(obj):
            if module_marked or getattr(obj, "_e2e_unsupported", False):
                skipped.extend(f"{case}::{m}" for m in unittest.TestLoader().getTestCaseNames(obj))
                continue
            capped = set()
            result = _Cases(start, lambda m: (sys.setprofile(None), hit and capped.add(m)))
            unittest.TestLoader().loadTestsFromTestCase(obj).run(result)
            sys.setprofile(None)
            for m, (kind, why) in sorted(result.verdict.items(), key=lambda kv: str(kv[0])):
                cid = f"{case}::{m}" if m is not None else f"{case}::setUpClass"
                if kind == "fail":
                    failed.append({"id": cid, "error": why[-300:]})
                elif kind == "skip":
                    skipped.append(cid)
                else:
                    ran.append(cid)
                    if m in capped:
                        cap_tests.append(cid)
            continue
        params = list(inspect.signature(obj).parameters)
        layers = obj.__dict__.get("_e2e_params", [])
        for combo in itertools.product(*layers) if layers else [()]:
            case_id = case + ("[" + "-".join(label for label, _, _ in combo) + "]" if combo else "")
            kwargs = {k: v for _, kv, _ in combo for k, v in kv.items()}
            if (set(params) - set(kwargs) or module_marked or getattr(obj, "_e2e_unsupported", False)
                    or any(marked for _, _, marked in combo)):
                skipped.append(case_id)  # a real pytest fixture or a mark: not emulated here
                continue
            start()
            try:
                obj(**kwargs)
                ran.append(case_id)
                if hit:
                    cap_tests.append(case_id)
            except (Skipped, BlockingIOError):  # skipped, or tried to start a process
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
