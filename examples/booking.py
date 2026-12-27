"""Two-turn LangGraph booking demo. No network bookings or persistent reservations."""
import argparse
import getpass
import os
import uuid
from typing import TypedDict

from langchain_core.tools import tool
from langchain_ollama import ChatOllama
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt
from langsmith import tracing_context
from pydantic import BaseModel, Field, ValidationError
from tracelocal import Client
from tracelocal.langgraph import stream

NAMES = ("Booking agent", "Booking agent: search", "Booking agent: confirm",
         "Find table", "Confirm table", "Await confirmation", "Read request",
         "Check availability", "Reserve table", "Write reply", "Local Qwen")
DEMO = ("Is a table for 2 available at 19:00 tonight?", "Confirm")


class Request(BaseModel):
    guests: int = Field(ge=1, le=99)
    time: str = Field(pattern=r"^([01]\d|2[0-3]):[0-5]\d$")


class State(TypedDict, total=False):
    message: str
    pending: dict | None
    result: dict
    reply: str


def build_agent(model, version="v1"):
    available = {"18:00": 4, "19:00": 2, "20:30": 6}

    @tool
    def check(guests: int, time: str) -> dict:
        """Check the simulated table inventory for tonight."""
        return {"guests": guests, "time": time, "available": 0 < guests <= available.get(time, 0)}

    @tool
    def reserve(guests: int, time: str) -> dict:
        """Reserve one available demo table after explicit confirmation."""
        if not 0 < guests <= available.get(time, 0):
            return {"status": "unavailable"}
        del available[time]
        return {"status": "confirmed", "guests": guests, "time": time, "reference": "DEMO-" + time.replace(":", "")}

    def find(state: State):
        schema = {"type": "object", "properties": {"guests": {"type": "integer"},
                  "time": {"type": "string", "pattern": "^[0-9]{2}:[0-9]{2}$"}},
                  "required": ["guests", "time"]}
        response = model.bind(format=schema).invoke([
            ("system", "Extract restaurant booking details. Use 24-hour HH:MM."),
            ("human", state["message"]),
        ], config={"run_name": "Read request"})
        try:
            request = Request.model_validate_json(response.content).model_dump()
        except ValidationError:
            return {"pending": None, "result": {"status": "invalid request"}}
        result = check.invoke(request, config={"run_name": "Check availability"})
        return {"pending": request if result["available"] else None, "result": result}

    def confirm(state: State):
        request = state.get("pending")
        result = reserve.invoke(request, config={"run_name": "Reserve table"}) if request else {"status": "no pending table"}
        return {"pending": None, "result": result}

    def reply(state: State):
        result = state["result"]
        if state.get("pending"):
            text = f"A table for {result['guests']} at {result['time']} is available. Type Confirm to reserve it."
        elif result.get("status") == "confirmed":
            text = (f"Your demo booking for {result['guests']} at {result['time']} is confirmed. "
                    f"Reference: {result['reference']}.")
        elif result.get("status") == "no pending table":
            text = "No table is pending. Please request a table first."
        else:
            text = "No table was reserved. Try a different party size or time."
        if version == "v2":
            return {"reply": text}
        messages = [("system", "You are a restaurant host. Repeat the verified booking message exactly without commentary."),
                    ("human", text)]
        answer = model.invoke(messages, config={"run_name": "Local Qwen"})
        return {"reply": answer.content}

    def wait(state: State):
        return {"message": interrupt("Type Confirm to reserve or request another table.")}

    def route(state: State):
        return "Confirm table" if state["message"].strip().lower() == "confirm" else "Find table"

    graph = StateGraph(State)
    graph.add_node("Find table", find)
    graph.add_node("Confirm table", confirm)
    graph.add_node("Write reply", reply)
    graph.add_node("Await confirmation", wait)
    graph.add_conditional_edges(START, route)
    graph.add_conditional_edges("Await confirmation", route)
    graph.add_edge("Find table", "Write reply")
    graph.add_edge("Confirm table", "Write reply")
    graph.add_conditional_edges("Write reply", lambda s: "Await confirmation" if s.get("pending") else END)
    return graph.compile(checkpointer=InMemorySaver())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--redacted", action="store_true", help="Opt in to 24-hour redacted message and tool capture")
    parser.add_argument("--interactive", action="store_true", help="Enter requests instead of running the scripted demo")
    parser.add_argument("--port", type=int, default=4318)
    parser.add_argument("--version", choices=["v1", "v2"], default="v1",
                        help="v2 uses verified inventory text instead of a second model call")
    args = parser.parse_args()
    variable = "TRACELOCAL_CAPTURE_KEY" if args.redacted else "TRACELOCAL_KEY"
    if not os.environ.get(variable):
        os.environ[variable] = getpass.getpass(f"{variable} (copy from Integrations): ")
    session = uuid.uuid4()
    model = ChatOllama(model="qwen2.5:0.5b", base_url="http://127.0.0.1:11434",
                       temperature=0, num_ctx=2048, num_predict=96)
    agent = build_agent(model, args.version)
    with tracing_context(enabled=False), Client(
        names=NAMES, models=["qwen2.5:0.5b"], port=args.port, session_id=session,
        project="booking", environment="local", version=args.version,
        capture="redacted" if args.redacted else "metadata",
    ) as client:
        config = {"configurable": {"thread_id": str(session)}}
        print(f"Simulated tables only · TraceLocal session {session.hex[:8]}")
        print("Ask for a party size and time (18:00, 19:00 or 20:30). Type Confirm to reserve, Enter to exit.")
        prompts = iter(lambda: input("You: ").strip(), "") if args.interactive else DEMO
        paused = False
        for message in prompts:
            if not args.interactive:
                print("You:", message)
            inputs = Command(resume=message) if paused else {"message": message}
            config["run_name"] = "Booking agent: confirm" if message.lower() == "confirm" else "Booking agent: search"
            for _ in stream(agent, inputs, config=config, client=client, agent_input="message",
                            fields=("message", "pending", "result", "reply")):
                pass
            snapshot = agent.get_state(config)
            paused = bool(snapshot.interrupts)
            state = snapshot.values
            print("Host:", state["reply"])
            print("Inventory result:", state["result"])
            if paused:
                print("Type Confirm to reserve this simulated table.")
    if client.dropped:
        raise SystemExit(f"{client.dropped} spans not acknowledged. Check TraceLocal and your local key.")


if __name__ == "__main__":
    main()
