<p align="center">
  <img src="assets/banner.png" alt="TraceLocal. See what your AI agent did. Traces stay on your machine. A timeline shows an agent, two overlapping tools and a model call." width="100%">
</p>

<h1 align="center">TraceLocal: a local trace explorer for AI agents</h1>

<p align="center">
  <img alt="Built with Rust" src="https://img.shields.io/badge/built%20with-Rust-138A78?labelColor=10233B">
  <img alt="OpenTelemetry OTLP over HTTP and gRPC" src="https://img.shields.io/badge/OTLP-HTTP%20%2B%20gRPC-4A72B8?labelColor=10233B">
  <img alt="Python 3.11 or newer" src="https://img.shields.io/badge/Python%20SDK-3.11%2B-7E57C2?labelColor=10233B">
</p>

**TraceLocal** shows what your agent did: which tools and models it called, what ran in parallel, where it failed, and what changed between two versions. Traces live in SQLite on your machine, with no Docker, hosted account or model needed to try it.

- **Works with** Google ADK, LangGraph, LangChain, Claude Code, Copilot CLI, plain Python, and other OpenTelemetry exporters.
- **Runs as** a macOS app, or as one Rust executable with a browser dashboard.
- **Private by default:** it stores timing, status and token counts, not your prompts.

<p align="center"><img src="assets/demo.gif" alt="Opening a trace, seeing two lookups overlap, then comparing a failed run with its successful retry" width="900"></p>

