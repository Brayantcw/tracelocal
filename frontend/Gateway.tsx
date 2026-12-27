import { useState } from "react";

export const providers = { ollama: "Ollama", lmstudio: "LM Studio" };
export type Provider = keyof typeof providers;
export type RequestMetrics = {
  model: string; stream: boolean; status: number; first_ms: number | null; usage_reported: boolean;
};
type Model = {
  source: Provider; model: string; requests: number; failures: number; streams: number;
  usage_reports: number; input: number; output: number; latency_ms: number; first_ms: number | null; tokens_per_second: number | null;
};
export type GatewayData = { port: number | null; models: Model[] };
const metric = (n: number | null, unit: string) => n === null ? "—" : `${n.toFixed(1)} ${unit}`;

export function Gateway({data, localKey, explore}: {
  data: GatewayData; localKey: string; explore: (provider: Provider) => void;
}) {
  const [message, setMessage] = useState("");
  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage(label + " copied");
    } catch {
      setMessage("Clipboard unavailable. Use your configured key and the base URL below.");
    }
  }
  return <main className="gateway">
    <section className="heading"><h1>Local AI gateway</h1>
      <small>{data.port ? `Listening on 127.0.0.1:${data.port}` : "Gateway off"}</small>
    </section>
    <article>
      <h2>Connect an OpenAI-compatible client</h2>
      {data.port ? <>
        <p>Set the base URL and use your local TraceLocal key as the API key. No TraceLocal SDK required.</p>
        {Object.entries(providers).map(([id, name]) => {
          const url = `http://127.0.0.1:${data.port}/${id}/v1`;
          return <section className="endpoint" key={id}>
            <strong>{name}</strong><code>{url}</code>
            <button onClick={() => copy(url, name + " URL")}>Copy URL</button>
          </section>;
        })}
        <div className="actions">
          <button onClick={() => copy(localKey, "Local key")}>Copy local key</button>
          <small role="status">{message}</small>
        </div>
        <p>Only requests routed through these URLs are measured. The gateway processes content in memory and stores metadata only. Provider logging is separate.</p>
      </> : <p>Start TraceLocal with <code>./TraceLocal.command --gateway</code> or add <code>--gateway-port 4320</code> to the server command.</p>}
    </article>
    <article>
      <h2>Model performance</h2>
      <p>Latest 1,000 gateway requests · totals and average timings by model</p>
      {data.models.length === 0 && <p className="profile">No model requests yet. Send a chat completion or embedding to a gateway URL.</p>}
      {data.models.map(m => <section key={`${m.source}:${m.model}`} className="model">
        <div className="heading"><strong>{providers[m.source]} · {m.model}</strong>
          <button onClick={() => explore(m.source)}>Explore {providers[m.source]} traces</button>
        </div>
        <dl>
          <div><dt>Requests</dt><dd>{m.requests}</dd></div>
          <div><dt>Streams</dt><dd>{m.streams}</dd></div>
          <div><dt>Failed</dt><dd className={m.failures ? "error" : ""}>{m.failures}</dd></div>
          <div><dt>Reported tokens</dt><dd>{m.usage_reports ? `${m.input.toLocaleString()} in / ${m.output.toLocaleString()} out` : "Not reported"}</dd></div>
          <div><dt>Latency</dt><dd>{metric(m.latency_ms, "ms")}</dd></div>
          <div><dt>First text</dt><dd>{metric(m.first_ms, "ms")}</dd></div>
          <div><dt>Output speed</dt><dd>{metric(m.tokens_per_second, "tok/s")}</dd></div>
        </dl>
      </section>)}
      <small>First text measures the first non-empty streamed text delta. Speed includes request latency. Missing measurements appear as —. For stream usage, request stream_options.include_usage.</small>
    </article>
  </main>;
}
