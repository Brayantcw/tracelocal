"""LangGraph map-reduce that waits for approval before it finishes. No model needed.

Adapted from langchain-ai/langgraph (MIT): "Map-Reduce and the Send API" and "Wait for user input"
"""
import operator
import os
import time
import uuid
from typing import Annotated, TypedDict

from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, Send, interrupt
from tracelocal import Client
from tracelocal.langgraph import stream


class State(TypedDict, total=False):
    topic: str
    subjects: list[str]
    jokes: Annotated[list[str], operator.add]
    approved: bool


def generate_topics(state: State):
    return {"subjects": ["lions", "elephants", "penguins"]}


def generate_joke(state: dict):
    time.sleep(0.05 * len(state["subject"]) / 5)
    return {"jokes": [f"A joke about {state['subject']}"]}


def approve(state: State):
    return {"approved": interrupt({"jokes": state["jokes"]}) == "yes"}


builder = StateGraph(State)
for step in (generate_topics, generate_joke, approve):
    builder.add_node(step.__name__, step)
builder.add_edge(START, "generate_topics")
builder.add_conditional_edges("generate_topics", lambda s: [Send("generate_joke", {"subject": x}) for x in s["subjects"]],
                              ["generate_joke"])
builder.add_edge("generate_joke", "approve")
builder.add_edge("approve", END)
graph = builder.compile(name="Joke approval", checkpointer=InMemorySaver())

if __name__ == "__main__":
    session = uuid.uuid4()
    config = {"configurable": {"thread_id": str(session)}}
    with Client(names=["Joke approval", "generate_topics", "generate_joke", "approve"], session_id=session,
                port=int(os.environ.get("TRACELOCAL_PORT", "4318"))) as client:
        for turn in ({"topic": "animals"}, Command(resume="yes")):
            for _ in stream(graph, turn, client=client, config=config,
                            fields=["topic", "subjects", "jokes", "approved"]):
                pass
            print("Paused for approval" if graph.get_state(config).next else "Approved and finished")
    if client.dropped:
        raise SystemExit(f"{client.dropped} spans were not saved; check the server and key")
