import { useState } from "react";

export type Policy = { capture: boolean; error_type_only: boolean; days: number; keychain: boolean };
const labels = { ingest: "ingestion", capture: "capture", gateway: "gateway", read: "read-only" };
type Scope = keyof typeof labels;

/** Safari and the Mac app only allow copying during the click, so a value still loading is passed as a promise. */
export async function copyText(value: string | Promise<string>) {
  const text = Promise.resolve(value);
  try {
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then(t => new Blob([t], { type: "text/plain" })) })]);
  } catch {
    const area = document.createElement("textarea");
    area.value = await text;
    area.style.cssText = "position:fixed;opacity:0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    if (!copied) throw Error("Clipboard unavailable");
  }
}

/** Connecting an agent with messages is the consent to save them, so asking for that key turns saving on. */
export async function scopedKey(session: string, scope: Scope, rotate = false) {
  if (scope === "capture" && !rotate) {
    const saving = await fetch("/api/v1/messages", { method: "POST", body: JSON.stringify({ enabled: true }),
      headers: { "x-tracelocal-key": session, "Content-Type": "application/json" } });
    if (!saving.ok) throw Error("Could not turn on messages");
  }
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
      const value = scopedKey(session, scope, rotate);
      await (rotate ? value : copyText(value));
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
