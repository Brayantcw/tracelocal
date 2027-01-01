import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Graph, type GraphView } from "./Graph";
import type { Release } from "./Projects";
import { providers, type RequestMetrics } from "./Gateway";
import { EventInspector, Timeline, filteredEvents, type EventSpan, type GraphEvent } from "./LangGraph";
import { sources as assistants } from "./Integrations";

export const sources = { ...assistants, ...providers };
export type Source = keyof typeof sources;

type Run = { trace_id: string; name: string; start: number; end: number; failed: boolean };
export type Trace = Run & Partial<Release> & { count: number; tokens: number; source: Source | "other"; session_id?: string };
export type Session = Pick<Trace, "name" | "start" | "end" | "count" | "tokens" | "source"> & {session_id: string; failures: number};
type Entry = {role: "user" | "assistant" | "arguments" | "result"; body: unknown};
export type Span = Run & { parent: string; id: string; kind: string; input: number; output: number; error?: string; content?: Entry[]; expires?: number; graph?: GraphEvent; gateway?: RequestMetrics; model?: string };
export const plural = (n: number, noun: string) => `${n.toLocaleString()} ${noun}${n === 1 ? "" : "s"}`;
/** Microseconds as people read them: 0.3 ms, 890 ms, 2.6 s, 3 min 5 s. */
export function time(us: number) {
  if (us < 10_000) return `${(us / 1000).toFixed(1)} ms`;
  if (us < 999_500) return `${Math.round(us / 1000)} ms`;
  if (us < 59_950_000) return `${(us / 1e6).toFixed(1)} s`;
  const seconds = Math.round(us / 1e6);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}
const ms = (r: Run) => time(r.end - r.start);
const spends = (s: Span) => ["llm", "embedding"].includes(s.kind) || s.input + s.output > 0;
/** Calls that reported no name are still recognizable by their model. */
export const title = (s: Span) => s.name === "operation" ? s.model ?? (s.kind === "llm" ? "Model call" : "Unnamed step") : s.name;
export const kinds: Record<string, string> = { llm: "Model", tool: "Tool", agent: "Agent", chain: "Step", retriever: "Retriever", embedding: "Embedding", hook: "Hook" };
const describe = (s: Span) => [kinds[s.kind] ?? "Step", s.model !== title(s) && s.model,
  spends(s) && `${s.input.toLocaleString()} in / ${s.output.toLocaleString()} out`].filter(Boolean).join(" · ");
/** The step where a failure began: failed spans end from the inside out. */
export const origin = (spans: Span[]) => spans.filter(s => s.failed && !s.graph).sort((a, b) => a.end - b.end || b.start - a.start)[0];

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

type Inspect = (span: string, trace: string) => void;
type Row = [Span, number];

function visibleSteps(spans: Span[]) {
  const full = tree(spans.filter(s => !s.graph));
  const simple: Row[] = [];
  // Hiding a step moves its children up to the closest visible caller, never under a neighbour.
  const callers: { depth: number; shown: number }[] = [];
  for (const [s, depth] of full) {
    while (callers.length && callers.at(-1)!.depth >= depth) callers.pop();
    const level = callers.at(-1)?.shown ?? 0;
    const visible = s.failed || s.content || !s.parent ||
      (s.kind && s.kind !== "other" && !(s.kind === "chain" && s.name === "operation"));
    if (visible) simple.push([s, level]);
    callers.push({ depth, shown: level + Number(Boolean(visible)) });
  }
  return { full, simple: simple.length ? simple : full };
}

function Rows({ rows, start, scale, focus, pick, children }: {
  rows: Row[]; start: number; scale: number; focus?: Span; pick: (s: Span) => void; children?: ReactNode;
}) {
  const percent = (t: number) => `${100 * t / Math.max(1, scale)}%`;
  return <>{rows.map(([s, depth]) => <div key={s.trace_id + s.id}>
    <button className="row" onClick={() => pick(s)} aria-pressed={focus === s}>
      <span style={{paddingLeft: Math.min(depth, 5) * 14}}>
        <strong className={s.failed ? "error" : ""}>{title(s)}{s.failed && " · failed"}</strong>
        <small>{describe(s)}</small>
      </span>
      <span className="track"><i className={s.failed ? "bad" : s.kind} style={{left: percent(s.start - start), width: percent(s.end - s.start)}} /></span>
      <code>{ms(s)}</code>
    </button>
    {focus === s && children}
  </div>)}</>;
}

