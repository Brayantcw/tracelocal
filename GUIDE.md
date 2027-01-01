# TraceLocal guide

Start with the [quickstart and examples](README.md). Run commands from the
repository root. The release executable embeds the built dashboard.

- **Setup:** [desktop app](#macos-desktop-preview), [macOS launcher](#running-on-macos), [access and retention](#access-capture-and-retention), [manual launch](#run-the-demo-without-the-launcher)
- **Explore:** [projects](#projects-environments-and-agent-versions), [comparison](#compare-two-traces), [analytics](#historical-analytics), [sessions](#graph-and-sessions), [conversations](#inspecting-conversations)
- **Connect:** [local gateway](#local-ai-gateway-optional), [booking agent](#local-langgraph-booking-agent), [LangGraph debugger](#langgraph-event-debugger), [CLI tools](#github-copilot-cli-and-claude-code), [Python SDK](#instrumentation)
- **Reference:** [protocol](#protocol-and-privacy-boundary), [integration checks](#integration-checks-and-benchmark), [visual review](#visual-review)

## macOS desktop preview

Follow the [desktop quickstart](README.md#macos-app-preview). The Tauri 2
window uses the same React dashboard served by the local Rust collector.
No separate web server, desktop API permissions or second trace database
are required. The build targets the current Mac's architecture and uses
ad-hoc signing for local use, not Developer ID signing or notarization.

When launched on its own, the app starts its bundled `tracelocal` on
loopback ports 4318 (HTTP) and 4317 (gRPC), with messages off,
the launcher's settings and 30-day retention. The menu bar shows
**Collector managed by app**. Closing the window hides it. Quitting the app
asks the collector to finish pending writes and stop.

If `TraceLocal.command` is already running, the app instead requests a
single-use sign-in code from its private socket and displays **Using existing
collector**. In that mode the running collector supplies the dashboard
version and configuration. Keep its Terminal open. To use optional flags
such as `--gateway`, quit the app, start the launcher
with those flags, then open the app. If the collector stops, quit and
reopen the app to reconnect or start a new collector.

To package both the app and a local disk image, run
`CI=true npm --prefix desktop run dmg -- --ci`. The image is under
`desktop/src-tauri/target/release/bundle/dmg/`.
After building, run the desktop lifecycle tests with
`cargo test --release --locked --manifest-path desktop/src-tauri/Cargo.toml`.
They use a temporary socket and database, not your live traces.

## Running on macOS

After building once, double-click `TraceLocal.command` in Finder. It starts
the native executable and opens a signed-in browser tab without changing
your clipboard. The launch link is single-use and expires after 60 seconds.
The tab removes the code from its address and keeps a separate credential in
session storage across refreshes. A fresh visit to the plain URL still needs
a key. To reopen a closed tab, double-click `TraceLocal.command` again.
It requests a new single-use code through a Unix socket in the private
application data directory, without restarting the server or rotating keys.
The running mode stays unchanged; stop the server first to change launch flags.

Dashboard sessions expire after eight hours by default (`--session-minutes`
on the binary, 1–1440). **Sign out** revokes this tab's session. Server
restarts invalidate all dashboard sessions. Keep the Terminal window open;
press Ctrl+C to stop.

## Access, capture and retention

**Upgrade:** replace previously shared keys. The old `TRACELOCAL_KEY` is
now ingestion-only. Server credentials must be distinct random alphanumeric
strings of at least 32 characters. Generate each separately with
`openssl rand -hex 24`. Never give the dashboard credential to an agent.

| Access | Server environment override | Where to get a runtime key |
| --- | --- | --- |
| Dashboard sign-in and administration | `TRACELOCAL_ADMIN_KEY` | Use the launcher for automatic sign-in |
| Metadata ingestion (HTTP/gRPC) | `TRACELOCAL_KEY` | Connect → Coding assistants → Copy ingestion key |
| Redacted ingestion (HTTP/gRPC) | `TRACELOCAL_CAPTURE_KEY` | Connect → Include messages → Copy terminal setup with key |
| Gateway requests only | `TRACELOCAL_GATEWAY_KEY` | Connect → Local models → Copy gateway key |
| GET APIs including retained messages | `TRACELOCAL_READ_KEY` | Connect → Coding assistants → Read-only API access |

**Messages are off by default.** Choose them for each agent with **Include
messages** in **Connect**. That changes the snippet to redacted mode and to the
separate capture key. Copying that key also lets the collector save messages;
the setting is stored in the database and survives restarts.
`--allow-redacted` turns it on for one launch. The switch in **Settings**
turns saving off for every agent at once, while clients that still send
content keep delivering metadata. Saved messages keep their original
expiration unless you choose **Delete saved messages**.

**Rotate** replaces one scope's shared key immediately for new requests.
Update all clients sharing that scope. By default keys are generated in
memory and replaced on restart. If supplying environment overrides, also
replace them at their source before restarting or the old keys return.
On macOS `./TraceLocal.command --keychain` stores ingestion and gateway
keys in the login Keychain instead (service `com.tracelocal.integration.v1`).
Do not set environment overrides for these two keys in Keychain mode.
Use the standalone demo scripts rather than launcher demo flags in this mode.
The launcher trusts the current OS account; it does not isolate processes
running as the same user. Clipboard history can retain copied keys.

**Retention:** at startup and once per minute, delete whole traces 30
days after first receipt and clear expired content after 24 hours. Legacy
traces use their recorded end time capped at migration time. Older traces
are deleted at upgrade. Set `--retention-days` on the binary (1–3650) to
change the window. Session and source summaries track remaining traces.
Data older than the threshold can stay on disk until the next cleanup.

**Storage:** SQLite is not encrypted by TraceLocal. Use OS disk encryption
(on macOS check `fdesetup status` and System Settings → Privacy & Security
→ FileVault) and encrypted backups with their own retention policy. Disk
encryption does not protect against processes in an unlocked account.
Logical cleanup is not secure erasure of WAL pages, snapshots or backups.

Docker is not required. The native process keeps both listeners on loopback
and persists SQLite under your user account. A container would need separate
network binding and persistent volume configuration.

## Run the demo without the launcher

Complete the [build](README.md#quickstart) and [Python setup](README.md#python-examples)
first. Stop any running instance before starting the binary.

In one terminal, from the project root:

```sh
export TRACELOCAL_KEY="$(openssl rand -hex 24)"
admin="$(openssl rand -hex 24)"
TRACELOCAL_ADMIN_KEY="$admin" ./target/release/tracelocal --allow-names research,lookup,summarize &
server_pid=$!
```

Once the server prints its address, use the same terminal:

```sh
.venv/bin/python examples/demo.py
printf '%s' "$admin" | pbcopy  # macOS
unset admin
open http://127.0.0.1:4318
```

Paste the admin key into the dashboard. The dashboard polls every two seconds,
showing the latest 100 traces and up to 2,000 spans per trace. Token totals
sum all reported counts, so avoid reporting the same usage at multiple levels.
Stop with `kill "$server_pid"`. The database persists across restarts.
Use `--db /private/path/traces.sqlite` to override the default OS data
directory. Use a private directory with restricted filesystem permissions.

## Projects, environments and agent versions

Use **Settings → Register a release** to approve an exact combination of
three static labels. Each accepts 1–48 ASCII letters, digits, dots, hyphens
or underscores. Use non-sensitive names: the catalog persists independently
of trace retention. These labels organize telemetry; they do not isolate
clients or grant permissions. Registration requires a dashboard session.

```python
from tracelocal import Client

with Client(names=["research"], project="booking", environment="local", version="v1") as client:
    with client.span("research", "AGENT"):
        pass
```

The booking demo's `local` releases `v1` and `v2` are pre-registered.
For a CLI, select the release under **Connect → Coding assistants** before copying the
launch command. For OTLP, set the resource attributes `tracelocal.project`,
`deployment.environment.name` and `service.version`. A producer must send
all three. Only the first approved combination on a newly inserted span
is assigned to a trace. Older traces, unknown combinations and unlabeled
gateway requests remain available without labels.

Filter **Runs** by release, or **Analytics** by any of the three fields. Analytics
saved filters and drill-down preserve these settings. `GET /api/v1/projects`
lists approved releases; `POST /api/v1/projects` registers a JSON object with
`project`, `environment`, `version`. The trace list and both analytics
endpoints accept these same optional query parameters.

## Compare two traces

Open a run or one turn and choose **Compare…**. Change filters or open
another run or turn, then choose **Compare with** the first one. Swap the sides to reverse
the deltas. The read-only endpoint
`GET /api/v1/compare?baseline=<trace_id>&candidate=<trace_id>` uses all
stored spans for each trace and returns metadata, not conversation text.
Durations by operation sum all matching spans and may overlap. Usage totals
exclude parent agents. A single pair cannot establish answer quality or a
statistically reliable performance improvement.

With the booking prerequisites installed and TraceLocal stopped, run
`./TraceLocal.command --gateway --compare-booking` to generate two
metadata-only sessions. Alternatively run `.venv/bin/python examples/booking.py
--version v1` and repeat with `--version v2` against the running server.
Compare **Booking agent: search** across versions, then compare the two
confirmation traces separately. Both versions parse the request with Qwen
and use the same simulated inventory. Only v1 calls the model to rephrase
the verified answer; v2 returns that answer directly.

## Historical analytics

Choose **Analytics** to compare the last hour, 24 hours, 7 days or 30 days.
The authenticated API is `GET /api/v1/analytics?hours=24&source=other`.
Allowed hour values are `1`, `24`, `168` and `720`; omit `source` for
all sources, or select `copilot`, `claude`, `ollama`, `lmstudio` or `other`.
Add `failed=true` for traces with any failed span, or `agent` for one agent's
name. Changes compare with the previous period of the same length. The page refreshes every
30 seconds and marks stale snapshots when a refresh fails. Hover or focus a
chart bar for local-time details. Select a populated bar or **Show N runs**
to open the matching traces. **Back to analytics** restores the
rolling filter. Use **Save filter** to name a source, rolling range and
failure setting. Saving the same name replaces it; × removes it. Filter
names and settings persist in this browser, not in SQLite.

The authenticated `GET /api/v1/analytics/traces` endpoint takes `start`
(inclusive) and `end` (exclusive) in Unix microseconds, optional `source`,
`failed`, `agent`, `step` (a step's name or model) and zero-based `page`.
With `failed=true`, `step` must itself have failed, and `reason` narrows it to
one error. It returns `traces` and `more`. Each page
contains up to 100 traces ordered newest first. Drill-down fixes the time
bounds, not the database snapshot: late arrivals and retention can change
the results. All charts open the traces in that interval, not just outliers.

| Section | Use it to answer |
| --- | --- |
| **What fails** | Which step starts the failures, for what reason, and did the run recover? Long numbers such as IDs are ignored when grouping reasons |
| **Agents** | Which agent is slow or costly, and is the time spent in models or tools? Select one to filter the page |
| **Runs worth a look** | Which runs were slowest, used most tokens or called models most often? Many calls can mean a loop |
| **Tools, Models, Other steps** | Which one is slow or unreliable? Model speed is output tokens divided by call time, including the wait for the first token |

- The report uses all stored traces starting in the rolling window, not just
  the latest 100 shown in Runs. The source filter follows the trace's source.
  On mixed traces, operation rows identify the individual span source.
  Synthetic demos count too. Any failed span makes its trace a failure.
- P50, P95 and P99 are nearest-rank percentiles of end-to-end trace duration.
  Chart intervals are 5 minutes, 1 hour, 6 hours or 1 day respectively.
  The overall percentiles are computed from traces, not bucket averages.
- Model totals count reported input and output on `llm` and `embedding`
  spans only, as does Runs, which uses raw counts when a trace has no such
  spans. Missing token counts add nothing. Tool rows count tool spans,
  not necessarily unique logical actions.
- **Usage coverage** counts calls with both input and output fields (input
  only for embeddings). Explicit zeros count as reported. Older records
  without field-presence metadata have unknown coverage. Estimates are
  marked partial if usage or rates are incomplete. Claude native input
  includes cache reads and creation; standard GenAI counts are fallbacks,
  not additional tokens. Previously discarded counts cannot be reconstructed.
- Without `--observe-names`, only exact model names from `--allow-models`
  are recorded. Python also
  requires `Client(models=[...])` or `models="*"`; set `usage["model"]` on an LLM span,
  or use the LangChain callback with a model that reports its name. The
  collector recognizes `gen_ai.request.model`, `gen_ai.response.model`,
  `llm.model_name` and `model`. Unidentified historical calls cannot be
  retroactively priced.
- Expand **Models → Local pricing** to supply both input and output USD
  rates per million tokens for each source, operation type and model. Rates
  persist in this browser's local storage, not on the server. Clear both
  entries to remove a rate. Estimates apply current rates to past reported
  usage and exclude unpriced groups. They do not model caching discounts,
  subscriptions, hardware or electricity costs. They are not invoices.

## Local AI gateway (optional)

With the app stopped, run `./TraceLocal.command --gateway`. The plain
launcher leaves the proxy off. Open **Connect → Local models** for the base URLs, local
key and per-model measurements. Configure an OpenAI-compatible client with
one of these URLs and use the **gateway key** as the client's API key:

| Provider | Client base URL | Local upstream |
| --- | --- | --- |
| Ollama | `http://127.0.0.1:4320/ollama/v1` | `127.0.0.1:11434` |
| LM Studio | `http://127.0.0.1:4320/lmstudio/v1` | `127.0.0.1:1234` |

The gateway supports `GET /models` and `POST /chat/completions`,
`/completions` and `/embeddings` relative to those URLs. No TraceLocal SDK
is needed. The gateway key is accepted as `Authorization: Bearer ...` or
`x-tracelocal-key`. It does not grant trace access. Client credentials
and other custom headers are not forwarded.
The upstream must accept unauthenticated local requests. The proxy uses
fixed loopback destinations, ignores system proxies and does not follow redirects.

```sh
# With local Qwen installed in Ollama:
python3 examples/gateway.py
# With text-embedding-nomic-embed-text-v1.5 available in LM Studio:
python3 examples/gateway.py --provider lmstudio
```

The examples prompt for the key if `TRACELOCAL_GATEWAY_KEY` is unset. Alternatively
`./TraceLocal.command --gateway-demo` starts TraceLocal and calls both
already-running providers with synthetic inputs. For custom ports use
`--gateway-port 4320 --ollama-port 11434 --lmstudio-port 1234` on the
binary. `--allow-models` takes comma-separated exact model names safe to
store. Other requests still work but appear as **Unlisted model**.

Only proxied inference requests create traces. This is request monitoring,
not a way to infer agent steps or observe a provider's desktop conversations.
The gateway processes bodies in memory but never stores prompts, generated
text, vectors or error bodies, even when redacted SDK capture is enabled.
Provider logs and any cloud routing by a provider are independent. Select
local models and configure providers for offline use.

Streaming SSE bytes are relayed as received. First text measures time to the
first nonempty text delta, excluding role-only chunks. Output speed is
reported output tokens divided by total request duration, including startup.
For streaming usage, send `stream_options: {"include_usage": true}`.
Input is capped at 8 MiB. Metrics parsing skips JSON responses over 2 MiB
and SSE lines over 128 KiB without truncating delivery. Missing usage is
not estimated. Metrics are queued after completion; saturation can drop
telemetry without breaking inference. Authenticated `GET /api/v1/gateway`
summarizes the last 1,000 requests, including failures, by provider and model.

Run `python3 tests/gateway.py` with a debug build for the isolated loopback
test, or add `--gateway` to the screenshot command to exercise both real
providers with the release build.

## Local LangGraph booking agent

This optional example uses a real `qwen2.5:0.5b` model (397 MB) on Ollama
at `127.0.0.1:11434`. The inventory is fictional and resets when the Python
process exits. No external booking service is involved.

```sh
uv pip install -e 'sdk/python[booking]'
ollama serve  # if needed, in a separate terminal
ollama pull qwen2.5:0.5b
```

Choose **Connect → LangGraph**, check **Include messages**, choose **Copy
terminal setup with key** and paste it in your terminal, then run:

```sh
.venv/bin/python examples/booking.py --redacted
.venv/bin/python examples/booking.py --interactive --redacted
```

Paste the key at the hidden prompt if `TRACELOCAL_CAPTURE_KEY` isn't exported.
Alternatively, with TraceLocal stopped, `./TraceLocal.command --booking-demo --allow-redacted`
launches both the dashboard and the scripted example with redacted capture.
Omit `--redacted` and use the ingestion key for metadata only.

Try “Is a table for 2 available at 19:00 tonight?” then “Confirm”. The
available times are 18:00 (4 seats), 19:00 (2 seats) and 20:30 (6 seats).
Qwen extracts the request and phrases the replies; trust the inventory
result for the actual demo state. The graph checks availability, stores
the pending table in an in-memory checkpointer, and only calls the reservation
tool on an explicit `Confirm`. The two turns share a TraceLocal session UUID.

Open the newest entry in **Runs** to read both turns. Select a span to inspect
the graph. The callback option `agent_input="message"` records the root
string input once per turn instead of repeated chat prompts when redacted
capture is enabled. LangSmith tracing is disabled for this example.
With the release binary, booking extra, Playwright and Chrome installed,
`.venv/bin/python tests/booking_demo.py` runs the example against an isolated
database and captures screenshots in `target/screenshots/booking/`.

## LangGraph event debugger

In **Runs**, open a new booking demo, **Open turn**, then **Pauses & state**.
On the first trace, choose **Tasks & interrupts** to see the pause at
`Await confirmation`. The example calls LangGraph `interrupt()` and waits
for another input. The scripted demo supplies `Confirm` automatically;
in interactive mode the user supplies it. On the second trace, choose
**State & checkpoints → Confirm table** to see `pending: object → null`.
Click a checkpoint to compare field types with the previous checkpoint
in the same graph scope. A write with the same type does not establish
whether a value changed. The dashboard cannot resume or replay operations.

Install `uv pip install -e 'sdk/python[langgraph]'` for an existing
LangGraph 1.1+ graph. Start the collector with `--allow-fields pending,result`
and `--allow-names "Booking agent,Confirm table"` (adapt both lists to
your graph), or with `--observe-names` to accept all names and field names.
No state fields are accepted by default. The macOS launcher
approves the booking demo's `message,pending,result,reply` field names.

```python
from uuid import uuid4
from tracelocal import Client
from tracelocal.langgraph import stream

session = uuid4()
config = {"configurable": {"thread_id": str(session)}, "run_name": "Booking agent"}
with Client(session_id=session, names=["Booking agent", "Confirm table"]) as client:
    for part in stream(graph, inputs, client=client, config=config,
                       fields=["pending", "result"]):
        # Handle the original v2 stream part in your application.
        pass
```

Use `async for` with `astream` for asynchronous graphs. The adapter installs
its own callback; don't add `TraceLocalCallback` again. It yields the original
parts locally and separately sends metadata to the collector. Checkpoints
require a checkpointer. Subgraphs use numeric scopes rather than raw IDs.
The timeline reports observed task lifecycle, checkpoint steps, first chunk
and message chunk counts (not token counts), state field types, writes and
interrupt/resume markers. Events are child spans with `graph` metadata;
they share the 2,000-record trace limit and are excluded from the normal
waterfall and graph. The dashboard polls every two seconds.

Graph event metadata contains only the intersection of SDK and server
field allowlists, not state values, stream text or interrupt payloads.
Separate opt-in redacted conversation capture still applies to normal
messages and tools, including a configured `agent_input` and string replies
when resuming. The example's in-memory checkpointer belongs to the agent,
not TraceLocal; its state disappears when the Python process exits.

## Graph and sessions

On an empty database, **Try a sample run** writes an offline two-turn
calculator example. This writes two synthetic traces to the local database. Fixed
messages are included only while saving is on in **Settings**, for 24 hours. It needs no
provider credentials or external requests.

**Runs** lists conversations and single traces, newest first, with the
question if messages were kept, and marks runs that failed or wait for a
reply. Search looks through names, models, failure reasons and kept messages
of the latest 2,000 traces. A session has three views. **Conversation** shows each question and its final
answer; open the line between them for the steps. **Timeline** shows the
steps of every turn on one time scale, without the time between turns.
**Graph** maps the agent: calls with the same kind, name and caller are
merged into one box with their count, average time and failures. It is built
from recorded calls, so parts that haven't run are missing, and lines show
what called what, not the order. Drag to pan, use the controls to
zoom or fit, and +/− to expand or collapse a branch. Different root names
or kinds have separate branches. Select a box to open its latest call or
use **Calls** to inspect an earlier one. **Whole session** restores the
tab, expanded turns, collapsed branches and graph viewport.
Sessions of more than five traces start with only
the latest three turns expanded.
Views without content use up to 2,000 steps.

A trace has **Conversation**, **Timeline** with an inspector for timing,
token counts, the failure reason and retained fields, **Graph** and **JSON**. LangGraph traces add **Pauses
& state**. When internal
spans are hidden the graph connects a step to its closest visible ancestor;
the inspector still shows the actual parent ID.

New CLI launch commands set a random `tracelocal.session` OTLP resource
attribute for that launch. For Python, pass the same opaque UUID for each
turn of a conversation:

```python
from uuid import uuid4
from tracelocal import Client

with Client(names=["research", "lookup"], session_id=uuid4()) as client:
    for _ in range(2):
        with client.span("research", "AGENT"):
            with client.span("lookup", "TOOL"):
                pass
```

Grouping accepts `tracelocal.session`, `gen_ai.conversation.id`, `session.id`
or `session_id` on resources or spans. Use random 32-hex or UUID identifiers,
not human-readable names. Resource IDs take precedence; the first grouped
span associates its trace with the source and ID. Older traces without an ID
appear in Runs on their own. Filtering and content capture are independent of grouping.

**Runs** lists the latest 100 sessions and single traces from the latest
2,000 traces. The selected run stays open as newer ones arrive.
Open a session to see its latest 100 traces in order and read the
conversation; **Open turn** inspects one of them. Counts cover the whole
session. The conversation shows
up to 200 unexpired content-bearing spans from those traces in chronological
turns. A notice marks omitted messages; open the trace to read them.
Expired messages are removed after 24 hours. Click a message's span link to see its timing. These authenticated
reads use `/api/v1/runs`, `/api/v1/sessions`, `/api/v1/sessions/{id}`,
`/api/v1/sessions/{id}/steps` and `/api/v1/sessions/{id}/history`. The demo uses `POST /api/v1/demo`.

## Inspecting conversations

Metadata-only is the default. To try the inspector offline, run
`.venv/bin/python examples/conversation.py` with `TRACELOCAL_CAPTURE_KEY`
from **Connect → LangGraph → Include messages** exported.
Open **research → Conversation**. Open the steps to see tool arguments and results, or
click a span link to inspect timing. **Timeline** hides routine internal
spans unless expanded; **JSON** shows retained data, never the raw OTLP request.

For a new Copilot CLI or Claude Code session, select **Include redacted
messages and tool calls** before copying the command. The generated command
opts in for that process and its inheriting children. Stop that process and
use the default command to stop capture. Existing metadata cannot be recovered
as text. The inspector shows only fields the provider actually exports.

For Python use `Client(capture="redacted")`. With `client.span(...) as data`,
set `user`, `assistant`, `arguments` or `result` in `data` explicitly.
The LangChain/LangGraph callback automatically takes the latest human input
when it ends a chat input batch, assistant text and tool inputs/outputs.
It does not collect graph state or system messages as separate fields.

**Privacy boundary:** The Python SDK applies best-effort filtering before
queuing redacted exports. Third-party CLI exporters may send raw fields to
the local decoder. The header `x-tracelocal-capture: redacted` requires
both the capture key and server opt-in. Exporters cannot read history.
Before the server write queue, supported fields are filtered for common
credential patterns, sensitive JSON keys, email addresses and phone-like
numbers. This is best effort, not anonymization: code, names, free text and
unrecognized secrets can remain. Do not enable for data that cannot be stored.
Keep metadata-only if raw content cannot be sent to the local process.

The collector skips oversized entries (16 KiB per span budget, 24 entries).
Reads exclude content 24 hours after ingestion. The server clears expired
columns on startup and every minute while running. WAL files and backups
may retain older pages; this is not guaranteed physical erasure.

## GitHub Copilot CLI and Claude Code

Open **Connect → Coding assistants** and select the CLI. **Test local collector** submits
an empty protobuf request to verify the key and endpoint without creating
a trace. Copy the launch command into a Bash or Zsh terminal in your project.
If the matching ingestion or capture key is not exported, paste it at the hidden prompt.
Run a task in the new session. Existing sessions are not changed.

The collector accepts traces, not OTLP metrics or logs. Copilot CLI can
also attempt metrics exports, which this server does not support. Claude
Code needs a version supporting beta tracing. Check managed telemetry
policies before use: they can override the destination, headers or content
settings. These settings do not redirect inference or disable vendor telemetry.

The dashboard tracks distinct trace IDs per source and the local receipt
time of the last new span, not whether a CLI process is running. Unknown
and historical spans remain under Other / SDK. For mixed traces Runs
shows the most recently received recognized source. Claude input totals
include cache reads and cache creation. Dynamic model and tool names are
replaced by fixed labels unless the server runs with `--observe-names`, as
the app and launcher do. The server upgrades the existing database on
startup; use the new binary for subsequent launches.

## Instrumentation

```python
from tracelocal import Client

with Client(names=["research", "summarize"]) as client:
    @client.trace("research", "AGENT")
    def run():
        with client.span("summarize", "LLM") as usage:
            usage.update(input_tokens=120, output_tokens=20)

    run()
print(client.dropped)
```

Use static, non-sensitive names, approved in `Client(names=...)`; `"*"`
sends them all. A server without `--observe-names` also needs them on its
`--allow-names` list. Other names become `operation`.
The client supports regular functions and coroutines, not streaming generators.
The context manager flushes the bounded background queue and waits for
delivery attempts to finish. Use `client.stats` to inspect `sent`, `queued`,
`batches`, `retries`, `dropped` and `reasons` (`queue_full`, `closed`,
`transport` or `http_<status>`). These counters are local to the client
and contain no request bodies. A missing acknowledgment does not prove the
server didn't commit a batch.

### Performance and reliability

The SDK reuses one HTTP connection and batches up to 512 metadata spans or
96 redacted spans. Defaults are `batch_delay_ms=10`, `queue_wait_ms=25`
and `retries=2`. A full queue can briefly block the producer; set
`queue_wait_ms=0` for nonblocking operation. After an overflow or failed
export the producer skips waiting until the next acknowledgment. The queues
still hold at most 4,096 metadata or 512 redacted spans. This is not a
durable spool: sustained overload or process termination can lose data.

Transport failures and HTTP 408, 429, 500, 502, 503 and 504 reuse the
same serialized batch and IDs with exponential backoff starting at 50 ms.
Other rejections, including bad credentials, are not retried. Waits can
be set to 0–1,000 ms and retries to 0–5. A stalled collector can delay
`close()` while queued batches finish their retries.

The server binds HTTP, gRPC and the optional gateway before reporting ready.
On Ctrl+C or Unix TERM/HUP it stops accepting connections, allows active
requests up to 10 seconds, then closes the write queue and drains accepted
batches before closing SQLite. Clients should finish exports before stopping
the collector. The launcher waits for shutdown.

The browser pauses polling when hidden and refreshes when visible again.
Trace details are reused until their summary changes or content expires.
Timelines show up to 100 rows per page. Analytics caches aggregate
reports for up to 30 seconds per range and source, invalidating on writes and
retention cleanup. Exact percentile computation uses memory proportional to
the trace count in the selected window; no raw messages enter the cache.

### LangChain callbacks

Install `uv pip install -e 'sdk/python[langchain]'` to instrument an existing
LangChain runnable or LangGraph graph:

```python
from tracelocal import Client
from tracelocal.langchain import TraceLocalCallback

with Client() as client:
    result = graph.invoke(inputs, config={"callbacks": [TraceLocalCallback(client)]})
```

The callback tracks chains, tools, retrievers and model calls. It reads token
counts from chat message `usage_metadata` when available. It does not disable
other tracing integrations. Disable any cloud tracing separately.

## Protocol and privacy boundary

- OTLP/HTTP: `POST http://127.0.0.1:4318/v1/traces` (binary protobuf).
- OTLP/gRPC: `127.0.0.1:4317` (plaintext). Ports can be changed with
  `--http-port` and `--grpc-port`. Both transports and the read APIs require
  `x-tracelocal-key` with the matching credential from the access table.
- `GET /api/v1/traces` and `GET /api/v1/traces/{trace_id}` return JSON;
  timestamps are Unix microseconds. Summaries count any failed span as failure.
- By default only IDs, source, approved labels, normalized kinds, timing,
  failure flags and integer token counts are stored. Use random opaque IDs. Generic OTLP
  clients must also filter **before export**: unlike the included SDK, they may
  send raw content to the local decoder. Only sanitized rows enter the queue.
- Maximum 512 spans and 4 MiB per export. The service acknowledges after
  commit; retry a busy response (HTTP 503 / gRPC UNAVAILABLE) with the same
  IDs. The first write wins for each `(trace_id, span_id)`.

## Integration checks and benchmark

```sh
uv pip install -e 'sdk/python[test]'
cargo build --locked
.venv/bin/python tests/integration.py
.venv/bin/python tests/exporter.py
.venv/bin/python tests/gateway.py
cargo build --release --locked
.venv/bin/python tests/sdk_burst.py
.venv/bin/python tests/throughput.py
.venv/bin/python tests/footprint.py
```

`sdk_burst.py` measures 20,000 single-span SDK traces against a disposable
release server, including producer time, queue drain and three analytics reads.
`throughput.py` starts the release executable with a temporary database and
four concurrent HTTP clients. It sends 200 batches of 500 synthetic spans,
then checks the stored span and trace counts. It measures a short burst, not
steady-state performance, live dashboard load, or SDK overhead.
`footprint.py` measures startup, idle CPU, memory, disk use and API read
latency at 100,000 and 1,000,000 spans, in about 30 seconds. Run the
benchmarks one at a time on an otherwise idle machine. The README figures
come from these three scripts.

## Visual review

With Google Chrome installed, run `uv pip install playwright` in the project
environment, then `.venv/bin/python tests/screenshots.py target/screenshots/release`.
Use a different output directory per iteration. Chrome opens the release UI
in an isolated browser with synthetic traces and a temporary database. The
script captures login, empty, desktop, mobile and failure views and checks
filtering and span selection. It never connects to the live trace store.

To recreate the README images, run `.venv/bin/python tests/captures.py`.
It runs the example scripts against temporary servers and writes to `assets/`.
It also needs ffmpeg, the booking extra, and Ollama with `qwen2.5:0.5b`.
Use `--only parallel gateway` to capture selected scenes. Edit the banner in
`assets/banner.svg`, then run `--only banner`.
