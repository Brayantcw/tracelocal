"""Google ADK agent that answers with tools, using a local Qwen model.

Adapted from google/adk-python (Apache-2.0):
contributing/samples/core/quickstart and contributing/samples/tools/parallel_functions
"""
import asyncio

from google.adk.agents.llm_agent import Agent
from google.adk.models.lite_llm import LiteLlm

from adk_tracing import run

WEATHER = {"Paris": "overcast, 14 C", "Tokyo": "rain, 20 C"}


async def get_weather(city: str) -> dict:
    """Get the current weather for a city.

    Args:
        city: The name of the city.
    """
    await asyncio.sleep(0.5)  # Stands in for a slow API, so overlap is easy to see.
    # Small models sometimes send an object instead of a plain city name.
    city = next((name for name in WEATHER if name in str(city)), str(city))
    return {"city": city, "weather": WEATHER.get(city, "sunny, 25 C")}


agent = Agent(
    name="weather_agent",
    model=LiteLlm(model="ollama_chat/qwen2.5:0.5b", api_base="http://127.0.0.1:11434",
                  temperature=0, seed=1),
    instruction="Answer questions about the weather. Call get_weather once for each city.",
    tools=[get_weather],
)

if __name__ == "__main__":
    run(agent, "Get the weather in Paris and also in Tokyo, using one get_weather call for each city.",
        "What is the weather in New York?")
