"""Google ADK workflow with parallel steps and a step that fails once, then succeeds. No model needed.

Adapted from google/adk-python (Apache-2.0):
contributing/samples/workflows/fan_out_fan_in and contributing/samples/workflows/retry
"""
import asyncio

from google.adk import Context, Event, Workflow
from google.adk.workflow import JoinNode, RetryConfig, node

from adk_tracing import run


async def make_uppercase(node_input: str):
    await asyncio.sleep(0.1)
    return node_input.upper()


async def reverse_string(node_input: str):
    await asyncio.sleep(0.2)
    return node_input[::-1]


@node(retry_config=RetryConfig(max_attempts=3, initial_delay=0.2))
async def count_characters(ctx: Context, node_input: str):
    await asyncio.sleep(0.05)
    if ctx.attempt_count == 1:
        raise ConnectionError("Simulated outage on the first attempt")
    return len(node_input)


async def aggregate(node_input: dict):
    yield Event(message=f"{node_input['make_uppercase']} / {node_input['reverse_string']} / "
                        f"{node_input['count_characters']} characters")


agent = Workflow(
    name="text_workflow",
    edges=[("START", (make_uppercase, reverse_string, count_characters), JoinNode(name="join_results"), aggregate)],
)

if __name__ == "__main__":
    run(agent, "hello world")
