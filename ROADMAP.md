# TraceLocal roadmap

TraceLocal is for debugging agents on one developer's machine. Keep the
default workflow local, metadata-only and usable without a model provider.
See the [quickstart](README.md) for working examples and the [guide](GUIDE.md)
for current behavior. The priorities below are proposals, not release dates.

## Next, in priority order

1. **Delete a trace or session on demand.** Today cleanup is time-based.
   Add a dashboard-only action that previews the affected trace count and
   asks for confirmation. Remove spans, retained content and session links
   together, refresh analytics and verify the deletion survives a restart.
   Keep unrelated traces and registered releases intact.
2. **Make parallel calls and retries easier to follow.** Show overlapping
   tool calls separately, link results by call ID when available and mark
   ambiguous matches rather than guessing. Use the [parallel](examples/parallel.py)
   and [recovery](examples/recovery.py) examples as fixtures. For LangGraph,
   distinguish concurrent runs of the same node and link interrupt and
   resume traces when the exporter provides a reliable identifier.
3. **Make usage totals consistent.** Check parent and child token counts
   against live Copilot CLI and Claude Code sessions. Add synthetic fixtures
   for repeated totals, cached input and missing usage. Explorer, comparison
   and Analytics should agree on model usage and distinguish unknown from zero.
4. **Browse longer sessions.** Replace the latest-100 limits with paginated
   sessions and turns. Preserve the selected trace and pinned baseline while
   paging. Verify that new arrivals cause no skipped or duplicated turns.
5. **Compare releases across many runs.** Extend the existing two-trace
   comparison to two release filters over the same time range. Show sample
   size, failure rate, p50/p95 latency and token coverage. Let users open
   the traces behind each result before drawing conclusions.

## Later

- **Sustained performance:** measure ingestion, dropped spans, peak memory
  and dashboard latency during concurrent writes and 30-day reports. Use
  the [existing benchmarks](GUIDE.md#integration-checks-and-benchmark) as
  short-burst checks, not capacity guarantees.
- **Local provider diagnostics:** distinguish an unreachable gateway, an
  unavailable upstream and a missing model without sending a test prompt.
- **macOS distribution:** ship a signed build with start, stop and reopen
  controls so first-time users don't need Rust or Node.js.
- **Local evaluation:** attach scores to traces and compare approved datasets.
  Do not turn expiring conversations into permanent examples automatically.

## Boundaries

The collector stores observations, not runnable checkpoints. Replaying
side-effecting tools would require a separate design. Remote access and
multi-user hosting would also require a different access model; project
labels are filters, not permission boundaries.
