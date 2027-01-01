"""LangGraph agent that loops between a model and a tool, using a local Qwen model.

Adapted from langchain-ai/langgraph (MIT): "How to create a ReAct agent from scratch"
"""
import os
import uuid

from langchain_core.messages import SystemMessage
from langchain_core.tools import tool
from langchain_ollama import ChatOllama
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition
from tracelocal import Client
from tracelocal.langgraph import stream


@tool
def get_weather(location: str) -> str:
    """Get the weather for a location."""
    return f"It is sunny in {location}."


model = ChatOllama(model="qwen2.5:0.5b", temperature=0, seed=1).bind_tools([get_weather])


def call_model(state: MessagesState):
    prompt = [SystemMessage("You are a helpful assistant. Use tools to answer."), *state["messages"]]
    return {"messages": [model.invoke(prompt, config={"run_name": "Local Qwen"})]}


builder = StateGraph(MessagesState)
builder.add_node("call_model", call_model)
builder.add_node("tools", ToolNode([get_weather]))
builder.add_edge(START, "call_model")
builder.add_conditional_edges("call_model", tools_condition)
builder.add_edge("tools", "call_model")
graph = builder.compile(name="ReAct agent")

if __name__ == "__main__":
    # TRACELOCAL_CAPTURE_KEY is set only when you chose to keep redacted messages.
    capture = "redacted" if os.environ.get("TRACELOCAL_CAPTURE_KEY") else "metadata"
    with Client(names=["ReAct agent", "call_model", "tools", "get_weather", "Local Qwen", "tools_condition"],
                models=["qwen2.5:0.5b"], session_id=uuid.uuid4(), capture=capture,
                port=int(os.environ.get("TRACELOCAL_PORT", "4318"))) as client:
        for part in stream(graph, {"messages": [("user", "What is the weather in San Francisco?")]},
                           client=client, fields=["messages"]):
            if part["type"] == "values" and not part["ns"]:
                answer = part["data"]["messages"][-1]
    print(answer.content)
    if client.dropped:
        raise SystemExit(f"{client.dropped} spans were not saved; check the server and key")
