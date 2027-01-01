import { useState } from "react";
import { ReleaseFilters, type Release } from "./Projects";
import { hasSavedFilters, SavedFilters } from "./SavedFilters";
import { kinds, plural, time } from "./Trace";

type Summary = {
  traces: number; failures: number; stopped: number; input: number; output: number; models: number; most_models: number;
  tools: number; model_ms: number; tool_ms: number; p50: number; p95: number; p99: number;
};
type Operation = {
  source: string; kind: string; label: string | null; calls: number; failures: number; input: number; output: number;
  complete: number; unknown: number; p50: number; p95: number; total_ms: number;
};
type Cause = { step: string; kind: string; error: string | null; runs: number; stopped: number; last: number };
type Outlier = { trace_id: string; agent: string; start: number; duration: number; tokens: number; models: number };
type Rank = "duration" | "tokens" | "models";
export type Report = {
  start: number; end: number; buckets: number; summary: Summary | null; previous: Summary | null;
  series: (Summary & { key: number })[]; agents: (Summary & { key: string })[]; causes: Cause[];
  operations: Operation[]; outliers: Record<Rank, Outlier[]>;
};
export type View = { hours: number; source: string; failed: boolean; agent: string; labels: Release };
type Selection = { start: number; end: number; step?: string; reason?: string; agent?: string; failed?: boolean };
type Explore = (selection: Selection) => void;
type Rates = Record<string, [string, string]>;

const priceKey = "tracelocal.prices.v1";
const modelId = (m: Operation) => JSON.stringify([m.source, m.kind, m.label]);
const usd = (cost: number) => cost.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const ms = (duration: number) => time(duration * 1000);
const num = (n: number) => n.toLocaleString();
const percent = (part: number, whole: number) => `${(whole ? part / whole * 100 : 0).toFixed(1).replace(/\.0$/, "")}%`;
const display = (name: string) => name === "operation" ? "Unnamed" : name;
const periods: Record<number, string> = { 1: "hour", 24: "24 hours", 168: "7 days", 720: "30 days" };

function estimate(model: Operation, rates: Rates) {
  const rate = rates[modelId(model)];
  if (!model.label || !rate || !(model.input + model.output || model.complete)) return null;
  if (rate.some(v => !v.trim() || !Number.isFinite(Number(v)) || Number(v) < 0)) return null;
  return (model.input * Number(rate[0]) + model.output * Number(rate[1])) / 1_000_000;
}

/** Each bar stacks two values. For latency they are P50 and the rest up to P95, so the full bar is P95. */
const metrics = {
  volume: { title: "Runs", series: ["Finished", "With errors"], values: (b: Summary) => [b.traces - b.failures, b.failures],
    format: num, describe: (b: Summary) => `${plural(b.traces, "run")} · ${num(b.failures)} with errors` },
  latency: { title: "Time per run", series: ["Typical (P50)", "Slow (P95)"], values: (b: Summary) => [b.p50, b.p95 - b.p50],
    format: ms, describe: (b: Summary) => `P50 ${ms(b.p50)} · P95 ${ms(b.p95)}` },
  tokens: { title: "Tokens", series: ["Input", "Output"], values: (b: Summary) => [b.input, b.output],
    format: num, describe: (b: Summary) => `${num(b.input)} in · ${num(b.output)} out` },
};

function Trend({ report, metric, explore }: { report: Report; metric: keyof typeof metrics; explore: Explore }) {
  const [selected, choose] = useState<number>();
  const { title, series, values: split, format, describe } = metrics[metric];
  const bins = Array.from({ length: report.buckets }, (_, i) => report.series.find(b => b.key === i));
  const values = bins.map(b => b ? split(b) : [0, 0]);
  const max = Math.max(1, ...values.map(([a, b]) => a + b));
  const width = (report.end - report.start) / report.buckets;
  const at = (i: number) => new Date((report.start + width * i) / 1000)
    .toLocaleString(undefined, { ...(report.buckets >= 24 ? { month: "short", day: "numeric" } : {}), hour: "2-digit", minute: "2-digit" });
  const label = (i: number) => bins[i] ? describe(bins[i]) : "No runs";
  const index = selected ?? report.series.at(-1)!.key;
  return <article className={`trend ${metric}`}>
    <h2>{title}</h2>
    <small className="legend">{series.map(name => <span key={name}><i />{name}</span>)}</small>
    <div className="plot">
      <div className="scale"><span>{format(max)}</span><span>0</span></div>
      <div className="bars" onMouseLeave={() => choose(undefined)}>
        {values.map(([a, b], i) => <button key={i} aria-pressed={index === i} aria-label={`${at(i)}: ${label(i)}`}
          onFocus={() => choose(i)} onMouseEnter={() => choose(i)}
          onClick={() => bins[i] && explore({ start: report.start + i * width, end: report.start + (i + 1) * width })}>
          <span style={{ height: `${b / max * 100}%` }} /><span style={{ height: `${a / max * 100}%` }} />
        </button>)}
      </div>
    </div>
    <div className="axis"><small>{at(0)}</small><small>{at(report.buckets)}</small></div>
    <strong>{label(index)}</strong><small>{at(index)} – {at(index + 1)}</small>
  </article>;
}

