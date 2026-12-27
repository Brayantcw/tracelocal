import { useState } from "react";
import { ReleaseFilters, unfiltered, type Release } from "./Projects";

type Bucket = {
  bucket: number; traces: number; failures: number; input: number; output: number;
  p50: number; p95: number; p99: number;
};
type Operation = {
  source: string; kind: string; label: string | null; calls: number;
  failures: number; input: number; output: number; latency: number; complete: number; unknown: number;
};
export type Report = {
  start: number; end: number; buckets: number; summary: Bucket | null;
  series: Bucket[]; operations: Operation[];
};
type Rates = Record<string, [string, string]>;
const priceKey = "tracelocal.prices.v1";
const modelId = (m: Operation) => JSON.stringify([m.source, m.kind, m.label]);
const usd = (cost: number) => cost.toLocaleString("en-US", {style:"currency", currency:"USD", maximumFractionDigits: 6});
const ms = (duration: number) => duration >= 1000 ? `${(duration / 1000).toFixed(2)} s` : `${duration.toFixed(1)} ms`;
const num = (n: number) => n.toLocaleString();

function estimate(model: Operation, rates: Rates) {
  const rate = rates[modelId(model)];
  if (!model.label || !rate || !(model.input + model.output || model.complete)) return null;
  if (rate.some(v => !v.trim() || !Number.isFinite(Number(v)) || Number(v) < 0)) return null;
  return (model.input * Number(rate[0]) + model.output * Number(rate[1])) / 1_000_000;
}

type Explore = (start: number, end: number) => void;
export type View = {hours: number; source: string; failed: boolean; labels: Release};
const filterKey = "tracelocal.analytics.filters.v1";
type Saved = View & {name: string};

function SavedViews({view, change, sources}: {view: View; change: (view: View) => void; sources: Record<string,string>}) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<Saved[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(filterKey) ?? "[]").filter((v: Saved) =>
        typeof v.name === "string" && [1,24,168,720].includes(v.hours) &&
        ["", "other", ...Object.keys(sources)].includes(v.source) && typeof v.failed === "boolean")
        .map((s:Saved) => ({...s, labels: s.labels ?? unfiltered}));
    } catch { return []; }
  });
  function store(items: Saved[]) {
    try {
      localStorage.setItem(filterKey, JSON.stringify(items));
      setSaved(items); setName(""); setError("");
    } catch { setError("Could not save filters in this browser."); }
  }
  return <div className="saved-views">
    <input aria-label="Filter name" placeholder="Name this filter" maxLength={48} value={name} onChange={e => setName(e.target.value)} />
    <button disabled={!name.trim()} onClick={() => store([...saved.filter(s => s.name !== name.trim()), {...view, name: name.trim()}])}>
      {saved.some(s => s.name === name.trim()) ? "Replace filter" : "Save filter"}
    </button>
    {saved.map(s => <div key={s.name}>
      <button aria-pressed={s.source===view.source && s.hours===view.hours && s.failed===view.failed &&
        JSON.stringify(s.labels)===JSON.stringify(view.labels)}
        onClick={() => change({hours:s.hours,source:s.source,failed:s.failed,labels:s.labels})}>{s.name}</button>
      <button aria-label={`Delete ${s.name}`} onClick={() => store(saved.filter(item => item !== s))}>×</button>
    </div>)}
    {error && <small role="alert">{error}</small>}
  </div>;
}

