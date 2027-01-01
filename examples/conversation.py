"""Send an offline synthetic conversation to the local inspector."""
import time

from tracelocal import Client


with Client(names=["research", "lookup", "summarize"], capture="redacted") as client:
    with client.span("research", "AGENT") as turn:
        turn["user"] = "Synthetic demo: calculate 17 times 23 for demo@example.org."
        with client.span("lookup", "TOOL") as tool:
            tool["arguments"] = {"left": 17, "right": 23, "api_key": "demo-only"}
            time.sleep(.025)
            tool["result"] = {"product": 17 * 23}
        with client.span("summarize", "LLM") as reply:
            time.sleep(.045)
            reply.update(assistant="17 times 23 is 391.", input_tokens=18, output_tokens=8)

if client.dropped:
    raise SystemExit("Demo not acknowledged. Check TRACELOCAL_CAPTURE_KEY, from Connect with Include messages.")
print("Open research > Conversation in TraceLocal.")
