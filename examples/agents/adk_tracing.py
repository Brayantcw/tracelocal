"""Send Google ADK's built-in OpenTelemetry spans to TraceLocal. No TraceLocal SDK needed."""
import asyncio
import os

from google.adk.runners import InMemoryRunner
from google.genai import types
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor


def run(agent, *messages):
    """Send each message to the agent as one turn of the same session."""
    capture = os.environ.get("TRACELOCAL_CAPTURE_KEY")
    key = capture or os.environ.get("TRACELOCAL_KEY")
    if not key:
        raise SystemExit("Set TRACELOCAL_KEY, or TRACELOCAL_CAPTURE_KEY to include messages (see README.md)")
    headers = {"x-tracelocal-key": key}
    if capture:
        # ADK leaves messages out of its spans unless both settings are present.
        headers["x-tracelocal-capture"] = "redacted"
        os.environ.setdefault("OTEL_SEMCONV_STABILITY_OPT_IN", "gen_ai_latest_experimental")
        os.environ.setdefault("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", "SPAN_ONLY")
    port = os.environ.get("TRACELOCAL_PORT", "4318")
    provider = TracerProvider()
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(
        endpoint=f"http://127.0.0.1:{port}/v1/traces", headers=headers)))
    trace.set_tracer_provider(provider)
    try:
        asyncio.run(_chat(agent, messages))
    finally:
        provider.shutdown()


async def _chat(agent, messages):
    runner = InMemoryRunner(agent=agent, app_name="tracelocal_examples")
    session = await runner.session_service.create_session(app_name=runner.app_name, user_id="local")
    for message in messages:
        print("User:", message)
        content = types.Content(role="user", parts=[types.Part(text=message)])
        async for event in runner.run_async(user_id="local", session_id=session.id, new_message=content):
            for part in (event.content.parts if event.content else None) or []:
                if part.function_call:
                    print(f"  calls {part.function_call.name}({part.function_call.args})")
                elif part.text:
                    print(f"{event.author}: {part.text.strip()}")
    print("TraceLocal session:", session.id[:8])
