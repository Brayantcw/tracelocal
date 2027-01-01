import { labelsQuery, type Release } from "./Projects";
import type { Source, Span, Trace } from "./Trace";

export type RunRow = Partial<Release> & {
  id: string; session_id: string | null; trace_id: string; name: string; question: string | null;
  source: Source | "other"; start: number; end: number; duration: number; traces: number; count: number;
  tokens: number; models: number; tools: number; failures: number; failed: boolean;
  failed_step: string | null; error: string | null; waiting: boolean; messages: boolean;
};
export type Drill = { start: number; end: number; page: number; source: string; failed: boolean; agent: string; step: string; reason?: string; labels: Release };
export type Read = <T>(path: string, signal: AbortSignal) => Promise<T>;
export type Detail = { run: string; trace: string; turns: Trace[]; spans: Span[]; expiry: number };
type StoredSpan = Omit<Span, "content"> & { content?: string };

export const single = (r: RunRow): Trace => ({ trace_id: r.trace_id, name: r.name, start: r.start, end: r.end, failed: r.failures > 0,
  count: r.count, tokens: r.tokens, source: r.source, session_id: r.session_id ?? undefined,
  project: r.project, environment: r.environment, version: r.version });
const plain = (t: Trace): RunRow => ({ ...t, id: t.trace_id, session_id: t.session_id ?? null, question: null, duration: t.end - t.start,
  traces: 1, models: 0, tools: 0, failures: Number(t.failed), failed: t.failed, failed_step: null, error: null, waiting: false, messages: false });

export async function loadRuns(read: Read, signal: AbortSignal, query: string, labels: Release, drill?: Drill) {
  if (!drill) {
    const params = labelsQuery(labels);
    params.set("q", query);
    return { list: await read<RunRow[]>(`runs?${params}`, signal), more: false };
  }
  const { labels: scope, ...filters } = drill;
  const params = labelsQuery(scope);
  for (const [name, value] of Object.entries(filters)) {
    if (value !== undefined) params.set(name, String(value));
  }
  const found = await read<{ traces: Trace[]; more: boolean }>(`analytics/traces?${params}`, signal);
  return { list: found.traces.map(plain), more: found.more };
}

export async function loadDetail(read: Read, signal: AbortSignal, run: RunRow, trace: string, labels: Release): Promise<Detail> {
  const sessionPath = (suffix = "") => `sessions/${run.session_id}${suffix}?${labelsQuery(labels)}`;
  const turns = run.session_id && run.traces > 1 ? (await read<Trace[]>(sessionPath(), signal)).reverse() : [single(run)];
  let rows: StoredSpan[];
  if (run.traces > 1 && !trace) {
    const [steps, kept] = await Promise.all([
      read<StoredSpan[]>(sessionPath("/steps"), signal),
      read<StoredSpan[]>(sessionPath("/history"), signal),
    ]);
    const messages = new Map(kept.map(s => [s.trace_id + s.id, s]));
    rows = steps.map(s => messages.get(s.trace_id + s.id) ?? s).reverse();
  } else rows = await read<StoredSpan[]>(`traces/${trace || run.trace_id}`, signal);
  let expiry = Infinity;
  const spans = rows.map(({ content, ...span }): Span => {
    if (!content) return span;
    if (span.expires) expiry = Math.min(expiry, span.expires * 1000);
    return { ...span, content: JSON.parse(content) };
  });
  return { run: run.id, trace, turns, spans, expiry };
}
