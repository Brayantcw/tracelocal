"""Render the built UI with synthetic data only, never the user's traces."""
import argparse
import http.client
import secrets
import subprocess
import sys
import os
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from tracelocal import Client
from cli_samples import analytics_samples, samples


def capture(output, executable, gateway=False):
    output.mkdir(parents=True, exist_ok=True)
    os.environ["TRACELOCAL_KEY"] = secrets.token_hex(24)
    os.environ["TRACELOCAL_CAPTURE_KEY"] = secrets.token_hex(24)
    os.environ["TRACELOCAL_GATEWAY_KEY"] = secrets.token_hex(24)
    os.environ["TRACELOCAL_ADMIN_KEY"] = secrets.token_hex(24)
    os.environ["TRACELOCAL_LAUNCH_CODE"] = secrets.token_hex(32)
    names = ["research", "lookup", "summarize", "review"]
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        options = ["--allow-redacted","--allow-models", "demo-model,qwen2.5:0.5b,text-embedding-nomic-embed-text-v1.5"]
        if gateway:
            options.extend(["--gateway-port", "0"])
        server = subprocess.Popen(
            [executable, "--db", str(Path(tmp) / "preview.sqlite"),
             "--http-port", "0", "--grpc-port", "0", "--allow-names", ",".join(names), *options],
            stdout=subprocess.PIPE, text=True,
        )
        try:
            url = server.stdout.readline().split()[1]
            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": 1360, "height": 820})
            page.set_default_timeout(6000)
            page.goto(url)
            page.screenshot(path=output / "login.png")
            page.get_by_label("Dashboard key").fill(os.environ["TRACELOCAL_ADMIN_KEY"])
            page.get_by_text("Connect", exact=True).click()
            page.get_by_text("Waiting for your first run", exact=False).wait_for()
            page.get_by_text("Settings", exact=True).click()
            types = page.get_by_role("switch", name="Save only error types")
            expect(types).not_to_be_checked()
            types.click()
            expect(types).to_be_checked()
            page.get_by_text("Sign out", exact=True).click()
            page.get_by_label("Dashboard key").wait_for()
            assert not page.evaluate("Object.keys(sessionStorage).some(k => k.startsWith('tracelocal.navigation.'))")
            link = url + "/#launch=" + os.environ["TRACELOCAL_LAUNCH_CODE"]
            page = browser.new_page(viewport={"width": 1360, "height": 820})
            page.set_default_timeout(6000)
            page.goto(link)
            page.get_by_text("Waiting for your first run", exact=False).wait_for()
            assert page.url == url + "/"
            assert page.evaluate("sessionStorage.getItem('tracelocal.session')") != os.environ["TRACELOCAL_KEY"]
            page.reload()
            page.get_by_text("Waiting for your first run", exact=False).wait_for()
            replay = browser.new_page()
            replay.goto(link)
            replay.get_by_text("Automatic sign-in failed", exact=False).wait_for(timeout=5000)
            replay.close()
            page.screenshot(path=output / "empty.png")
            with Client(port=int(url.split(":")[-1]), names=names, capture="redacted",
                        session_id=secrets.token_hex(16)) as client:
                for i in range(6):
                    try:
                        with client.span("research" if i % 2 else "review", "AGENT") as agent:
                            agent.update(user="What is 17 times 23? Send the answer to demo@example.org.",
                                         assistant="17 × 23 = 391.")
                            with client.span("lookup", "TOOL") as tool:
                                tool.update(arguments={"left": 17, "right": 23, "api_key": "example-secret"},
                                            result={"product": 391})
                                page.wait_for_timeout(20 + i * 5)
                                if i == 3:
                                    raise ValueError("synthetic failure")
                            with client.span("review", "AGENT"):
                                with client.span("summarize", "LLM") as usage:
                                    page.wait_for_timeout(60 + i * 8)
                                    usage.update(input_tokens=120 + i, output_tokens=30)
                    except ValueError:
                        pass
            assert not client.dropped
            nav = page.locator("header nav")
            tabs = page.locator(".detail .tabs")
            run = page.locator(".run")
            page.locator(".turn").nth(5).wait_for()
            assert run.count() == 1  # six turns of one session are one row
            assert "[redacted]" in run.inner_text() and "6 turns" in run.inner_text()
            assert page.locator(".turn[open]").count() == 3  # only the latest turns of a long session
            assert not page.locator(".entry.arguments").first.is_visible()
            requests = []
            page.on("request", lambda r: requests.append(r.url))
            page.wait_for_timeout(2250)
            assert any(path.startswith(url + "/api/v1/runs?") for path in requests)
            assert not any("/api/v1/sessions/" in path for path in requests)  # nothing new to load
            page.evaluate("""() => {
              Object.defineProperty(document, 'hidden', {configurable: true, value: true});
              document.dispatchEvent(new Event('visibilitychange'));
            }""")
            page.wait_for_timeout(100)
            requests.clear()
            page.wait_for_timeout(2250)
            assert not requests
            page.evaluate("""() => {
              delete document.hidden;
              document.dispatchEvent(new Event('visibilitychange'));
            }""")
            page.screenshot(path=output / "history.png")

            def newer_run(route):
                runs = route.fetch().json()
                route.fulfill(json=[dict(runs[0], question="Incoming run", id=secrets.token_hex(16)), *runs])

            page.route("**/api/v1/runs?*", newer_run, times=1)
            page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            page.get_by_text("Incoming run", exact=True).wait_for()
            assert run.nth(1).get_attribute("aria-pressed") == "true"  # the run being read stays open
            page.route("**/api/v1/runs?*", lambda route: route.fulfill(status=503), times=1)
            page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            page.get_by_text("TraceLocal is not responding", exact=False).wait_for()
            assert page.locator(".turn").count() == 6  # and so does its content when the collector stops
            page.get_by_text("TraceLocal is not responding", exact=False).wait_for(state="hidden")
            tabs.get_by_text("Graph", exact=True).click()
            page.locator(".step").nth(7).wait_for()
            assert page.locator(".step").count() == 8  # research and review have separate subtrees
            lookup = page.locator(".step.failed").filter(has_text="lookup")
            lookup.get_by_text("3 calls", exact=False).wait_for()
            lookup.get_by_text("1 failed", exact=False).wait_for()
            page.get_by_label("Collapse review").last.click()
            assert page.locator(".step").count() == 7
            page.get_by_title("zoom in").click()
            page.wait_for_timeout(350)
            viewport = page.locator(".react-flow__viewport")
            transform = viewport.evaluate("el => el.style.transform")
            lookup.locator("select").select_option("1")
            page.locator(".inspector strong").get_by_text("lookup").wait_for()
            page.locator(".notice").get_by_text("lookup failed", exact=False).wait_for()
            page.get_by_text("Whole session", exact=True).click()
            page.get_by_label("Expand review").wait_for()
            assert viewport.evaluate("el => el.style.transform") == transform
            page.get_by_label("Expand review").click()
            page.get_by_title("fit view").click()
            page.wait_for_timeout(350)
            page.screenshot(path=output / "session-graph.png")
            tabs.get_by_text("Timeline", exact=True).click()
            page.get_by_text("Expand all", exact=True).click()
            assert page.locator(".turn[open] .row").count() == 6 * 4 - 2
            page.screenshot(path=output / "session-timeline.png")
            tabs.get_by_text("Conversation", exact=True).click()
            page.locator(".entry.user").nth(5).wait_for()
            page.get_by_text("Collapse all", exact=True).click()
            assert page.locator(".turn[open]").count() == 0
            page.locator(".turn > summary").first.click()
            page.locator(".turn[open] .steps > summary").click()
            page.locator(".turn[open] .entry.arguments .link").click()
            page.locator(".inspector strong").get_by_text("lookup").wait_for()
            for name, width, height in [("desktop", 1360, 820), ("small", 760, 540), ("mobile", 390, 844)]:
                page.set_viewport_size({"width": width, "height": height})
                if width < 900:
                    run.click() if run.is_visible() else None
                    page.locator(".detail h2").wait_for()
                    assert not run.is_visible()
                page.screenshot(path=output / f"{name}.png")
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.get_by_text("← All runs").click()
            run.wait_for()
            page.set_viewport_size({"width": 1360, "height": 820})
            page.evaluate("""key => fetch('/api/v1/demo', {method: 'POST', headers: {'x-tracelocal-key': key}})""",
                          page.evaluate("sessionStorage.getItem('tracelocal.session')"))
            run.nth(1).wait_for()
            demo = run.filter(has_text="2 turns")
            demo.click()
            page.locator(".detail").get_by_text("Open turn", exact=True).nth(1).click()
            tabs.get_by_text("Timeline", exact=True).click()
            page.locator(".row").filter(has_text="Multiply").click()
            page.locator(".inspector").get_by_text("782", exact=True).wait_for()
            page.screenshot(path=output / "demo.png")
            search = page.get_by_label("Search runs")
            search.fill("send the answer")  # message text, not only names
            demo.wait_for(state="hidden")
            page.locator(".detail h2").get_by_text("What is 17 times 23?", exact=False).wait_for()
            assert run.count() == 1
            page.locator(".detail").get_by_text("Open turn", exact=True).last.click()
            page.locator(".detail").get_by_text("17 × 23 = 391.").first.wait_for()
            page.locator(".detail .steps > summary").click()
            assert "[redacted]" in page.locator(".arguments").inner_text()
            tabs.get_by_text("JSON", exact=True).click()
            assert "example-secret" not in page.locator("article .json").inner_text()
            search.fill("no such run")
            page.get_by_text("No matches in", exact=False).wait_for()
            assert not page.locator(".detail h2").count()
            page.get_by_text("Clear filters", exact=True).click()
            demo.click()
            page.locator(".turn").nth(1).wait_for()
            assert page.locator(".turn").count() == 2
            page.get_by_text("1 with failures", exact=True).click()
            page.locator(".turn").nth(5).wait_for()
            assert run.count() == 1
            assert run.get_attribute("aria-pressed") == "true"
            page.screenshot(path=output / "failed.png", full_page=True)
            page.reload()
            expect(page.get_by_role("button", name="1 with failures")).to_have_attribute("aria-pressed", "true")
            expect(run).to_have_count(1)
            page.locator(".chips").get_by_text("All", exact=True).click()
            demo.click()
            page.reload()
            expect(demo).to_have_attribute("aria-pressed", "true")
            search.fill("unrelated search")
            page.get_by_text("No matches in", exact=False).wait_for()
            page.reload()
            expect(search).to_have_value("unrelated search")
            assert page.url == url + "/"
            nav.get_by_text("Settings", exact=True).click()
            page.get_by_text("View runs", exact=True).first.click()
            expect(search).to_have_value("")
            expect(page.get_by_label("Project", exact=True)).not_to_have_value("")
            page.get_by_text("Clear filters", exact=True).click()
            demo.wait_for()
            nav.get_by_text("Connect", exact=True).click()
            page.get_by_text("Python", exact=True).click()
            port = int(url.split(":")[-1])
            assert f"Client(port={port}," in page.locator(".setup").inner_text()
            page.get_by_text("LangGraph", exact=True).click()
            assert "capture=" not in page.locator(".setup").inner_text()
            page.get_by_label("Include messages").check()
            setup = page.locator(".setup").inner_text()
            assert f"Client(port={port}," in setup
            assert 'capture="redacted"' in setup and "TRACELOCAL_CAPTURE_KEY" in setup
            page.screenshot(path=output / "connect.png")
            page.get_by_text("Coding assistants", exact=True).click()
            page.get_by_text("Test local collector").click()
            page.get_by_text("Collector accepted the key").wait_for()
            assert page.get_by_text("No traces received").count() == 2
            conn = http.client.HTTPConnection("127.0.0.1", int(url.split(":")[-1]))
            conn.request("POST", "/v1/traces", samples("private"), {
                "x-tracelocal-key": os.environ["TRACELOCAL_KEY"],
                "content-type": "application/x-protobuf",
            })
            assert conn.getresponse().status == 200
            conn.close()
            page.get_by_text("1 trace received").first.wait_for()
            for cli in ("copilot", "claude"):
                if cli == "claude":
                    page.get_by_text("Claude Code", exact=True).first.click()
                page.get_by_text("Review command").click()
                command = page.locator("pre").inner_text()
                assert "x-tracelocal-capture" not in command
                page.get_by_label("Include messages", exact=False).check()
                assert "x-tracelocal-capture=redacted" in page.locator("pre").inner_text()
                assert os.environ["TRACELOCAL_KEY"] not in command
                assert f"exec {cli}\n" in command
                subprocess.run(["bash", "-n"], input=command, text=True, check=True)
                subprocess.run(["bash", "-n"], input=command.split("'\n", 1)[1].removesuffix("'"),
                               text=True, check=True)
                page.get_by_text("Review command").click()
                page.screenshot(path=output / f"{cli}.png", full_page=True)
            page.set_viewport_size({"width": 390, "height": 844})
            height = page.evaluate("document.documentElement.scrollHeight")
            page.set_viewport_size({"width": 390, "height": height})
            page.screenshot(path=output / "setup-mobile.png")
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            with Client(port=int(url.split(":")[-1]), names=names, capture="redacted") as client:
                with client.span("research", "AGENT") as agent:
                    agent.update(user="Summarize this.", assistant="A long answer. " * 200)
            nav.get_by_text("Runs", exact=True).click()
            run.filter(has_text="Summarize this.").click()
            page.get_by_text("Show all 3,000 characters", exact=True).click()
            page.get_by_text("Show less", exact=True).wait_for()
            nav.get_by_text("Connect", exact=True).click()
            page.get_by_text("Local models", exact=True).click()
            if gateway:
                port = page.get_by_text("Listening on 127.0.0.1:", exact=False).inner_text().split(":")[-1]
                subprocess.run([sys.executable, "examples/gateway.py", "--port", port, "--provider", "both"],
                               check=True, timeout=200)
                page.locator(".model").nth(1).wait_for()
                for name, width, height in [("gateway", 1360, 1140), ("gateway-mobile", 390, 1850)]:
                    page.set_viewport_size({"width": width, "height": height})
                    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                    page.screenshot(path=output / f"{name}.png")
                page.set_viewport_size({"width": 1360, "height": 980})
                page.get_by_text("Show Ollama runs").click()
                page.locator(".row").first.click()
                page.locator(".inspector").get_by_text("First text", exact=False).wait_for()
                page.screenshot(path=output / "gateway-trace.png")
            else:
                page.get_by_text("Gateway off", exact=True).wait_for()
            conn = http.client.HTTPConnection("127.0.0.1", int(url.split(":")[-1]))
            conn.request("POST", "/v1/traces", analytics_samples(), {"x-tracelocal-key": os.environ["TRACELOCAL_KEY"]})
            assert conn.getresponse().status == 200
            conn.close()
            nav.get_by_text("Analytics", exact=True).click()
            page.get_by_label("Analytics source").select_option("copilot")
            page.get_by_text("75,000 in total", exact=True).wait_for()
            page.reload()
            expect(page.get_by_label("Analytics source")).to_have_value("copilot")
            page.go_back()
            expect(page.get_by_role("button", name="Local models", exact=True)).to_have_attribute("aria-pressed", "true")
            page.go_forward()
            page.get_by_text("75,000 in total", exact=True).wait_for()
            page.get_by_text("Projects and saved filters").click()
            page.get_by_label("Filter name").fill("Copilot today")
            page.get_by_text("Save filter", exact=True).click()
            page.get_by_text("Local pricing", exact=False).click()
            page.locator(".rates input").first.fill("1")
            page.locator(".rates input").last.fill("2")
            page.locator(".metrics").get_by_text("$0.0774", exact=True).wait_for()
            page.evaluate("window.scrollTo(0,0)")
            for name, width, height in [("analytics", 1400, 1200), ("analytics-mobile", 390, 2320)]:
                page.set_viewport_size({"width": width, "height": height})
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                page.screenshot(path=output / f"{name}.png")
            page.set_viewport_size({"width": 1400, "height": 1000})
            page.locator(".volume .bars button").last.click()
            page.get_by_text("Matching runs", exact=True).wait_for()
            run.filter(has_text="Agent interaction").nth(23).wait_for(state="attached")
            assert run.filter(has_text="Agent interaction").count() == 24
            page.screenshot(path=output / "drilldown.png")
            page.set_viewport_size({"width": 390, "height": 844})
            row = run.nth(18)
            row.evaluate("el => el.scrollIntoView({block:'center'})")
            top = row.bounding_box()["y"]
            row.click()
            page.get_by_text("← All runs").click()
            expect(row).to_be_focused()
            assert abs(row.bounding_box()["y"] - top) < 2
            page.set_viewport_size({"width": 1400, "height": 1000})
            page.get_by_text("Back to analytics").click()
            page.get_by_text("Show 120 runs").click()
            page.locator(".chips").get_by_text("Next", exact=True).click()
            page.get_by_text("Page 2", exact=True).wait_for()
            page.reload()
            page.get_by_text("Page 2", exact=True).wait_for()
            run.filter(has_text="Agent interaction").nth(19).wait_for(state="attached")
            assert run.filter(has_text="Agent interaction").count() == 20
            page.get_by_text("Back to analytics").click()
            page.get_by_label("Only runs with errors").check()
            page.get_by_text("Show 10 runs").wait_for()
            page.get_by_text("Copilot today", exact=True).click()
            page.get_by_text("Show 120 runs").wait_for()
            page.get_by_label("Delete Copilot today").click()
            page.route("**/api/v1/analytics?*", lambda route: route.fulfill(status=503), times=1)
            page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            page.get_by_text("Refresh failed.", exact=False).wait_for()
            page.get_by_text("Retry", exact=True).click()
            page.get_by_text("Refresh failed.", exact=False).wait_for(state="hidden")
            page.get_by_label("Time range").select_option("1")
            page.locator(".metrics dd").first.get_by_text("24", exact=True).wait_for()
            page.route("**/api/v1/analytics?*", lambda route: route.fulfill(status=503), times=1)
            page.get_by_label("Time range").select_option("168")
            page.get_by_text("Could not load analytics.", exact=False).wait_for()
            page.get_by_text("Retry", exact=True).click()
            page.get_by_text("Show 120 runs").wait_for()
            with Client(port=int(url.split(":")[-1]), models=["demo-model"]) as client:
                for tokens in (5, None):
                    with client.span("test", "LLM") as usage:
                        usage["model"] = "demo-model"
                        if tokens is not None:
                            usage.update(input_tokens=tokens,output_tokens=0)
            page.get_by_label("Analytics source").select_option("other")
            page.get_by_text("1/2 complete", exact=True).wait_for()
            page.get_by_text("Local pricing", exact=False).click()
            page.locator(".rates input").first.fill("1")
            page.locator(".rates input").last.fill("2")
            page.get_by_text("Estimated cost · partial", exact=True).wait_for()
            causes = page.locator(".causes")
            causes.get_by_text("lookup", exact=True).click()
            page.get_by_text("lookup failed", exact=False).first.wait_for()
            assert run.count() == 1
            page.get_by_text("Back to analytics").click()
            page.get_by_role("button", name="research", exact=True).first.click()
            page.get_by_label("Show all agents, not only research").click()
            page.get_by_text("Most model calls", exact=True).click()
            with Client(port=int(url.split(":")[-1]), names=names, capture="redacted",
                        session_id=secrets.token_hex(16)) as client:
                with client.span("research", "AGENT"):
                    for _ in range(205):
                        with client.span("lookup", "TOOL") as tool:
                            tool.update(result={"product": 391})
            page.set_viewport_size({"width": 1360, "height": 900})
            nav.get_by_text("Runs", exact=True).click()
            run.filter(has_text="205 tool calls").click()
            page.get_by_text("206 steps", exact=False).first.wait_for()
            tabs.get_by_text("Timeline", exact=True).click()
            assert page.locator(".row").count() == 100
            page.get_by_text("Next", exact=True).click()
            page.get_by_text("Next", exact=True).click()
            assert page.locator(".row").count() == 6
            page.get_by_text("Previous", exact=True).click()
            assert page.locator(".row").count() == 100
            page.screenshot(path=output / "timeline.png")
            tabs.get_by_text("Conversation", exact=True).click()
            page.locator(".entry.result").nth(204).wait_for(state="attached")
            server.terminate()
            server.wait(timeout=5)
            server.stdout.close()
            server = subprocess.Popen(
                [executable, "--db", str(Path(tmp) / "preview.sqlite"), "--http-port", "0", "--grpc-port", "0"],
                stdout=subprocess.PIPE, text=True,
            )
            page.set_viewport_size({"width": 1360, "height": 930})
            page.goto(server.stdout.readline().split()[1])
            page.get_by_label("Dashboard key").fill(os.environ["TRACELOCAL_ADMIN_KEY"])
            page.get_by_text("Connect", exact=True).click()
            page.locator("header nav").get_by_text("Connect", exact=True).click()
            page.get_by_text("Coding assistants", exact=True).click()
            page.get_by_label("Include messages", exact=False).check()
            page.locator("header nav").get_by_text("Settings", exact=True).click()
            expect(page.get_by_role("switch", name="Save only error types")).to_be_checked()
            switch = page.get_by_role("switch", name="Save messages that agents send")
            assert switch.get_attribute("aria-checked") == "false"  # choosing is not enough: no key was copied
            page.evaluate("""() => { navigator.clipboard.write = async items => { await (await items[0].getType('text/plain')).text(); } }""")
            page.locator("header nav").get_by_text("Connect", exact=True).click()
            page.get_by_text("Agents", exact=True).click()
            page.get_by_label("Include messages").check()
            page.get_by_text("Copy terminal setup with key").click()
            page.get_by_text("Terminal setup, including your key, copied.").wait_for()
            page.locator("header nav").get_by_text("Settings", exact=True).click()
            expect(switch).to_be_checked()
            switch.click()
            expect(switch).not_to_be_checked()
            page.screenshot(path=output / "locked.png")
            browser.close()
        finally:
            server.terminate()
            server.wait(timeout=5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--executable", default="target/release/tracelocal")
    parser.add_argument("--gateway", action="store_true", help="Send synthetic requests to local Ollama and LM Studio")
    args = parser.parse_args()
    capture(args.output, args.executable, args.gateway)