function Trend({ report, metric, explore }: { report: Report; metric: "volume" | "tokens" | "latency"; explore: Explore }) {
  const [selected, choose] = useState<number>();
  const bins = Array.from({length: report.buckets}, (_, i) => report.series.find(b => b.bucket === i));
  const values = bins.map(b => !b ? [0,0] : metric === "volume" ? [b.traces-b.failures, b.failures]
    : metric === "tokens" ? [b.input,b.output] : [b.p95,0]);
  const max = Math.max(1, ...values.map(([a,b]) => a+b));
  const time = (i: number) => new Date((report.start + (report.end-report.start)*i/report.buckets)/1000)
    .toLocaleString(undefined, { ...(report.buckets >= 24 ? {month:"short",day:"numeric"} : {}), hour:"2-digit",minute:"2-digit" });
  const describe = (i: number) => {
    const b = bins[i];
    if (!b) return "No traces";
    if (metric === "volume") return `${num(b.traces)} traces · ${num(b.failures)} failed`;
    if (metric === "tokens") return `${num(b.input)} in · ${num(b.output)} out`;
    return `P50 ${ms(b.p50)} · P95 ${ms(b.p95)} · P99 ${ms(b.p99)}`;
  };
  const index = selected ?? report.series.at(-1)!.bucket;
  return <article className={`trend ${metric}`}>
    <h2>{metric === "volume" ? "Trace volume" : metric === "tokens" ? "Token usage" : "P95 latency"}</h2>
    <small>{metric === "volume" ? "Teal: successful · Red: failed" : metric === "tokens" ? "Blue: input · Purple: output" : "End-to-end trace duration"}</small>
    <div className="plot">
    <div className="scale"><span>{metric === "latency" ? ms(max) : num(max)}</span><span>0</span></div>
    <div className="bars">
      {values.map(([a,b], i) => <button key={i} aria-pressed={index === i}
        aria-label={`${time(i)}: ${describe(i)}`} onFocus={() => choose(i)} onClick={() => {
          choose(i);
          const width = (report.end-report.start)/report.buckets;
          if (bins[i]) explore(report.start + i*width, report.start + (i+1)*width);
        }}
        onMouseEnter={() => choose(i)}>
        <span style={{height:`${b/max*100}%`}}/><span style={{height:`${a/max*100}%`}}/>
      </button>)}
    </div></div>
    <div className="axis"><small>{time(0)}</small><small>{time(report.buckets)}</small></div>
    <strong>{describe(index)}</strong><small>{time(index)} – {time(index+1)}</small>
  </article>;
}

