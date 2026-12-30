import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Graph, type GraphView } from "./Graph";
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
type Row = [Span, number];

function visibleSteps(spans: Span[]) {
  const full = tree(spans.filter(s => !s.graph));
  const simple = full.filter(([s]) => s.failed || s.content || !s.parent ||
    (s.kind && s.kind !== "other" && !(s.kind === "chain" && s.name === "operation")));
  return { full, simple: simple.length ? simple : full };
}

function Rows({ rows, start, scale, focus, pick }: {
  rows: Row[]; start: number; scale: number; focus?: Span; pick: (s: Span) => void;
}) {
  const percent = (t: number) => `${100 * t / Math.max(1, scale)}%`;
  return <>{rows.map(([s, depth]) =>
    <button className="row" key={s.id} onClick={() => pick(s)} aria-pressed={focus === s}>
      <span style={{paddingLeft: Math.min(depth, 5) * 8}}>
        <strong className={s.failed ? "error" : ""}>{depth > 0 && "↳ "}{s.name}{s.failed && " · failed"}</strong>
        <small>{s.kind || "other"} · {s.input} in / {s.output} out</small>
      </span>
      <span className="track"><i style={{left: percent(s.start - start), width: percent(s.end - s.start), background: s.failed ? "#cc4450" : undefined}} /></span>
      <code>{ms(s)}</code>
    </button>)}</>;
}

function Tabs({ names, active, choose }: { names: string[]; active: string; choose: (name: string) => void }) {
  return <div className="tabs">{names.map(name =>
    <button key={name} aria-pressed={active === name} onClick={() => choose(name)}>{name}</button>)}</div>;
}

function Thread({ session, turns, spans, inspect, detail }: {
  session: Session; turns: Trace[]; spans: Span[]; inspect: Inspect; detail?: ReactNode;
}) {
  const [chosen, setTab] = useState("");
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const graphView = useRef<GraphView>({});
  const retained = spans.some(s => s.content);
  const tab = chosen || (retained ? "Conversation" : "Execution");
  const first = session.count - turns.length + 1;
  const showingTrace = !!detail;
  const items = useMemo(() => showingTrace ? [] : turns.map(trace => {
    const own = spans.filter(s => s.trace_id === trace.trace_id);
    const question = own.flatMap(s => s.content ?? []).find(e => e.role === "user")?.body;
    return { trace, spans: own, steps: visibleSteps(own).simple, title: typeof question === "string" ? question : trace.name };
  }), [turns, spans, showingTrace]);
  // Long sessions start with only the latest turns open.
  const isOpen = (i: number) => toggled[turns[i].trace_id] ?? (turns.length <= 5 || i >= turns.length - 3);
  const allOpen = turns.every((_, i) => isOpen(i));
  const longest = Math.max(1, ...turns.map(t => t.end - t.start));
  const graph = useMemo(() => items.map(i => i.steps), [items]);
  if (showingTrace) return detail;
  return <article className="history">
    <small>SESSION · {session.session_id.split("-")[1]}</small>
    <h2>{session.name}</h2>
    <p>{plural(session.count, "trace")} · {session.tokens.toLocaleString()} reported tokens · {session.failures} failed · Started {new Date(session.start / 1000).toLocaleString()}</p>
    {turns.length > 0 && spans.length > 0 && <>
      {session.count > turns.length && <p>Showing the latest {turns.length} traces.</p>}
      {spans.length >= 2000 && <p>Showing the latest 2,000 steps. Open a trace to see all of its steps.</p>}
      <div className="thread-bar">
        <Tabs names={["Conversation", "Execution", "Graph"]} active={tab} choose={setTab} />
        {tab !== "Graph" && turns.length > 1 && <button onClick={() =>
          setToggled(Object.fromEntries(turns.map(t => [t.trace_id, !allOpen])))}>{allOpen ? "Collapse all" : "Expand all"}</button>}
      </div>
      {tab === "Graph" ? <><p>Each step appears once under its caller. Select a step to open its latest call or use Calls to inspect an earlier one.</p>
        <Graph traces={graph} saved={graphView} inspect={s => inspect(s.id, s.trace_id)} /></>
      : <>
        {tab === "Conversation" && (retained ? <Expiry /> : <NoMessages spans={spans} />)}
        {tab === "Execution" && <p>Bars share one scale, so you can compare turns. Waiting time between turns is left out.</p>}
        {items.map(({ trace: t, spans: own, steps, title }, i) => <details key={t.trace_id} className="turn" open={isOpen(i)}>
          <summary onClick={e => { e.preventDefault(); setToggled({ ...toggled, [t.trace_id]: !isOpen(i) }); }}>
            <strong>{first + i}. {tab === "Conversation" ? title : t.name}</strong>
            <span>{t.failed && <span className="error">Failed · </span>}{ms(t)}</span>
          </summary>
          <div className="turn-info"><small>{new Date(t.start / 1000).toLocaleString()} · {t.tokens.toLocaleString()} reported tokens</small>
            <button onClick={() => inspect("", t.trace_id)}>Open trace</button></div>
          {tab === "Execution" ? <Rows rows={steps} start={t.start} scale={longest} pick={s => inspect(s.id, t.trace_id)} />
            : <>
              {own.length === 0 && <small>No steps in this session preview. Open the trace for details.</small>}
              {own.some(s => s.expires && !s.content) && <small>Only the latest 200 message spans are shown. Open the trace to see omitted messages.</small>}
              {own.some(s => s.expires === 0) && <small>Messages expired after 24 hours.</small>}
              {own.some(s => s.content) ? <Conversation spans={own} inspect={inspect} />
                : retained && own.length > 0 && own.every(s => s.expires == null) && <small>No messages captured for this trace.</small>}
            </>}
        </details>)}
      </>}
    </>}
  </article>;
}

