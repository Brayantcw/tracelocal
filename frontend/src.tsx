import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { Graph } from "./Graph";
import { Projects, Compare, ReleaseFilters, labelsQuery, tag, unfiltered, type Release, type Comparison } from "./Projects";
import type { Policy } from "./Access";
import { Analytics, type Report, type View } from "./Analytics";
import { Gateway, providers, type GatewayData, type RequestMetrics } from "./Gateway";
import { EventInspector, Timeline, filteredEvents, type EventSpan, type GraphEvent } from "./LangGraph";
import "./style.css";
import { Integrations, sources as assistants } from "./Integrations";

const sources = { ...assistants, ...providers };
type Source = keyof typeof sources;

type Run = { trace_id: string; name: string; start: number; end: number; failed: boolean };
export type Trace = Run & Partial<Release> & { count: number; tokens: number; source: Source | "other"; session_id?: string };
type Session = Pick<Trace, "name" | "start" | "end" | "count" | "tokens" | "source"> & {session_id: string; failures: number};
type Entry = {role: "user" | "assistant" | "arguments" | "result"; body: unknown};
export type Span = Run & { parent: string; id: string; kind: string; input: number; output: number; content?: Entry[]; expires?: number; graph?: GraphEvent; gateway?: RequestMetrics; model?: string };
const shortId = (session: string) => session.split("-")[1].slice(0, 8);
const plural = (n: number, noun: string) => `${n.toLocaleString()} ${noun}${n === 1 ? "" : "s"}`;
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

type Inspect = (span: string, trace: string) => void;

function Thread({ session, turns, spans, inspect }: { session: Session; turns: Trace[]; spans: Span[]; inspect: Inspect }) {
  return <article className="history">
    <small>SESSION · {session.session_id.split("-")[1]}</small>
    <h2>{session.name}</h2>
    <p>{plural(session.count, "trace")} · {session.tokens.toLocaleString()} reported tokens · {session.failures} failed · Started {new Date(session.start / 1000).toLocaleString()}</p>
    {session.count > turns.length && turns.length > 0 && <p>Showing the latest {turns.length} traces.</p>}
    {turns.length > 0 && !spans.length && <section className="profile"><strong>No retained messages</strong>
      <p>Traces are listed below without their text. To keep messages for 24 hours, turn on redacted capture in Integrations before starting a session.</p></section>}
    {turns.map((t, i) => {
      const retained = spans.filter(s => s.trace_id === t.trace_id);
      return <section key={t.trace_id} className="turn">
        <div className="heading"><h3>{session.count - turns.length + i + 1}. {t.name} {t.failed && <span className="error">· Failed</span>}</h3>
          <button onClick={() => inspect("", t.trace_id)}>Open trace</button></div>
        <small>{new Date(t.start / 1000).toLocaleString()} · {ms(t)} · {t.tokens.toLocaleString()} reported tokens</small>
        {retained.length > 0 && <Conversation spans={retained} inspect={inspect} />}
      </section>;
    })}
  </article>;
}

function Conversation({ spans, inspect }: { spans: Span[]; inspect: Inspect }) {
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
      return <section className={`entry ${role}`} key={span.trace_id + span.id + i}>
        <button onClick={() => inspect(span.id, span.trace_id)} title="Inspect span">{span.name} · {span.id.slice(0, 6)} ↗</button>
        {tool ? <details open><summary>Tool {role}</summary><pre>{value}</pre></details>
          : <><strong>{role === "user" ? "User" : "Assistant"}</strong><div>{value}</div></>}
      </section>;
    })}
  </>;
}