function Tabs({ names, active, choose }: { names: string[]; active: string; choose: (name: string) => void }) {
  return <div className="tabs">{names.map(name =>
    <button key={name} aria-pressed={active === name} onClick={() => choose(name)}>{name}</button>)}</div>;
}

export function Thread({ session, turns, spans, inspect, detail, setup }: {
  setup: () => void; session: Session; turns: Trace[]; spans: Span[]; inspect: Inspect; detail?: ReactNode;
}) {
  const [chosen, setTab] = useState("");
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const graphView = useRef<GraphView>({});
  const retained = spans.some(s => s.content);
  const tab = chosen || (retained ? "Conversation" : "Timeline");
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
    <h2>{session.name}</h2>
    <p>{plural(session.count, "turn")} · {session.tokens > 0 && `${session.tokens.toLocaleString()} tokens · `}{session.failures > 0 && <span className="error">{session.failures} with failures · </span>}Started {new Date(session.start / 1000).toLocaleString()}</p>
    {turns.length > 0 && spans.length > 0 && <>
      {session.count > turns.length && <p>Showing the latest {turns.length} turns.</p>}
      {spans.length >= 2000 && <p>Showing the latest 2,000 steps. Open a trace to see all of its steps.</p>}
      <div className="thread-bar">
        <Tabs names={["Conversation", "Timeline", "Graph"]} active={tab} choose={setTab} />
        {tab !== "Graph" && turns.length > 1 && <button onClick={() =>
          setToggled(Object.fromEntries(turns.map(t => [t.trace_id, !allOpen])))}>{allOpen ? "Collapse all" : "Expand all"}</button>}
      </div>
      {tab === "Graph" ? <><p>Each step appears once under its caller. Select a step to open its latest call or use Calls to inspect an earlier one.</p>
        <Graph traces={graph} saved={graphView} inspect={s => inspect(s.id, s.trace_id)} /></>
      : <>
        {tab === "Conversation" && (retained ? <Expiry /> : <NoMessages spans={spans} setup={setup} />)}
        {tab === "Timeline" && <p>Bars share one scale, so you can compare turns. Waiting time between turns is left out.</p>}
        {items.map(({ trace: t, spans: own, steps, title }, i) => <details key={t.trace_id} className="turn" open={isOpen(i)}>
          <summary onClick={e => { e.preventDefault(); setToggled({ ...toggled, [t.trace_id]: !isOpen(i) }); }}>
            <strong>{first + i}. {tab === "Conversation" ? title : t.name}</strong>
            <span>{t.failed && <span className="error">Failed · </span>}{ms(t)}</span>
          </summary>
          <div className="turn-info"><small>{new Date(t.start / 1000).toLocaleString()}{t.tokens > 0 && ` · ${t.tokens.toLocaleString()} tokens`}</small>
            <button onClick={() => inspect("", t.trace_id)}>Open turn</button></div>
          {tab === "Timeline" ? <Rows rows={steps} start={t.start} scale={longest} pick={s => inspect(s.id, t.trace_id)} />
            : <>
              {own.length === 0 && <small>No steps in this session preview. Open the trace for details.</small>}
              {own.some(s => s.expires && !s.content) && <small>Only the latest 200 message spans are shown. Open the trace to see omitted messages.</small>}
              {own.some(s => s.expires === 0) && <small>Messages expired after 24 hours.</small>}
              {own.some(s => s.content) ? <Conversation spans={own} inspect={inspect} setup={setup} />
                : retained && own.length > 0 && own.every(s => s.expires == null) && <small>No messages captured for this trace.</small>}
            </>}
        </details>)}
      </>}
    </>}
  </article>;
}

const Expiry = () => <small>Redacted locally · Messages expire 24 hours after receipt</small>;

const NoMessages = ({ spans, setup }: { spans: Span[]; setup: () => void }) => <section className="profile">
  <strong>{spans.some(s => s.expires === 0) ? "Messages were deleted" : "This agent did not send its messages"}</strong>
  <p>{spans.some(s => s.expires === 0) ? "They are kept for 24 hours, or until you delete them." : "Choose Include messages when you connect it to read questions, answers and tool results in future runs."} Timeline still shows every step.</p>
  <button className="cta" onClick={setup}>Connect with messages</button></section>;

