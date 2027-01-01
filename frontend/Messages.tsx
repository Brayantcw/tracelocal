import { useState } from "react";
import type { Policy } from "./Access";
import type { RunRow } from "./runApi";

export function MessageSettings({ session, policy, changed, agents, connect }: {
  session: string; policy: Policy; changed: () => void; agents: RunRow[]; connect: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  const [notice, setNotice] = useState("");
  const on = policy.capture;
  async function send(method: string, body?: object, path = "messages") {
    setBusy(true); setNotice("");
    try {
      const response = await fetch(`/api/v1/${path}`, { method, body: body && JSON.stringify(body),
        headers: { "x-tracelocal-key": session, "Content-Type": "application/json" } });
      if (!response.ok) throw Error();
      if (method === "DELETE") setNotice("Saved messages deleted.");
      changed();
    } catch { setNotice("Could not change this. TraceLocal may have stopped."); }
    finally { setBusy(false); setSure(false); }
  }
  // The newest run of each agent shows what it sends now.
  const latest = [...new Map([...agents].reverse().map(r => [r.name, r])).values()].reverse().slice(0, 5);
  return <>
    <div className="switch"><strong id="keep">Save messages that agents send</strong>
      <button role="switch" aria-checked={on} aria-labelledby="keep" disabled={busy} onClick={() => send("POST", { enabled: !on })} /></div>
    <p>You choose whether an agent sends its messages when you connect it. {on ? "They are saved on this Mac for 24 hours. Emails and keys are hidden where detected, but some private text can get through."
      : "Saving is off for all of them now. It turns on when you connect an agent with messages included."}</p>
    {latest.length > 0 && <><small>Latest run of each agent</small><ul>{latest.map(r => <li key={r.id}>{r.name}
      {r.messages ? <span className="good">✓ Sent messages</span> : <button className="cta" onClick={connect}>No messages · Show setup</button>}</li>)}</ul></>}
    {sure ? <div className="bar"><button className="danger" disabled={busy} onClick={() => send("DELETE")}>Delete all saved messages</button><button className="cta" onClick={() => setSure(false)}>Cancel</button></div>
      : <button className="link" onClick={() => setSure(true)}>Delete saved messages…</button>}
    <h2>Failure details</h2>
    <div className="switch"><strong id="error-types">Save only error types</strong>
      <button role="switch" aria-checked={policy.error_type_only} aria-labelledby="error-types" disabled={busy}
        onClick={() => send("POST", { enabled: !policy.error_type_only }, "error-type-only")} /></div>
    <p>Error descriptions can contain private text even when message saving is off. Turn this on to omit descriptions from new failures.
      If the agent sends no type, only the failure status is kept. Existing records are unchanged.</p>
    <small role="status">{notice}</small>
  </>;
}