function Debugger({ trace, spans, initial }: { trace: Trace; spans: Span[]; initial: string }) {
  const [active, setActive] = useState(initial);
  const [tab, setTab] = useState("Graph");
  const [all, setAll] = useState(false);
  const [eventId, setEventId] = useState("");
  const [eventFilter, setEventFilter] = useState("all");
  const events = useMemo(() => spans.filter((s): s is EventSpan => !!s.graph).sort((a,b) => a.graph.sequence - b.graph.sequence), [spans]);
  const matching = filteredEvents(events, eventFilter);
  const event = matching.find(s => s.id === eventId) ?? matching[0];
  const full = useMemo(() => tree(spans.filter(s => !s.graph)), [spans]);
  const simple = useMemo(() => full.filter(([s]) => s.failed || s.content || !s.parent ||
    (s.kind && s.kind !== "other" && !(s.kind === "chain" && s.name === "operation"))), [full]);
  const ordered = all || !simple.length ? full : simple;
  const index = Math.max(0, ordered.findIndex(([s]) => s.id === active));
  const offset = Math.floor(index / 100) * 100;
  const focus = ordered[index]?.[0];
  const percent = (t: number) => `${100 * t / Math.max(1, trace.end - trace.start)}%`;
  return <><article>
    <small>EXECUTION · {trace.trace_id}</small>
    <h2>{trace.name} <em>{ms(trace)}</em></h2>
    <p>{trace.count - events.length} {trace.count - events.length === 1 ? "span" : "spans"}{events.length > 0 && ` · ${events.length} graph events`} · {focus?.gateway && !focus.gateway.usage_reported ? "Usage not reported" : `${trace.tokens.toLocaleString()} reported tokens across spans`}</p>
    {trace.count > 2000 && <p>Showing the first 2,000 spans.</p>}
    <div className="tabs">
      {["Graph", ...(events.length ? ["LangGraph"] : []), "Execution", "Conversation", "JSON"].map(name =>
        <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>{name}</button>)}
    </div>
    {tab === "LangGraph" ? <Timeline events={events} visible={matching} filter={eventFilter}
      setFilter={setEventFilter} start={trace.start} selected={event} inspect={setEventId} />
      : tab === "Conversation" ? <Conversation spans={spans} inspect={id => {setActive(id); setTab("Graph");}} />
      : tab === "JSON" ? <details open><summary>Trace and retained spans</summary><pre className="json">{JSON.stringify({trace, spans}, null, 2)}</pre></details>
      : <>
    {simple.length > 0 && simple.length < full.length && <label><input type="checkbox" checked={all} onChange={e => setAll(e.target.checked)} /> Show {full.length - simple.length} internal spans</label>}
    {tab === "Graph" ? (ordered.length > 0 && <Graph key={String(all)} ordered={ordered} active={focus.id} inspect={setActive} />) : <>
    {ordered.length > 100 && <div className="tabs">
      <button disabled={!offset} onClick={() => setActive(ordered[offset-100][0].id)}>Previous</button>
      <small>{offset+1}–{Math.min(offset+100, ordered.length)} of {ordered.length}</small>
      <button disabled={offset+100 >= ordered.length} onClick={() => setActive(ordered[offset+100][0].id)}>Next</button>
    </div>}
    <div className="labels"><span>Operation</span><span>Timeline</span><span>Duration</span></div>
    {ordered.slice(offset, offset+100).map(([s, depth]) =>
      <button className="row" key={s.id} onClick={() => setActive(s.id)} aria-pressed={focus === s}>
        <span style={{paddingLeft: Math.min(depth, 5) * 8}}>
          <strong className={s.failed ? "error" : ""}>{depth > 0 && "↳ "}{s.name}{s.failed && " · failed"}</strong>
          <small>{s.kind || "other"} · {s.input} in / {s.output} out</small>
        </span>
        <span className="track"><i style={{left: percent(s.start - trace.start), width: percent(s.end - s.start), background: s.failed ? "#cc4450" : undefined}} /></span>
        <code>{ms(s)}</code>
      </button>)}
    </>}
    </>}
  </article>
    {tab === "LangGraph" ? event && <EventInspector events={events} selected={event} /> : focus && <aside className="inspector">
      <small>SPAN INSPECTOR</small>
      <strong>{focus.name}</strong>
      {focus.model && <p>{focus.model}</p>}
      {focus.gateway && <section className="profile">
        <strong>{focus.gateway.model}</strong>
        <p>HTTP {focus.gateway.status} · {focus.gateway.stream ? "Streaming" : "JSON"}</p>
        {focus.gateway.first_ms !== null && <p>First text: {focus.gateway.first_ms.toFixed(1)} ms</p>}
        {!focus.gateway.usage_reported && <small>Usage not reported</small>}
        <small>Gateway · metadata only</small>
      </section>}
      <p className={focus.failed ? "error" : ""}>{focus.kind || "other"} · {focus.failed ? "Failed" : "No error reported"}</p>
      <dl>
        <div><dt>Span ID</dt><dd><code>{focus.id}</code></dd></div>
        <div><dt>Parent</dt><dd><code>{focus.parent || "Root"}</code></dd></div>
        <div><dt>Start offset</dt><dd>{((focus.start - trace.start) / 1000).toFixed(2)} ms</dd></div>
        <div><dt>Duration</dt><dd>{ms(focus)}</dd></div>
        <div><dt>Input tokens</dt><dd>{focus.gateway && !focus.gateway.usage_reported ? "—" : focus.input.toLocaleString()}</dd></div>
        <div><dt>Output tokens</dt><dd>{focus.gateway && !focus.gateway.usage_reported ? "—" : focus.output.toLocaleString()}</dd></div>
      </dl>
      {focus.content?.map((entry, i) => <details key={focus.id+i} open>
        <summary>{entry.role}</summary>
        <pre>{typeof entry.body === "string" ? entry.body : JSON.stringify(entry.body, null, 2)}</pre>
      </details>)}
      <details><summary>Span JSON</summary><pre className="json">{JSON.stringify(focus, null, 2)}</pre></details>
    </aside>}
  </>;
}

