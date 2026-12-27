import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";
import { Integrations, sources, type Source } from "./Integrations";

type Run = { trace_id: string; name: string; start: number; end: number; failed: boolean };
type Trace = Run & { count: number; tokens: number; source: Source | "other" };
type Entry = {role: "user" | "assistant" | "arguments" | "result"; body: unknown};
type Span = Run & { parent: string; id: string; kind: string; input: number; output: number; content?: Entry[]; expires?: number };
const ms = (r: Run) => `${((r.end - r.start) / 1000).toFixed(2)} ms`;

function tree(spans: Span[]) {
  const children = new Map<string, Span[]>();
  const seen = new Set<string>();
  const ids = new Set(spans.map(s => s.id));
  for (const s of spans) {
    if (!children.has(s.parent)) children.set(s.parent, []);
    children.get(s.parent)!.push(s);
  }
  const result: [Span, number][] = [];
  for (const root of [...spans.filter(s => !ids.has(s.parent)), ...spans]) {
    const stack: [Span, number][] = [[root, 0]];
    while (stack.length) {
      const [span, depth] = stack.pop()!;
      if (seen.has(span.id)) continue;
      seen.add(span.id);
      result.push([span, depth]);
      for (const child of [...(children.get(span.id) ?? [])].reverse())
        stack.push([child, depth + 1]);
    }
  }
  return result;
}

function Overview({ traces }: { traces: Trace[] }) {
  const durations = traces.map(t => t.end - t.start).sort((a, b) => a - b);
  const p95 = durations[Math.ceil(durations.length * .95) - 1];
  const failed = traces.filter(t => t.failed).length;
  return <section aria-label="Recent trace overview">
    <div className="heading"><h1>Trace explorer</h1><small>Latest {traces.length} of up to 100 traces · Refreshes every 2s</small></div>
    <dl className="metrics">
      <div><dt>Traces</dt><dd>{traces.length}</dd></div>
      <div><dt>Failed traces</dt><dd className={failed ? "error" : ""}>{failed}</dd></div>
      <div><dt>P95 latency</dt><dd>{p95 === undefined ? "—" : `${(p95 / 1000).toFixed(1)} ms`}</dd></div>
      <div><dt>Reported tokens</dt><dd>{traces.reduce((sum, t) => sum + t.tokens, 0).toLocaleString()}</dd></div>
    </dl>
  </section>;
}

function Conversation({ spans, inspect }: { spans: Span[]; inspect: (id: string) => void }) {
  const entries = spans.flatMap(span => (span.content ?? []).map(entry => ({
    ...entry, span, time: ["user", "arguments"].includes(entry.role) ? span.start : span.end
  }))).sort((a,b) => a.time - b.time);
  if (!entries.length) return <section className="profile"><strong>No retained messages</strong>
    <p>Content may be off, expired, or unavailable from this provider. Enable redacted capture for a new session in Integrations or use the Python SDK.</p></section>;
  return <>
    <p>Redacted locally · Entries expire 24 hours after receipt</p>
    {entries.map(({span, role, body}, i) => {
      const tool = role === "arguments" || role === "result";
      const value = typeof body === "string" ? body : JSON.stringify(body, null, 2);
      return <section className={`entry ${role}`} key={span.id + i}>
        <button onClick={() => inspect(span.id)} title="Inspect span">{span.name} · {span.id.slice(0, 6)} ↗</button>
        {tool ? <details open><summary>Tool {role}</summary><pre>{value}</pre></details>
          : <><strong>{role === "user" ? "User" : "Assistant"}</strong><div>{value}</div></>}
      </section>;
    })}
  </>;
}

