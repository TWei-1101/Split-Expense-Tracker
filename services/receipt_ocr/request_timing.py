"""Request-local timings. Only fixed stage names and configured model IDs are logged."""
from contextlib import contextmanager
from contextvars import ContextVar
import json
from time import perf_counter

_current = ContextVar("ocr_timing", default=None)


@contextmanager
def request_timing():
    start = perf_counter()
    record = {name + "_ms": 0.0 for name in ("decode", "vision", "rapidocr", "extract", "translate")}
    record.update(extract_models=[], translate_models=[], status=500)
    token = _current.set(record)
    try:
        yield record
    finally:
        _current.reset(token)
        record["total_ms"] = round((perf_counter() - start) * 1000, 2)
        print("ocr_timing " + json.dumps(record, separators=(",", ":")), flush=True)


@contextmanager
def stage(name, model=None):
    record = _current.get()
    if record is None:
        yield
        return
    if model:
        record[name + "_models"].append(model)
    start = perf_counter()
    try:
        yield
    finally:
        key = name + "_ms"
        record[key] = round(record[key] + (perf_counter() - start) * 1000, 2)