const launchCode = new URLSearchParams(location.hash.slice(1)).get("launch");
if (launchCode !== null) history.replaceState(null, "", location.pathname);
const sessionName = "tracelocal.session";

function App() {
  const [key, setKey] = useState(() => launchCode ? "" : sessionStorage.getItem(sessionName) ?? "");
  const [connecting, setConnecting] = useState(Boolean(launchCode));
  const [policy, setPolicy] = useState<Policy>();
  const [error, setError] = useState("");
  const [traces, setTraces] = useState<Trace[]>([]);
  const [selected, select] = useState("");
  const [spans, setSpans] = useState<Span[]>([]);
  const [filter, setFilter] = useState("");
  const [failedOnly, setFailedOnly] = useState(false);
  const [page, setPage] = useState("Explorer");
  const [groups, setGroups] = useState<Session[]>([]);
  const [session, setSession] = useState("");
  const [chat, setChat] = useState(false);
  const [creating, setCreating] = useState(false);
  const [initial, setInitial] = useState("");
  const sessions = page === "Sessions";
  const group = groups.find(g => g.session_id === session) ?? groups[0];
  const turns = useMemo(() => sessions ? [...traces].reverse() : [], [sessions, traces]);
  const [activity, setActivity] = useState([]);
  const [gateway, setGateway] = useState<GatewayData>();
  const [report, setReport] = useState<Report>();
  const [view, setView] = useState<View>({hours:24,source:"",failed:false,labels:unfiltered});
  const [catalog,setCatalog] = useState<Release[]>([]);
  const [labels,setLabels] = useState(unfiltered);
  const [baseline,pin] = useState<Trace>();
  const [comparison,compare] = useState<Comparison>();
  const [interval, setIntervalView] = useState<{start:number; end:number; page:number}>();
  const [more, setMore] = useState(false);
  const [retry, setRetry] = useState(0);
  const [source, setSource] = useState("");
  const matches = (t: Trace) => (sessions || !!interval || ((!failedOnly || t.failed) &&
    (!source || t.source === source) &&
    `${t.name} ${t.trace_id}`.toLowerCase().includes(filter.trim().toLowerCase())));
  const visible = traces.filter(matches);
  const current = visible.find(t => t.trace_id === selected) ?? visible[0];
  const currentSpans = useMemo(() => spans.filter(s => s.trace_id === current?.trace_id), [spans, current?.trace_id]);
  async function signIn(admin?: string) {
      setConnecting(true);
      try {
        const response = await fetch(admin ? "/api/v1/login" : "/api/v1/launch", {
          method: "POST", cache: "no-store", redirect: "error",
          headers: admin ? {"x-tracelocal-key": admin} : {"x-tracelocal-launch": launchCode!}
        });
        if (!response.ok) throw Error();
        const token = await response.text();
        sessionStorage.setItem(sessionName, token);
        setKey(token);
      } catch {
        setError(admin ? "Invalid dashboard key." : "Automatic sign-in failed. The launch link may have expired or already been used.");
      } finally {
        setConnecting(false);
      }
    }
  useEffect(() => {
    if (launchCode) signIn();
  }, []);
  async function signOut() {
    try {
      await fetch("/api/v1/logout", {method:"POST",headers:{"x-tracelocal-key":key}});
    } finally {
      sessionStorage.removeItem(sessionName);
      location.replace(location.pathname);
    }
  }
  useEffect(() => {
    if (!key) return;
    let controller: AbortController | undefined;
    let timer: number;
    let signature = "";
    let detailVersion = "";
    let expiry = 0;
    async function read(path: string, signal: AbortSignal) {
      const response = await fetch("/api/v1/" + path, {
        signal, headers: {"x-tracelocal-key": key}, cache: "no-store"
      });
      if (!signal.aborted && response.status === 401) {
        sessionStorage.removeItem(sessionName);
        setKey("");
        setPolicy(undefined);
        setGroups([]);
        setSpans([]);
        setTraces([]);
        setActivity([]);
        setGateway(undefined);
        setReport(undefined);
        setCatalog([]); pin(undefined); compare(undefined);
        throw Error("Session expired. Reopen TraceLocal.command to sign in.");
      }
      if (!response.ok) throw Error("Cannot read traces.");
      return response.json();
    }
    async function refresh() {
      if (document.hidden) return;
      controller = new AbortController();
      const signal = controller.signal;
      try {
        if (!policy) {
          const settings = await read("access", signal);
          if (!signal.aborted) setPolicy(settings);
          return;
        }
        if (page === "Projects" || !catalog.length) {
          const releases = await read("projects",signal);
          if (!signal.aborted) setCatalog(releases);
        }
        if (page === "Projects") {
          setError("");
        } else if (page === "Analytics") {
          const data = await read(`analytics?hours=${view.hours}&source=${view.source}&failed=${view.failed}&${labelsQuery(view.labels)}`,signal);
          if (!signal.aborted) setReport(data);
        } else if (page === "Gateway") {
          const data = await read("gateway", signal);
          if (!signal.aborted) setGateway(data);
        } else if (page === "Integrations") {
          const stats = await read("integrations", signal);
          if (!signal.aborted) setActivity(stats);
        } else {
          const list: Session[] = sessions ? await read("sessions", signal) : [];
          const sid = list.find(g => g.session_id === session)?.session_id ?? list[0]?.session_id;
          const drill = interval ? await read(`analytics/traces?start=${interval.start}&end=${interval.end}&source=${view.source}&failed=${view.failed}&page=${interval.page}&${labelsQuery(view.labels)}`,signal) : null;
          const runs: Trace[] = drill ? drill.traces : sessions ? (sid ? await read("sessions/" + sid, signal) : []) : await read("traces?" + labelsQuery(labels), signal);
          const next = JSON.stringify([runs,list]);
          if (signal.aborted) return;
          setMore(drill?.more ?? false);
          const results = runs.filter(matches);
          const run = results.find(t => t.trace_id === selected) ?? results[0];
          const history = sessions && chat && sid;
          const version = JSON.stringify(history ? runs : run ?? null);
          if (version !== detailVersion || Date.now() >= expiry) {
            const detail = history ? await read(`sessions/${sid}/history`,signal)
              : run ? await read("traces/" + run.trace_id,signal) : [];
            if (signal.aborted) return;
            expiry = Infinity;
            for (const span of detail) if (span.content) {
              expiry = Math.min(expiry,span.expires * 1000);
              span.content = JSON.parse(span.content);
            }
            detailVersion = version;
            setSpans(detail);
          }
          if (next !== signature) {
            signature = next;
            setGroups(list);
            setTraces(runs);
          }
        }
        if (!signal.aborted) setError("");
      } catch (e) {
        if (!signal.aborted) { detailVersion = ""; expiry = 0; setSpans([]); setError((e as Error).message); }
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, Math.min(page === "Analytics" || interval ? 30000 : 2000, expiry ? Math.max(250,expiry-Date.now()) : Infinity));
    }
    function stop() {
      controller?.abort();
      clearTimeout(timer);
    }
    function visibility() {
      stop();
      if (document.hidden) {
        detailVersion = "";
        setSpans([]);
      } else {
        refresh();
      }
    }
    document.addEventListener("visibilitychange", visibility);
    refresh();
    return () => { stop(); document.removeEventListener("visibilitychange",visibility); };
  }, [key, selected, failedOnly, filter, page, source, session, chat, view, interval, retry, policy, labels]);
  async function compareTo(candidate: Trace) {
    if (!baseline) return;
    const response = await fetch(`/api/v1/compare?baseline=${baseline.trace_id}&candidate=${candidate.trace_id}`,
      {headers:{"x-tracelocal-key":key},cache:"no-store"});
    if (!response.ok) throw Error();
    compare(await response.json());
    globalThis.scrollTo(0,0);
  }
  function navigate(name: string, window?: typeof interval) {
    compare(undefined);
    setIntervalView(window);
    setMore(false); setError("");
    setPage(name); setTraces([]); setGroups([]); setSpans([]); openTrace("");
    setChat(name === "Sessions");
    globalThis.scrollTo(0,0);
  }
  function openSession(id: string) {
    if (chat && id === group?.session_id) return;
    setTraces([]); setSession(id); setSpans([]); openTrace(""); setChat(true);
  }
  function openTrace(id: string, span = "") {
    setChat(false);
    setInitial(span);
    select(id);
    if (chat || current?.trace_id !== id) setSpans([]);
  }
  async function createDemo() {
    setCreating(true);
    try {
      const result = await fetch("/api/v1/demo", {method: "POST", headers: {"x-tracelocal-key":key}});
      if (!result.ok) throw Error();
      openSession(await result.json());
    } catch {
      setError("Could not create the demo session.");
    } finally {
      setCreating(false);
    }
  }
  return <>
    <header><b>TraceLocal</b>
      {key && <nav>
        {["Explorer", "Projects", "Sessions", "Analytics", "Gateway", "Integrations"].map(name =>
          <button key={name} aria-pressed={page === name} onClick={() => {
            if (page !== name || interval || comparison) navigate(name);
          }}>{name}</button>)}
      </nav>}
      <span>Localhost · {policy?.capture ? "Redaction available" : "Metadata only"}</span>
      {key && <button className="logout" onClick={signOut}>Sign out</button>}</header>
    {error && (page !== "Analytics" || !key) && <p role="alert" className="error">{error}</p>}
    {connecting ? <p role="status">Connecting to TraceLocal…</p> : !key ? <form onSubmit={e => {
      e.preventDefault();
      signIn(String(new FormData(e.currentTarget).get("key")).trim());
    }}>
      <h2>Open trace explorer</h2>
      <p>On macOS, double-click <strong>TraceLocal.command</strong> again to open a signed-in tab. Your running server stays online.</p>
      <p>Or enter TRACELOCAL_ADMIN_KEY. Agent keys cannot sign in.</p>
      <input type="password" name="key" aria-label="Local key" required autoComplete="off" />
      <button>Connect</button>
    </form> : comparison ? <Compare runs={comparison} swap={()=>compare([...comparison].reverse())} close={()=>compare(undefined)} />
    : page === "Projects" ? <Projects catalog={catalog} session={key} refresh={()=>setRetry(retry+1)}
      explore={r=>{setLabels(r);setFilter("");setSource("");setFailedOnly(false);navigate("Explorer");}} />
    : page === "Analytics" ? <Analytics catalog={catalog} report={report} view={view} sources={sources} error={error}
      retry={() => {setError(""); setRetry(retry+1);}}
      explore={(start,end) => navigate("Explorer",{start,end,page:0})}
      change={next => {setReport(undefined); setError(""); setView(next);}} />
    : page === "Gateway" ? gateway && <Gateway data={gateway} localKey={key} explore={provider => {
      setLabels(unfiltered);setSource(provider); setFailedOnly(false); setFilter(""); setPage("Explorer");
    }} /> : page === "Integrations" ? policy && <Integrations catalog={catalog} activity={activity} localKey={key} policy={policy} /> : <main className="workspace">
      {interval ? <section className="heading drill">
        <div><h1>Matching traces</h1>
          <small>{sources[view.source as Source] ?? (view.source ? "SDK / OTLP" : "All sources")} · {view.failed ? "Failed only" : "All statuses"} · {new Date(interval.start/1000).toLocaleString()} – {new Date(interval.end/1000).toLocaleString()}</small>
        </div>
        <button onClick={() => navigate("Analytics")}>Back to analytics</button>
      </section> : sessions ? <section>
        <div className="heading"><h1>Sessions</h1><small>Latest 100 sessions · Each holds the traces of one conversation or agent run</small>
          <button className="demo" disabled={creating} onClick={createDemo}>Create demo session</button>
        </div>
      </section> : <Overview traces={traces} />}
      <section className="release-bar">
        {!sessions && !interval && <ReleaseFilters catalog={catalog} value={labels} change={r=>{
          setLabels(r);setTraces([]);setSpans([]);openTrace("");
        }} />}
        {interval && <small>{Object.values(view.labels).filter(Boolean).join(" · ")}</small>}
        {baseline && <small>Baseline: {tag(baseline)} · {baseline.trace_id.slice(0,8)}</small>}
        {baseline && <button onClick={()=>pin(undefined)}>Clear baseline</button>}
        {current?.session_id && !sessions && !interval && <button onClick={() => {
          navigate("Sessions"); openSession(current.session_id!);
        }}>Open session</button>}
        {current && !chat && (!baseline ? <button onClick={()=>pin(current)}>Pin as baseline</button>
          : <button disabled={baseline.trace_id===current.trace_id} onClick={()=>compareTo(current).catch(()=>{
            pin(undefined);setError("Trace comparison unavailable. Select two retained traces.");
          })}>Compare with baseline</button>)}
      </section>
      <aside>
        <h2>{interval ? "Trace results" : sessions ? "All sessions" : "Recent traces"}</h2>
        {interval ? <div className="pagination">
          <button disabled={!interval.page} onClick={() => navigate("Explorer",{...interval,page:interval.page-1})}>Previous</button>
          <small>Page {interval.page+1}</small>
          <button disabled={!more} onClick={() => navigate("Explorer",{...interval,page:interval.page+1})}>Next</button>
        </div> : sessions ? <small>Newest first · Open one to see its traces</small> : <>
        <input type="search" placeholder="Search by name or ID" aria-label="Filter traces" value={filter} onChange={e => setFilter(e.target.value)} />
        <select aria-label="Source" value={source} onChange={e => setSource(e.target.value)}>
          <option value="">All sources</option>
          {Object.entries(sources).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          <option value="other">Other / SDK</option>
        </select>
        <label><input type="checkbox" checked={failedOnly} onChange={e => setFailedOnly(e.target.checked)} /> Failed only</label>
        </>}
        {sessions ? groups.map(g => {
          const open = g === group;
          return <section key={g.session_id} className="session">
            <button aria-expanded={open} aria-pressed={open && chat} onClick={() => openSession(g.session_id)}>
              <strong>{g.name}</strong><em>{plural(g.count, "trace")}</em>
              <small>{g.source === "other" ? "SDK / OTLP" : sources[g.source]} · {shortId(g.session_id)}</small>
              <small className={g.failures ? "error" : ""}>{g.failures ? `${g.failures} failed` : "No errors"} · {new Date(g.start / 1000).toLocaleString()}</small>
            </button>
            {open && <div className="turns">{turns.map((t, i) =>
              <button key={t.trace_id} aria-pressed={!chat && current === t} onClick={() => openTrace(t.trace_id)}>
                <strong>{g.count - turns.length + i + 1}. {t.name}</strong>
                <small className={t.failed ? "error" : ""}>{t.failed ? "Failed" : "No errors"} · {ms(t)}</small>
              </button>)}</div>}
          </section>;
        }) : visible.map(t =>
          <button key={t.trace_id} aria-pressed={!chat && current === t} onClick={() => openTrace(t.trace_id)}>
            <strong>{t.name}</strong><em>{ms(t)}</em>
            {t.project && <small>{tag(t)} · {t.trace_id.slice(0,8)}</small>}
            {t.session_id && <small>Session {shortId(t.session_id)}</small>}
            {t.source !== "other" && <small>{sources[t.source]}</small>}
            <small className={t.failed ? "error" : ""}>{t.failed ? "Failed" : "No errors"} · {new Date(t.start / 1000).toLocaleString()}</small>
          </button>)}
      </aside>
      {sessions && chat && group ? <Thread session={group} turns={turns} spans={spans} inspect={(span, trace) => openTrace(trace, span)} />
        : current ? <Debugger key={current.trace_id} initial={initial} trace={current} spans={currentSpans} />
        : interval ? <article className="history"><h2>No traces on this page</h2><p>Return to Analytics to refresh the selection.</p></article>
        : sessions ? <article className="history"><h2>No session traces yet</h2><p>Start a new CLI session from Integrations or pass a UUID as session_id to the Python client. Ungrouped traces stay in Explorer.</p></article>
        : traces.length ? <article><h2>No matching traces</h2><p>Clear the search or change the failure filter.</p></article>
        : <article><h2>Waiting for traces</h2><p>Run the Python example or send OTLP to this server. Refreshes every two seconds.</p></article>}
    </main>}
  </>;
}

createRoot(document.getElementById("root")!).render(<App />);
