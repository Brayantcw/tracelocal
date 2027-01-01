import icon from "../assets/icon.svg";
import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Policy } from "./Access";
import { Analytics, type Report, type View } from "./Analytics";
import { AgentSetup } from "./Connect";
import { Gateway, type GatewayData } from "./Gateway";
import { Integrations } from "./Integrations";
import { MessageSettings } from "./Messages";
import { Projects, labelsQuery, unfiltered, type Release } from "./Projects";
import { Runs } from "./Runs";
import type { Drill, RunRow } from "./runApi";
import { sources } from "./Trace";
import { clearNavigation, clearRunFilters, pages, sessionName, useNavigation, useTabState, type Page } from "./navigation";
import "./style.css";

const launchCode = new URLSearchParams(location.hash.slice(1)).get("launch");
if (new URLSearchParams(location.search).has("desktop")) sessionStorage.setItem("tracelocal.desktop", "1");
const desktop = sessionStorage.getItem("tracelocal.desktop") === "1";
if (launchCode !== null) history.replaceState(null, "", location.pathname);
if (launchCode || !sessionStorage.getItem(sessionName)) clearNavigation();

function App() {
  const [key, setKey] = useState(() => launchCode ? "" : sessionStorage.getItem(sessionName) ?? "");
  const [connecting, setConnecting] = useState(Boolean(launchCode));
  const [error, setError] = useState("");
  const { page, drill, setDrill, navigate } = useNavigation();
  const [policy, setPolicy] = useState<Policy>();
  const [catalog, setCatalog] = useState<Release[]>([]);
  const [labels, setLabels] = useTabState("labels", unfiltered);
  const [source, setSource] = useTabState("source", "");
  const [view, setView] = useTabState<View>("analytics", { hours: 24, source: "", failed: false, agent: "", labels: unfiltered });
  const [report, setReport] = useState<Report>();
  const [gateway, setGateway] = useState<GatewayData>();
  const [activity, setActivity] = useState([]);
  const [tab, setTab] = useTabState("connect", "Agents");
  const [latest, setLatest] = useState<RunRow[]>([]);
  const [retry, setRetry] = useState(0);

  const read = useCallback(async (path: string, signal: AbortSignal) => {
    const response = await fetch("/api/v1/" + path, { signal, headers: { "x-tracelocal-key": key }, cache: "no-store" });
    if (!signal.aborted && response.status === 401) {
      sessionStorage.removeItem(sessionName);
      clearNavigation();
      setKey(""); setPolicy(undefined); setReport(undefined); setGateway(undefined); setLatest([]);
      setError("Your session expired.");
    }
    if (!response.ok) throw Error("Cannot read traces.");
    return response.json();
  }, [key]);
  async function signIn(admin?: string) {
    setConnecting(true);
    try {
      const response = await fetch(admin ? "/api/v1/login" : "/api/v1/launch", { method: "POST", cache: "no-store", redirect: "error",
        headers: admin ? { "x-tracelocal-key": admin } : { "x-tracelocal-launch": launchCode! } });
      if (!response.ok) throw Error();
      const token = await response.text();
      sessionStorage.setItem(sessionName, token);
      setError(""); setKey(token);
    } catch {
      setError(admin ? "Invalid dashboard key." : "Automatic sign-in failed. The launch link may have expired or already been used.");
    } finally { setConnecting(false); }
  }
  useEffect(() => { if (launchCode) signIn(); }, []);
  async function signOut() {
    try { await fetch("/api/v1/logout", { method: "POST", headers: { "x-tracelocal-key": key } }); }
    finally { sessionStorage.removeItem(sessionName); clearNavigation(); location.replace(location.pathname); }
  }
  useEffect(() => {
    if (!key) return;
    let timer: number;
    let controller: AbortController;
    async function refresh() {
      if (document.hidden) return;
      controller = new AbortController();
      const signal = controller.signal;
      const keep = <T,>(set: (value: T) => void) => (value: T) => { if (!signal.aborted) set(value); };
      try {
        await Promise.all([read("access", signal).then(keep(setPolicy)), read("projects", signal).then(keep(setCatalog)),
          page === "Analytics" && !drill && read(`analytics?hours=${view.hours}&source=${view.source}&failed=${view.failed}&agent=${encodeURIComponent(view.agent)}&${labelsQuery(view.labels)}`, signal).then(keep(setReport)),
          page === "Connect" && read("gateway", signal).then(keep(setGateway)),
          page === "Connect" && read("integrations", signal).then(keep(setActivity))]);
        if (!signal.aborted) setError("");
      } catch {
        if (!signal.aborted) setError(old => old || "TraceLocal is not responding. Retrying…");
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, page === "Connect" ? 2000 : 30000);
    }
    const stop = () => { controller?.abort(); clearTimeout(timer); };
    const visibility = () => { stop(); refresh(); };
    document.addEventListener("visibilitychange", visibility);
    refresh();
    return () => { stop(); document.removeEventListener("visibilitychange", visibility); };
  }, [key, page, view, drill, retry]);
  function go(next: Page, where?: Drill) {
    navigate(next, where); setError("");
  }
  function explore(labels: Release, source = "") {
    clearRunFilters();
    setLabels(labels); setSource(source); go("Runs");
  }
  const connect = () => { setTab("Agents"); go("Connect"); };
  if (connecting || !key) return <><header><b><img src={icon} alt="" />TraceLocal</b></header>
    {error && <p role="alert" className="error">{error}</p>}
    {connecting ? <p role="status" className="connecting">Connecting to TraceLocal…</p> : <form onSubmit={e => {
      e.preventDefault(); signIn(String(new FormData(e.currentTarget).get("key")).trim());
    }}>
      <h2>Sign in to TraceLocal</h2>
      {desktop ? <p>Choose <strong>Sign in again</strong> from the TraceLocal icon in the menu bar. Your agents are still being recorded.</p>
        : <p>On macOS, open <strong>TraceLocal.command</strong> again for a signed-in tab. Your running server stays online.</p>}
      <details open={!desktop}><summary>Use a dashboard key</summary>
        <p>Enter TRACELOCAL_ADMIN_KEY. Agent keys cannot sign in.</p>
        <input type="password" name="key" aria-label="Dashboard key" required autoComplete="off" />
        <button>Connect</button></details>
    </form>}</>;
  return <>
    <header><b><img src={icon} alt="" />TraceLocal</b>
      <nav>{pages.map(name => <button key={name} aria-pressed={page === name} onClick={() => go(name)}>{name}</button>)}</nav>
    </header>
    {error && page !== "Runs" && <p role="alert" className="error">{error}</p>}
    {!policy ? <p role="status" className="connecting">{error || "Loading…"}</p>
    : page === "Runs" ? <Runs key={drill ? `page ${drill.page}` : "runs"} session={key} policy={policy} catalog={catalog} read={read} drill={drill} setDrill={setDrill}
      back={() => history.back()} labels={labels} setLabels={setLabels} source={source} setSource={setSource} seen={setLatest} setup={connect} />
    : page === "Analytics" ? <Analytics catalog={catalog} report={report} view={view} sources={sources} error={error}
      retry={() => { setError(""); setRetry(n => n + 1); }}
      explore={selection => go("Runs", { page: 0, step: "", source: view.source, failed: view.failed, agent: view.agent, labels: view.labels, ...selection })}
      change={next => { setReport(undefined); setError(""); setView(next); }} />
    : page === "Connect" ? <main className="page"><h1>Connect an agent</h1>
      <div className="tabs">{["Agents", "Coding assistants", "Local models"].map(name => <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>{name}</button>)}</div>
      {tab === "Agents" ? <article><AgentSetup session={key} /></article>
        : tab === "Coding assistants" ? <Integrations catalog={catalog} activity={activity} localKey={key} policy={policy} />
        : gateway && <Gateway data={gateway} localKey={key} explore={provider => explore(unfiltered, provider)} />}
    </main>
    : <main className="page"><h1>Settings</h1>
      <article><h2>Messages</h2><MessageSettings session={key} policy={policy} agents={latest} connect={connect} changed={() => setRetry(n => n + 1)} /></article>
      <article><h2>Storage</h2><p>Everything stays on this Mac. Each trace is deleted {policy.days} days after its last new step arrives. Messages expire after 24 hours.</p></article>
      <Projects catalog={catalog} session={key} refresh={() => setRetry(n => n + 1)} explore={explore} />
      <article><h2>Session</h2><button className="cta" onClick={signOut}>Sign out</button></article>
    </main>}
  </>;
}

createRoot(document.getElementById("root")!).render(<App />);
