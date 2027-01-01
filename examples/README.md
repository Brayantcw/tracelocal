# Examples

Start TraceLocal (the [desktop app or the launcher](../README.md#quickstart)), then run any of these from the repository root.

| Example | Shows | Needs |
|---|---|---|
| [`demo.py`](demo.py) | The smallest useful trace | |
| [`parallel.py`](parallel.py) | Tools that overlap | |
| [`recovery.py`](recovery.py) | A failure and its retry | |
| [`conversation.py`](conversation.py) | Redacted messages | Redacted capture turned on |
| [`booking.py`](booking.py) | A session, a pause and two versions | [Ollama and Qwen](../GUIDE.md#local-langgraph-booking-agent) |
| [`gateway.py`](gateway.py) | Tracing without an SDK | Ollama or LM Studio |
| [`agents/adk_tools.py`](agents/adk_tools.py) | Google ADK: an agent calling tools in parallel | Ollama and Qwen |
| [`agents/adk_workflow.py`](agents/adk_workflow.py) | Google ADK: parallel steps and a retry | |
| [`agents/langgraph_react.py`](agents/langgraph_react.py) | LangGraph: a model and tool loop | Ollama and Qwen |
| [`agents/langgraph_approval.py`](agents/langgraph_approval.py) | LangGraph: map-reduce, then a pause for approval | |

The first six are explained in the [main README](../README.md#python-examples). The agents are explained in [agents/README.md](agents/README.md).
