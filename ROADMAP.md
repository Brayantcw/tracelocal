# TraceLocal: project status and roadmap

Snapshot: 2026-12-27. Release organization and trace comparison are implemented ahead of Phase 6.
See [README.md](README.md) for build, launch, instrumentation and test commands.

## Purpose

Inspect AI agents on one developer's computer without requiring a hosted
observability service. Answer three questions: what happened, where did the
time and tokens go, and what did each model or tool return? Keep tracing
independent of the model provider. Local telemetry does not make cloud model
inference local or disable a provider's own telemetry.

## Decisions and progress

| Area | Implemented | Reason |
| --- | --- | --- |
| Runtime | Rust, Tokio, Axum, Tonic, Prost; one native executable | Low overhead and no separate web or database services |
| Ingestion | OTLP HTTP/protobuf on 4318 and gRPC on 4317; bounded queue, batched transactions, acknowledgment after commit | Interoperate with existing instrumentation; handle overload and retries |
| Persistence | SQLite WAL and SQLx; schema upgrades, trace summaries, duplicate span suppression, out-of-order delivery | Single-user storage that survives restarts |
| Explorer | Embedded React, TypeScript and Vite UI; two-second polling, recent metrics, search, source and failure filters | Keep the runtime independent of Node.js |
| Distribution | Native macOS executable and `TraceLocal.command` launcher | Single-use automatic sign-in, refreshable tab, no Docker requirement |
| Instrumentation | Python decorators, context managers and LangChain callbacks usable with LangGraph | Preserve parent-child relationships without replacing the agent framework |
| CLI setup | Copilot CLI and Claude Code launch commands, collector probe, last receipt time and distinct trace counts | Session-specific configuration without editing user settings |
| Debugger phase 1 | Simplified execution tree, waterfall, span inspector, conversation, tool arguments/results and expandable JSON | Connect messages to their execution spans; show internal operations on demand |
| Debugger phase 2 | React Flow graph, collapsible branches, linked inspector, grouped sessions, multi-turn history and offline demo | Follow a conversation across traces, then drill into a specific operation |
| Debugger phase 3 | Native sync/async LangGraph v2 adapter, task and checkpoint timeline, state schema comparison, nested scopes, message chunk counts and interrupt/resume markers | Inspect graph execution without persisting checkpoint values or replaying tools |
| Gateway phase 4 | Optional OpenAI-compatible loopback gateway, SSE forwarding, model metrics and Explorer links | Observe Ollama and LM Studio requests without a tracing SDK or stored bodies |
| Analytics phase 5 | Rolling 1h/24h/7d/30d reports, source filters, interactive trends, latency percentiles, model and tool comparisons, browser-local rates | Analyze history beyond the latest 100 traces without duplicating parent token totals |
| Reliability phase 5.5 | Keep-alive SDK exporter, micro-batches, bounded waits and retries, loss counters, supervised listeners and write draining, report caching, visibility-aware polling and paged timelines | Reduce burst losses and redundant work without a separate broker |
| Analytics review | Claude token fallback, usage and pricing coverage, refresh errors, named filters and chart-to-trace drill-down | Connect trends to individual runs without storing extra content |
| Projects and comparison | Approved project/environment/version combinations, SDK and CLI labeling, saved release filters and side-by-side comparisons | Compare the same booking workflow across v1 and v2 using metadata only |

The Explorer shows the latest 100 traces and up to 2,000 spans per trace.
Summary metrics use that recent window, not all-time traffic. Provider
activity is based on received spans, not process detection. The collector
accepts traces only, not OTLP logs or metrics. It is not a drop-in LangSmith
API server.

## Privacy contract

- Bind to loopback and authenticate both ingestion and reads. Metadata only
  by default. Keep approved labels, opaque IDs, source, type, timing, status
  and token counts; do not retain arbitrary attributes or raw payloads.
- Redacted content requires server opt-in and a scoped capture key per CLI
  launch or Python client. Selected CLI content reaches the local collector
  before filtering. Redaction is best effort, not a guarantee. System
  prompts, hidden reasoning and raw graph state are not inspector features.
- Messages and tool payloads expire from reads after 24 hours. Purge runs
  on startup and every minute while active. Metadata expires after 30 days by default. SQLite is
  not encrypted by the app; WAL files and backups can retain older pages.
  Old metadata-only traces cannot be converted into conversations.
- Keep credentials, local databases, real telemetry, generated screenshots
  and local runtime files out of source control. Use synthetic examples for
  visual review. Full unredacted capture was discussed but is not approved.

## Evidence and limitations

- **Copilot CLI:** a live arithmetic subagent run confirmed nested agent,
  model and tool spans. A separate isolated tool run confirmed all four
  conversation roles. Its 85 spans reduced to four visible operations.
  Repeated agent-level usage can inflate totals; distinguish model usage
  from parent aggregates before relying on cost estimates.
- **Claude Code:** beta trace fields mapped, including cached input tokens.
  Synthetic fixtures verified ingestion; live content parity still needs
  confirmation. Available fields depend on version and managed policy.
