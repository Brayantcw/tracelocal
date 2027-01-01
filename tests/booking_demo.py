"""Local Ollama smoke test; requires the booking extra and Chrome."""
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

from playwright.sync_api import sync_playwright


def run():
    output = Path("target/screenshots/booking")
    output.mkdir(parents=True, exist_ok=True)
    key = secrets.token_hex(24)
    env = {**os.environ, "TRACELOCAL_ADMIN_KEY": key, "TRACELOCAL_READ_KEY":secrets.token_hex(24),
           "TRACELOCAL_KEY":secrets.token_hex(24),
           "TRACELOCAL_CAPTURE_KEY":secrets.token_hex(24)}
    names = Path("desktop/collector.args").read_text().splitlines()[1]
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        server = subprocess.Popen([
            "target/release/tracelocal", "--db", f"{tmp}/demo.sqlite", "--http-port", "0",
            "--grpc-port", "0", "--allow-names", names, "--allow-fields", "message,pending,result,reply",
            "--allow-models", "qwen2.5:0.5b", "--allow-redacted",
        ], env=env, stdout=subprocess.PIPE, text=True)
        try:
            url = server.stdout.readline().split()[1]
            port = url.split(":")[-1]
            subprocess.run([sys.executable, "examples/booking.py", "--port", port, "--redacted"],
                           env={**os.environ, "TRACELOCAL_CAPTURE_KEY":env["TRACELOCAL_CAPTURE_KEY"]},
                           check=True, timeout=120)

            def read(path):
                conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=5)
                conn.request("GET", "/api/v1/" + path, headers={"x-tracelocal-key": env["TRACELOCAL_READ_KEY"]})
                return json.load(conn.getresponse())

            session, = read("sessions")
            print(session)
            assert session["count"] == 2 and session["failures"] == 0 and session["tokens"] > 0
            traces = read("sessions/" + session["session_id"])
            for trace, name in zip(traces, ["Reserve table", "Check availability"], strict=True):
                spans = read("traces/" + trace["trace_id"])
                events = sorted([s["graph"] for s in spans if "graph" in s], key=lambda e: e["sequence"])
                kinds = [e["event"] for e in events]
                print(name, kinds)
                assert {"started", "finished", "update", "checkpoint", "messages"} <= set(kinds)
                assert ("resume" if name == "Reserve table" else "interrupt") in kinds
                assert any(e["fields"].get("pending") == ("null" if name == "Reserve table" else "object")
                           for e in events if e["event"] == "update")
                assert trace["name"] == ("Booking agent: confirm" if name == "Reserve table" else "Booking agent: search")
                root, = [s for s in spans if not s["parent"]]
                assert root["kind"] == "agent"
                user, = [e for s in spans for e in json.loads(s.get("content", "[]")) if e["role"] == "user"]
                assert user == json.loads(root["content"])[0]
                action, = [s for s in spans if s["kind"] == "tool"]
                assert action["name"] == name
                args, result = json.loads(action["content"])
                assert args["body"] == {"guests": 2, "time": "19:00"}
                if name == "Reserve table":
                    assert result["body"]["reference"] == "DEMO-1900"
                assert any(s["kind"] == "llm" and s["output"] for s in spans)
                assert any(s.get("model") == "qwen2.5:0.5b" for s in spans)

            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": 1520, "height": 1040})
            page.set_default_timeout(6000)
            page.goto(url)
            page.get_by_label("Dashboard key").fill(key)
            page.get_by_text("Connect", exact=True).click()
            nav, tabs, run = page.locator("header nav"), page.locator(".detail .tabs"), page.locator(".run")
            turn, whole = page.get_by_text("Open turn", exact=True), page.get_by_text("Whole session", exact=True)
            page.locator(".entry.user").nth(1).wait_for()
            assert page.locator(".entry.assistant:visible").count() == 2
            page.screenshot(path=output / "session.png")
            tabs.get_by_text("Graph", exact=True).click()
            page.locator(".step").filter(has_text="Reserve table").wait_for()
            page.locator(".step").filter(has_text="Booking agent: search").wait_for()
            page.locator(".step").filter(has_text="Booking agent: confirm").wait_for()
            assert page.locator(".step").filter(has_text="Write reply").count() == 2
            page.screenshot(path=output / "graph.png")
            tabs.get_by_text("Conversation", exact=True).click()
            turn.nth(1).click()
            tabs.get_by_text("Timeline", exact=True).click()
            page.locator(".row").filter(has_text="Reserve table").click()
            page.locator(".inspector").get_by_text("DEMO-1900", exact=False).first.wait_for()
            page.screenshot(path=output / "execution.png")
            page.get_by_text("Pauses & state", exact=True).click()
            page.get_by_label("Event filter").select_option("state")
            page.locator(".event.update").filter(has_text="Confirm table").click()
            page.get_by_text("object → null", exact=True).wait_for()
            page.screenshot(path=output / "langgraph.png")
            whole.click()
            tabs.get_by_text("Conversation", exact=True).click()
            turn.first.click()
            page.get_by_text("Pauses & state", exact=True).click()
            page.get_by_label("Event filter").select_option("tasks")
            page.locator(".event.paused").click()
            page.get_by_text("Execution paused", exact=False).wait_for()
            page.screenshot(path=output / "pause.png")
            page.set_viewport_size({"width": 390, "height": 844})
            page.locator(".event.paused").scroll_into_view_if_needed()
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.screenshot(path=output / "mobile.png")
            page.set_viewport_size({"width": 1380, "height": 900})
            whole.click()
            page.locator(".turn").nth(1).wait_for()
            page.set_viewport_size({"width": 1380, "height": 2100})
            page.screenshot(path=output / "history.png", full_page=True)
            subprocess.run([sys.executable, "examples/booking.py", "--port", port, "--version", "v2"],
                           env={**os.environ, "TRACELOCAL_KEY":env["TRACELOCAL_KEY"]},
                           check=True, timeout=120)
            page.set_viewport_size({"width": 1360,"height": 1130})
            nav.get_by_text("Settings", exact=True).click()
            page.get_by_text("Register release", exact=True).wait_for()
            page.locator("input[name=project]").fill("travel")
            page.locator("input[name=environment]").fill("staging")
            page.locator("input[name=version]").fill("v1.1")
            page.get_by_text("Register release",exact=True).click()
            page.get_by_text("travel · staging · v1.1",exact=True).wait_for()
            page.screenshot(path=output / "projects.png")
            page.locator(".model").filter(has_text="booking · local · v1").get_by_text("View runs").click()
            turn.first.click()
            page.get_by_text("Compare…", exact=True).click()
            page.get_by_label("Project").select_option("booking · local · v2")
            run.filter(has_text="Booking agent").first.click()
            turn.first.click()
            page.get_by_role("button", name="Compare with Booking").click()
            page.get_by_text("Compare runs",exact=True).wait_for()
            assert "Not called" in page.locator(".compare").inner_text()
            assert "-50.0%" in page.locator(".compare-row").filter(has_text="Model calls").inner_text()
            page.screenshot(path=output / "compare.png",full_page=True)
            page.get_by_text("Swap sides").click()
            assert "v2" in page.locator(".compare-row").first.locator("div").first.inner_text()
            page.set_viewport_size({"width":390,"height":1580})
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.screenshot(path=output / "compare-mobile.png",full_page=True)
            page.set_viewport_size({"width": 1360, "height": 1180})
            nav.get_by_text("Analytics",exact=True).click()
            page.get_by_text("Projects and saved filters").click()
            page.get_by_label("project",exact=True).select_option("booking")
            page.get_by_label("environment",exact=True).select_option("local")
            page.get_by_label("version",exact=True).select_option("v2")
            page.get_by_text("Show 2 runs",exact=True).wait_for()
            page.get_by_label("Filter name").fill("Booking v2")
            page.get_by_text("Save filter",exact=True).click()
            page.get_by_label("version",exact=True).select_option("v1")
            page.get_by_text("Booking v2",exact=True).click()
            assert page.get_by_label("version",exact=True).input_value() == "v2"
            page.get_by_text("Show 2 runs",exact=True).click()
            run.nth(1).wait_for()
            nav.get_by_text("Connect",exact=True).click()
            page.get_by_text("Coding assistants",exact=True).click()
            page.get_by_label("Agent release").select_option(label="booking · local · v1")
            page.get_by_text("Review command").click()
            assert "tracelocal.project=booking,deployment.environment.name=local,service.version=v1" in page.locator("pre").inner_text()
            browser.close()
        finally:
            server.terminate()
            server.wait(timeout=5)


if __name__ == "__main__":
    run()
