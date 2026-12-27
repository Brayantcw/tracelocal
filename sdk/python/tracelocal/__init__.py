import contextvars
import functools
import http.client
import inspect
import json
import os
import queue
import re
import secrets
import threading
import time
import uuid
from contextlib import contextmanager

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
    def __init__(self, *, names=(), models=(), port=4318, capture="metadata", session_id=None):
        self.session_id = uuid.UUID(str(session_id)).hex if session_id is not None else None
        if capture not in ("metadata", "redacted"):
            raise ValueError("capture must be metadata or redacted")
        self.capture = capture
        self._names = frozenset(names)
        self._models = frozenset(models)
        self._port = port
        variable = "TRACELOCAL_CAPTURE_KEY" if capture == "redacted" else "TRACELOCAL_KEY"
        self._key = os.environ.get(variable, "")
        if len(self._key) < 32 or not self._key.isascii() or not self._key.isalnum():
            raise ValueError(f"Set {variable} to the scoped key from Integrations")
        self._current = contextvars.ContextVar("tracelocal_span", default=None)
        self._jobs = queue.Queue(maxsize=512 if capture == "redacted" else 4096)
        self._lock = threading.Lock()
        self._closed = False
        self.dropped = 0
        self._thread = threading.Thread(target=self._send, daemon=True)
        self._thread.start()

    def _start(self, name, kind, parent):
        span = Span(
            name=name if name in self._names else "operation",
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

    def _finish(self, span, failed=False, usage=None):
        span.end_time_unix_nano = max(time.time_ns(), span.start_time_unix_nano)
        span.status.code = 2 if failed else 1
        model = (usage or {}).get("model")
        if isinstance(model, str) and model in self._models:
            span.attributes.add(key="gen_ai.request.model").value.string_value = model
        if self.capture == "redacted":
            for role in ("user", "assistant", "arguments", "result"):
                self._content(span, role, (usage or {}).get(role))
        for key in ("input_tokens", "output_tokens"):
            n = (usage or {}).get(key)
            if type(n) is int and 0 <= n <= 2147483647:
                span.attributes.add(key="gen_ai.usage." + key).value.int_value = n
        with self._lock:
            if self._closed or self._jobs.full():
                self.dropped += 1
            else:
                self._jobs.put_nowait(span)

    @contextmanager
    def span(self, name, kind="CHAIN"):
        span = self._start(name, kind, self._current.get())
        token = self._current.set(span)
        usage = {}
        failed = True
        try:
            yield usage
            failed = False
        finally:
            self._current.reset(token)
            self._finish(span, failed, usage)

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

    def _send(self):
        while (first := self._jobs.get()) is not None:
            request = ExportTraceServiceRequest()
            resource = request.resource_spans.add()
            if self.session_id:
                resource.resource.attributes.add(key="tracelocal.session").value.string_value = self.session_id
            spans = resource.scope_spans.add().spans
            spans.append(first)
            while len(spans) < (96 if self.capture == "redacted" else 512):
                try:
                    spans.append(self._jobs.get_nowait())
                except queue.Empty:
                    break
            conn = http.client.HTTPConnection("127.0.0.1", self._port, timeout=2)
            try:
                headers = {
                    "Content-Type": "application/x-protobuf",
                    "x-tracelocal-key": self._key,
                }
                if self.capture == "redacted":
                    headers["x-tracelocal-capture"] = "redacted"
                conn.request("POST", "/v1/traces", request.SerializeToString(), headers)
                response = conn.getresponse()
                if response.status != 200:
                    raise OSError
                response.read()
            except (OSError, http.client.HTTPException):
                with self._lock:
                    self.dropped += len(spans)
            finally:
                conn.close()
                for _ in spans:
                    self._jobs.task_done()

    def close(self):
        with self._lock:
            if self._closed:
                return
            self._closed = True
        self._jobs.join()
        self._jobs.put(None)
        self._thread.join()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()
