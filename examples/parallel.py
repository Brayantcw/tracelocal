"""Run two simulated lookups concurrently, then summarize their results."""
import asyncio

from tracelocal import Client


with Client(names=["research", "lookup", "summarize"]) as client:
    @client.trace("lookup", "TOOL")
    async def lookup(source, delay):
        await asyncio.sleep(delay)
        return f"Document from {source}"

    @client.trace("research", "AGENT")
    async def research():
        documents = await asyncio.gather(lookup("catalog", 0.08), lookup("archive", 0.05))
        with client.span("summarize", "LLM") as usage:
            await asyncio.sleep(0.03)
            usage.update(input_tokens=sum(len(doc.split()) for doc in documents), output_tokens=4)

    asyncio.run(research())

if client.dropped:
    raise SystemExit(f"Export failed: {client.stats['reasons']}. Check the server and TRACELOCAL_KEY.")
print("Open research > Execution. Both lookups overlap; summarize starts after both finish.")
