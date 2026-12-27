"""Render the built UI with synthetic data only, never the user's traces."""
import argparse
import http.client
import secrets
import subprocess
import sys
import os
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright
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
            page.get_by_label("Local key").fill(os.environ["TRACELOCAL_ADMIN_KEY"])
            page.get_by_text("Connect", exact=True).click()
            page.get_by_text("Waiting for traces").wait_for()
            page.get_by_text("Sign out", exact=True).click()
            page.get_by_label("Local key").wait_for()
            link = url + "/#launch=" + os.environ["TRACELOCAL_LAUNCH_CODE"]
            page = browser.new_page(viewport={"width": 1360, "height": 820})
            page.set_default_timeout(6000)
            page.goto(link)
            page.get_by_text("Waiting for traces").wait_for()
            assert page.url == url + "/"
            assert page.evaluate("sessionStorage.getItem('tracelocal.session')") != os.environ["TRACELOCAL_KEY"]
            page.reload()
            page.get_by_text("Waiting for traces").wait_for()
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
            page.locator("article").get_by_text("summarize", exact=False).first.wait_for()
            requests = []
            page.on("request", lambda r: requests.append(r.url))
            page.wait_for_timeout(2250)
            assert url + "/api/v1/traces" in requests
            assert not any("/api/v1/traces/" in path for path in requests)
            page.evaluate("""() => {
              Object.defineProperty(document, 'hidden', {configurable: true, value: true});
              document.dispatchEvent(new Event('visibilitychange'));
            }""")
            requests.clear()
            page.wait_for_timeout(2250)
            assert not requests
            page.evaluate("""() => {
              delete document.hidden;
              document.dispatchEvent(new Event('visibilitychange'));
            }""")
            page.locator(".step").filter(has_text="summarize").wait_for()
            assert any("/api/v1/traces/" in path for path in requests)
            page.locator(".step").filter(has_text="summarize").click()
            page.locator(".inspector strong").get_by_text("summarize").wait_for()
            page.get_by_label("Collapse review").click()
            assert page.locator(".step").count() == 3
            page.get_by_label("Expand review").click()
            page.locator(".step").filter(has_text="lookup").click()
            for name, width, height in [("desktop", 1360, 820), ("mobile", 390, 844)]:
                page.set_viewport_size({"width": width, "height": height})
                if name == "mobile":
                    page.locator(".graph").scroll_into_view_if_needed()
                    page.get_by_title("fit view").click()
                    page.wait_for_timeout(350)
                page.screenshot(path=output / f"{name}.png")
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.set_viewport_size({"width": 1360, "height": 820})
            page.get_by_text("Sessions", exact=True).click()
            page.get_by_text("6 traces", exact=True).wait_for()
            page.get_by_text("Session history", exact=True).click()
            page.locator(".entry.user").nth(5).wait_for()
            page.screenshot(path=output / "history.png")
            page.locator(".entry.arguments button").first.click()
            page.locator(".inspector strong").get_by_text("lookup").wait_for()
            page.screenshot(path=output / "sessions.png")
            page.get_by_text("Create demo session").click()
            page.get_by_text("2 traces", exact=True).wait_for()
            page.locator(".step").filter(has_text="Multiply").click()
            page.locator(".inspector").get_by_text("782", exact=True).wait_for()
            page.screenshot(path=output / "demo.png")
            page.get_by_label("Session", exact=True).select_option(index=1)
            page.get_by_text("6 traces", exact=True).wait_for()
            page.get_by_text("Explorer", exact=True).click()
            page.get_by_label("Filter traces").fill("research")
            page.get_by_text("Conversation", exact=True).click()
            page.locator("article").get_by_text("17 × 23 = 391.").wait_for()
            assert "[redacted]" in page.locator(".arguments").inner_text()
            for width in (1360, 390):
                page.set_viewport_size({"width": width, "height": 1500 if width == 390 else 980})
                page.screenshot(path=output / f"conversation-{width}.png", full_page=True)
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.set_viewport_size({"width": 1360, "height": 820})
            page.get_by_text("JSON", exact=True).click()
            assert "example-secret" not in page.locator("article .json").inner_text()
            page.get_by_text("Execution", exact=True).click()
            assert page.locator(".metrics dd").all_text_contents()[0:2] == ["8", "1"]
            assert page.locator(".metrics dd").last.inner_text() == "824"
            page.get_by_label("Failed only").check()
            page.get_by_text("Execution", exact=True).click()
            page.locator(".row").filter(has_text="lookup").click()
            page.locator(".inspector").get_by_text("lookup", exact=True).wait_for()
            assert page.locator("aside button").count() == 1
            assert "Failed" in page.locator(".inspector").inner_text()
            page.screenshot(path=output / "failed.png", full_page=True)
            page.get_by_label("Filter traces").fill("review")
            page.get_by_text("No matching traces").wait_for()
            page.get_by_text("Integrations", exact=True).click()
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
                page.get_by_label("Include redacted", exact=False).check()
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
            page.get_by_text("Explorer", exact=True).click()
            page.get_by_label("Failed only").uncheck()
            page.get_by_label("Filter traces").fill("")
            page.get_by_label("Source", exact=True).select_option("claude")
            page.locator("article").get_by_text("Model request", exact=False).first.wait_for()
            assert page.locator("aside button").count() == 1
            page.get_by_text("Gateway", exact=True).click()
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
                page.get_by_text("Explore Ollama traces").click()
                page.locator(".inspector").get_by_text("First text:", exact=False).wait_for()
                page.screenshot(path=output / "gateway-trace.png")
            else:
                page.get_by_text("Gateway off", exact=True).wait_for()
            conn = http.client.HTTPConnection("127.0.0.1", int(url.split(":")[-1]))
            conn.request("POST", "/v1/traces", analytics_samples(), {"x-tracelocal-key": os.environ["TRACELOCAL_KEY"]})
            assert conn.getresponse().status == 200
            conn.close()
            page.get_by_text("Analytics", exact=True).click()
            page.get_by_label("Analytics source").select_option("copilot")
            page.get_by_text("75,000", exact=True).wait_for()
            page.get_by_text("Local pricing", exact=False).click()
            page.locator(".rates input").first.fill("1")
            page.locator(".rates input").last.fill("2")
            page.locator(".metrics").get_by_text("$0.0774", exact=True).wait_for()
            for name, width, height in [("analytics", 1400, 1200), ("analytics-mobile", 390, 2320)]:
                page.set_viewport_size({"width": width, "height": height})
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                page.screenshot(path=output / f"{name}.png")
            page.get_by_label("Time range").select_option("1")
            page.locator(".metrics dd").first.get_by_text("24", exact=True).wait_for()
            with Client(port=int(url.split(":")[-1]), names=names) as client:
                with client.span("research", "AGENT"):
                    for _ in range(205):
                        with client.span("lookup", "TOOL"):
                            pass
            page.set_viewport_size({"width": 1360, "height": 900})
            page.get_by_text("Explorer", exact=True).click()
            page.get_by_label("Source", exact=True).select_option("other")
            page.get_by_text("206 spans", exact=False).first.wait_for()
            page.get_by_text("Execution", exact=True).click()
            assert page.locator(".row").count() == 100
            page.get_by_text("Next", exact=True).click()
            page.get_by_text("Next", exact=True).click()
            assert page.locator(".row").count() == 6
            page.get_by_text("Previous", exact=True).click()
            assert page.locator(".row").first.get_attribute("aria-pressed") == "true"
            page.screenshot(path=output / "timeline.png")
            server.terminate()
            server.wait(timeout=5)
            server.stdout.close()
            server = subprocess.Popen(
                [executable, "--db", str(Path(tmp) / "preview.sqlite"), "--http-port", "0", "--grpc-port", "0"],
                stdout=subprocess.PIPE, text=True,
            )
            page.set_viewport_size({"width": 1360, "height": 930})
            page.goto(server.stdout.readline().split()[1])
            page.get_by_label("Local key").fill(os.environ["TRACELOCAL_ADMIN_KEY"])
            page.get_by_text("Connect", exact=True).click()
            page.get_by_text("Integrations", exact=True).click()
            page.get_by_text("Metadata only is enforced", exact=False).wait_for()
            assert page.get_by_label("Include redacted", exact=False).is_disabled()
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
