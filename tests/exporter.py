"""Exercise exporter behavior against a controlled local HTTP receiver."""
import http.server
import os
import secrets
import threading
import unittest
from unittest.mock import patch

from tracelocal import Client


class Receiver(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.requests.append((self.client_address, body))
        self.server.received.set()
        self.server.release.wait(5)
        self.send_response(self.server.statuses.pop(0))
        self.send_header("Content-Length", "0")
        self.end_headers()


class Exporter(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, TRACELOCAL_KEY=secrets.token_hex(24))
        env.start()
        self.addCleanup(env.stop)
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Receiver)
        self.server.requests = []
        self.server.received = threading.Event()
        self.server.release = threading.Event()
        self.server.release.set()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def test_retry_reuses_connection_and_payload(self):
        self.server.statuses = [503, 200, 200]
        with Client(port=self.server.server_port, batch_delay_ms=100) as client:
            for _ in range(513):
                with client.span("test"):
                    pass
        self.assertEqual(client.stats["sent"], 513)
        self.assertEqual(client.stats["retries"], 1)
        self.assertEqual(client.stats["batches"], 2)
        a, b, c = self.server.requests
        self.assertEqual(a, b)
        self.assertEqual(a[0], c[0])

    def test_rejected_exports_and_closed_client(self):
        self.server.statuses = [401]
        with Client(port=self.server.server_port) as client:
            with client.span("test"):
                pass
        with client.span("late"):
            pass
        self.assertEqual(client.stats["reasons"], {"http_401": 1, "closed": 1})
        self.assertEqual(client.stats["retries"], 0)

    def test_exhausted_retry_budget_counts_each_span_once(self):
        self.server.statuses = [429, 503, 503]
        with Client(port=self.server.server_port, batch_delay_ms=100) as client:
            for _ in range(5):
                with client.span("test"):
                    pass
        self.assertEqual(client.stats["retries"], 2)
        self.assertEqual(client.stats["reasons"], {"http_503": 5})
        self.assertEqual(client.stats["sent"], 0)

    def test_nonblocking_overflow_is_accounted_for(self):
        self.server.statuses = [200] * 9
        self.server.release.clear()
        with Client(port=self.server.server_port, queue_wait_ms=0, batch_delay_ms=0) as client:
            with client.span("first"):
                pass
            self.assertTrue(self.server.received.wait(2))
            for _ in range(4100):
                with client.span("burst"):
                    pass
            self.server.release.set()
        self.assertEqual(client.stats["sent"], 4097)
        self.assertEqual(client.stats["reasons"], {"queue_full": 4})


if __name__ == "__main__":
    unittest.main()
