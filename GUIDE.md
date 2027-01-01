# TraceLocal guide

Start with the [README](README.md) to install TraceLocal and connect an agent. Run commands from the repository root.

- **Use it:** [starting and stopping](#starting-and-stopping) · [runs and sessions](#runs-and-sessions) · [analytics](#analytics) · [projects and versions](#projects-and-versions)
- **Connect:** [Python](#python-sdk) · [LangChain](#langchain) · [LangGraph](#langgraph) · [Claude Code and Copilot CLI](#claude-code-and-github-copilot-cli) · [Ollama and LM Studio](#ollama-and-lm-studio-gateway) · [OpenTelemetry](#opentelemetry)
- **Reference:** [keys](#keys) · [privacy and storage](#privacy-and-storage) · [API](#api) · [development](#development)

## Starting and stopping

The **macOS app** runs the collector for you. Closing the window keeps collecting; **Quit TraceLocal** in the menu bar finishes pending writes and stops it. The build is for your Mac's own architecture and isn't notarized. `CI=true npm --prefix desktop run dmg -- --ci` also makes a disk image.

**`TraceLocal.command`** runs the collector without the app and opens a signed-in browser tab. Run it again to reopen a closed tab. Press Ctrl+C to stop. Options go to the collector:

| Option | Does |
| --- | --- |
| `--gateway-port 4320` | Turns on the [Ollama and LM Studio gateway](#ollama-and-lm-studio-gateway) |
| `--keychain` | Keeps the ingestion and gateway keys in the macOS Keychain, so they survive restarts |
| `--retention-days 30` | Days to keep a trace after its last new span arrives (1–3650). Duplicate spans do not extend retention. |
| `--session-minutes 480` | How long a dashboard sign-in lasts (1–1440) |
| `--db PATH` | Uses another database. Keep it in a private folder |

If the collector is already running, the app connects to it instead of starting a second one. To use these options with the app, start the launcher first and then open the app.

**Stricter names:** the app and launcher pass `--observe-names`, which keeps step, tool and model names and failure reasons. Run `target/release/tracelocal` yourself without it to keep only approved ones, with `--allow-names`, `--allow-models` and `--allow-fields`. Other names become `operation`.

## Runs and sessions

**Runs** lists the latest 100 conversations and single runs, from the latest 2,000 traces. Each message to an agent is one trace. To group them into one conversation, send the same random UUID as `session_id` in the SDK, or as `gen_ai.conversation.id` or `session.id` in OpenTelemetry. Other IDs are ignored.

Refreshing keeps your page, filters, search and selected run in this tab. Browser Back and Forward move between pages. Filters and recent analytics drill-downs stay in tab storage, not in the URL. Signing out clears this navigation state. On narrow screens, **All runs** returns to the row you opened.

- **Conversation** shows each question and answer, with the steps folded between them.
- **Timeline** shows every step on one time scale, leaving out the time between turns. Routine internal steps are hidden until you choose to show them.
- **Graph** merges repeated calls with the same name, kind and caller into one box. Lines show what called what, not the order.
- **Pauses & state** appears for runs that use the [LangGraph adapter](#langgraph).
- **JSON** shows what is stored.

A session loads its latest 100 traces, up to 2,000 steps and 200 messages. **Compare…** puts two runs side by side. One pair shows what changed, but can't prove that a version is faster or better.

## Analytics

Compares the last hour, 24 hours, 7 days or 30 days with the period before.

| Section | Use it to answer |
| --- | --- |
| **What fails** | Which step starts the failures, for what reason, and did the run recover? Long numbers such as IDs are ignored when grouping reasons |
| **Agents** | Which agent is slow or costly, and is the time spent in models or tools? Select one to filter the page |
| **Runs worth a look** | Which runs were slowest, used most tokens or called models most often? Many calls can mean a loop |
| **Tools, Models, Other steps** | Which one is slow or unreliable? |

- A run with any failed step counts as a run with errors. It **recovered** if the run itself still succeeded.
- P50, P95 and P99 are computed from every run in the period, not from averages.
- Token totals count model and embedding calls only. **Usage coverage** shows how many calls reported their usage.
- Output speed is output tokens divided by the whole call, including the wait for the first token.
- Cost is an estimate from the prices you enter under **Models**. It ignores discounts and subscriptions. Prices and saved filters stay in this browser.

## Projects and versions

Register a project, environment and version under **Settings**, then label your runs with them to filter and compare:

```python
Client(names="*", project="booking", environment="local", version="v1")
```

In OpenTelemetry, set the resource attributes `tracelocal.project`, `deployment.environment.name` and `service.version`. Send all three; combinations you haven't registered are ignored. Labels organize runs and don't restrict access.

## Python SDK

```sh
uv pip install -e ./sdk/python
```

```python
from uuid import uuid4
from tracelocal import Client

with Client(names="*", session_id=uuid4(), capture="redacted") as client:
    @client.trace("lookup", "TOOL")
    def lookup(query): ...

    with client.span("research", "AGENT") as run:
        answer = lookup("What changed?")
        run.update(user="What changed?", assistant=answer)
```

- Kinds are `AGENT`, `CHAIN`, `TOOL`, `LLM`, `RETRIEVER` and `EMBEDDING`. Functions and coroutines are supported, but not streaming generators.
- A span accepts `model`, `input_tokens`, `output_tokens` and, with `capture="redacted"`, `user`, `assistant`, `arguments` and `result`.
- `names` and `models` list what may be sent. `"*"` sends them all.
- Spans are sent in the background. Leaving the `with` block waits for them. `client.stats` and `client.dropped` show what was sent or lost.
- The queue holds 4,096 spans, or 512 with messages. When it is full, a span waits up to `queue_wait_ms` (25) and is then dropped. Temporary errors are retried `retries` (2) times.

### LangChain

```python
from tracelocal import Client
from tracelocal.langchain import TraceLocalCallback

with Client(names="*", models="*") as client:
    chain.invoke(inputs, config={"callbacks": [TraceLocalCallback(client)]})
```

Install it with `uv pip install -e './sdk/python[langchain]'`. It doesn't turn off other tracing, such as LangSmith.

### LangGraph

```python
from uuid import uuid4
from tracelocal import Client
from tracelocal.langgraph import stream

with Client(names="*", models="*", session_id=uuid4()) as client:
    for part in stream(graph, inputs, client=client, config=config, fields=["pending", "result"]):
        pass  # the original LangGraph stream part
```

Install it with `uv pip install -e './sdk/python[langgraph]'` (LangGraph 1.1+). Use `astream` with `async for` for async graphs, and don't add `TraceLocalCallback` too.

The adapter records tasks, checkpoints, interrupts and resumes. For the state fields you list, it records only their types, never their values. Checkpoints need a checkpointer. TraceLocal can't resume or replay a graph.

## Claude Code and GitHub Copilot CLI

Choose **Connect → Coding assistants**, copy the launch command, and paste it into a terminal in your project. It applies only to sessions started from it. Claude Code needs a version with beta tracing. Policies managed by your company can override these settings, and they don't turn off the vendor's own telemetry.

## Ollama and LM Studio gateway

The gateway sits between your client and the local model, and records latency, time to first text and output speed. Prompts and replies are never stored.

```sh
./TraceLocal.command --gateway-port 4320
```

Use the key from **Connect → Local models** as the API key, with one of these base URLs:

| Provider | Base URL | Forwards to |
| --- | --- | --- |
| Ollama | `http://127.0.0.1:4320/ollama/v1` | `127.0.0.1:11434` (`--ollama-port`) |
| LM Studio | `http://127.0.0.1:4320/lmstudio/v1` | `127.0.0.1:1234` (`--lmstudio-port`) |

It supports models, chat completions, completions and embeddings, up to 8 MiB per request. To get token counts while streaming, send `stream_options: {"include_usage": true}`. Try it with `python3 examples/gateway.py`.

## OpenTelemetry

| Transport | Address |
| --- | --- |
| OTLP/HTTP (protobuf) | `http://127.0.0.1:4318/v1/traces` |
| OTLP/gRPC | `127.0.0.1:4317` |

Send the key in the `x-tracelocal-key` header. To include messages, use the capture key and add `x-tracelocal-capture: redacted`. Only traces are supported, not logs or metrics. An export can hold 512 spans and 4 MiB. If the collector is busy, it returns HTTP 503 or gRPC `UNAVAILABLE`, and you can retry with the same IDs.

TraceLocal reads the GenAI semantic conventions and OpenInference attributes for kinds, models, tokens and messages.

## Keys

Each key does one thing. They are created at startup and change on restart. To set your own, use these variables with different random values of at least 32 letters and digits, such as from `openssl rand -hex 24`.

| Variable | Allows | Copy it from |
| --- | --- | --- |
| `TRACELOCAL_KEY` | Sending runs | **Connect** |
| `TRACELOCAL_CAPTURE_KEY` | Sending runs with messages | **Connect**, with **Include messages** |
| `TRACELOCAL_GATEWAY_KEY` | Using the gateway | **Connect → Local models** |
| `TRACELOCAL_READ_KEY` | Reading everything through the API | **Connect → Coding assistants** |
| `TRACELOCAL_ADMIN_KEY` | Signing in to the dashboard. Never give it to an agent | |

**Rotate** replaces a key at once, so update every agent that uses it. Other programs running under your user account could read these keys.

## Privacy and storage

- **Saved by default:** IDs, step, tool and model names, timing, status, failure reasons and token counts. An error message can contain private text.
- **Settings → Save only error types** skips free-text failure descriptions on new spans. TraceLocal keeps a structured `error.type` or `exception.type` when available, otherwise just the failure status. This preference survives restarts and does not change existing records, message capture or name collection.
- **Messages** are saved only for agents connected with **Include messages**, up to 16 KiB per step, and deleted after 24 hours. Copying that setup turns saving on. **Settings** turns it off for every agent, or deletes what was saved.
- **Redaction** hides common keys, emails and phone-like numbers. It is not anonymization: names, code and unusual secrets can remain. An exporter other than the SDK sends the raw text to TraceLocal first. Don't include messages you can't store.
- **Storage** is an unencrypted SQLite file in your user data folder. Deleting a run or message doesn't securely erase it from disk or backups, and the file doesn't shrink.

## API

Send the read key as `x-tracelocal-key`. Times are Unix microseconds.

| Endpoint | Returns |
| --- | --- |
| `GET /api/v1/runs?q=` | The run list, or a search |
| `GET /api/v1/sessions/{id}`, `…/steps`, `…/history` | A session's turns, steps and messages |
| `GET /api/v1/traces`, `/api/v1/traces/{id}` | The latest 100 traces, or one with its steps |
| `GET /api/v1/compare?baseline=&candidate=` | Two traces compared |
| `GET /api/v1/analytics?hours=24` | The analytics report, for 1, 24, 168 or 720 hours. Optional `source`, `agent` and `failed=true` |
| `GET /api/v1/analytics/traces?start=&end=` | The runs behind a number. Optional `step`, `reason` and `page` |
| `GET /api/v1/gateway` | The latest 1,000 gateway requests, by model |

The run, trace and analytics endpoints also accept `project`, `environment` and `version`.

## Development

`src/api.rs` connects protected HTTP routes to handlers. `src/storage.rs` manages SQLite and returns typed query results. Schema upgrades run inside the startup transaction. Append new SQL files to `src/storage/migrations/` and register them at the end of `SCRIPTS` in `src/storage/migrations.rs`; the script count is the schema version.

```sh
uv pip install -e './sdk/python[test]' playwright
npm --prefix frontend run build   # before cargo, which embeds it
cargo build --locked && cargo build --release --locked
cargo test --locked
.venv/bin/python tests/integration.py
.venv/bin/python tests/exporter.py
.venv/bin/python tests/gateway.py
.venv/bin/python tests/screenshots.py target/screenshots
```

After building the app, run `cargo test --release --locked --manifest-path desktop/src-tauri/Cargo.toml`.

- `tests/screenshots.py` checks the dashboard in Chrome. `tests/booking_demo.py` does the same with a real LangGraph agent and needs the `booking` extra and Qwen.
- `.venv/bin/python tests/footprint.py` measures the release build at 10,000, 100,000 and 1,000,000 spans. Use `--max-spans 10000` for a quick check. Each synthetic trace has one agent, three tools and six model calls. The benchmark checks trace and model totals after a new write, a cached read and a duplicate export. Compare medians on the same idle machine; timings are not pass/fail thresholds.
- `tests/captures.py` recreates the images in `assets/`. It also needs ffmpeg.

All of them use temporary databases, never your traces. The icon is `assets/icon.svg`; run `npm --prefix desktop run icon` after changing it.

GitHub Actions runs CI on pull requests and pushes to `main`. The Linux job checks Rust, builds the dashboard, runs the Python and Chrome suites, and checks the 10,000-span workload. The macOS job builds the app, tests the collector lifecycle and checks the bundle signature. Choose **Actions → CI → Run workflow** for the full benchmark. Measurements appear in the run summary.