type Cell = string | number | { text: string; bad: boolean };

function Table({ columns, rows }: { columns: string[]; rows: { id: string; cells: Cell[]; note?: string; open?: () => void }[] }) {
  return <div className="scroll"><table>
    <thead><tr>{columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
    <tbody>{rows.map(({ id, cells: [name, ...cells], note, open }) => <tr key={id}>
      <td>{open ? <button className="link" onClick={open}>{String(name)}</button> : String(name)}{note && <small>{note}</small>}</td>
      {cells.map((cell, i) => {
        const { text, bad } = typeof cell === "object" ? cell : { text: typeof cell === "number" ? num(cell) : cell, bad: false };
        return <td key={columns[i + 1]} data-label={columns[i + 1]} className={bad ? "error" : ""}>{text}</td>;
      })}
    </tr>)}</tbody>
  </table></div>;
}

const rate = (failures: number, total: number): Cell => ({ text: percent(failures, total), bad: failures > 0 });

/** How a number moved since the previous period of the same length. */
function Change({ now, before, points, worse, hours }: { now: number; before?: number; points?: boolean; worse?: boolean; hours: number }) {
  if (before === undefined) return null;
  const change = points ? now - before : before ? (now - before) / before * 100 : 0;
  if (Math.abs(change) < .5) return <small>Same as the previous {periods[hours]}</small>;
  return <small className={worse && change > 0 ? "error" : ""}>{change > 0 ? "▲" : "▼"} {Math.abs(change).toFixed(0)}{points ? " points" : "%"} vs previous {periods[hours]}</small>;
}

const ranks: Record<Rank, string> = { duration: "Slowest", tokens: "Most tokens", models: "Most model calls" };

function Outliers({ report, explore }: { report: Report; explore: Explore }) {
  const [rank, choose] = useState<Rank>("duration");
  return <article className="comparison">
    <h2>Runs worth a look</h2>
    <div className="tabs">{(Object.keys(ranks) as Rank[]).map(r => <button key={r} aria-pressed={rank === r} onClick={() => choose(r)}>{ranks[r]}</button>)}</div>
    {!report.outliers[rank].length ? <p>Nothing reported.</p> : <Table columns={["Run", "Time", "Tokens", "Model calls"]} rows={report.outliers[rank].map(o => ({
      id: o.trace_id, note: new Date(o.start / 1000).toLocaleString(), open: () => explore({ start: o.start, end: o.start + 1 }),
      cells: [display(o.agent), time(o.duration), o.tokens, o.models] }))} />}
  </article>;
}

export function Analytics({ report, view, sources, change, explore, error, retry, catalog }: {
  catalog: Release[]; report?: Report; view: View; sources: Record<string, string>; error: string;
  change: (view: View) => void; explore: Explore; retry: () => void;
}) {
  const { hours, source, failed, agent } = view;
  const [rates, setRates] = useState<Rates>(() => {
    try { return JSON.parse(localStorage.getItem(priceKey) || "{}") ?? {}; } catch { return {}; }
  });
  const [stored, setStored] = useState(true);
  const [filtersOpen] = useState(() => !!view.labels.project || hasSavedFilters());
  const total = report?.summary;
  const before = report?.previous ?? undefined;
  const of = (...wanted: string[]) => report?.operations.filter(o => wanted.includes(o.kind)) ?? [];
  const models = of("llm", "embedding"), tools = of("tool"), steps = of("chain", "agent", "retriever").sort((a, b) => b.total_ms - a.total_ms);
  const priced = models.filter(m => estimate(m, rates) !== null);
  const pricedTokens = priced.reduce((n, m) => n + m.input + m.output, 0);
  const partial = models.some(m => m.complete < m.calls || estimate(m, rates) === null);
  const perRun = (s: Summary) => (s.input + s.output) / s.traces;
  const within = { start: report?.start ?? 0, end: report?.end ?? 0 };
  function price(m: Operation, i: number, value: string) {
    const id = modelId(m);
    const pair: [string, string] = [...(rates[id] ?? ["", ""])];
    pair[i] = value;
    const next = { ...rates, [id]: pair };
    if (pair.every(v => !v)) delete next[id];
    setRates(next);
    try { localStorage.setItem(priceKey, JSON.stringify(next)); setStored(true); }
    catch { setStored(false); }
  }
  const from = (o: Operation) => sources[o.source] ?? "SDK / OTLP";
  const call = (o: Operation): { id: string; note?: string; open?: () => void; cells: Cell[] } => ({
    id: modelId(o), note: from(o) + (o.kind === "embedding" ? " · embedding" : ""),
    open: o.label ? () => explore({ ...within, step: o.label! }) : undefined,
    cells: [display(o.label ?? "Unidentified"), o.calls, rate(o.failures, o.calls), ms(o.p50), ms(o.p95)],
  });
  return <main className="analytics">
    <section className="heading">
      <h1>Analytics</h1>
      <div className="actions">
        {agent && <button onClick={() => change({ ...view, agent: "" })} aria-label={`Show all agents, not only ${agent}`}>{display(agent)} ✕</button>}
        <label><input type="checkbox" checked={failed} onChange={e => change({ ...view, failed: e.target.checked })} />Only runs with errors</label>
        <select aria-label="Analytics source" value={source} onChange={e => change({ ...view, source: e.target.value })}>
          <option value="">All sources</option>
          {Object.entries(sources).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          <option value="other">SDK / OTLP</option>
        </select>
        <select aria-label="Time range" value={hours} onChange={e => change({ ...view, hours: Number(e.target.value) })}>
          {Object.entries(periods).map(([value, label]) => <option key={value} value={value}>Last {label}</option>)}
        </select>
      </div>
    </section>
    <section>
      <details className="more" open={filtersOpen}><summary>Projects and saved filters</summary>
        <ReleaseFilters catalog={catalog} value={view.labels} change={labels => change({ ...view, labels })} />
        <SavedFilters view={view} change={change} sources={sources} />
      </details>
      {error && <div role="alert" className="actions error">{report ? "Refresh failed. Showing the last snapshot." : "Could not load analytics."}<button onClick={retry}>Retry</button></div>}
      {report && <div className="heading">
        <small>As of {new Date(report.end / 1000).toLocaleString()} · Each message to an agent counts as one run</small>
        {total && <button onClick={() => explore(within)}>Show {num(total.traces)} runs</button>}
      </div>}
    </section>
    {!report ? !error && <section role="status">Loading analytics…</section> : !total ?
      <section className="profile">No runs match in the last {periods[hours]}.</section> : <>
      <section>
        <dl className="metrics">
          <div><dt>Runs</dt><dd>{num(total.traces)}</dd>{before ? <Change now={total.traces} before={before.traces} hours={hours} /> : <small>No earlier runs to compare</small>}</div>
          <div><dt>Runs with errors</dt><dd>{percent(total.failures, total.traces)}</dd>
            <small>{total.failures ? `${num(total.stopped)} failed · ${num(total.failures - total.stopped)} recovered` : "No errors"}</small>
            <Change now={total.failures / total.traces * 100} before={before && before.failures / before.traces * 100} points worse hours={hours} /></div>
          <div><dt>Slow runs (P95)</dt><dd>{ms(total.p95)}</dd>
            <small>{total.traces < 20 ? "Close to the slowest: fewer than 20 runs" : `Typical (P50) ${ms(total.p50)} · P99 ${ms(total.p99)}`}</small>
            <Change now={total.p95} before={before?.p95} worse hours={hours} /></div>
          <div><dt>Tokens per run</dt><dd>{num(Math.round(perRun(total)))}</dd><small>{num(total.input + total.output)} in total</small>
            <Change now={perRun(total)} before={before && perRun(before)} hours={hours} /></div>
          <div><dt>Estimated cost{partial && priced.length > 0 && " · partial"}</dt><dd>{priced.length ? usd(priced.reduce((sum, m) => sum + estimate(m, rates)!, 0)) : "—"}</dd>
            <small>{priced.length ? `${num(pricedTokens)} of ${num(total.input + total.output)} tokens priced` : "Set prices under Models"}</small></div>
        </dl>
      </section>
      {report.causes.length > 0 && <article className="comparison causes">
        <h2>What fails</h2>
        <p>Grouped by the step where each failure began and its reason.</p>
        <Table columns={["Step", "Runs", "Failed", "Recovered", "Last seen"]} rows={report.causes.map(c => ({
          id: JSON.stringify([c.step, c.error]), note: c.error ?? "No reason reported", open: () => explore({ ...within, step: c.step, reason: c.error ?? "", failed: true }),
          cells: [display(c.step), c.runs, { text: num(c.stopped), bad: c.stopped > 0 }, c.runs - c.stopped, new Date(c.last / 1000).toLocaleString()] }))} />
      </article>}
      {(Object.keys(metrics) as (keyof typeof metrics)[]).map(metric => <Trend key={metric} report={report} metric={metric} explore={explore} />)}
      <article className="comparison">
        <h2>Agents</h2>
        <p>Select one to filter this page. Model and tool time are per run, and add up calls that overlap. Many model calls in one run can mean a loop.</p>
        <Table columns={["Agent", "Runs", "With errors", "P50", "P95", "Model time", "Tool time", "Tokens per run", "Model calls per run"]} rows={report.agents.map(a => ({
          id: a.key, open: () => change({ ...view, agent: a.key }),
          cells: [display(a.key), a.traces, rate(a.failures, a.traces), ms(a.p50), ms(a.p95), a.models ? ms(a.model_ms / a.traces) : "—", a.tools ? ms(a.tool_ms / a.traces) : "—",
            Math.round(perRun(a)) || "—", a.models ? `${(a.models / a.traces).toFixed(1).replace(".0", "")} · most ${num(a.most_models)}` : "—"] }))} />
      </article>
      <Outliers report={report} explore={explore} />
      {tools.length > 0 && <article className="comparison"><h2>Tools</h2>
        <Table columns={["Tool", "Calls", "Failed", "P50", "P95"]} rows={tools.map(call)} /></article>}
      <article className="comparison"><h2>Models</h2>
        {!models.length ? <p>No model calls recorded.</p> : <>
          <Table columns={["Model", "Calls", "Failed", "P50", "P95", "Output speed", "Input", "Output", "Usage coverage", "Est. USD"]} rows={models.map(m => {
            const cost = estimate(m, rates);
            return { ...call(m), cells: [...call(m).cells, m.output && m.total_ms ? `${(m.output / m.total_ms * 1000).toFixed(0)} tok/s` : "—", m.input, m.output,
              `${m.complete}/${m.calls} complete${m.unknown > 0 ? ` · ${m.unknown} unknown` : ""}`,
              cost === null ? "—" : `${usd(cost)}${m.complete < m.calls ? " · partial" : ""}`] };
          })} />
          <details>
            <summary>Local pricing · USD per million tokens</summary>
            <p>Enter both rates to estimate reported usage. Rates stay in this browser and apply to the selected history. Estimates exclude unpriced usage and do not account for discounts or subscriptions.</p>
            {!stored && <p className="error">Rates could not be saved in this browser.</p>}
            {!models.some(m => m.label) && <p>No model names were reported.</p>}
            {models.filter(m => m.label).map(m => <div key={modelId(m)} className="rates">
              <strong>{from(m)} · {m.label} · {m.kind}</strong>
              {["Input", "Output"].map((label, i) => <label key={label}>{label}
                <input type="number" step="any" min="0" placeholder="Unset" value={rates[modelId(m)]?.[i] ?? ""}
                  onChange={e => price(m, i, e.target.value)} /></label>)}
            </div>)}
          </details></>}
      </article>
      {steps.length > 0 && <article className="comparison"><h2>Other steps</h2>
        <Table columns={["Step", "Calls", "Failed", "P50", "P95"]} rows={steps.slice(0, 15).map(o => ({ ...call(o), note: kinds[o.kind] }))} />
        {steps.length > 15 && <small>Showing the 15 that took the most time, of {steps.length}.</small>}</article>}
    </>}
  </main>;
}
