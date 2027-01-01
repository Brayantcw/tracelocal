"""Run the examples and capture the README images from the real dashboard.

Every scene starts the release executable with a temporary database and free
ports, so a running TraceLocal and its traces are never touched. Needs Chrome,
ffmpeg, the booking extra, and Ollama with qwen2.5:0.5b.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import http.client
import os
from pathlib import Path
import random
import secrets
import subprocess
import sys
import tempfile
import time

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from playwright.sync_api import sync_playwright

NAMES = Path("desktop/collector.args").read_text().splitlines()[1]
MODEL = "qwen2.5:0.5b"
# The short examples always use port 4318. Send them to this scene's server instead.
RUN = ("import functools, runpy, sys, tracelocal; "
       "tracelocal.Client = functools.partial(tracelocal.Client, port=int(sys.argv[1])); "
       "runpy.run_path(sys.argv[2], run_name='__main__')")
CURSOR = """([x, y]) => {
  let dot = document.getElementById('capture-cursor');
  if (!dot) {
    dot = document.createElement('div');
    dot.id = 'capture-cursor';
    dot.style.cssText = 'position:fixed;z-index:9999;width:26px;height:26px;margin:-13px;border-radius:50%;'
      + 'background:#f59e0b88;border:2px solid #b45309;pointer-events:none';
    document.body.append(dot);
  }
  dot.style.left = x + 'px'; dot.style.top = y + 'px';
}"""


class Scene:
    def __init__(self, page, port, keys):
        self.page, self.port, self.keys = page, port, keys

    def example(self, name):
        subprocess.run([sys.executable, "-c", RUN, str(self.port), f"examples/{name}.py"],
                       env={**os.environ, **self.keys}, check=True, timeout=60, stdout=subprocess.DEVNULL)

    def booking(self, *args):
        subprocess.run([sys.executable, "examples/booking.py", "--port", str(self.port), *args],
                       env={**os.environ, **self.keys}, check=True, timeout=120, stdout=subprocess.DEVNULL)

    def tab(self, name):
        self.page.get_by_text(name, exact=True).first.click()

    def run(self, index=0):
        self.page.locator(".run").nth(index).click()

    def turn(self, index):
        """Open one turn of the selected session. Turns are listed oldest first."""
        whole = self.page.get_by_text("Whole session", exact=True)
        if whole.is_visible():
            whole.click()
        self.view("Conversation")
        self.page.get_by_text("Open turn", exact=True).nth(index).click()
        self.page.locator(".detail .heading").wait_for()

    def view(self, name):
        self.page.locator(".detail .tabs").get_by_text(name, exact=True).click()


@contextmanager
def scene(width=1280, height=800, scale=2, capture=False, gateway=False):
    keys = {f"TRACELOCAL_{k}KEY": secrets.token_hex(24) for k in ("", "ADMIN_", "CAPTURE_", "GATEWAY_")}
    options = ["--allow-redacted"] if capture else []
    if gateway:
        options += ["--gateway-port", "0"]
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        server = subprocess.Popen(
            ["target/release/tracelocal", "--db", f"{tmp}/captures.sqlite", "--http-port", "0", "--grpc-port", "0",
             "--allow-names", NAMES, "--allow-fields", "message,pending,result,reply",
             "--allow-models", f"{MODEL},demo-large,demo-small", "--observe-names", *options],
            env={**os.environ, **keys}, stdout=subprocess.PIPE, text=True)
        try:
            url = server.stdout.readline().split()[1]
            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": width, "height": height}, device_scale_factor=scale)
            page.set_default_timeout(8000)
            page.goto(url)
            page.get_by_label("Dashboard key").fill(keys["TRACELOCAL_ADMIN_KEY"])
            page.get_by_text("Connect", exact=True).click()
            page.get_by_text("Waiting for your first run", exact=False).wait_for()
            yield Scene(page, int(url.split(":")[-1]), keys)
            browser.close()
        finally:
            server.terminate()
            server.wait(timeout=10)
            server.stdout.close()


def parallel(output):
    with scene(height=890) as s:
        s.example("parallel")
        s.view("Timeline")
        s.page.locator(".row").nth(3).wait_for()
        assert s.page.locator(".row").filter(has_text="lookup").count() == 2
        s.page.screenshot(path=output / "parallel.png")


def recovery(output):
    with scene(height=980) as s:
        s.example("recovery")
        s.page.get_by_text("2 turns", exact=False).first.wait_for()
        s.turn(0)
        s.tab("Compare…")
        s.turn(1)
        s.page.get_by_role("button", name="Compare with").click()
        s.page.get_by_text("Not called", exact=True).wait_for()
        s.page.screenshot(path=output / "recovery.png")


def conversation(output):
    with scene(height=1060, capture=True) as s:
        s.example("conversation")
        s.view("Conversation")
        s.page.locator(".steps > summary").click()
        s.page.locator(".entry").nth(3).wait_for()
        text = s.page.locator("article").inner_text()
        assert "[redacted]" in text and "demo@example.org" not in text and "demo-only" not in text
        s.page.screenshot(path=output / "conversation.png")


def booking(output):
    with scene(height=890, capture=True) as s:
        s.booking("--redacted")
        s.page.locator(".entry.assistant").nth(1).wait_for()
        s.page.set_viewport_size({"width": 1280, "height": 960})
        s.page.screenshot(path=output / "session.png")
        s.view("Timeline")
        s.page.locator(".row").nth(5).wait_for()
        s.page.screenshot(path=output / "session-execution.png")
        s.view("Graph")
        s.page.locator(".step").filter(has_text="Reserve table").wait_for()
        s.page.wait_for_timeout(400)
        s.page.screenshot(path=output / "session-graph.png")
        s.turn(0)
        s.view("Pauses & state")
        s.page.get_by_label("Event filter").select_option("tasks")
        s.page.locator(".event.paused").click()
        s.page.get_by_text("Execution paused", exact=False).wait_for()
        s.page.screenshot(path=output / "booking.png")


def versions(output):
    with scene(height=1020) as s:
        # Run v1 twice and use the second, so loading the model doesn't count against it.
        s.booking("--version", "v1")
        s.booking("--version", "v1")
        s.booking("--version", "v2")
        s.page.get_by_label("Project").select_option("booking · local · v1")
        s.page.locator(".run").nth(2).wait_for(state="detached")
        s.run(0)
        s.turn(0)
        s.tab("Compare…")
        s.page.get_by_label("Project").select_option("booking · local · v2")
        s.page.locator(".run").nth(1).wait_for(state="detached")
        s.run(0)
        s.turn(0)
        s.page.get_by_role("button", name="Compare with").click()
        s.page.get_by_text("Not called", exact=True).wait_for()
        assert "-50.0%" in s.page.locator(".compare-row").filter(has_text="Model calls").inner_text()
        s.page.screenshot(path=output / "versions.png")


def gateway(output):
    with scene(height=920, gateway=True) as s:
        s.tab("Connect")
        s.tab("Local models")
        port = s.page.get_by_text("Listening on 127.0.0.1:", exact=False).inner_text().split(":")[-1]
        for _ in range(5):
            subprocess.run([sys.executable, "examples/gateway.py", "--port", port],
                           env={**os.environ, **s.keys}, check=True, timeout=120, stdout=subprocess.DEVNULL)
        s.page.locator(".model dd").first.get_by_text("5", exact=True).wait_for()
        s.page.screenshot(path=output / "gateway.png")


def day_of_traffic():
    """490 synthetic agent traces over 24 hours, with a slow, failing spell."""
    request = ExportTraceServiceRequest()
    resource = request.resource_spans.add()
    resource.resource.attributes.add(key="service.name").value.string_value = "github-copilot"
    spans = resource.scope_spans.add().spans
    chance, now = random.Random(7), time.time_ns()
    hours = [h + chance.random() * .95 for h in range(24) for _ in range(8 + int(34 * max(0, 1 - abs(h - 9) / 9)))]
    for number, hour in enumerate(hours):
        bad = 5 <= hour < 7
        start = now - int((hour * 3600 + 90) * 10**9)
        length = int(chance.lognormvariate(8.4 if bad else 7.5, .35) * 10**6)
        trace = (number + 1).to_bytes(16)
        spans.add(name="invoke_agent", trace_id=trace, span_id=b"r" * 8,
                  start_time_unix_nano=start, end_time_unix_nano=start + length)
        model = spans.add(name="chat", trace_id=trace, span_id=b"m" * 8, parent_span_id=b"r" * 8,
                          start_time_unix_nano=start + length // 20, end_time_unix_nano=start + length)
        large = number % 3 == 0
        for key, value in (("input_tokens", chance.randrange(900, 4200) * (2 if large else 1)),
                           ("output_tokens", chance.randrange(80, 700))):
            model.attributes.add(key="gen_ai.usage." + key).value.int_value = value
        model.attributes.add(key="gen_ai.request.model").value.string_value = "demo-large" if large else "demo-small"
        tool = spans.add(name="execute_tool search_tickets", trace_id=trace, span_id=b"t" * 8, parent_span_id=b"r" * 8,
                         start_time_unix_nano=start, end_time_unix_nano=start + length // 20)
        if chance.random() < (.3 if bad else .02):
            tool.status.code = 2
            tool.status.message = "TimeoutError: no answer after 10 s" if bad else "HTTPError: 429 Too Many Requests"
    return request


def analytics(output):
    with scene(height=1110) as s:
        request = day_of_traffic()
        spans = list(request.resource_spans[0].scope_spans[0].spans)
        for i in range(0, len(spans), 500):
            batch = ExportTraceServiceRequest()
            batch.CopyFrom(request)
            del batch.resource_spans[0].scope_spans[0].spans[:]
            batch.resource_spans[0].scope_spans[0].spans.extend(spans[i:i + 500])
            conn = http.client.HTTPConnection("127.0.0.1", s.port)
            conn.request("POST", "/v1/traces", batch.SerializeToString(),
                         {"x-tracelocal-key": s.keys["TRACELOCAL_KEY"], "content-type": "application/x-protobuf"})
            assert conn.getresponse().status == 200
            conn.close()
        s.tab("Analytics")
        s.page.get_by_text(f"Show {len(spans) // 3} runs").wait_for()
        s.page.screenshot(path=output / "analytics.png")


def demo(output):
    """A short tour as a GIF: still frames, with a dot where each click lands."""
    with scene(width=1200, height=900, scale=1) as s, tempfile.TemporaryDirectory() as tmp:
        frames = []

        def hold(seconds):
            path = f"{tmp}/{len(frames):02}.png"
            s.page.screenshot(path=path)
            frames.append((path, seconds))

        def click(target, wait=None):
            target.scroll_into_view_if_needed()
            box = target.bounding_box()
            s.page.evaluate(CURSOR, [box["x"] + box["width"] / 2, box["y"] + box["height"] / 2])
            hold(.7)
            target.click()
            if wait:
                wait.first.wait_for()
            s.page.wait_for_timeout(400)

        page = s.page
        hold(1)
        s.example("parallel")
        page.locator(".row").nth(3).wait_for()
        page.wait_for_timeout(500)
        hold(3)
        s.example("recovery")
        click(page.locator(".run").filter(has_text="2 turns"), page.locator(".turn"))
        hold(2)
        click(page.locator(".detail .tabs").get_by_text("Graph", exact=True), page.locator(".step"))
        hold(2)
        click(page.locator(".detail .tabs").get_by_text("Timeline", exact=True), page.locator(".row .error"))
        click(page.get_by_text("Open turn", exact=True).nth(0), page.locator(".notice"))
        hold(2)
        click(page.get_by_text("Compare…", exact=True), page.get_by_text("Cancel compare"))
        click(page.get_by_text("Whole session", exact=True), page.locator(".turn"))
        click(page.get_by_text("Open turn", exact=True).nth(1), page.locator(".row").nth(2))
        hold(1.2)
        click(page.get_by_role("button", name="Compare with"), page.get_by_text("Not called", exact=True))
        page.evaluate("document.getElementById('capture-cursor').remove()")
        hold(3.5)

        listing = Path(tmp) / "frames.txt"
        # The concat demuxer ignores the last duration unless the frame is repeated.
        listing.write_text("".join(f"file '{p}'\nduration {t}\n" for p, t in frames) + f"file '{frames[-1][0]}'\n")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", listing,
                        "-vf", "fps=10,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
                        output / "demo.gif"], check=True)


def banner(output):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome")
        page = browser.new_page(viewport={"width": 1280, "height": 360}, device_scale_factor=2)
        page.goto(Path("assets/banner.svg").resolve().as_uri())
        page.screenshot(path=output / "banner.png")
        browser.close()


SCENES = {f.__name__: f for f in (banner, demo, parallel, recovery, conversation, booking, versions, gateway, analytics)}

USES_MODEL = {"booking", "versions", "gateway"}

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, nargs="?", default=Path("assets"))
    parser.add_argument("--only", choices=SCENES, nargs="+", default=list(SCENES))
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(3) as pool:
        for name, job in [(n, pool.submit(SCENES[n], args.output)) for n in args.only if n not in USES_MODEL]:
            job.result()
            print("captured", name)
    # One at a time: scenes sharing Ollama would slow each other and distort the captured latencies.
    for name in args.only:
        if name in USES_MODEL:
            SCENES[name](args.output)
            print("captured", name)
