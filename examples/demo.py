import time

from tracelocal import Client


with Client(names=["research", "lookup", "summarize"]) as client:
    @client.trace("lookup", "TOOL")
    def lookup(query):
        time.sleep(0.025)
        return ["synthetic document"]

    @client.trace("research", "AGENT")
    def research(question):
        documents = lookup(question)
        with client.span("summarize", "LLM") as usage:
            time.sleep(0.06)
            usage.update(input_tokens=80, output_tokens=15)
            return len(documents)

    research("synthetic question")

if client.dropped:
    raise SystemExit(f"{client.dropped} spans not acknowledged; check the server and key")
print("Sent a three-span trace to TraceLocal.")
