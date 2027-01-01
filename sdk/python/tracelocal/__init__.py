import contextvars
import functools
import http.client
import inspect
import json
import math
import os
import queue
import re
import secrets
import threading
import time
import uuid
from contextlib import contextmanager
from collections import Counter

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.proto.trace.v1.trace_pb2 import Span

KINDS = ("AGENT", "CHAIN", "TOOL", "LLM", "RETRIEVER", "EMBEDDING")
_PRIVATE = re.compile(r"passw|secret|token|authorization|cookie|credential|api[-_ ]?key|private[-_ ]?key|access[-_ ]?key|system_prompt|reasoning|thinking", re.I)
_SECRET = re.compile(
    r"""(?:api[-_ ]?key|access[-_ ]?key|password|passwd|secret|token|authorization|cookie|private[-_ ]?key|x-tracelocal-key)["']?\s*[:=]\s*[^\r\n]+"""
    r"|bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]+|[\w.+-]{1,128}@[\w.-]{1,255}\.\w+"
    r"|\+?\d[\d .()-]{8,}\d|[a-z0-9_-]{32,}", re.I)


def _scrub(value, depth=0):
    if depth > 8:
        return "[omitted]"
    if isinstance(value, str):
        if "PRIVATE KEY-----" in value:
            return "[redacted]"
        return _SECRET.sub("[redacted]", value)
    if isinstance(value, dict):
        return {_scrub(str(k)): "[redacted]" if _PRIVATE.search(str(k)) else _scrub(v, depth + 1)
                for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_scrub(v, depth + 1) for v in value]
    if isinstance(value, (float, int)) and len(str(value)) >= 10:
        return "[redacted]"
    return value