function Waterfall({ trace, spans }: { trace: Trace; spans: Span[] }) {
  const [active, setActive] = useState("");
  const [tab, setTab] = useState("Execution");
  const [all, setAll] = useState(false);
  const full = tree(spans);
  const simple = full.filter(([s]) => s.failed || s.content || !s.parent || (s.kind && s.kind !== "other"));
  const ordered = all || !simple.length ? full : simple;
  const focus = ordered.find(([s]) => s.id === active)?.[0] ?? ordered[0]?.[0];
  const percent = (t: number) => `${100 * t / Math.max(1, trace.end - trace.start)}%`;
  return <article>
    <small>EXECUTION · {trace.trace_id}</small>
    <h2>{trace.name} <em>{ms(trace)}</em></h2>
    <p>{trace.count} spans · {trace.tokens.toLocaleString()} reported tokens</p>
    {trace.count > 2000 && <p>Showing the first 2,000 spans.</p>}
    <div className="tabs">
      {["Execution", "Conversation", "JSON"].map(name =>
        <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>{name}</button>)}
    </div>
    {tab === "Conversation" ? <Conversation spans={spans} inspect={id => {setActive(id); setTab("Execution");}} />
      : tab === "JSON" ? <details open><summary>Trace and retained spans</summary><pre className="json">{JSON.stringify({trace, spans}, null, 2)}</pre></details>
      : <>
    {simple.length > 0 && simple.length < full.length && <label><input type="checkbox" checked={all} onChange={e => setAll(e.target.checked)} /> Show {full.length - simple.length} internal spans</label>}
    <div className="labels"><span>Operation</span><span>Timeline</span><span>Duration</span></div>
    {ordered.map(([s, depth]) =>
      <button className="row" key={s.id} onClick={() => setActive(s.id)} aria-pressed={focus === s}>
        <span style={{paddingLeft: Math.min(depth, 5) * 8}}>
          <strong className={s.failed ? "error" : ""}>{depth > 0 && "↳ "}{s.name}{s.failed && " · failed"}</strong>
          <small>{s.kind || "other"} · {s.input} in / {s.output} out</small>
        </span>
        <span className="track"><i style={{left: percent(s.start - trace.start), width: percent(s.end - s.start), background: s.failed ? "#cc4450" : undefined}} /></span>
        <code>{ms(s)}</code>
      </button>)}
    {focus && <section className="inspector">
      <small>SPAN DETAILS</small>
      <strong>{focus.name}</strong> · {focus.kind || "other"} · {focus.failed ? "Failed" : "No error reported"}
      <dl>
        <div><dt>Span ID</dt><dd><code>{focus.id}</code></dd></div>
        <div><dt>Parent</dt><dd><code>{focus.parent || "Root"}</code></dd></div>
        <div><dt>Start offset</dt><dd>{((focus.start - trace.start) / 1000).toFixed(2)} ms</dd></div>
        <div><dt>Duration</dt><dd>{ms(focus)}</dd></div>
      </dl>
      <details><summary>Span JSON</summary><pre className="json">{JSON.stringify(focus, null, 2)}</pre></details>
    </section>}
    </>}
  </article>;
}

const launchCode = new URLSearchParams(location.hash.slice(1)).get("launch");
if (launchCode !== null) history.replaceState(null, "", location.pathname);
const sessionName = "tracelocal.session";