function Text({ children: text }: { children: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 700 || text.split("\n").length > 12;
  return <>
    <div className={long && !open ? "clamped" : ""}>{text}</div>
    {long && <button className="more" onClick={() => setOpen(!open)}>{open ? "Show less" : `Show all ${text.length.toLocaleString()} characters`}</button>}
  </>;
}

function Conversation({ spans, inspect, setup }: { spans: Span[]; inspect: Inspect; setup: () => void }) {
  const entries = spans.flatMap(span => (span.content ?? []).map(entry => ({
    ...entry, span, time: ["user", "arguments"].includes(entry.role) ? span.start : span.end
  }))).sort((a,b) => a.time - b.time);
  if (!entries.length) return <NoMessages spans={spans} setup={setup} />;
  // Show the question and the final answer. What happened in between is one line until opened.
  const from = entries[0].role === "user" ? 1 : 0;
  const to = entries.length - (entries.length > from && entries.at(-1)!.role === "assistant" ? 1 : 0);
  const middle = entries.slice(from, to);
  const names = [...new Map(middle.map(e => [e.span.id, e.span])).values()];
  const show = ({ span, role, body }: typeof entries[number], i: number) => {
    const text = typeof body === "string" ? body : JSON.stringify(body, null, 2);
    return <section className={`entry ${role}`} key={span.id + role + i}>
      <button className="link" onClick={() => inspect(span.id, span.trace_id)} title="Show in Timeline">{title(span)} ↗</button>
      <strong>{{ user: "User", assistant: "Assistant", arguments: "Tool arguments", result: "Tool result" }[role]}</strong>
      <Text>{text}</Text>
    </section>;
  };
  return <>
    {entries.slice(0, from).map(show)}
    {middle.length > 0 && <details className="steps" open={names.some(s => s.failed) || (to === entries.length && !from)}>
      <summary>{plural(names.length, "step")} · {names.map(title).join(", ")}</summary>
      {middle.map(show)}
    </details>}
    {entries.slice(to).map(show)}
  </>;
}

export function Debugger({ trace, spans, initial, actions, setup, continued }: { continued: boolean; trace: Trace; spans: Span[]; initial: string; actions?: ReactNode; setup: () => void }) {
  const [active, setActive] = useState(initial);
  const [chosen, setTab] = useState(initial ? "Timeline" : "");
  const [all, setAll] = useState(false);
  const [eventId, setEventId] = useState("");
  const [eventFilter, setEventFilter] = useState("tasks");
  const [page, setPage] = useState(0);
  const events = useMemo(() => spans.filter((s): s is EventSpan => !!s.graph).sort((a,b) => a.graph.sequence - b.graph.sequence), [spans]);
  const matching = filteredEvents(events, eventFilter);
  const event = matching.find(s => s.id === eventId) ?? matching[0];
  const { full, simple } = useMemo(() => visibleSteps(spans), [spans]);
  const tab = chosen || (spans.some(s => s.content) ? "Conversation" : "Timeline");
  // A step opened from elsewhere may be an internal one.
  const ordered = all || (active && !simple.some(([s]) => s.id === active)) ? full : simple;
  const single = useMemo(() => [ordered], [ordered]);
  const index = ordered.findIndex(([s]) => s.id === active);
  const focus = ordered[index]?.[0];
  useEffect(() => { if (index >= 0) setPage(Math.floor(index / 100)); }, [index]);
  const offset = Math.min(page, Math.floor(Math.max(0, ordered.length - 1) / 100)) * 100;
  const broken = useMemo(() => origin(spans), [spans]);
  const recovered = broken && !spans.some(s => s.failed && !s.parent);
  const paused = events.find(e => e.graph.event === "paused");
  const models = spans.filter(s => s.kind === "llm");
  const tokens = models.length ? spans.filter(s => ["llm", "embedding"].includes(s.kind)).reduce((n, s) => n + s.input + s.output, 0) : trace.tokens;
  const inspector = focus && <section className="inspector">
    <strong>{title(focus)}</strong>
    {focus.failed && <p className="error">{focus.error ?? "Failed. The agent did not report a reason."}</p>}
    {focus.gateway && <p>HTTP {focus.gateway.status} · {focus.gateway.stream ? "Streaming" : "JSON"}{focus.gateway.first_ms !== null && ` · First text after ${focus.gateway.first_ms.toFixed(0)} ms`}</p>}
    <dl>
      <div><dt>Type</dt><dd>{kinds[focus.kind] ?? "Step"}</dd></div>
      {focus.model && <div><dt>Model</dt><dd>{focus.model}</dd></div>}
      <div><dt>Started after</dt><dd>{time(focus.start - trace.start)}</dd></div>
      <div><dt>Duration</dt><dd>{ms(focus)}</dd></div>
      {(spends(focus) || focus.gateway) && <>
        <div><dt>Input tokens</dt><dd>{focus.gateway && !focus.gateway.usage_reported ? "Not reported" : focus.input.toLocaleString()}</dd></div>
        <div><dt>Output tokens</dt><dd>{focus.gateway && !focus.gateway.usage_reported ? "Not reported" : focus.output.toLocaleString()}</dd></div></>}
    </dl>
    {focus.content?.map((entry, i) => <details key={focus.id+i} open>
      <summary>{{ user: "User", assistant: "Assistant", arguments: "Tool arguments", result: "Tool result" }[entry.role]}</summary>
      <pre>{typeof entry.body === "string" ? entry.body : JSON.stringify(entry.body, null, 2)}</pre>
    </details>)}
    <details><summary>Raw data</summary><pre className="json">{JSON.stringify(focus, null, 2)}</pre></details>
  </section>;
  return <article className="history">
    <div className="heading"><h2>{trace.name === "operation" ? "Unnamed run" : trace.name}</h2><div className="actions">{actions}</div></div>
    <p>{ms(trace)} · {plural(trace.count - events.length, "step")} · {focus?.gateway && !focus.gateway.usage_reported ? "Tokens not reported · " : tokens > 0 && `${tokens.toLocaleString()} tokens · `}{new Date(trace.start / 1000).toLocaleString()}</p>
    {broken && <div className="notice bad"><div><strong>{title(broken)} failed{recovered && ", and the run continued"}.</strong> {broken.error ?? "The agent did not report a reason."}</div>
      <button onClick={() => { setActive(broken.id); setTab("Timeline"); }}>Show step</button></div>}
    {paused && <div className="notice wait"><div><strong>Paused{paused.name !== "operation" && ` at ${paused.name}`}.</strong> The agent stopped to wait for a reply{continued ? ", then continued in the next turn" : ""}.</div>
      <button onClick={() => setTab("Pauses & state")}>Show pauses</button></div>}
    {trace.count > 2000 && <p>Showing the first 2,000 steps.</p>}
    {spans.length > 0 && <>
    <Tabs names={["Conversation", "Timeline", "Graph", ...(events.length ? ["Pauses & state"] : []), "JSON"]} active={tab} choose={setTab} />
    {tab === "Pauses & state" ? <><Timeline events={events} visible={matching} filter={eventFilter}
      setFilter={setEventFilter} start={trace.start} selected={event} inspect={setEventId} />
      {event && <EventInspector events={events} selected={event} />}</>
      : tab === "Conversation" ? <>{spans.some(s => s.content) && <Expiry />}
        <Conversation setup={setup} spans={spans} inspect={id => {setActive(id); setTab("Timeline");}} /></>
      : tab === "JSON" ? <><p>Trace {trace.trace_id}</p><pre className="json">{JSON.stringify({trace, spans}, null, 2)}</pre></>
      : <>
    {simple.length < full.length && <label><input type="checkbox" checked={ordered === full} onChange={e => {setAll(e.target.checked); setActive("");}} /> Show {plural(full.length - simple.length, "internal step")}</label>}
    {tab === "Graph" ? <><Graph key={String(all)} traces={single} active={focus} inspect={s => setActive(s.id)} />{inspector}</> : <>
    {ordered.length > 100 && <div className="tabs">
      <button disabled={!offset} onClick={() => {setActive(""); setPage(offset / 100 - 1);}}>Previous</button>
      <small>{offset+1}–{Math.min(offset+100, ordered.length)} of {ordered.length}</small>
      <button disabled={offset+100 >= ordered.length} onClick={() => {setActive(""); setPage(offset / 100 + 1);}}>Next</button>
    </div>}
    <div className="labels"><span>Step</span><span>Timeline</span><span>Duration</span></div>
    <Rows rows={ordered.slice(offset, offset+100)} start={trace.start} scale={trace.end - trace.start} focus={focus} pick={s => setActive(s.id === active ? "" : s.id)}>{inspector}</Rows>
    </>}
    </>}
    </>}
  </article>;
}
