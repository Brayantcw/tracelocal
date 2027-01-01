import { useEffect, useMemo, useRef, useState } from "react";
import type { Policy } from "./Access";
import { AgentSetup } from "./Connect";
import { Compare, tag, labelsQuery, unfiltered, type Comparison, type Release } from "./Projects";
import { Debugger, Thread, plural, sources, time, type Session, type Source, type Span, type Trace } from "./Trace";

export type RunRow = Partial<Release> & {
  id: string; session_id: string | null; trace_id: string; name: string; question: string | null;
  source: Source | "other"; start: number; end: number; duration: number; traces: number; count: number;
  tokens: number; models: number; tools: number; failures: number; failed: boolean;
  failed_step: string | null; error: string | null; waiting: boolean; messages: boolean;
};
export type Drill = { start: number; end: number; page: number; source: string; failed: boolean; agent: string; step: string; reason?: string; labels: Release };
export type Read = <T>(path: string, signal: AbortSignal) => Promise<T>;
type Filter = "all" | "waiting" | "failures";
type Detail = { run: string; trace: string; turns: Trace[]; spans: Span[] };

const nameOf = (r: RunRow) => r.name === "operation" ? "Unnamed run" : r.name;
const single = (r: RunRow): Trace => ({ trace_id: r.trace_id, name: r.name, start: r.start, end: r.end, failed: r.failures > 0,
  count: r.count, tokens: r.tokens, source: r.source, session_id: r.session_id ?? undefined,
  project: r.project, environment: r.environment, version: r.version });
const plain = (t: Trace): RunRow => ({ ...t, id: t.trace_id, session_id: t.session_id ?? null, question: null, duration: t.end - t.start,
  traces: 1, models: 0, tools: 0, failures: Number(t.failed), failed: t.failed, failed_step: null, error: null, waiting: false, messages: false });