const Expiry = () => <small>Redacted locally · Messages expire 24 hours after receipt</small>;

const NoMessages = ({ spans }: { spans: Span[] }) => <section className="profile"><strong>{spans.some(s => s.expires === 0) ? "Messages expired" : "No retained messages"}</strong>
  <p>Messages are off by default, and expire after 24 hours. To keep them, turn on redacted capture in Integrations before starting a new session. Execution still shows every step.</p></section>;

function Text({ children: text }: { children: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 700 || text.split("\n").length > 12;
  return <>
    <div className={long && !open ? "clamped" : ""}>{text}</div>
    {long && <button className="more" onClick={() => setOpen(!open)}>{open ? "Show less" : `Show all ${text.length.toLocaleString()} characters`}</button>}
  </>;
}

function Conversation({ spans, inspect }: { spans: Span[]; inspect: Inspect }) {
  const entries = spans.flatMap(span => (span.content ?? []).map(entry => ({
    ...entry, span, time: ["user", "arguments"].includes(entry.role) ? span.start : span.end
  }))).sort((a,b) => a.time - b.time);
  if (!entries.length) return <NoMessages spans={spans} />;
  // Show the question and the final answer. What happened in between is one line until opened.
  const from = entries[0].role === "user" ? 1 : 0;
  const to = entries.length - (entries.length > from && entries.at(-1)!.role === "assistant" ? 1 : 0);
  const middle = entries.slice(from, to);
  const names = [...new Map(middle.map(e => [e.span.id, e.span])).values()];
  const show = ({ span, role, body }: typeof entries[number], i: number) => {
    const text = typeof body === "string" ? body : JSON.stringify(body, null, 2);
    return <section className={`entry ${role}`} key={span.id + role + i}>
      <button className="link" onClick={() => inspect(span.id, span.trace_id)} title="Show in Execution">{span.name} ↗</button>
      <strong>{{ user: "User", assistant: "Assistant", arguments: "Tool arguments", result: "Tool result" }[role]}</strong>
      <Text>{text}</Text>
    </section>;
  };
  return <>
    {entries.slice(0, from).map(show)}
    {middle.length > 0 && <details className="steps" open={names.some(s => s.failed) || (to === entries.length && !from)}>
      <summary>{plural(names.length, "step")} · {names.map(s => s.name).join(", ")}</summary>
      {middle.map(show)}
    </details>}
    {entries.slice(to).map(show)}
  </>;
}

function Debugger({ trace, spans, initial }: { trace: Trace; spans: Span[]; initial: string }) {
  const [active, setActive] = useState(initial);
  const [chosen, setTab] = useState(initial ? "Execution" : "");
  const [all, setAll] = useState(false);
  const [eventId, setEventId] = useState("");
  const [eventFilter, setEventFilter] = useState("tasks");
  const events = useMemo(() => spans.filter((s): s is EventSpan => !!s.graph).sort((a,b) => a.graph.sequence - b.graph.sequence), [spans]);
  const matching = filteredEvents(events, eventFilter);
  const event = matching.find(s => s.id === eventId) ?? matching[0];
  const { full, simple } = useMemo(() => visibleSteps(spans), [spans]);
  const tab = chosen || (spans.some(s => s.content) ? "Conversation" : "Execution");
  // A step opened from elsewhere may be an internal one.
  const ordered = all || (active && !simple.some(([s]) => s.id === active)) ? full : simple;
  const single = useMemo(() => [ordered], [ordered]);
  const index = Math.max(0, ordered.findIndex(([s]) => s.id === active));
  const offset = Math.floor(index / 100) * 100;
  const focus = ordered[index]?.[0];
  const steps = tab === "Execution" || tab === "Graph";
  return <><article className={steps || tab === "Pauses & state" ? "" : "history"}>
    <small>TRACE · {trace.trace_id}</small>
    <h2>{trace.name} <em>{ms(trace)}</em></h2>
    <p>{plural(trace.count - events.length, "span")} · {focus?.gateway && !focus.gateway.usage_reported ? "Usage not reported" : `${trace.tokens.toLocaleString()} reported tokens across spans`}{events.some(e => e.graph.event === "paused") && " · Paused for input"}</p>
    {trace.count > 2000 && <p>Showing the first 2,000 spans.</p>}
    {spans.length > 0 && <>
    <Tabs names={["Conversation", "Execution", ...(trace.session_id ? [] : ["Graph"]), ...(events.length ? ["Pauses & state"] : []), "JSON"]} active={tab} choose={setTab} />
    {tab === "Pauses & state" ? <Timeline events={events} visible={matching} filter={eventFilter}
      setFilter={setEventFilter} start={trace.start} selected={event} inspect={setEventId} />
      : tab === "Conversation" ? <>{spans.some(s => s.content) && <Expiry />}
        <Conversation spans={spans} inspect={id => {setActive(id); setTab("Execution");}} /></>
      : tab === "JSON" ? <details open><summary>Trace and retained spans</summary><pre className="json">{JSON.stringify({trace, spans}, null, 2)}</pre></details>
      : <>
    {simple.length < full.length && <label><input type="checkbox" checked={ordered === full} onChange={e => {setAll(e.target.checked); setActive("");}} /> Show {full.length - simple.length} internal spans</label>}
    {tab === "Graph" ? <Graph key={String(all)} traces={single} active={focus} inspect={s => setActive(s.id)} /> : <>
    {ordered.length > 100 && <div className="tabs">
      <button disabled={!offset} onClick={() => setActive(ordered[offset-100][0].id)}>Previous</button>
      <small>{offset+1}–{Math.min(offset+100, ordered.length)} of {ordered.length}</small>
      <button disabled={offset+100 >= ordered.length} onClick={() => setActive(ordered[offset+100][0].id)}>Next</button>
    </div>}
    <div className="labels"><span>Operation</span><span>Timeline</span><span>Duration</span></div>
    <Rows rows={ordered.slice(offset, offset+100)} start={trace.start} scale={trace.end - trace.start} focus={focus} pick={s => setActive(s.id)} />
    </>}
    </>}
    </>}
  </article>
    {tab === "Pauses & state" ? event && <EventInspector events={events} selected={event} /> : steps && focus && <aside className="inspector">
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
  const [groups, setGroups] = useState<Session[]>();
  const [session, setSession] = useState("");
  const [chat, setChat] = useState(false);
  const [creating, setCreating] = useState(false);
  const [initial, setInitial] = useState("");
  const sessions = page === "Sessions";
  const group = groups?.find(g => g.session_id === session);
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
          const list: Session[] = sessions ? await read(session ? `sessions?include=${encodeURIComponent(session)}` : "sessions", signal) : [];
          const sid = session ? list.find(g => g.session_id === session)?.session_id : list[0]?.session_id;
          if (sessions && !session && sid && !signal.aborted) {
            setSession(sid);
            return;
          }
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
            const detail = history ? await Promise.all(["steps","history"].map(part => read(`sessions/${sid}/${part}`,signal))).then(([steps, texts]: Span[][]) => {
                const key = (s: Span) => s.trace_id + s.id;
                const kept = new Map(texts.map(s => [key(s), s]));
                return steps.map(s => kept.get(key(s)) ?? s).reverse();
              }) : run ? await read("traces/" + run.trace_id,signal) : [];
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
    setPage(name); setTraces([]); setGroups(undefined); setSpans([]); openTrace("");
    setChat(name === "Sessions");
    globalThis.scrollTo(0,0);
  }
  function openSession(id: string) {
    if (chat && id === group?.session_id) return;
    if (!groups?.some(g => g.session_id === id)) setGroups(undefined);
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
        <div className="heading"><h1>Sessions</h1><small>Up to 100 recent sessions including your selection · Each holds the traces of one conversation or agent run</small>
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
        {sessions && group && !chat && <button onClick={() => openSession(group.session_id)}>Back to session</button>}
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
        {sessions ? groups?.map(g => {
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
      {sessions && group ? <Thread key={group.session_id} session={group} turns={turns} spans={spans} inspect={(span, trace) => openTrace(trace, span)}
        detail={!chat && current && <Debugger key={current.trace_id} initial={initial} trace={current} spans={currentSpans} />} />
        : current ? <Debugger key={current.trace_id} initial={initial} trace={current} spans={currentSpans} />
        : interval ? <article className="history"><h2>No traces on this page</h2><p>Return to Analytics to refresh the selection.</p></article>
        : sessions && !groups ? <article className="history" role="status">{error ? "Could not load sessions." : "Loading sessions…"}</article>
        : sessions && session ? <article className="history"><h2>Session unavailable</h2><p>Select another session from the list.</p></article>
        : sessions ? <article className="history"><h2>No session traces yet</h2><p>Start a new CLI session from Integrations or pass a UUID as session_id to the Python client. Ungrouped traces stay in Explorer.</p></article>
        : traces.length ? <article><h2>No matching traces</h2><p>Clear the search or change the failure filter.</p></article>
        : <article><h2>Waiting for traces</h2><p>Run the Python example or send OTLP to this server. Refreshes every two seconds.</p></article>}
    </main>}
  </>;
}

createRoot(document.getElementById("root")!).render(<App />);
