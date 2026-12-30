# TraceLocal

TraceLocal is a local trace explorer for AI agents. Follow a request from the
agent to its tools and model calls, see which calls ran in parallel, and
compare a failed run with a successful one.

One Rust executable serves the React dashboard and collects OTLP traces over
HTTP (`4318`) and gRPC (`4317`). Both listeners bind to loopback. Traces live
in SQLite on your machine. No Docker, hosted account, or model is needed to
try the dashboard.

[Examples](#python-examples) · [Full guide](GUIDE.md) · [Roadmap](ROADMAP.md)

## Quickstart

On macOS, install stable Rust (edition 2024) and Node.js 22.12+ with npm.
From the repository root, build the dashboard **before** the executable:

```sh
npm --prefix frontend ci
npm --prefix frontend run build
cargo build --release --locked
./TraceLocal.command
```

The launcher opens a signed-in browser tab. Choose **Sessions → Create demo
session** to write two synthetic calculator traces. Select a turn, then open
**Execution** to see how long each operation took. No Python setup is needed.

Keep the terminal open. Press Ctrl+C to stop the server. To reopen a closed
tab, double-click `TraceLocal.command` in Finder. To run the binary directly,
see [manual launch](GUIDE.md#run-the-demo-without-the-launcher).

## Python examples

With TraceLocal running, open a second terminal in the repository root.
Use Python 3.11+ and [uv](https://docs.astral.sh/uv/). At the hidden prompt,
paste the key from **Integrations → Copy ingestion key**.

```sh
uv venv --python 3.11
uv pip install -e ./sdk/python
export TRACELOCAL_KEY="$(.venv/bin/python -c 'from getpass import getpass; print(getpass("Ingestion key: "))')"
.venv/bin/python examples/demo.py
```

In **Explorer**, open `research`. You should see a `lookup` tool call followed
by a `summarize` model call reporting 80 input and 15 output tokens. These
are simulated operations, not requests to a provider.

Run the other examples from the same terminal:

| Command | What to look for |
| --- | --- |
| [`.venv/bin/python examples/parallel.py`](examples/parallel.py) | In **Execution**, two `lookup` calls overlap. `summarize` waits for both. |
| [`.venv/bin/python examples/recovery.py`](examples/recovery.py) | In **Sessions**, open the failed turn, **Pin as baseline**, then select the retry and **Compare with baseline**. Only the retry reaches `summarize`. |

By default the server generates new keys on restart. If exports stop working,
copy the current ingestion key and repeat the `export` command.

### Optional examples

| Example | Requirements |
| --- | --- |
| [Inspect a synthetic conversation](examples/conversation.py) | [Enable redacted capture](GUIDE.md#inspecting-conversations) and set `TRACELOCAL_CAPTURE_KEY` instead of the ingestion key. |
| [Pause and resume a booking agent](examples/booking.py) | [LangGraph, Ollama and local Qwen](GUIDE.md#local-langgraph-booking-agent). Compare two versions using `./TraceLocal.command --compare-booking`. |
| [Trace chat or embeddings without the SDK](examples/gateway.py) | [Enable the gateway](GUIDE.md#local-ai-gateway-optional) and run Ollama or LM Studio. |

## Connect your own agent

- **Python:** start with [the three-span demo](examples/demo.py) or use [LangChain callbacks](GUIDE.md#langchain-callbacks) and the [LangGraph adapter](GUIDE.md#langgraph-event-debugger).
- **Copilot CLI or Claude Code:** [copy a launch command](GUIDE.md#github-copilot-cli-and-claude-code) from Integrations for a new session.
- **Existing OTLP exporter:** [send protobuf traces](GUIDE.md#protocol-and-privacy-boundary) with the scoped `x-tracelocal-key` header. Logs and metrics are not supported.

Use [projects and versions](GUIDE.md#projects-environments-and-agent-versions)
to label releases, [compare two traces](GUIDE.md#compare-two-traces) to inspect
a change, or open [Analytics](GUIDE.md#historical-analytics) for trends beyond
the latest 100 traces.

## What stays on disk

**Metadata only by default.** TraceLocal records IDs, approved labels, timing,
status and token counts, not prompts or tool payloads. Metadata expires after
30 days by default. Redacted content requires both server and client opt-in
and expires after 24 hours. Redaction is best effort. SQLite is not encrypted
by TraceLocal, and local tracing does not change where your model runs.

See [access, capture and retention](GUIDE.md#access-capture-and-retention)
for key rotation, Keychain support and storage settings.
