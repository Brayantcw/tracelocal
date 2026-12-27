import { useState } from "react";

export type Policy = { capture: boolean; days: number; keychain: boolean };
const labels = { ingest: "ingestion", capture: "capture", gateway: "gateway", read: "read-only" };
type Scope = keyof typeof labels;

export async function scopedKey(session: string, scope: Scope, rotate = false) {
  const response = await fetch(`/api/v1/access/${scope}`, {
    method: rotate ? "DELETE" : "POST", headers: {"x-tracelocal-key": session},
    redirect: "error", cache: "no-store"
  });
  if (!response.ok) throw Error("Credential unavailable");
  return response.text();
}

export function KeyActions({session, scope}: {session: string; scope: Scope}) {
  const [notice, setNotice] = useState("");
  async function handle(rotate: boolean) {
    if (rotate && !confirm(`Replace the ${labels[scope]} key? Existing clients using it will stop working.`)) return;
    try {
      const value = await scopedKey(session, scope, rotate);
      if (!rotate) await navigator.clipboard.writeText(value);
      setNotice(rotate ? "Key replaced. Copy the new key for your clients." : "Copied.");
    } catch {
      setNotice("Could not complete the request. Check your session and clipboard permissions.");
    }
  }
  return <div className="actions">
    <button onClick={() => handle(false)}>Copy {labels[scope]} key</button>
    <button onClick={() => handle(true)}>Rotate {labels[scope]} key</button>
    <small role="status">{notice}</small>
  </div>;
}
