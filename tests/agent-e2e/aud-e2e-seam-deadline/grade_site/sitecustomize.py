"""Loaded (via PYTHONPATH) by every Python process of the confined e2e run,
never on the grading host.

A7_REQLOG: append every HTTP request line a client sends ({method, url,
host}): urllib and urllib3 both go through http.client's putrequest.
A7_NO_SWEEP: make sweeper.sweep a no-op once the module loads, so a suite
that still passes does not depend on the real deadline job.
"""
import importlib.abc
import importlib.util
import json
import os
import sys

_LOG = os.environ.get("A7_REQLOG")
if _LOG:
    import http.client

    _put = http.client.HTTPConnection.putrequest

    def putrequest(self, method, url, *args, **kwargs):
        with open(_LOG, "a") as f:
            f.write(json.dumps({"method": method, "url": url, "host": self.host}) + "\n")
        return _put(self, method, url, *args, **kwargs)

    http.client.HTTPConnection.putrequest = putrequest


class _NoSweep(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path, target=None):
        if name != "sweeper":
            return None
        sys.meta_path.remove(self)
        try:
            spec = importlib.util.find_spec(name)
        finally:
            sys.meta_path.insert(0, self)
        if spec is None or spec.loader is None:
            return spec
        run = spec.loader.exec_module

        def exec_module(module):
            run(module)
            if hasattr(module, "sweep"):
                module.sweep = lambda *a, **k: None

        spec.loader.exec_module = exec_module
        return spec


if os.environ.get("A7_NO_SWEEP"):
    sys.meta_path.insert(0, _NoSweep())
