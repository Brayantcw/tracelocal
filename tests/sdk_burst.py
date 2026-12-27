"""Measure a tight SDK burst and cold/repeated analytics reads on disposable data."""
import http.client
import json
import os
import secrets
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path

from tracelocal import Client


def measure():
    key = secrets.token_hex(24)
    reader = secrets.token_hex(24)
    os.environ["TRACELOCAL_KEY"] = key
    with tempfile.TemporaryDirectory() as tmp:
        db = Path(tmp) / "burst.sqlite"
        server = subprocess.Popen(
            ["target/release/tracelocal", "--db", str(db), "--http-port", "0", "--grpc-port", "0"],
            env={**os.environ, "TRACELOCAL_READ_KEY": reader}, stdout=subprocess.PIPE, text=True,
        )
        try:
            port = int(server.stdout.readline().split()[1].split(":")[-1])
            start = time.perf_counter()
            with Client(port=port, session_id=secrets.token_hex(16)) as client:
                for _ in range(20000):
                    with client.span("model", "LLM") as usage:
                        usage.update(input_tokens=20, output_tokens=5)
                queued = time.perf_counter()
            end = time.perf_counter()
            conn = sqlite3.connect(db)
            saved = conn.execute("SELECT count(*) FROM spans").fetchone()[0]
            conn.close()
            assert saved + client.dropped == 20000
            assert client.stats["sent"] == saved
            print(client.stats)
            print(f"saved={saved} dropped={client.dropped} produce={queued-start:.3f}s drain={end-queued:.3f}s")
            http_client = http.client.HTTPConnection("127.0.0.1", port)
            for _ in range(3):
                start = time.perf_counter()
                http_client.request("GET", "/api/v1/analytics", headers={"x-tracelocal-key": reader})
                assert json.load(http_client.getresponse())["summary"]["traces"] == saved
                print(f"analytics {(time.perf_counter()-start)*1000:.2f}ms")
            http_client.close()
        finally:
            server.terminate()
            server.wait(timeout=10)
            server.stdout.close()


if __name__ == "__main__":
    measure()
