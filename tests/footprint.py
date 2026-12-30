"""Measure startup, memory, disk use and read latency at 100,000 and 1,000,000 spans.

Uses the release executable, a temporary database and free ports. It never
touches a running TraceLocal or its traces. Takes about a minute.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import http.client
import os
from pathlib import Path
import random
import secrets
import statistics
import subprocess
import tempfile
import threading
import time

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

EXE = Path("target/release/tracelocal").resolve()
SPANS = 10  # per trace: one agent, three tools, six model calls
KEYS = {"TRACELOCAL_KEY": secrets.token_hex(24), "TRACELOCAL_READ_KEY": secrets.token_hex(24)}


@contextmanager
def server(db):
    start = time.perf_counter()
    process = subprocess.Popen([EXE, "--db", db, "--http-port", "0", "--grpc-port", "0"],
                               env={**os.environ, **KEYS}, stdout=subprocess.PIPE, text=True)
    try:
        # The address is printed once every listener is bound and the database is open.
        port = int(process.stdout.readline().split()[1].split(":")[-1])
        yield process.pid, port, (time.perf_counter() - start) * 1000
    finally:
        process.terminate()
        process.wait(timeout=20)
        process.stdout.close()


def usage(pid):
    rss, cpu = subprocess.check_output(["ps", "-o", "rss=,time=", "-p", str(pid)], text=True).split()
    seconds = sum(float(p) * 60**i for i, p in enumerate(reversed(cpu.split(":"))))
    return int(rss) / 1024, seconds


def payload(first, traces, now):
    request = ExportTraceServiceRequest()
    spans = request.resource_spans.add().scope_spans.add().spans
    chance = random.Random(first)
    for number in range(first, first + traces):
        start = now - chance.randrange(60, 23 * 3600) * 10**9
        length = int(chance.lognormvariate(7, .6) * 10**6)
        for i in range(SPANS):
            begin = start + (length * (i - 1) // SPANS if i else 0)
            span = spans.add(trace_id=(number + 1).to_bytes(16), span_id=(i + 1).to_bytes(8),
                             parent_span_id=(1).to_bytes(8) if i else b"", name="operation",
                             start_time_unix_nano=begin,
                             end_time_unix_nano=start + length if not i else begin + length // SPANS)
            kind = "AGENT" if not i else "TOOL" if i < 4 else "LLM"
            span.attributes.add(key="openinference.span.kind").value.string_value = kind
            if kind == "LLM":
                span.attributes.add(key="gen_ai.usage.input_tokens").value.int_value = 400
                span.attributes.add(key="gen_ai.usage.output_tokens").value.int_value = 60
    return request.SerializeToString()


def call(conn, method, path, body=None):
    key = KEYS["TRACELOCAL_KEY" if method == "POST" else "TRACELOCAL_READ_KEY"]
    start = time.perf_counter()
    conn.request(method, path, body, {"x-tracelocal-key": key, "content-type": "application/x-protobuf"})
    response = conn.getresponse()
    data = response.read()
    if response.status != 200:
        raise RuntimeError(f"{method} {path}: HTTP {response.status}")
    return data, (time.perf_counter() - start) * 1000


def report(name, samples):
    samples = sorted(samples)
    print(f"  {name:<34} median {statistics.median(samples):7.1f} ms   worst {samples[-1]:7.1f} ms   n={len(samples)}")


def reads(port, now, serial):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    trace = (1).to_bytes(16).hex()
    report("latest 100 traces", [call(conn, "GET", "/api/v1/traces")[1] for _ in range(20)])
    report("one trace", [call(conn, "GET", "/api/v1/traces/" + trace)[1] for _ in range(20)])
    cold, cached = [], []
    for i in range(8):
        # A write invalidates the report cache, so the next read computes everything.
        call(conn, "POST", "/v1/traces", payload(serial + i, 1, now))
        cold.append(call(conn, "GET", "/api/v1/analytics?hours=24")[1])
        cached.append(call(conn, "GET", "/api/v1/analytics?hours=24")[1])
    report("24-hour analytics, recomputed", cold)
    report("24-hour analytics, cached", cached)
    conn.close()


def measure():
    with tempfile.TemporaryDirectory() as tmp:
        starts = []
        for i in range(10):
            with server(f"{tmp}/start-{i}.sqlite") as (_, _, elapsed):
                starts.append(elapsed)
        print(f"executable {EXE.stat().st_size / 1e6:.1f} MB")
        report("start, new database", starts)

        db = Path(tmp) / "footprint.sqlite"
        with server(db) as (pid, port, _):
            _, before = usage(pid)
            time.sleep(10)
            rss, after = usage(pid)
            print(f"  idle: {rss:.0f} MB, {(after - before) * 10:.1f}% of one core over 10 s")
            now = time.time_ns()
            peak, done = [0.0], threading.Event()

            def watch():
                while not done.wait(.1):
                    peak[0] = max(peak[0], usage(pid)[0])

            def send(batch):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=60)
                call(conn, "POST", "/v1/traces", batch)
                conn.close()

            watcher = threading.Thread(target=watch)
            watcher.start()
            try:
                stored = 0
                for total in (10_000, 100_000):
                    batches = [payload(n, 50, now) for n in range(stored, total, 50)]
                    start = time.perf_counter()
                    with ThreadPoolExecutor(4) as pool:
                        list(pool.map(send, batches))
                    elapsed = time.perf_counter() - start
                    added, stored = (total - stored) * SPANS, total
                    size = sum(p.stat().st_size for p in Path(tmp).glob("footprint.sqlite*") if p.suffix != ".sqlite-shm")
                    print(f"{total * SPANS:,} spans in {total:,} traces")
                    print(f"  wrote {added:,} in {elapsed:.2f}s ({added / elapsed:,.0f} spans/s)   disk {size / 1e6:.0f} MB")
                    reads(port, now, 10**9 + total)
                    print(f"  memory {usage(pid)[0]:.0f} MB now, {peak[0]:.0f} MB peak so far")
            finally:
                done.set()
                watcher.join()


if __name__ == "__main__":
    measure()
