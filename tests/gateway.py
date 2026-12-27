"""Loopback gateway integration tests. No model runtime or external requests."""
import http.client
import http.server
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import threading
import time
import unittest

MARKER = "private-sample-must-not-persist"


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        self.server.seen.append((self.path, self.headers, self.rfile.read(int(self.headers["Content-Length"]))))
        if self.path == "/v1/embeddings":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"usage":{"prompt_tokens":9},"data":[{"embedding":[0.123456789]}]}')
        elif self.path == "/v1/chat/completions":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n')
            self.wfile.flush()
            self.server.release.wait(5)
            for chunk in [b'data: {"choices":[{"delta":{"content":"', MARKER.encode(), b'"}}]}\r\n\r\n',
                          b'data: {"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\ndata: [DONE]\n\n']:
                self.wfile.write(chunk)
                self.wfile.flush()
        else:
            self.send_response(400)
            self.end_headers()
            self.wfile.write(MARKER.encode())


class GatewayTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.provider = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        self.provider.seen = []
        self.provider.release = threading.Event()
        self.addCleanup(self.provider.server_close)
        self.addCleanup(self.provider.shutdown)
        self.addCleanup(self.provider.release.set)
        threading.Thread(target=self.provider.serve_forever, daemon=True).start()
        port = str(self.provider.server_port)
        self.key = secrets.token_hex(24)
        self.reader = secrets.token_hex(24)
        server = subprocess.Popen([
            "target/debug/tracelocal", "--db", str(self.directory / "test.sqlite"),
            "--http-port", "0", "--grpc-port", "0", "--gateway-port", "0",
            "--ollama-port", port, "--lmstudio-port", port, "--allow-models", "demo",
        ], stdout=subprocess.PIPE, text=True, env={**os.environ, "TRACELOCAL_GATEWAY_KEY": self.key,
            "TRACELOCAL_READ_KEY": self.reader, "TRACELOCAL_ADMIN_KEY":secrets.token_hex(24)})
        self.addCleanup(server.stdout.close)
        self.addCleanup(server.wait, 5)
        self.addCleanup(server.terminate)
        self.host = server.stdout.readline().split()[1].split("//")[1]
        self.gateway = self.read("gateway")["port"]

    def read(self, path):
        conn = http.client.HTTPConnection(self.host, timeout=4)
        try:
            conn.request("GET", "/api/v1/" + path, headers={"x-tracelocal-key": self.reader})
            return json.load(conn.getresponse())
        finally:
            conn.close()

    def post(self, path, model="demo", authorized=True):
        conn = http.client.HTTPConnection("127.0.0.1", self.gateway, timeout=3)
        self.addCleanup(conn.close)
        headers = {"x-tracelocal-capture": "redacted"}
        if authorized:
            headers["Authorization"] = f"Bearer {self.key}"
        conn.request("POST", path, json.dumps({"model": model, "input": MARKER}), headers)
        return conn.getresponse()

    def test_separate_gateway_models(self):
        for model in ("demo", MARKER):
            self.post("/ollama/v1/embeddings", model).read()
        for _ in range(60):
            models = self.read("gateway")["models"]
            if len(models) == 2:
                break
            time.sleep(.03)
        self.assertEqual({m["model"]: m["requests"] for m in models}, {"demo": 1, "Unlisted model": 1})

    def test_live_forwarding_and_storage(self):
        self.assertEqual(self.post("/ollama/v1/completions", authorized=False).status, 401)
        self.assertEqual(self.post("/unknown/v1/completions").status, 404)
        self.assertFalse(self.provider.seen)
        stream = self.post("/ollama/v1/chat/completions")
        self.assertIn(b"assistant", stream.readline())
        self.assertFalse(self.provider.release.is_set())
        self.provider.release.set()
        self.assertIn(MARKER.encode(), stream.read())
        self.assertEqual(json.load(self.post("/lmstudio/v1/embeddings", MARKER))["usage"]["prompt_tokens"], 9)
        error = self.post("/ollama/v1/completions")
        self.assertEqual(error.status, 400)
        self.assertEqual(error.read(), MARKER.encode())
        for _, headers, body in self.provider.seen:
            self.assertNotIn("Authorization", headers)
            self.assertNotIn("x-tracelocal-capture", headers)
            self.assertEqual(json.loads(body)["input"], MARKER)
        for _ in range(60):
            traces = self.read("traces")
            if len(traces) == 3:
                break
            time.sleep(.03)
        self.assertEqual(len(traces), 3)
        stats = {m["source"]: m for m in self.read("gateway")["models"]}
        self.assertEqual(stats["lmstudio"]["model"], "Unlisted model")
        self.assertEqual(stats["lmstudio"]["input"], 9)
        self.assertEqual(stats["ollama"]["failures"], 1)
        self.assertEqual(stats["ollama"]["output"], 3)
        self.assertIsNotNone(stats["ollama"]["first_ms"])
        for trace in traces:
            span, = self.read("traces/" + trace["trace_id"])
            self.assertNotIn("content", span)
            self.assertIn("gateway", span)
        for path in self.directory.iterdir():
            blob = path.read_bytes()
            for forbidden in (MARKER.encode(), self.key.encode(), b"0.123456789"):
                self.assertNotIn(forbidden, blob)


if __name__ == "__main__":
    unittest.main()