[Quickstart](#quickstart) · [Examples](#python-examples) · [ADK and LangGraph](#trace-google-adk-and-langgraph-agents) · [Connect your agent](#connect-your-own-agent) · [Limits](#current-limits) · [Full guide](GUIDE.md) · [Roadmap](ROADMAP.md)

## Quickstart

You need stable Rust (edition 2024) and Node.js 22.12+ with npm. Run the commands from the repository root.

### macOS app (preview)

This also needs the Xcode Command Line Tools.

```sh
npm --prefix frontend ci
npm --prefix desktop ci
npm --prefix desktop run build
open desktop/src-tauri/target/release/bundle/macos/TraceLocal.app
```

The app includes the dashboard and the collector, so you can move it to Applications. Closing the window keeps collecting; **Quit TraceLocal** in the menu bar stops it. See the [desktop guide](GUIDE.md#macos-desktop-preview).

### Browser

Build the dashboard **before** the executable:

```sh
npm --prefix frontend ci
npm --prefix frontend run build
cargo build --release --locked
./TraceLocal.command
```

The launcher opens a signed-in browser tab. Keep the terminal open, and press Ctrl+C to stop the server. To reopen a closed tab, double-click `TraceLocal.command` in Finder. To run the binary directly, see [manual launch](GUIDE.md#run-the-demo-without-the-launcher).

### See your first trace

The first screen shows how to connect an agent. Choose **Try a sample run** to write a synthetic two-turn calculator conversation, then open **Timeline** to see how long each step took. No Python setup is needed.

## Python examples

With TraceLocal running, open a second terminal in the repository root. Use Python 3.11+ and [uv](https://docs.astral.sh/uv/). At the hidden prompt, paste the key from **Connect → Coding assistants → Copy ingestion key**.

```sh
uv venv --python 3.11
uv pip install -e ./sdk/python
export TRACELOCAL_KEY="$(.venv/bin/python -c 'from getpass import getpass; print(getpass("Ingestion key: "))')"
.venv/bin/python examples/demo.py
```

In **Runs**, open `research`. You should see a `lookup` tool call followed by a `summarize` model call reporting 80 input and 15 output tokens.

By default the server generates new keys on restart. If exports stop working, copy the current ingestion key and repeat the `export` command.

| Example | Shows | Needs |
|---|---|---|
| [`demo.py`](examples/demo.py) | The smallest useful trace | |
| [`parallel.py`](examples/parallel.py) | [Tools that overlap](#see-what-ran-in-parallel) | |
| [`recovery.py`](examples/recovery.py) | [A failure and its retry](#find-out-why-a-run-failed) | |
| [`conversation.py`](examples/conversation.py) | [Redacted messages](#read-the-conversation-if-you-choose-to) | [Messages turned on](#read-the-conversation-if-you-choose-to) |
| [`booking.py`](examples/booking.py) | [A session](#follow-a-whole-conversation), [where it paused](#see-where-an-agent-paused) and [two versions of it](#compare-two-versions) | [Ollama and Qwen](GUIDE.md#local-langgraph-booking-agent) |
| [`gateway.py`](examples/gateway.py) | [Tracing without the SDK](#trace-local-models-without-an-sdk) | Ollama or LM Studio |
| [`agents/`](examples/agents/README.md) | [Google ADK and LangGraph agents](#trace-google-adk-and-langgraph-agents) | Ollama and Qwen for two of the four |

The first four simulate their tools and models. The booking agent and the gateway call a real local model. Every image below comes from the real dashboard.

### Trace Google ADK and LangGraph agents

Four small agents adapted from the public samples of each framework:

```sh
uv pip install -e './sdk/python[langgraph]' -r examples/agents/requirements.txt
.venv/bin/python examples/agents/adk_workflow.py         # parallel steps and a retry
.venv/bin/python examples/agents/langgraph_approval.py   # a pause for approval
ollama pull qwen2.5:0.5b
.venv/bin/python examples/agents/adk_tools.py            # two tools in parallel
.venv/bin/python examples/agents/langgraph_react.py      # a model and tool loop
```

Each run appears in **Runs** within two seconds. This is `adk_tools.py`: the model asks for two cities, the lookups overlap, and a second model call writes the answer.

<p align="center"><img src="assets/adk-tools.png" alt="An ADK agent: a model call, two overlapping get_weather calls, and a second model call" width="620"></p>

The [walkthrough](examples/agents/README.md) explains what to look for in each trace, and how to connect an ADK agent of your own.

### See what ran in parallel

```sh
.venv/bin/python examples/parallel.py
```

Open **research → Timeline**. The two `lookup` calls overlap, and `summarize` starts only when the slower one is done, so that is the one to speed up.

<p align="center"><img src="assets/parallel.png" alt="A timeline with two overlapping lookup calls of 81 and 51 ms, followed by summarize" width="820"></p>

### Find out why a run failed

```sh
.venv/bin/python examples/recovery.py
```

**Runs** shows which step failed. Open the run, then **Open turn** on the first turn and **Compare…**. Go back to **Whole session**, open the second turn and choose **Compare with research**. The lookup failed the first time, so `summarize` was never called.

<p align="center"><img src="assets/recovery.png" alt="A failed run next to its retry. Only the retry called summarize" width="820"></p>

### Follow a whole conversation

Each message to an agent is one trace, and a session keeps them together. Pass the same `session_id` to the client for every turn, and **Runs** shows them as one row.

**Conversation** shows each question with its answer, and folds the steps in between into one line. Long messages are shortened, and a long session opens with only its latest turns expanded.

<p align="center"><img src="assets/session.png" alt="A session of the booking agent, selected in the list of runs, with its conversation on the right" width="820"></p>

The messages are shown because [messages](#read-the-conversation-if-you-choose-to) were on. Without them, the session opens on **Timeline**, which shows every step of every turn on one time scale:

<p align="center"><img src="assets/session-execution.png" alt="Every step of both booking turns as a timeline" width="820"></p>

**Graph** groups repeated calls by name, kind and caller, with counts, average times and failures. Select a node for its latest call or use **Calls** to inspect an earlier one. **Whole session** returns to the same view.

<p align="center"><img src="assets/session-graph.png" alt="A map of the booking agent: its four steps, and the tools and models they call" width="820"></p>

### See where an agent paused

This LangGraph agent runs on a real `qwen2.5:0.5b` model in Ollama and books a table from a fictional inventory. After the [setup](GUIDE.md#local-langgraph-booking-agent), stop TraceLocal and run:

```sh
./TraceLocal.command --booking-demo
```

Open the run, then **Open turn** on the first turn, then **Pauses & state**. This tab appears only for LangGraph agents that use the [event adapter](GUIDE.md#langgraph-event-debugger). The agent finds a table, writes a reply, and pauses until someone confirms.

<p align="center"><img src="assets/booking.png" alt="LangGraph tasks in time order, ending with an interrupt while the agent awaits confirmation" width="820"></p>

### Compare two versions

Version 1 of the booking agent asks the model to rephrase an answer it already has. Version 2 returns the answer directly. With TraceLocal stopped:

```sh
./TraceLocal.command --compare-booking
```

Pin **Booking agent: search** from `v1`, then compare it with the one from `v2`:

| | v1 | v2 |
|---|---:|---:|
| Model calls | 2 | **1** |
| Input tokens | 92 | **43** |
| Output tokens | 40 | **20** |

<p align="center"><img src="assets/versions.png" alt="Versions 1 and 2 of the booking agent side by side, with half the model calls in version 2" width="820"></p>

This is one run of each version. It shows what changed, but one pair can't prove that a version is faster or better.

### Trace local models without an SDK

The [gateway](GUIDE.md#local-ai-gateway-optional) sits in front of Ollama or LM Studio. Point any OpenAI-compatible client at it to record latency, time to first text and output speed for each model. Prompts and replies are never stored. With TraceLocal stopped:

```sh
./TraceLocal.command --gateway
```

Then, in another terminal, paste the key from **Connect → Local models → Copy gateway key**:

```sh
python3 examples/gateway.py
```

<p align="center"><img src="assets/gateway.png" alt="The gateway page with latency, first text and output speed for five requests to Qwen" width="820"></p>

### Read the conversation, if you choose to

Messages and tool payloads are off by default. You choose for each agent when you connect it: in **Connect**, pick your framework and check **Include messages**. For this example choose **LangGraph**, then **Copy terminal setup with key**, paste it in your terminal and run:

```sh
.venv/bin/python examples/conversation.py
```

Open **research → Conversation**, then the folded `lookup` step. The example sends an email address and an API key, and both are hidden before they are stored. Redaction is best effort, so don't turn it on for data you can't keep.

<p align="center"><img src="assets/conversation.png" alt="A conversation in which the email address and the API key are replaced by [redacted]" width="820"></p>

### Look at the whole day

**Analytics** covers up to 30 days and compares them with the period before. It shows which step fails and why, how many of those runs recovered, where each agent spends its time and tokens, and the slowest or most repetitive runs. Add your rates to estimate cost. Every number leads to its runs: select a bar, a step or a failure to open them. This picture uses synthetic traffic with a two-hour problem in it.

<p align="center"><img src="assets/analytics.png" alt="Run totals, the tool that fails and why, and runs, latency and tokens by hour. Failures and latency rise together for two hours" width="820"></p>

## Small enough to leave running

Measured on an Apple M4 Pro, with 10 spans per trace:

| | Empty | 100,000 spans | 1,000,000 spans |
|---|---:|---:|---:|
| Memory, after opening Analytics | **11 MB** | 27 MB | **86 MB** |
| Disk | | 24 MB | about 200 MB |
| List the latest 100 traces | | 0.4 ms | **0.5 ms** |
| Open one trace | | 0.1 ms | **0.1 ms** |
| 24-hour analytics, after new data | | 132 ms | 1.7 s |
| 24-hour analytics, cached | | 0.2 ms | 0.2 ms |

The executable is 10 MB, starts in about 6 ms and uses no measurable CPU when idle. It stores a burst of 100,000 spans at about **270,000 spans per second**. The Python SDK adds about **24 µs per span** to your agent.

<details>
<summary>How this was measured, and what it doesn't show</summary>

- macOS 26.6, a release build, synthetic metadata-only spans, and a new database for each run. Everything ran on one machine. Read times are medians of 8 to 20 requests to the API and don't include drawing the page.
- The test uses sequential trace IDs. Random IDs, which real agents use, were stored at about 70,000 to 90,000 spans per second and took about 220 to 290 bytes per span, depending on whether the traces belong to sessions.
- These are short bursts, not sustained load. Writing slows as the database grows: going from 100,000 to 1,000,000 spans ran at about 136,000 spans per second.
- Analytics are recomputed over every trace in the range after new data arrives, so that time grows with your history. The result is then cached for up to 30 seconds.
- Memory was sampled ten times a second with `ps`, with no dashboard open. The start time is the median of ten starts, with the executable already in the system's file cache.
- The SDK figure is a tight loop of 20,000 model spans, including time spent waiting for its queue. None were dropped.
- To repeat it, use [`tests/footprint.py`](tests/footprint.py), [`tests/throughput.py`](tests/throughput.py) and [`tests/sdk_burst.py`](tests/sdk_burst.py). They use temporary databases, never your traces.

</details>

## Connect your own agent

```python
from tracelocal import Client

with Client(names=["research", "lookup", "summarize"]) as client:
    @client.trace("lookup", "TOOL")
    def lookup(query):
        return ["a document"]

    @client.trace("research", "AGENT")
    def research(question):
        documents = lookup(question)
        with client.span("summarize", "LLM") as usage:
            usage.update(input_tokens=80, output_tokens=15)
        return documents

    research("What changed?")
```

The SDK sends only the names you list, or all of them with `names="*"`. The app and the launcher show names as your agent reports them, after hiding emails and keys where detected. Run the server without `--observe-names` to keep only names on its `--allow-names` list; others are shown as `operation`.

| You have | Use |
|---|---|
| Python code | The SDK above, for functions and coroutines |
| Google ADK | [Its own OpenTelemetry spans](examples/agents/README.md) |
| LangChain | [Callbacks](GUIDE.md#langchain-callbacks) |
| LangGraph | [The event adapter](GUIDE.md#langgraph-event-debugger), with checkpoints and interrupts |
| Copilot CLI or Claude Code | [A launch command](GUIDE.md#github-copilot-cli-and-claude-code) from **Connect** |
| Ollama or LM Studio | [The gateway](GUIDE.md#local-ai-gateway-optional) |
| Any OTLP exporter | [Protobuf traces](GUIDE.md#protocol-and-privacy-boundary) with an `x-tracelocal-key` header. Logs and metrics are not supported |

Label releases with [projects and versions](GUIDE.md#projects-environments-and-agent-versions) to filter and compare them.

## What stays on disk

- **Metadata only by default:** IDs, step, tool and model names, the reason a step failed, timing, status and token counts. Emails and keys in names and error messages are hidden where detected, but an error message can still contain private text. No prompts or tool payloads.
- **It expires.** Metadata is deleted after 30 days by default. Messages are saved only for agents connected with **Include messages**, and are deleted after 24 hours, or when you choose **Delete saved messages** in **Settings**. A switch there stops saving for every agent at once.
- **Local only.** The HTTP (`4318`) and gRPC (`4317`) listeners accept connections from your own computer, and need a key.
- **Not encrypted.** TraceLocal doesn't encrypt SQLite, so use disk encryption. Tracing locally doesn't change where your model runs, either.

See [access, capture and retention](GUIDE.md#access-capture-and-retention) for key rotation, Keychain support and storage settings.

## Current limits

- **Keys change on restart.** Copy the ingestion key again after restarting the app or the launcher. The launcher's `--keychain` option keeps the same key.
- **Search** covers the latest 2,000 traces.
- **Session IDs** must be UUIDs. Others are ignored.
- **Disk space** is reused after old traces expire, but the database file doesn't shrink.

The [roadmap](ROADMAP.md) lists what is planned.

## Develop

```sh
cargo test --locked
uv pip install -e 'sdk/python[test]'
cargo build --locked
.venv/bin/python tests/integration.py
```

The guide lists [every check and benchmark](GUIDE.md#integration-checks-and-benchmark), and how to [recreate the images](GUIDE.md#visual-review) in this README.
