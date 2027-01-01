# Examples

Trace a Python, Google ADK or LangGraph agent with TraceLocal. Run everything from the repository root, with Python 3.11+ and [uv](https://docs.astral.sh/uv/).

## Set up once

[Start TraceLocal](../README.md#install), then:

```sh
uv venv --python 3.11
uv pip install -e './sdk/python[langgraph]' -r examples/agents/requirements.txt
ollama pull qwen2.5:0.5b   # 397 MB, only for the examples that need a model
```

In the dashboard, choose **Connect → LangGraph → Copy terminal setup with key** and paste it in your terminal. Check **Include messages** first if you want to read the conversations. Repeat this when TraceLocal restarts, because the key changes.

| Example | Shows | Needs |
|---|---|---|
| [`parallel.py`](parallel.py) | Two tools that overlap | |
| [`recovery.py`](recovery.py) | A failure and its retry, to compare | |
| [`conversation.py`](conversation.py) | Messages, with an email and a key hidden | **Include messages** |
| [`agents/adk_workflow.py`](agents/adk_workflow.py) | Google ADK: parallel steps and a retry | |
| [`agents/adk_tools.py`](agents/adk_tools.py) | Google ADK: an agent calling tools in parallel | Qwen |
| [`agents/langgraph_approval.py`](agents/langgraph_approval.py) | LangGraph: map-reduce, then a pause for approval | Setup without messages |
| [`agents/langgraph_react.py`](agents/langgraph_react.py) | LangGraph: a model and tool loop | Qwen |
| [`booking.py`](booking.py) | LangGraph: a conversation, a pause and two versions | Qwen |
| [`gateway.py`](gateway.py) | Ollama or LM Studio without an SDK | [The gateway](../GUIDE.md#ollama-and-lm-studio-gateway) |

Run one like this, then open it in **Runs**:

```sh
.venv/bin/python examples/agents/adk_tools.py
```

## Google ADK

ADK already produces OpenTelemetry spans. [`agents/adk_tracing.py`](agents/adk_tracing.py) points them at TraceLocal, so you can copy that file for your own agent. With a capture key, it also turns on the two OpenTelemetry settings that ADK needs to include messages.

One step of `adk_workflow.py` fails on purpose the first time, so ADK prints a traceback before the result.

## LangGraph

`langgraph_approval.py` and `booking.py` use the [stream adapter](../GUIDE.md#langgraph). Open a run and choose **Pauses & state** to see where the agent waited and how its state changed.

To compare two versions of the booking agent, run it twice and use **Compare…**. Version 2 makes one model call fewer:

```sh
.venv/bin/python examples/booking.py --version v1
.venv/bin/python examples/booking.py --version v2
```

Add `--redacted` to include messages, or `--interactive` to chat with it. Its tables are fictional.
