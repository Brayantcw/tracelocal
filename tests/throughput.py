"""Measure acknowledged HTTP throughput against a fresh, disposable SQLite DB."""
from concurrent.futures import ThreadPoolExecutor
import http.client
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import tempfile
import time

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest


def payload(batch):
    request = ExportTraceServiceRequest()
    scope = request.resource_spans.add().scope_spans.add()
    for i in range(500):
        number = batch * 500 + i
        start = 1_800_000_000_000_000_000 + number * 100000
        scope.spans.add(
            trace_id=(number // 10 + 1).to_bytes(16),
            span_id=(number + 1).to_bytes(8),
            parent_span_id=(number // 10 * 10 + 1).to_bytes(8) if number % 10 else b"",
            name="operation",
            start_time_unix_nano=start,
            end_time_unix_nano=start + 1000000,
        )
    return request.SerializeToString()


def measure():
    batches = [payload(i) for i in range(200)]
    key = secrets.token_hex(24)
    with tempfile.TemporaryDirectory() as tmp:
        db = Path(tmp) / "bench.sqlite"
        exe = Path("target/release/tracelocal").resolve()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        server = subprocess.Popen(
            [exe, "--db", db, "--http-port", str(port), "--grpc-port", "0"],
            cwd=tmp, stdout=subprocess.DEVNULL, env={**os.environ, "TRACELOCAL_KEY": key},
        )

        def send(batch):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            try:
                start = time.perf_counter()
                conn.request("POST", "/v1/traces", batch, {
                    "x-tracelocal-key": key, "Content-Type": "application/x-protobuf",
                })
                response = conn.getresponse()
                response.read()
                if response.status != 200:
                    raise RuntimeError(response.status)
                return time.perf_counter() - start
            finally:
                conn.close()

        try:
            for _ in range(100):
                try:
                    send(b"")
                    break
                except ConnectionError:
                    time.sleep(.03)
            with ThreadPoolExecutor(max_workers=4) as pool:
                start = time.perf_counter()
                timings = sorted(pool.map(send, batches))
                duration = time.perf_counter() - start
            with sqlite3.connect(db) as conn:
                count, traces = conn.execute(
                    "SELECT (SELECT count(*) FROM spans), count(*) FROM traces"
                ).fetchone()
            conn.close()
            assert (count, traces) == (100000, 10000)
            print(f"{count} spans in {duration:.3f}s: {count/duration:,.0f} spans/s; "
                  f"batch p95 {timings[189]*1000:.1f} ms")
        finally:
            server.terminate()
            server.wait()


if __name__ == "__main__":
    measure()