- **LangGraph + Ollama:** the local booking demo uses Qwen 2.5 0.5B,
  a real two-turn StateGraph, an in-memory checkpointer and simulated
  availability/reservation tools. SDK tracing works without a proxy.
- **Python:** sync/async nesting, LangChain runnables, callback messages,
  tool results and privacy checks exercised. The booking demo interrupts
  before reservation and resumes in a second trace. Full state inspection
  and replay are intentionally outside the metadata-only scope.
- **Performance:** an early release build handled 100,000 synthetic spans
  in 0.281 s (about 355,500 spans/s, batch p95 8.8 ms). Four HTTP clients
  sent 500 spans per request to a fresh database. This was a short burst
  before later features, not a sustained guarantee or current baseline.
  Re-run `tests/throughput.py` before making performance claims.
- **Phase 5.5 measurements:** a disposable 20,000-span tight SDK loop
  dropped 9,718 before and zero after. Producer time increased from 109 ms
  to 515 ms under backpressure; draining the remaining queue took 230 ms.
  On 20,000 stored traces, the first analytics read fell from 71 ms to
  52 ms, repeated reads to under 0.2 ms. Separate 100k collector bursts
  measured 308k before and 303k after (8.9 and 9.2 ms batch p95). These
  are short single-machine observations, not sustained capacity guarantees.
- **Iteration workflow:** build, open in Chrome, capture and inspect desktop
  and mobile screens using `tests/screenshots.py`, then check interaction,
  redaction, migration and expiration behavior. Save captures outside Git.

## Next work, in priority order

1. **Polish and validate phase 1.** Verify live Claude Code and more
   LangGraph workflows. Improve approved tool/model labels, message ordering,
   call/result correlation, parallel calls and duplicate usage handling.
   Reopening a closed tab is supported via the macOS launcher. Add explicit deletion.
2. **Phase 2 follow-ups.** The graph represents recorded parent-child
   relationships. Add explicit handoffs, loop and retry detection, critical
   paths and session pagination. Validate session grouping with more live exporters.
3. **Phase 3 follow-ups.** Correlate concurrent tasks of the same node,
   add navigation between resumed traces and profile high-volume streams.
   Time travel would require a separate privacy and side-effect design;
   the collector does not hold runnable checkpoints.
4. **Phase 4 follow-ups.** Verified local Qwen streaming chat and LM Studio
   Nomic embeddings, plus isolated streaming and error tests. Consider
   provider health checks, optional upstream authentication and support
   for additional endpoint formats. Only explicitly routed calls are visible.
5. **Phase 5 follow-ups.** Coalesce concurrent cold reports, benchmark
   30-day peak memory, compare periods and account for cache pricing.
   LangSmith-inspired candidates: [local alerts](https://docs.langchain.com/langsmith/alerts)
   on saved filters, [review queues](https://docs.langchain.com/langsmith/annotation-queues)
   with local scores, then [experiment comparison](https://docs.langchain.com/langsmith/compare-experiment-results)
   over explicitly approved datasets. Do not retain expired conversations as examples.
6. **Phase 6 candidate: desktop distribution.** Package the local dashboard
   and Rust service, with menu-bar access and OS-managed credentials.

## Longer-term ideas, not commitments

- **Analytics:** cached tokens, historical rate changes, regression
  comparisons and live incremental updates instead of polling.
- **Evaluation:** local feedback scores, experiments, datasets, thresholds
  and reports. Prefer locally computed numerical scores over exporting text.
- **Compatibility:** TypeScript SDK, OpenAI Agents SDK, Anthropic, LlamaIndex,
  CrewAI, Pydantic AI, AutoGen, Google ADK, OpenInference and selected
  LangSmith ingestion compatibility. Investigate IDE and desktop telemetry
  separately from CLI integrations. Add setup diagnostics and provider tests.
- **Operations:** Optional macOS Keychain integration for ingestion and gateway
  keys is implemented. Remaining ideas: per-project policies, backup/restore, offline packaging
  and Tauri desktop app with menu bar and startup controls. Consider Docker
  for internal deployments only after designing network isolation, persistent
  volumes and team authentication. Keep native execution first.
- **Scale:** measure sustained writes, SDK overhead, memory, large trace
  rendering and query latency under concurrent reads. Initial targets:
  10k sustained spans/s, 50k burst, indexed trace lookup p95 below 50 ms.
  Consider DuckDB for history or PostgreSQL/ClickHouse for teams only if
  measurements justify the additional services.

## Design references

[LangGraph streaming](https://docs.langchain.com/oss/python/langgraph/streaming) ·
[Persistence](https://docs.langchain.com/oss/python/langgraph/persistence) ·
[LangChain messages](https://docs.langchain.com/oss/python/langchain/messages) ·
[LangSmith Studio](https://docs.langchain.com/langsmith/studio) ·
[Claude Code monitoring](https://code.claude.com/docs/en/monitoring-usage) ·
[Ollama compatibility](https://docs.ollama.com/api/openai-compatibility) ·
[LM Studio compatibility](https://lmstudio.ai/docs/developer/openai-compat)
