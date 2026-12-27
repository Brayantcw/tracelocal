import { useState } from "react";
import type { Trace } from "./src";

export type Release = {project:string; environment:string; version:string};
export const unfiltered: Release = {project:"", environment:"", version:""};
export const tag = (r: Partial<Release>) => r.project ? `${r.project} · ${r.environment} · ${r.version}` : "Unassigned";
export const labelsQuery = (r: Release) => new URLSearchParams({
  project:r.project, environment:r.environment, version:r.version
}).toString();

export function ReleaseFilters({catalog, value, change}: {
  catalog: Release[]; value: Release; change: (r:Release) => void;
}) {
  const scoped = catalog.filter(r => !value.project || r.project === value.project);
  const versions = scoped.filter(r => !value.environment || r.environment === value.environment);
  return <div className="release-filters">
    {(["project","environment","version"] as const).map((field,i) =>
      <select key={field} aria-label={field} value={value[field]} onChange={e => {
        const v = e.target.value;
        change(field === "project" ? {...unfiltered,project:v} : field === "environment"
          ? {...value,environment:v,version:""} : {...value,version:v});
      }}>
        <option value="">All {field}s</option>
        {[...new Set([catalog,scoped,versions][i].map(r=>r[field]))].sort().map(v=><option key={v}>{v}</option>)}
      </select>)}
  </div>;
}

export function Projects({catalog, session, refresh, explore}: {
  catalog: Release[]; session: string; refresh: () => void; explore: (r: Release) => void;
}) {
  const [message, setMessage] = useState("");
  async function register(form: HTMLFormElement) {
    const release = Object.fromEntries(new FormData(form));
    try {
      const r = await fetch("/api/v1/projects",{method:"POST",headers:{"x-tracelocal-key":session,
        "Content-Type":"application/json"},body:JSON.stringify(release)});
      if (r.status===409) return setMessage("That release already exists.");
      if (!r.ok) throw Error();
      setMessage("Registered. Future traces can use these labels.");
      form.reset(); refresh();
    } catch { setMessage("Could not register this release. Check your session and labels."); }
  }
  return <main className="projects">
    <section className="heading"><h1>Projects</h1><small>{catalog.length} approved releases</small></section>
    <article><h2>Register a release</h2>
      <p>Use static, non-sensitive names. Only registered combinations are accepted. Labels organize traces, not access permissions.</p>
      <form onSubmit={e=>{e.preventDefault();register(e.currentTarget);}}>
        {["project","environment","version"].map((field,i)=><label key={field}>{field}
          <input required name={field} pattern={"[A-Za-z0-9._\\-]+"} maxLength={48} placeholder={["booking","local","v3"][i]} />
        </label>)}
        <button>Register release</button>
      </form>
      <small role="status">{message}</small>
    </article>
    <article><h2>Approved releases</h2>
      <p>Use these labels with the Python SDK or choose a release under Integrations. Earlier traces stay unassigned.</p>
      {catalog.map(r=><section className="model" key={tag(r)}>
        <div className="heading"><strong>{tag(r)}</strong><button onClick={()=>explore(r)}>View traces</button></div>
        <code>Client(project="{r.project}", environment="{r.environment}", version="{r.version}")</code>
      </section>)}
    </article>
  </main>;
}

type Step = {name:string;kind:string;calls:number;duration:number;failed:number;input:number;output:number;unknown:number};
export type Comparison = {trace: Trace; steps: Step[]}[];

export function Compare({runs, swap, close}: {runs:Comparison; swap:()=>void; close:()=>void}) {
  const numbers = runs.map(({trace:t,steps})=>{
    const models = steps.filter(s=>s.kind==="llm" || s.kind==="embedding");
    const sum = (items:Step[],field:keyof Pick<Step,"calls"|"input"|"output"|"unknown">) =>
      items.reduce((n,s)=>n+s[field],0);
    return {duration:(t.end-t.start)/1000,calls:sum(models,"calls"),tools:sum(steps.filter(s=>s.kind==="tool"),"calls"),
      input:sum(models,"input"),output:sum(models,"output"),unknown:sum(models,"unknown")};
  });
  const labels = {duration:"Latency (ms)",calls:"Model calls",tools:"Tool calls",input:"Input tokens",output:"Output tokens"};
  const names = [...new Set(runs.flatMap(r=>r.steps.map(s=>`${s.kind} · ${s.name}`)))];
  return <main className="projects compare">
    <section className="heading"><h1>Compare traces</h1><div className="actions"><button onClick={swap}>Swap sides</button><button onClick={close}>Back to traces</button></div></section>
    <article>
      <div className="compare-row"><strong>Run</strong>{runs.map(({trace:t},i)=><div key={t.trace_id}>
        <small>{i===0?"BASELINE":"CANDIDATE"}</small><strong>{tag(t)}</strong>
        <p>{t.name} · {t.source === "other" ? "SDK / OTLP" : t.source} · {t.trace_id.slice(0,8)}</p>
        <small>{new Date(t.start/1000).toLocaleString()}</small>
        <strong className={t.failed?"error":""}>{t.failed?"Failed":"No errors"}</strong>
      </div>)}</div>
      {(Object.keys(labels) as (keyof typeof labels)[]).map(field=>{
        const [a,b]=numbers.map(r=>r[field]);
        const format=(n:number)=>n.toLocaleString(undefined,{maximumFractionDigits:2});
        return <div key={field} className="compare-row"><strong>{labels[field]}</strong>
          <span>{format(a)}</span><span>{format(b)} <small>{b>a?"+":""}{format(b-a)}{a>0 && ` (${((b-a)/a*100).toFixed(1)}%)`}</small></span>
        </div>;
      })}
      <p>Changes are candidate minus baseline. Tokens include model and embedding calls only.</p>
      {numbers.some(n=>n.unknown>0) && <p className="error">Some calls have incomplete or unknown usage. Token differences may be partial.</p>}
    </article>
    <article><h2>Operation differences</h2><p>Counts and summed durations by kind and approved name. Parallel operations may overlap.</p>
      {!names.length && <p>No model, tool, embedding or retrieval calls recorded.</p>}
      {names.map(name=><div className="compare-row" key={name}><strong>{name}</strong>{runs.map(r=>{
        const step=r.steps.find(s=>`${s.kind} · ${s.name}`===name);
        return <span key={r.trace.trace_id}>{step ? `${step.calls} ${step.calls===1 ? "call" : "calls"} · ${(step.duration/1000).toFixed(2)} ms` : "Not called"}
          {!!step?.failed && <small className="error">{step.failed} failed</small>}</span>;
      })}</div>)}
    </article>
  </main>;
}
