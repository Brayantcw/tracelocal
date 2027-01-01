import { useState, type ReactNode } from "react";
import { copyText, scopedKey } from "./Access";

const port = location.port || "80";
const clientPort = port === "4318" ? "" : `port=${port}, `;
const exporter = `from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
trace.set_tracer_provider(provider)
`;
const frameworks = {
  "Google ADK": { otel: true, install: "pip install opentelemetry-exporter-otlp-proto-http",
    code: () => exporter + "\n# Run your ADK agent as usual, then:\nprovider.shutdown()" },
  LangGraph: { otel: false, install: "pip install -e './sdk/python[langgraph]'   # from the TraceLocal folder",
    code: (messages: boolean) => `import uuid
from tracelocal import Client
from tracelocal.langgraph import stream

with Client(${clientPort}names="*", models="*", ${messages ? 'capture="redacted", ' : ""}session_id=uuid.uuid4()) as client:
    for part in stream(graph, inputs, client=client):
        pass` },
  Python: { otel: false, install: "pip install -e ./sdk/python   # from the TraceLocal folder",
    code: (messages: boolean) => `from tracelocal import Client

with Client(${clientPort}names="*"${messages ? ', capture="redacted"' : ""}) as client:
    @client.trace("lookup", "TOOL")
    def lookup(query): ...

    with client.span("my agent", "AGENT")${messages ? " as run" : ""}:
        answer = lookup("What changed?")${messages ? '\n        run.update(user="What changed?", assistant=answer)' : ""}` },
  "Other OpenTelemetry": { otel: true, install: "pip install opentelemetry-exporter-otlp-proto-http", code: () => exporter },
};
type Framework = keyof typeof frameworks;

export function AgentSetup({ session, children }: { session: string; children?: ReactNode }) {
  const [framework, choose] = useState<Framework>("Google ADK");
  const [messages, include] = useState(false);
  const [notice, setNotice] = useState("");
  const { otel, install, code: snippet } = frameworks[framework];
  const code = snippet(messages);
  const origin = `http://127.0.0.1:${port}`;
  const setup = (key: string) => otel
    ? [`export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${origin}/v1/traces`,
      `export OTEL_EXPORTER_OTLP_TRACES_HEADERS=x-tracelocal-key=${key}${messages ? ",x-tracelocal-capture=redacted" : ""}`,
      ...(messages ? ["export OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY", "export OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental"] : [])].join("\n")
    : `export ${messages ? "TRACELOCAL_CAPTURE_KEY" : "TRACELOCAL_KEY"}=${key}`;
  async function copy(value: string | Promise<string>, label: string) {
    try { await copyText(value); setNotice(`${label} copied.`); }
    catch { setNotice("Could not copy. Check your session and try again."); }
  }
  return <>
    <p>Collector listening at <code>{origin}</code>. Run your agent on this Mac, then check Runs for its first trace.</p>
    <div className="choices">{(Object.keys(frameworks) as Framework[]).map(name =>
      <button key={name} aria-pressed={framework === name} onClick={() => { choose(name); setNotice(""); }}>{name}</button>)}</div>
    <label><input type="checkbox" checked={messages} onChange={e => { include(e.target.checked); setNotice(""); }} />Include messages</label>
    <small>{messages ? "Questions, answers and tool results are saved on this Mac for 24 hours. Emails and keys are hidden where detected, but some private text can get through."
      : "Only names, timing, status, error reasons and token counts are sent."}</small>
    <ol className="setup">
      <li><strong>Install</strong><pre>{install}</pre></li>
      <li><strong>In the terminal where your agent runs</strong><pre>{setup("••••••••")}</pre>
        <small>The key changes when TraceLocal restarts.</small></li>
      <li><strong>In your code</strong><pre>{code}</pre></li>
    </ol>
    <div className="bar">
      <button className="primary" onClick={() => copy(scopedKey(session, messages ? "capture" : "ingest").then(setup), "Terminal setup, including your key,")}>Copy terminal setup with key</button>
      <button className="cta" onClick={() => copy(code, "Code")}>Copy code</button>
      {children}
      <small role="status">{notice}</small>
    </div>
  </>;
}
