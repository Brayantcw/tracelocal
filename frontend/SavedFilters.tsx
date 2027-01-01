import { useState } from "react";
import type { View } from "./Analytics";
import { unfiltered } from "./Projects";

const filterKey = "tracelocal.analytics.filters.v1";
type Saved = View & { name: string };

export const hasSavedFilters = () => (localStorage.getItem(filterKey) ?? "[]") !== "[]";

export function SavedFilters({view, change, sources}: {view: View; change: (view: View) => void; sources: Record<string,string>}) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<Saved[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(filterKey) ?? "[]").filter((v: Saved) =>
        typeof v.name === "string" && [1,24,168,720].includes(v.hours) &&
        ["", "other", ...Object.keys(sources)].includes(v.source) && typeof v.failed === "boolean")
        .map((s: Saved) => ({ ...s, agent: s.agent ?? "", labels: s.labels ?? unfiltered }));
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
        s.agent===view.agent && JSON.stringify(s.labels)===JSON.stringify(view.labels)}
        onClick={() => change({hours:s.hours,source:s.source,failed:s.failed,agent:s.agent,labels:s.labels})}>{s.name}</button>
      <button aria-label={`Delete ${s.name}`} onClick={() => store(saved.filter(item => item !== s))}>×</button>
    </div>)}
    {error && <small role="alert">{error}</small>}
  </div>;
}