class Client:
    def __init__(self, *, names=(), models=(), port=4318, capture="metadata", session_id=None,
                 batch_delay_ms=10, queue_wait_ms=25, retries=2,
                 project=None, environment=None, version=None):
        self._labels = {}
        if any(v is not None for v in (project, environment, version)):
            self._labels = {"tracelocal.project": project, "deployment.environment.name": environment,
                            "service.version": version}
            if not all(isinstance(v, str) and re.fullmatch(r"[a-zA-Z0-9._-]{1,48}", v)
                       for v in self._labels.values()):
                raise ValueError("Provide project, environment and version as static labels (1-48 letters, digits, dots, underscores or hyphens)")
        if not all(math.isfinite(v) and 0 <= v <= 1000 for v in (batch_delay_ms, queue_wait_ms)):
            raise ValueError("batch_delay_ms and queue_wait_ms must be between 0 and 1000")
        if not isinstance(retries, int) or not 0 <= retries <= 5:
            raise ValueError("retries must be an integer between 0 and 5")
        self._delay = batch_delay_ms / 1000
        self._wait = queue_wait_ms / 1000
        self._retries = retries
        self.session_id = uuid.UUID(str(session_id)).hex if session_id is not None else None
        if capture not in ("metadata", "redacted"):
            raise ValueError("capture must be metadata or redacted")
        self.capture = capture
        # "*" sends every name. The collector decides whether to keep it.
        self._any_name, self._any_model = names == "*", models == "*"
        self._names = frozenset(() if self._any_name else names)
        self._models = frozenset(() if self._any_model else models)
        self._port = port
        variable = "TRACELOCAL_CAPTURE_KEY" if capture == "redacted" else "TRACELOCAL_KEY"
        self._key = os.environ.get(variable, "")
        if len(self._key) < 32 or not self._key.isascii() or not self._key.isalnum():
            raise ValueError(f"Set {variable} to the key from Connect in the dashboard")
        self._current = contextvars.ContextVar("tracelocal_span", default=None)
        self._jobs = queue.Queue(maxsize=512 if capture == "redacted" else 4096)
        self._lock = threading.Lock()
        self._closed = threading.Event()
        self._unavailable = threading.Event()
        self._stats_lock = threading.Lock()
        self._drops = Counter()
        self._sent = self._retried = self._batches = 0
        self._thread = threading.Thread(target=self._send, daemon=True)
        self._thread.start()

    @property
    def dropped(self):
        with self._stats_lock:
            return self._drops.total()

    @property
    def stats(self):
        with self._stats_lock:
            return {"sent": self._sent, "batches": self._batches, "retries": self._retried,
                    "dropped": self._drops.total(), "reasons": dict(self._drops),
                    "queued": self._jobs.qsize()}

    def _start(self, name, kind, parent):
        span = Span(
            name=str(name) if name and (self._any_name or name in self._names) else "operation",
            trace_id=parent.trace_id if parent else secrets.token_bytes(16),
            parent_span_id=parent.span_id if parent else b"",
            span_id=secrets.token_bytes(8),
            start_time_unix_nano=time.time_ns(),
        )
        if kind in KINDS:
            span.attributes.add(key="openinference.span.kind").value.string_value = kind
        return span

    def _content(self, span, role, value):
        if self.capture != "redacted" or value is None:
            return
        try:
            if isinstance(value, str) and value.lstrip().startswith(("{", "[")):
                if len(value) > 16384:
                    return
                try:
                    value = json.loads(value)
                except json.JSONDecodeError:
                    pass
            value = _scrub(value)
            if not isinstance(value, str):
                value = json.dumps(value, ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError, RecursionError):
            return
        if value and len(value.encode("utf-8", errors="replace")) <= 16384 and span.ByteSize() < 16384:
            span.attributes.add(key="tracelocal." + role).value.string_value = value.encode("utf-8", "replace").decode()

    def _finish(self, span, failed=False, usage=None, error=None):
        span.end_time_unix_nano = max(time.time_ns(), span.start_time_unix_nano)
        span.status.code = 2 if failed else 1
        if failed and error is not None:
            # The message can quote user data, so it needs redacted capture. The type does not.
            reason = type(error).__name__
            span.attributes.add(key="error.type").value.string_value = reason
            if self.capture == "redacted" and str(error):
                reason = f"{reason}: {_scrub(str(error))}"
            span.status.message = reason[:300]
        model = (usage or {}).get("model")
        if isinstance(model, str) and (self._any_model or model in self._models):
            span.attributes.add(key="gen_ai.request.model").value.string_value = model
        if self.capture == "redacted":
            for role in ("user", "assistant", "arguments", "result"):
                self._content(span, role, (usage or {}).get(role))
        for key in ("input_tokens", "output_tokens"):
            n = (usage or {}).get(key)
            if type(n) is int and 0 <= n <= 2147483647:
                span.attributes.add(key="gen_ai.usage." + key).value.int_value = n
        with self._lock:
            if self._closed.is_set():
                with self._stats_lock:
                    self._drops["closed"] += 1
                return
            try:
                self._jobs.put(span, timeout=0 if self._unavailable.is_set() else self._wait)
            except queue.Full:
                self._unavailable.set()
                with self._stats_lock:
                    self._drops["queue_full"] += 1

    @contextmanager
    def span(self, name, kind="CHAIN"):
        span = self._start(name, kind, self._current.get())
        token = self._current.set(span)
        usage = {}
        error = None
        failed = True
        try:
            yield usage
            failed = False
        except BaseException as e:
            error = e
            raise
        finally:
            self._current.reset(token)
            self._finish(span, failed, usage, error)

    def trace(self, name, kind="CHAIN"):
        def decorate(fn):
            @functools.wraps(fn)
            async def asynchronous(*args, **kwargs):
                with self.span(name, kind):
                    return await fn(*args, **kwargs)

            @functools.wraps(fn)
            def synchronous(*args, **kwargs):
                with self.span(name, kind):
                    return fn(*args, **kwargs)

            return asynchronous if inspect.iscoroutinefunction(fn) else synchronous
        return decorate

    def _export(self, conn, payload, headers):
        for attempt in range(self._retries + 1):
            if attempt:
                time.sleep(0.05 * 2 ** (attempt - 1))
                with self._stats_lock:
                    self._retried += 1
            try:
                conn.request("POST", "/v1/traces", payload, headers)
                response = conn.getresponse()
                response.read()
                if response.status == 200:
                    self._unavailable.clear()
                    return None
                self._unavailable.set()
                reason = f"http_{response.status}"
                if response.status not in (408, 429, 500, 502, 503, 504):
                    return reason
            except (OSError, http.client.HTTPException):
                self._unavailable.set()
                conn.close()
                reason = "transport"
        return reason

    def _send(self):
        headers = {"Content-Type": "application/x-protobuf", "x-tracelocal-key": self._key}
        if self.capture == "redacted":
            headers["x-tracelocal-capture"] = "redacted"
        conn = http.client.HTTPConnection("127.0.0.1", self._port, timeout=2)
        try:
            while (first := self._jobs.get()) is not None:
                request = ExportTraceServiceRequest()
                resource = request.resource_spans.add()
                for field, value in self._labels.items():
                    resource.resource.attributes.add(key=field).value.string_value = value
                if self.session_id:
                    resource.resource.attributes.add(key="tracelocal.session").value.string_value = self.session_id
                spans = resource.scope_spans.add().spans
                spans.append(first)
                deadline = time.monotonic() + self._delay
                stopping = False
                while len(spans) < (96 if self.capture == "redacted" else 512):
                    try:
                        item = self._jobs.get(timeout=max(0, deadline - time.monotonic()))
                    except queue.Empty:
                        break
                    if item is None:
                        stopping = True
                        break
                    spans.append(item)
                reason = self._export(conn, request.SerializeToString(), headers)
                with self._stats_lock:
                    self._batches += 1
                    if reason:
                        self._drops[reason] += len(spans)
                    else:
                        self._sent += len(spans)
                if stopping:
                    break
        finally:
            conn.close()

    def close(self):
        with self._lock:
            if not self._closed.is_set():
                self._closed.set()
                self._jobs.put(None)
        self._thread.join()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()