function App() {
  const [key, setKey] = useState(() => launchCode ? "" : sessionStorage.getItem(sessionName) ?? "");
  const [connecting, setConnecting] = useState(Boolean(launchCode));
  const [error, setError] = useState("");
  const [traces, setTraces] = useState<Trace[]>([]);
  const [selected, select] = useState("");
  const [spans, setSpans] = useState<Span[]>([]);
  const [filter, setFilter] = useState("");
  const [failedOnly, setFailedOnly] = useState(false);
  const [setup, setSetup] = useState(false);
  const [activity, setActivity] = useState([]);
  const [source, setSource] = useState("");
  const matches = (t: Trace) => (!failedOnly || t.failed) &&
    (!source || t.source === source) &&
    `${t.name} ${t.trace_id}`.toLowerCase().includes(filter.trim().toLowerCase());
  const visible = traces.filter(matches);
  const current = visible.find(t => t.trace_id === selected) ?? visible[0];
  useEffect(() => {
    if (!launchCode) return;
    async function signIn() {
      try {
        const response = await fetch("/api/v1/launch", {
          method: "POST", cache: "no-store", redirect: "error",
          headers: {"x-tracelocal-launch": launchCode!}
        });
        if (!response.ok) throw Error();
        const token = await response.text();
        sessionStorage.setItem(sessionName, token);
        setKey(token);
      } catch {
        setError("Automatic sign-in failed. The launch link may have expired or already been used.");
      } finally {
        setConnecting(false);
      }
    }
    signIn();
  }, []);
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: number;
    async function read(path = "") {
      const response = await fetch("/api/v1/" + path, {
        signal, headers: {"x-tracelocal-key": key}, cache: "no-store"
      });
      if (response.status === 401) {
        sessionStorage.removeItem(sessionName);
        setKey("");
        setTraces([]);
        setActivity([]);
        throw Error("The local key is invalid or the server restarted. Use the newly opened dashboard.");
      }
      if (!response.ok) throw Error("Cannot read traces.");
      return response.json();
    }
    async function refresh() {
      try {
        if (setup) {
          const stats = await read("integrations");
          if (!signal.aborted) setActivity(stats);
        } else {
          const runs: Trace[] = await read("traces");
          const results = runs.filter(matches);
          const id = results.find(t => t.trace_id === selected)?.trace_id ?? results[0]?.trace_id;
          const detail = id ? await read("traces/" + id) : [];
          for (const span of detail) if (span.content) span.content = JSON.parse(span.content);
          if (!signal.aborted) {
            setTraces(runs);
            setSpans(detail);
          }
        }
        if (!signal.aborted) setError("");
      } catch (e) {
        if (!signal.aborted) { setSpans([]); setError((e as Error).message); }
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, 2000);
    }
    refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [key, selected, failedOnly, filter, setup, source]);
  return <>
    <header><b>TraceLocal</b>
      {key && <nav>
        <button aria-pressed={!setup} onClick={() => setSetup(false)}>Explorer</button>
        <button aria-pressed={setup} onClick={() => setSetup(true)}>Integrations</button>
      </nav>}
      <span>Localhost · Metadata by default</span></header>
    {error && <p role="alert" className="error">{error}</p>}
    {connecting ? <p role="status">Connecting to TraceLocal…</p> : !key ? <form onSubmit={e => {
      e.preventDefault();
      setKey(String(new FormData(e.currentTarget).get("key")).trim());
    }}>
      <h2>Open trace explorer</h2>
      <p>Use the tab opened by TraceLocal.command for automatic sign-in. To connect manually, enter your local key from Integrations or TRACELOCAL_KEY.</p>
      <input type="password" name="key" aria-label="Local key" required autoComplete="off" />
      <button>Connect</button>
    </form> : setup ? <Integrations activity={activity} localKey={key} /> : <main>
      <Overview traces={traces} />
      <aside>
        <h2>Recent traces</h2>
        <input type="search" placeholder="Filter latest 100 by name or ID" aria-label="Filter traces" value={filter} onChange={e => setFilter(e.target.value)} />
        <select aria-label="Source" value={source} onChange={e => setSource(e.target.value)}>
          <option value="">All sources</option>
          {Object.entries(sources).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          <option value="other">Other / SDK</option>
        </select>
        <label><input type="checkbox" checked={failedOnly} onChange={e => setFailedOnly(e.target.checked)} /> Failed only</label>
        {visible.map(t =>
          <button key={t.trace_id} aria-pressed={current === t} onClick={() => select(t.trace_id)}>
            <strong>{t.name}</strong><em>{ms(t)}</em>
            {t.source !== "other" && <small>{sources[t.source]}</small>}
            <small className={t.failed ? "error" : ""}>{t.failed ? "Failed" : "No errors"} · {new Date(t.start / 1000).toLocaleString()}</small>
          </button>)}
      </aside>
      {current ? <Waterfall key={current.trace_id} trace={current} spans={spans.filter(s => s.trace_id === current.trace_id)} />
        : traces.length ? <article><h2>No matching traces</h2><p>Clear the search or change the failure filter.</p></article>
        : <article><h2>Waiting for traces</h2><p>Run the Python example or send OTLP to this server. Refreshes every two seconds.</p></article>}
    </main>}
  </>;
}

createRoot(document.getElementById("root")!).render(<App />);
