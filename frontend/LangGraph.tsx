import type { Span } from "./Trace";

const labels = {
  checkpoint: "Checkpoint", state: "State schema", started: "Task started",
  finished: "Task finished", failed: "Task failed", paused: "Task paused",
  interrupt: "Interrupt", resume: "Resumed", update: "Node update",
  first_chunk: "First chunk", messages: "Message stream",
};

export type GraphEvent = {
  event: keyof typeof labels; sequence: number; scope: number; depth: number;
  fields: Record<string, string>; step: number | null; chunks: number | null;
};

export type EventSpan = Span & {graph: GraphEvent};

function title(g: GraphEvent) {
  return `${labels[g.event]}${g.step === null ? "" : ` ${g.step}`}`;
}

export function filteredEvents(events: EventSpan[], filter: string) {
  return events.filter(({graph: g}) => filter === "all" ||
    (filter === "state" ? ["checkpoint", "update", "state"].includes(g.event) :
      !["checkpoint", "update", "state", "first_chunk", "messages"].includes(g.event)));
}

export function Timeline({ events, visible, filter, setFilter, start, selected, inspect }: {
  events: EventSpan[]; visible: EventSpan[]; filter: string; setFilter: (value: string) => void;
  start: number; selected?: EventSpan; inspect: (id: string) => void;
}) {
  const checkpoints = events.filter(s => s.graph.event === "checkpoint");
  const chunks = events.reduce((n,s) => n + (s.graph.chunks ?? 0), 0);
  return <>
    <p>When the agent paused for a person, resumed, and which fields of its state changed. Reported by LangGraph.</p>
    <div className="event-summary">
      <strong>{checkpoints.length} checkpoints · {chunks} chunks</strong>
      <select aria-label="Event filter" value={filter} onChange={e => setFilter(e.target.value)}>
        <option value="all">All events</option><option value="state">State &amp; checkpoints</option>
        <option value="tasks">Tasks &amp; interrupts</option>
      </select>
    </div>
    <div className="event-list" key={filter}>
      {!visible.length && <p>No matching events yet.</p>}
      {visible.map(({graph: g, id, name, start: at}) =>
        <button className={`event ${g.event}`} key={id} aria-pressed={id === selected?.id}
          onClick={() => inspect(id)}>
          <code>+{((at - start) / 1000).toFixed(1)} ms</code>
          <strong>{title(g)}</strong>
          <span>{name !== "operation" ? name : g.depth ? `Subgraph ${g.scope}` : "Root"}
            {g.chunks !== null && ` · ${g.chunks} chunks`}
            {g.event === "update" && <small>{Object.keys(g.fields).join(", ")}</small>}
          </span>
        </button>)}
    </div>
  </>;
}

export function EventInspector({ events, selected }: { events: EventSpan[]; selected: EventSpan }) {
  const {graph: g, name} = selected;
  const previous = events.filter(s => s.graph.scope === g.scope && s.graph.sequence < g.sequence
    && s.graph.event === (g.event === "checkpoint" ? "checkpoint" : "state")).at(-1)?.graph;
  const before = previous?.fields ?? {};
  const fields = new Set([...Object.keys(g.fields), ...(["state", "checkpoint"].includes(g.event) ? Object.keys(before) : [])]);
  return <aside className="inspector">
    <small>AGENT EVENT · {g.sequence}</small>
    <strong>{title(g)}</strong>
    <p>{g.depth ? `Subgraph ${g.scope} · depth ${g.depth}` : "Root graph"}{name !== "operation" && ` · ${name}`}</p>
    {g.chunks !== null && <p>{g.chunks} message chunks</p>}
    {["interrupt", "paused"].includes(g.event) && <p>Execution paused for input. Resume from the agent, not the dashboard.</p>}
    {fields.size > 0 && <div className="changes">
      <small>{g.event === "update" ? "FIELDS WRITTEN" : previous ? "SCHEMA COMPARED TO PREVIOUS" : "INITIAL SCHEMA"}</small>
      {[...fields].map(field => {
        const old = before[field], next = g.fields[field];
        return <div key={field}><strong>{field}</strong>
          <code>{!previous || old === next ? next : `${old ?? "absent"} → ${next ?? "removed"}`}</code>
        </div>;
      })}
    </div>}
    <p>Metadata only. State values and interrupt payloads aren’t stored.</p>
    <details><summary>Event JSON</summary><pre className="json">{JSON.stringify(g, null, 2)}</pre></details>
  </aside>;
}