export function Analytics({report, view, sources, change, explore, error, retry, catalog}: {
  catalog: Release[];
  report?: Report; view: View; sources: Record<string,string>; error: string;
  change: (view: View) => void; explore: Explore; retry: () => void;
}) {
  const {hours,source,failed} = view;
  const [rates, setRates] = useState<Rates>(() => {
    try { return JSON.parse(localStorage.getItem(priceKey) || "{}") ?? {}; } catch { return {}; }
  });
  const [saved, setSaved] = useState(true);
  const total = report?.summary;
  const models = report?.operations.filter(o => o.kind !== "tool") ?? [];
  const tools = report?.operations.filter(o => o.kind === "tool") ?? [];
  const priced = models.filter(m => estimate(m, rates) !== null);
  const pricedTokens = priced.reduce((n,m) => n+m.input+m.output,0);
  const partial = models.some(m => m.complete < m.calls || estimate(m, rates) === null);
  function edit(m: Operation, i: number, value: string) {
    const id = modelId(m);
    const pair: [string,string] = [...(rates[id] ?? ["", ""])];
    pair[i] = value;
    const next = {...rates, [id]: pair};
    if (pair.every(v => !v)) delete next[id];
    setRates(next);
    try { localStorage.setItem(priceKey, JSON.stringify(next)); setSaved(true); }
    catch { setSaved(false); }
  }
  const name = (m: Operation) => `${sources[m.source] ?? "SDK / OTLP"} · ${m.label ?? "Unidentified"}`;
  return <main className="analytics">
    <section className="heading">
      <h1>Analytics</h1>
      <div className="actions">
        <label><input type="checkbox" checked={failed} onChange={e => change({...view,failed:e.target.checked})}/>Failed traces only</label>
        <select aria-label="Analytics source" value={source} onChange={e => change({...view,source:e.target.value})}>
          <option value="">All sources</option>
          {Object.entries(sources).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
          <option value="other">SDK / OTLP</option>
        </select>
        <select aria-label="Time range" value={hours} onChange={e => change({...view,hours:Number(e.target.value)})}>
          <option value={1}>Last hour</option><option value={24}>Last 24 hours</option>
          <option value={168}>Last 7 days</option><option value={720}>Last 30 days</option>
        </select>
      </div>
    </section>
    <section>
      <ReleaseFilters catalog={catalog} value={view.labels} change={labels=>change({...view,labels})} />
      <SavedViews view={view} change={change} sources={sources} />
      {error && <div role="alert" className="actions error">{report ? "Refresh failed. Showing the last snapshot." : "Could not load analytics."}<button onClick={retry}>Retry</button></div>}
      {report && <div className="heading">
        <small>As of {new Date(report.end/1000).toLocaleString()} · By trace start · Any failed span marks a trace failed</small>
        {total && <button onClick={() => explore(report.start,report.end)}>Explore {num(total.traces)} traces</button>}
      </div>}
    </section>
    {!report ? !error && <section role="status">Loading analytics…</section> : !total ?
      <section className="profile">No traces for this source and time range.</section> : <>
      <section>
        <dl className="metrics">
          <div><dt>Traces</dt><dd>{num(total.traces)}</dd><small>{num(total.failures)} failed</small></div>
          <div><dt>Success rate</dt><dd>{((1-total.failures/total.traces)*100).toFixed(1)}%</dd><small>Across all selected traces</small></div>
          <div><dt>Model tokens</dt><dd>{num(total.input+total.output)}</dd><small>{num(total.input)} in · {num(total.output)} out</small></div>
          <div><dt>Estimated cost{partial && priced.length > 0 && " · partial"}</dt><dd>{priced.length ? usd(priced.reduce((sum,m) => sum+estimate(m,rates)!,0)) : "—"}</dd>
            <small>{num(pricedTokens)} of {num(total.input + total.output)} reported tokens priced</small></div>
        </dl>
        <div className="percentiles"><strong>Trace latency</strong>
          <span>P50 <b>{ms(total.p50)}</b></span><span>P95 <b>{ms(total.p95)}</b></span><span>P99 <b>{ms(total.p99)}</b></span>
        </div>
      </section>
      <section><small>Select a chart bar to open its traces in Explorer. Saved filters use rolling ranges and stay in this browser.</small></section>
      {(["volume","latency","tokens"] as const).map(metric => <Trend key={metric} report={report} metric={metric} explore={explore} />)}
      {[{group: models, title: "Models"}, {group: tools, title: "Tools"}].map(({group,title}) => {
        const model = title === "Models";
        return <article className="comparison" key={title}>
          <h2>{title}</h2>
          {model && <p>Reported model and embedding usage only. Explorer and Sessions also count parent totals. Rows use each call’s source within the selected traces.</p>}
          {!group.length ? <p>No calls recorded.</p> : <div className="scroll">
            <table><thead><tr><th>Source · {model ? "model" : "tool"}</th><th>Calls</th><th>Failed</th><th>Mean latency</th>
              {model && <><th>Usage coverage</th><th>Input</th><th>Output</th><th>Est. USD</th></>}</tr></thead>
              <tbody>{group.map(m => {
                const cost = estimate(m,rates);
                return <tr key={modelId(m)}><td>{name(m)}{m.kind === "embedding" && " (embedding)"}</td><td data-label="Calls">{num(m.calls)}</td>
                  <td data-label="Failed" className={m.failures ? "error" : ""}>{num(m.failures)}</td><td data-label="Mean latency">{ms(m.latency)}</td>
                  {model && <><td data-label="Usage coverage">{m.complete}/{m.calls} complete{m.unknown > 0 && ` · ${m.unknown} unknown`}</td><td data-label="Input">{num(m.input)}</td><td data-label="Output">{num(m.output)}</td><td data-label="Est. USD">{cost === null ? "—" : `${usd(cost)}${m.complete < m.calls ? " · partial" : ""}`}</td></>}</tr>;
              })}</tbody>
            </table>
          </div>}
          {model && <details>
            <summary>Local pricing · USD per million tokens</summary>
            <p>Enter both rates to estimate reported usage. Rates stay in this browser and apply to the selected history. Estimates exclude unpriced usage and do not account for discounts or subscriptions.</p>
            {!saved && <p className="error">Rates could not be saved in this browser.</p>}
            {!models.some(m => m.label) && <p>No approved model IDs. Configure --allow-models for future traces.</p>}
            {models.filter(m => m.label).map(m => <div key={modelId(m)} className="rates">
              <strong>{name(m)} · {m.kind}</strong>
              {["Input","Output"].map((label,i) => <label key={label}>{label}
                <input type="number" step="any" min="0" placeholder="Unset" value={rates[modelId(m)]?.[i] ?? ""}
                  onChange={e => edit(m,i,e.target.value)} /></label>)}
            </div>)}
          </details>}
        </article>;
      })}
    </>}
  </main>;
}
