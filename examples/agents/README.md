# Google ADK and LangGraph agents

Four small agents adapted from public samples. They run on your machine, and two of them don't need a model.

## Set up once

From the repository root, with Python 3.11+ and [uv](https://docs.astral.sh/uv/):

```sh
uv venv --python 3.11   # skip if you already have .venv
uv pip install -e './sdk/python[langgraph]' -r examples/agents/requirements.txt
ollama pull qwen2.5:0.5b   # 397 MB, for adk_tools.py and langgraph_react.py
```

[Start TraceLocal](../../README.md#quickstart). In the dashboard, choose **Connect → Coding assistants → Copy ingestion key**, then paste it at the hidden prompt:

```sh
export TRACELOCAL_KEY="$(.venv/bin/python -c 'from getpass import getpass; print(getpass("Ingestion key: "))')"
```

The key changes each time TraceLocal restarts, so repeat this step if an export returns `401`.

To read the messages too, choose **Connect → LangGraph** in the dashboard and check **Include messages**. Then choose **Copy terminal setup with key** and paste it in the terminal. It sets `TRACELOCAL_CAPTURE_KEY`, which all of these examples except `langgraph_approval.py` use.

## ADK: tools in parallel

```sh
.venv/bin/python examples/agents/adk_tools.py
```

In **Runs**, open `weather_agent`, then **Open turn** on the first of its two turns and **Timeline**. The model asks for two cities, both `get_weather` calls overlap, and a second model call writes the answer. **Whole session** shows both questions together. A model this small can choose different calls, so your trace may vary.

<p align="center"><img src="../../assets/adk-tools.png" alt="An ADK agent: a model call, two overlapping get_weather calls, and a second model call" width="620"></p>

ADK already produces OpenTelemetry spans. [`adk_tracing.py`](adk_tracing.py) only points them at TraceLocal, so you can copy it for your own agent. With a capture key, it also turns on the two OpenTelemetry settings that ADK needs to include messages.

## ADK: a workflow with a retry

```sh
.venv/bin/python examples/agents/adk_workflow.py
```

One step fails on purpose the first time, so ADK prints a traceback before the result. Open `text_workflow`. The banner says which step failed and why. Three steps start together, `count_characters` fails and is retried, and `reverse_string` is the one that holds up the rest.

<p align="center"><img src="../../assets/adk-workflow.png" alt="Three parallel ADK steps. count_characters fails, then succeeds on its second attempt" width="620"></p>

## LangGraph: a model and tool loop

```sh
.venv/bin/python examples/agents/langgraph_react.py
```

Open `ReAct agent`. **Timeline** shows `call_model`, then `tools`, then `call_model` again, with the tokens for each model call. **Graph** draws the same run as a map.

## LangGraph: wait for approval

```sh
.venv/bin/python examples/agents/langgraph_approval.py
```

This writes one `Joke approval` session with two turns: one that pauses, and one that resumes. **Open turn** on the first, then **Pauses & state**. Three `generate_joke` tasks start together, and `approve` pauses the run.

<p align="center"><img src="../../assets/langgraph-approval.png" alt="LangGraph tasks in time order: three generate_joke tasks start together, then approve pauses" width="620"></p>

## Use your own agent

**Connect** has the setup for ADK, LangGraph, plain Python and any OpenTelemetry exporter. Step, tool and model names appear as your agent reports them.

Set `TRACELOCAL_PORT` if your collector doesn't use port 4318.

## Sources

- ADK examples: [google/adk-python](https://github.com/google/adk-python/tree/main/contributing/samples), Apache-2.0.
- LangGraph examples: [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph) documentation, MIT.
