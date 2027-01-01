# Google ADK and LangGraph agents

Four small agents adapted from public samples. They run on your machine, and two of them don't need a model.

## Set up once

From the repository root, with Python 3.11+ and [uv](https://docs.astral.sh/uv/):

```sh
uv venv --python 3.11   # skip if you already have .venv
uv pip install -e './sdk/python[langgraph]' -r examples/agents/requirements.txt
ollama pull qwen2.5:0.5b   # 397 MB, for adk_tools.py and langgraph_react.py
```

[Start TraceLocal](../../README.md#quickstart). In the dashboard, choose **Integrations → Copy ingestion key**, then paste it at the hidden prompt:

```sh
export TRACELOCAL_KEY="$(.venv/bin/python -c 'from getpass import getpass; print(getpass("Ingestion key: "))')"
```

The key changes each time TraceLocal restarts, so repeat this step if an export returns `401`. If you built the desktop app before these examples were added, rebuild it so that it recognizes their names.

## ADK: tools in parallel

```sh
.venv/bin/python examples/agents/adk_tools.py
```

In **Explorer**, open the older of the two `invoke_workflow weather_agent` traces. The model asks for two cities, both `get_weather` calls overlap, and a second model call writes the answer. **Open session** shows both questions together. A model this small can choose different calls, so your trace may vary.

<p align="center"><img src="../../assets/adk-tools.png" alt="An ADK agent: a model call, two overlapping get_weather calls, and a second model call" width="620"></p>

ADK already produces OpenTelemetry spans. [`adk_tracing.py`](adk_tracing.py) only points them at TraceLocal, so you can copy it for your own agent.

## ADK: a workflow with a retry

```sh
.venv/bin/python examples/agents/adk_workflow.py
```

One step fails on purpose the first time, so ADK prints a traceback before the result. Open `invoke_workflow text_workflow` and turn on **Show internal spans**: TraceLocal treats ADK workflow steps as internal for now. Three steps start together, `count_characters` fails and is retried, and `reverse_string` is the one that holds up the rest.

<p align="center"><img src="../../assets/adk-workflow.png" alt="Three parallel ADK steps. count_characters fails, then succeeds on its second attempt" width="620"></p>

## LangGraph: a model and tool loop

```sh
.venv/bin/python examples/agents/langgraph_react.py
```

Open `ReAct agent`. **Execution** shows `call_model`, then `tools`, then `call_model` again, with the tokens for each model call. In **Sessions**, **Graph** draws the same run as a map.

To read the messages too, start TraceLocal with `./TraceLocal.command --allow-redacted` and also export `TRACELOCAL_CAPTURE_KEY` with the key from **Integrations → Copy capture key**.

## LangGraph: wait for approval

```sh
.venv/bin/python examples/agents/langgraph_approval.py
```

This writes two `Joke approval` traces in one session: one that pauses, and one that resumes. Open the longer one, then **Pauses & state**. Three `generate_joke` tasks start together, and `approve` pauses the run.

<p align="center"><img src="../../assets/langgraph-approval.png" alt="LangGraph tasks in time order: three generate_joke tasks start together, then approve pauses" width="620"></p>

## Use your own agent

TraceLocal shows only names it was told to expect; all others appear as `operation`. Add yours to the line after `--allow-names` in [`desktop/collector.args`](../../desktop/collector.args), separated by commas, and restart the launcher. The desktop app includes that file when it is built, so rebuild it too. ADK names include the operation, such as `invoke_agent my_agent` or `execute_tool my_tool`.

Set `TRACELOCAL_PORT` if your collector doesn't use port 4318.

## Sources

- ADK examples: [google/adk-python](https://github.com/google/adk-python/tree/main/contributing/samples), Apache-2.0.
- LangGraph examples: [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph) documentation, MIT.
