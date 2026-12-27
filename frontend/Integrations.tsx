import { useState } from "react";
import { KeyActions, scopedKey, type Policy } from "./Access";
import { tag, type Release } from "./Projects";

export const sources = { copilot: "GitHub Copilot CLI", claude: "Claude Code" };
export type Source = keyof typeof sources;
type Activity = { source: Source; count: number; received: number };

function command(source: Source, capture: boolean, release?:Release) {
  const endpoint = `http://127.0.0.1:${location.port || "80"}`;
  const flags = source === "copilot" ? `export COPILOT_OTEL_ENABLED=true
export COPILOT_OTEL_EXPORTER_TYPE=otlp-http
export OTEL_SERVICE_NAME=github-copilot
export OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=${capture ? "SPAN_ONLY" : "NO_CONTENT"}` :
    `export CLAUDE_CODE_ENABLE_TELEMETRY=1
export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1
export OTEL_TRACES_EXPORTER=otlp
export OTEL_LOGS_EXPORTER=none OTEL_METRICS_EXPORTER=none
export OTEL_LOG_USER_PROMPTS=${+capture} OTEL_LOG_TOOL_DETAILS=${+capture}
export OTEL_LOG_TOOL_CONTENT=${+capture} OTEL_LOG_RAW_API_BODIES=0
export OTEL_LOG_ASSISTANT_RESPONSES=0`;
  return `bash -c '
set -eu
key="\${${capture ? "TRACELOCAL_CAPTURE_KEY" : "TRACELOCAL_KEY"}:-}"
if [[ -z "$key" ]]; then
  read -rsp "TraceLocal key: " key
  echo
fi
unset OTEL_EXPORTER_OTLP_TRACES_HEADERS OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
unset OTEL_EXPORTER_OTLP_METRICS_ENDPOINT OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
unset OTEL_EXPORTER_OTLP_METRICS_HEADERS OTEL_EXPORTER_OTLP_LOGS_HEADERS
session_id=$(openssl rand -hex 16)
export OTEL_RESOURCE_ATTRIBUTES="\${OTEL_RESOURCE_ATTRIBUTES:+$OTEL_RESOURCE_ATTRIBUTES,}tracelocal.session=$session_id${release ? `,tracelocal.project=${release.project},deployment.environment.name=${release.environment},service.version=${release.version}` : ""}"
export OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint}
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_HEADERS="x-tracelocal-key=$key${capture ? ",x-tracelocal-capture=redacted" : ""}"
unset key TRACELOCAL_KEY TRACELOCAL_CAPTURE_KEY TRACELOCAL_ADMIN_KEY TRACELOCAL_GATEWAY_KEY TRACELOCAL_READ_KEY
${flags}
exec ${source}
'`;
}

export function Integrations({ activity, localKey, policy, catalog }: { activity: Activity[]; localKey: string; policy: Policy; catalog: Release[] }) {
  const [release, setRelease] = useState("");
  const [source, choose] = useState<Source>("copilot");
  const [message, setMessage] = useState("");
  const [test, setTest] = useState("");
  const [capture, setCapture] = useState(false);
  const launch = command(source,capture,catalog.find(r=>tag(r)===release));
  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage(label + " copied.");
    } catch {
      setMessage("Clipboard unavailable. Copy the command manually.");
    }
  }
  async function probe() {
    setTest("Checking…");
    try {
      const result = await fetch("/v1/traces", {
        method: "POST", body: new Uint8Array(),
        headers: { "content-type": "application/x-protobuf", "x-tracelocal-key": await scopedKey(localKey,"ingest") }
      });
      setTest(result.ok ? "Collector accepted the key" : `Collector returned ${result.status}`);
    } catch {
      setTest("Collector unavailable");
    }
  }
  return <main className="integrations">
    <section className="heading"><h1>Integrations</h1>
      <div><small role="status">{test}</small><button onClick={probe}>Test local collector</button></div>
    </section>
    <aside>
      <h2>Coding assistants</h2>
      {(Object.keys(sources) as Source[]).map(id => {
        const item = activity.find(a => a.source === id);
        return <button key={id} aria-pressed={source === id} onClick={() => {choose(id); setCapture(false); setMessage("");}}>
          <strong>{sources[id]}</strong>
          <small>{item ? `${item.count.toLocaleString()} ${item.count === 1 ? "trace" : "traces"} received` : "No traces received"}</small>
          {item && <small>Last span · {new Date(item.received * 1000).toLocaleString()}</small>}
        </button>;
      })}
      <p>Retained traces · {policy.days} days. Refreshes every 2s.</p>
      <p>{policy.keychain ? "Ingestion and gateway keys use macOS Keychain." : "Runtime keys rotate on restart unless configured externally."}</p>
      <details><summary>Read-only API access</summary>
        <p>This key can read retained traces and messages. Do not give it to exporters.</p>
        <KeyActions session={localKey} scope="read" />
      </details>
    </aside>
    <article>
      <small>OTLP / HTTP · PROTOBUF{source === "claude" && " · BETA TRACING"}</small>
      <h2>{sources[source]}</h2>
      <p>Connect one new terminal session. Your saved settings won’t change.</p>
      <select aria-label="Agent release" value={release} onChange={e=>setRelease(e.target.value)}>
        <option value="">No project labels</option>
        {catalog.map(r=><option key={tag(r)}>{tag(r)}</option>)}
      </select>
      <section className="profile">
        <label><input type="checkbox" disabled={!policy.capture} checked={capture} onChange={e => {setCapture(e.target.checked); setMessage("");}} />
          Include redacted messages and tool calls · 24 hours</label>
        <small>{!policy.capture ? "Metadata only is enforced. To permit redacted capture, stop the server and relaunch with --allow-redacted." : capture ? "Raw content can reach the local collector before filtering. Redaction can miss sensitive text. SQLite is not encrypted by TraceLocal." : "Metadata only. Enable before copying the command to inspect future messages."}</small>
        <small>Check managed telemetry settings first: they can override capture and destinations. Model requests still go to your configured provider.</small>
      </section>
      <ol>
        <li><strong>Start in your project terminal</strong>
          <p>Paste and run the launch command. It does not contain your key.</p>
          <div className="actions"><button onClick={() => copy(launch, "Command")}>Copy launch command</button></div>
          <details key={source}><summary>Review command</summary><pre>{launch}</pre></details>
        </li>
        <li><strong>Authenticate if prompted</strong>
          <p>Paste the key at the hidden “TraceLocal key” prompt, then press Enter.</p>
          <KeyActions key={String(capture)} session={localKey} scope={capture ? "capture" : "ingest"} />
        </li>
        <li><strong>Run a task</strong>
          <p>Check the last span time here, then filter Explorer by {sources[source]}.</p>
        </li>
      </ol>
      <small role="status">{message}</small>
    </article>
  </main>;
}