function when(at: number) {
  const minutes = Math.floor((Date.now() - at / 1000) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min ago`;
  return new Date(at / 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
function day(at: number) {
  const date = new Date(at / 1000).toDateString();
  if (date === new Date().toDateString()) return "Today";
  if (date === new Date(Date.now() - 86_400_000).toDateString()) return "Yesterday";
  return new Date(at / 1000).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}
function summary(r: RunRow) {
  return [r.question && nameOf(r),
    r.waiting ? "Waiting for a reply" : r.failed_step && `${r.failed_step === "operation" ? "A step" : r.failed_step} failed${r.failed ? "" : ", then continued"}`,
    r.models > 0 && plural(r.models, "model call"), r.tools > 0 && plural(r.tools, "tool call"),
    !r.models && !r.tools && plural(r.count, "step")].filter(Boolean).join(" · ");
}

export function Runs({ session, policy, catalog, read, drill, setDrill, back, labels, setLabels, source, setSource, seen, setup }: {
  session: string; policy: Policy; catalog: Release[]; read: Read; drill?: Drill; setDrill: (d: Drill) => void; back: () => void;
  labels: Release; setLabels: (r: Release) => void; source: string; setSource: (s: string) => void;
  seen: (runs: RunRow[]) => void; setup: () => void;
}) {
  const [runs, setRuns] = useState<RunRow[]>();
  const [more, setMore] = useState(false);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [agent, setAgent] = useState("");
  const [selected, select] = useState("");
  const [turn, setTurn] = useState({ trace: "", span: "" });
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<Detail>();
  const [offline, setOffline] = useState(false);
  const [notice, setNotice] = useState("");
  const [baseline, pin] = useState<Trace>();
  const [comparison, compare] = useState<Comparison>();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { const timer = setTimeout(() => setQuery(text.trim()), 250); return () => clearTimeout(timer); }, [text]);

  const inScope = (r: RunRow) => (!agent || nameOf(r) === agent) && (!source || r.source === source);
  const matches = (r: RunRow) => filter === "all" || (filter === "waiting" ? r.waiting : r.failures > 0);
  function changeRelease(next: Release) {
    setLabels(next);
    setRuns(undefined);
    setDetail(undefined);
    setTurn({ trace: "", span: "" });
  }

  useEffect(() => {
    let controller: AbortController | undefined;
    let timer: number;
    let version = "";
    let expiry = Infinity;
    async function refresh() {
      if (document.hidden) return;
      controller = new AbortController();
      const signal = controller.signal;
      try {
        let list: RunRow[];
        if (drill) {
          const found = await read<{ traces: Trace[]; more: boolean }>(`analytics/traces?start=${drill.start}&end=${drill.end}&source=${drill.source}&failed=${drill.failed}&agent=${encodeURIComponent(drill.agent)}&step=${encodeURIComponent(drill.step)}${drill.reason === undefined ? "" : `&reason=${encodeURIComponent(drill.reason)}`}&page=${drill.page}&${labelsQuery(drill.labels)}`, signal);
          list = found.traces.map(plain);
          setMore(found.more);
        } else {
          list = await read<RunRow[]>(`runs?q=${encodeURIComponent(query)}&${labelsQuery(labels)}`, signal);
          if (!query) seen(list);
        }
        if (signal.aborted) return;
        setRuns(list);
        setOffline(false);
        const visible = list.filter(inScope).filter(matches);
        const run = visible.find(r => r.id === selected);
        if (!run && selected !== (visible[0]?.id ?? "")) {
          select(visible[0]?.id ?? "");
          setTurn({ trace: "", span: "" });
          setDetail(undefined);
          if (!visible.length) setOpen(false);
        }
        const next = JSON.stringify([run, turn.trace]);
        if (run && (next !== version || Date.now() >= expiry)) {
          const sessionPath = (suffix = "") => `sessions/${run.session_id}${suffix}?${labelsQuery(labels)}`;
          const turns = run.session_id && run.traces > 1 ? (await read<Trace[]>(sessionPath(), signal)).reverse() : [single(run)];
          let spans: Span[];
          if (run.traces > 1 && !turn.trace) {
            const [steps, kept] = await Promise.all([read<Span[]>(sessionPath("/steps"), signal), read<Span[]>(sessionPath("/history"), signal)]);
            const messages = new Map(kept.map(s => [s.trace_id + s.id, s]));
            spans = steps.map(s => messages.get(s.trace_id + s.id) ?? s).reverse();
          } else spans = await read<Span[]>(`traces/${turn.trace || run.trace_id}`, signal);
          expiry = Infinity;
          for (const span of spans) if (span.content) {
            expiry = Math.min(expiry, span.expires! * 1000);
            span.content = JSON.parse(span.content as unknown as string);
          }
          version = next;
          if (!signal.aborted) setDetail({ run: run.id, trace: turn.trace, turns, spans });
        }
      } catch {
        if (!signal.aborted) setOffline(true);
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, drill ? 30000 : 2000);
    }
    const stop = () => { controller?.abort(); clearTimeout(timer); };
    const visibility = () => { stop(); refresh(); };
    document.addEventListener("visibilitychange", visibility);
    refresh();
    return () => { stop(); document.removeEventListener("visibilitychange", visibility); };
  }, [selected, turn.trace, query, labels, drill, policy.capture, agent, source, filter]);

  const agents = useMemo(() => [...new Set((runs ?? []).map(nameOf))].sort(), [runs]);
  const scoped = (runs ?? []).filter(inScope);
  const waiting = scoped.filter(r => r.waiting).length;
  const failures = scoped.filter(r => r.failures > 0).length;
  const shown = scoped.filter(matches);
  const run = shown.find(r => r.id === selected);
  const ready = run && detail?.run === selected && detail.trace === turn.trace ? detail : undefined;
  const trace = run && ready && (ready.turns.find(t => t.trace_id === (turn.trace || run.trace_id)) ?? ready.turns.at(-1));

  function show(id: string) {
    select(id); setTurn({ trace: "", span: "" }); setOpen(true); setNotice("");
    requestAnimationFrame(() => { if (matchMedia("(max-width: 900px)").matches) { scrollTo(0, 0); panel.current?.focus(); } });
  }
  async function sample() {
    setNotice("");
    const response = await fetch("/api/v1/demo", { method: "POST", headers: { "x-tracelocal-key": session } }).catch(() => undefined);
    if (response?.ok) show(await response.json()); else setNotice("Could not create the sample run.");
  }
  async function compareWith(candidate: Trace) {
    try { compare(await read<Comparison>(`compare?baseline=${baseline!.trace_id}&candidate=${candidate.trace_id}`, new AbortController().signal)); }
    catch { pin(undefined); setNotice("Those runs are no longer available to compare."); }
  }
  if (comparison) return <Compare runs={comparison} swap={() => compare([...comparison].reverse())} close={() => compare(undefined)} />;
  const lost = offline && <div className="notice bad" role="alert"><div><strong>TraceLocal is not responding.</strong> New runs are not being saved. Retrying… If this continues, quit and reopen TraceLocal.</div></div>;
  if (!runs) return <main className="runs">{lost || <p role="status">Loading runs…</p>}</main>;
  const untouched = !runs.length && !query && !drill && !labels.project;
  if (untouched) return <main className="runs">{lost}<article className="first">
    <h1>See what your agent did</h1>
    <p>Connect an agent and run it. Its first run appears here.</p>
    <AgentSetup session={session}><button className="cta" onClick={sample}>Try a sample run</button></AgentSetup>
    <p className="listening">{!offline && <><span className="dot on" />Listening on port {location.port}. Waiting for your first run…</>} {notice}</p>
  </article></main>;
  const actions = run && trace && <>
    {run.traces > 1 && turn.trace && <button onClick={() => setTurn({ trace: "", span: "" })}>Whole session</button>}
    {!baseline ? <button onClick={() => pin(trace)}>Compare…</button> : baseline.trace_id === trace.trace_id
      ? <button onClick={() => pin(undefined)}>Cancel compare</button> : <button onClick={() => compareWith(trace)}>Compare with {baseline.name}</button>}
  </>;
  const opened = ready && trace ? <Debugger key={trace.trace_id + turn.span} setup={setup} trace={trace} spans={ready.spans} initial={turn.span} continued={trace !== ready.turns.at(-1)} actions={actions} />
    : <article className="history" role="status">Loading…</article>;
  let heading = "";
  return <main className={`runs ${open ? "open" : ""}`}>
    {lost}
    <div className="top">
      {drill ? <><h1>Matching runs</h1><small>{[drill.agent, drill.step && (drill.failed ? `${drill.step} failed${drill.reason ? `: ${drill.reason}` : ""}` : `With ${drill.step}`), drill.failed && !drill.step && "With errors",
        `${new Date(drill.start / 1000).toLocaleString()} – ${new Date(drill.end / 1000).toLocaleString()}`].filter(Boolean).join(" · ")}</small>
        <button className="cta" onClick={back}>Back to analytics</button></>
      : <><h1>Runs</h1><small role="status">{!offline && <><span className="dot on" />Listening{runs[0] && !query && ` · last run ${when(runs[0].end)}`}</>}</small>
        <input type="search" placeholder="Search messages, agents, tools, models" aria-label="Search runs" value={text} onChange={e => setText(e.target.value)} /></>}
    </div>
    {drill ? <div className="chips"><button disabled={!drill.page} onClick={() => setDrill({ ...drill, page: drill.page - 1 })}>Previous</button>
      <small>Page {drill.page + 1}</small><button disabled={!more} onClick={() => setDrill({ ...drill, page: drill.page + 1 })}>Next</button></div>
    : <div className="chips">
      <button aria-pressed={filter === "all"} onClick={() => setFilter("all")}>All</button>
      {(waiting > 0 || filter === "waiting") && <button className="wait" aria-pressed={filter === "waiting"} onClick={() => setFilter("waiting")}>{waiting} waiting for a reply</button>}
      {(failures > 0 || filter === "failures") && <button className="bad" aria-pressed={filter === "failures"} onClick={() => setFilter("failures")}>{failures} with failures</button>}
      <select aria-label="Agent" value={agent} onChange={e => setAgent(e.target.value)}><option value="">All agents</option>{agents.map(a => <option key={a}>{a}</option>)}</select>
      <select aria-label="Project" value={labels.project ? tag(labels) : ""} onChange={e => changeRelease(catalog.find(r => tag(r) === e.target.value) ?? unfiltered)}>
        <option value="">Any project</option>{catalog.map(r => <option key={tag(r)}>{tag(r)}</option>)}</select>
      {source && <button onClick={() => setSource("")}>{sources[source as Source] ?? source} ✕</button>}
      {baseline && <small>Choose a run to compare with <strong>{baseline.name}</strong></small>}
      <small role="status">{notice}</small>
    </div>}
    <div className="split">
      <section className="list" aria-label="Runs">
        {shown.map(r => {
          const label = day(r.end);
          const head = label !== heading && <h3>{heading = label}</h3>;
          return <div key={r.id}>{head}
            <button className="run" aria-pressed={r.id === selected} onClick={() => show(r.id)}>
              <span className={`state ${r.waiting ? "wait" : r.failures ? "bad" : "good"}`} title={r.waiting ? "Waiting for a reply" : r.failures ? "Had a failure" : "Finished"}>{r.waiting ? "Ⅱ" : r.failures ? "!" : "✓"}</span>
              <strong>{r.question ?? nameOf(r)}</strong><span className="took">{time(r.duration)}</span>
              <small>{summary(r)}</small><small className="took">{r.traces > 1 && `${r.traces} turns · `}{when(r.end)}</small>
            </button></div>;
        })}
        {!shown.length && <p>{query ? "No matches in the latest 2,000 traces." : "No runs match these filters."} <button className="link" onClick={() => { setText(""); setFilter("all"); setAgent(""); setSource(""); if (labels.project) changeRelease(unfiltered); }}>Clear filters</button></p>}
        {runs.length >= 100 && !drill && <p>Showing the latest 100. Search to find older runs.</p>}
      </section>
      <section className="detail" ref={panel} tabIndex={-1} aria-label="Run details">
        <button className="cta back" onClick={() => setOpen(false)}>← All runs</button>
        {!run || !shown.length ? null
          // The session stays mounted while a turn is open, so going back restores its tab and graph position.
          : run.traces > 1 ? <Thread key={run.id} setup={setup} turns={detail?.run === run.id ? detail.turns : []} spans={ready?.spans ?? []}
            session={{ ...single(run), session_id: run.session_id!, name: run.question ?? nameOf(run), count: run.traces, failures: run.failures } as Session}
            inspect={(span, id) => { setTurn({ trace: id, span }); setOpen(true); }} detail={turn.trace && opened} />
          : opened}
      </section>
    </div>
  </main>;
}
