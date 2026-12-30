"""Group a failed request and a successful retry in one session."""
import time
from uuid import uuid4

from tracelocal import Client


with Client(names=["research", "lookup", "summarize"], session_id=uuid4()) as client:
    @client.trace("research", "AGENT")
    def research(attempt):
        with client.span("lookup", "TOOL"):
            time.sleep(0.03)
            if attempt == 1:
                raise TimeoutError("Simulated lookup timeout")
        with client.span("summarize", "LLM") as usage:
            time.sleep(0.02)
            usage.update(input_tokens=48, output_tokens=12)

    try:
        research(1)
    except TimeoutError:
        # Catch outside the root span so the first trace records the failure.
        research(2)

if client.dropped:
    raise SystemExit(f"Export failed: {client.stats['reasons']}. Check the server and TRACELOCAL_KEY.")
print("Open Sessions and compare the failed research trace with its successful retry.")
