<p align="center">
  <img src="assets/beagle-banner.png" alt="TraceLocal, local tracing for AI agents. A beagle detective with a magnifying glass above a trace with an agent, two model calls and a failed tool" width="820">
</p>

<h1 align="center">TraceLocal: local tracing and debugging for AI agents</h1>

<p align="center">
  <img alt="Built with Rust" src="https://img.shields.io/badge/built%20with-Rust-138A78?labelColor=10233B">
  <img alt="OpenTelemetry OTLP over HTTP and gRPC" src="https://img.shields.io/badge/OpenTelemetry-OTLP-4A72B8?labelColor=10233B">
  <img alt="Python 3.11 or newer" src="https://img.shields.io/badge/Python%20SDK-3.11%2B-7E57C2?labelColor=10233B">
  <img alt="macOS app" src="https://img.shields.io/badge/macOS-app-F5B83D?labelColor=10233B">
</p>

**TraceLocal** shows what your AI agent did: every model and tool call, what ran in parallel, where it failed and why, and how long and how many tokens it took. It is LLM observability that runs entirely on your computer, with no cloud account and no Docker. Traces stay in a SQLite file.

**Works with** Google ADK · LangGraph · LangChain · Claude Code · GitHub Copilot CLI · Ollama · LM Studio · plain Python · any OpenTelemetry (OTLP) exporter

<p align="center"><img src="assets/demo.gif" alt="Opening an agent run, finding the step that failed, then comparing it with its successful retry" width="820"></p>

## What you can do with it

- **Debug a run.** Read the conversation, the timeline and the agent graph, and go straight to the step that failed.
- **Find patterns.** See which step fails most and why, which agent is slow or expensive, and which runs got stuck in a loop.
- **Compare two runs or versions.** Calls, time and tokens side by side.
- **Keep prompts private.** Only names, timing, errors and token counts are saved, unless you choose to include messages for an agent.
- **Leave it running.** It uses 11 MB of memory when idle.

<p align="center"><img src="assets/analytics.png" alt="AI agent analytics: runs, error rate, P95 latency and tokens, the tool that fails and why, and charts by hour" width="820"></p>

## Install

Prebuilt downloads aren't available yet, so you build it once. You need [Rust](https://rustup.rs) and Node.js 22.12+.

**macOS app** (also needs the Xcode Command Line Tools):

```sh
npm --prefix frontend ci
npm --prefix desktop ci
npm --prefix desktop run build
cp -R desktop/src-tauri/target/release/bundle/macos/TraceLocal.app /Applications/
open /Applications/TraceLocal.app
```

Closing the window keeps collecting. **Quit TraceLocal** in the menu bar stops it.

**Browser dashboard**, without the app:

```sh
npm --prefix frontend ci
npm --prefix frontend run build
cargo build --release --locked
./TraceLocal.command
```

Then choose **Try a sample run** to see a trace without writing any code.

## Connect your agent

Open **Connect**, pick your framework, and copy the setup it shows. For Python, that is:

```python
from tracelocal import Client

with Client(names="*") as client:
    @client.trace("lookup", "TOOL")
    def lookup(query):
        return ["a document"]

    with client.span("research", "AGENT"):
        lookup("What changed?")
        with client.span("summarize", "LLM") as usage:
            usage.update(model="my-model", input_tokens=80, output_tokens=15)
```

| You have | Use |
|---|---|
| Google ADK | [Its own OpenTelemetry spans](examples/README.md#google-adk) |
| LangGraph | [The stream adapter](GUIDE.md#langgraph), with checkpoints and pauses |
| LangChain | [A callback](GUIDE.md#langchain) |
| Claude Code or Copilot CLI | [A launch command](GUIDE.md#claude-code-and-github-copilot-cli) |
| Ollama or LM Studio | [A local gateway](GUIDE.md#ollama-and-lm-studio-gateway), with no code changes |
| Any OpenTelemetry exporter | [OTLP over HTTP or gRPC](GUIDE.md#opentelemetry) |

The [examples](examples/README.md) include Google ADK and LangGraph agents that you can run now.

<p align="center"><img src="assets/session.png" alt="A LangGraph agent conversation in TraceLocal, with the list of runs on the left" width="820"></p>

<p align="center"><img src="assets/session-graph.png" alt="Graph of a LangGraph agent: its steps, and the tools and models they call" width="820"></p>

## Questions

**Is it an alternative to LangSmith or Langfuse?**
For debugging on your own computer, yes. It has no team accounts, hosted storage, evaluations or alerts, so use one of those if you need them.

**Does anything leave my computer?**
TraceLocal sends nothing out. It listens only on your own computer and needs a key. Your agent may still call a cloud model.

**Are my prompts saved?**
Only if you check **Include messages** when you connect an agent. They are then deleted after 24 hours. Emails and keys are hidden where detected, but some private text can get through.

**How long are traces kept?**
30 days by default. The database isn't encrypted, so use disk encryption.

**How fast is it?**
On an Apple M4 Pro, with 10 steps per run:

| | 10,000 steps | 100,000 steps | 1,000,000 steps |
|---|---:|---:|---:|
| Open one trace | 0.2 ms | 0.2 ms | 0.2 ms |
| List the latest 100 runs | 2.4 ms | 3.0 ms | 4.5 ms |
| 24-hour analytics, after new data | 10.4 ms | 136 ms | 1.55 s |
| 24-hour analytics, after a duplicate retry | 0.1 ms | 0.1 ms | 0.2 ms |
| Memory, after opening Analytics | 25 MB | 34 MB | 93 MB |
| Disk | 3 MB | 24 MB | 209 MB |

These are median local API response times, not browser render times. The retry row measures a read while the report is cached. Repeat the synthetic workload without messages using [`tests/footprint.py`](tests/footprint.py).

## Limits and plans

- The keys your agents use change when TraceLocal restarts, unless you start it with `--keychain`.
- Search covers the latest 2,000 runs, and session IDs must be UUIDs.
- The app is for macOS. The browser dashboard has only been tested there too.

Next: signed downloads, deleting a single run, and comparing versions across many runs.

See the [guide](GUIDE.md) for settings, privacy details, the API and development.
