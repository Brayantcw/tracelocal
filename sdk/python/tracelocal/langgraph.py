"""Metadata-only observation of LangGraph v2 streams."""
import json

from .langchain import TraceLocalCallback


MODES = ["values", "updates", "tasks", "checkpoints", "messages"]
TYPES = {str: "string", int: "integer", float: "number", bool: "boolean",
         dict: "object", list: "list", tuple: "list", type(None): "null"}


class _Observer(TraceLocalCallback):
    def __init__(self, client, fields, agent_input, resume):
        super().__init__(client, agent_input=agent_input)
        self.fields = frozenset(fields)
        self.root = None
        self.sequence = 0
        self.scopes = {}
        self.schemas = {}
        self.chunks = {}
        self.resume = resume

    def on_chain_error(self, error, **kwargs):
        from langgraph.errors import GraphInterrupt

        self._end(failed=not isinstance(error, GraphInterrupt), error=error, **kwargs)

    def on_chain_start(self, serialized, inputs, **kwargs):
        if kwargs.get("parent_run_id") is not None:
            return super().on_chain_start(serialized, inputs, **kwargs)
        self.root = self._start("AGENT", **kwargs)
        if self.agent_input and self.client.capture == "redacted":
            value = self.resume if self.resume is not None else (
                inputs.get(self.agent_input) if isinstance(inputs, dict) else None)
            if isinstance(value, str):
                self.client._content(self.root, "user", value)
        if self.resume is not None:
            self.emit((), "resume")

    def emit(self, ns, event, node=None, **metadata):
        if self.root is None:
            return
        self.sequence += 1
        span = self.client._start(node, None, self.root)
        payload = {"event": event, "sequence": self.sequence, "depth": len(ns),
                   "scope": self.scopes.setdefault(ns, len(self.scopes)), **metadata}
        span.attributes.add(key="tracelocal.graph").value.string_value = json.dumps(payload)
        self.client._finish(span, failed=event == "failed")

    def schema(self, state):
        if not isinstance(state, dict):
            return {}
        return {field: TYPES.get(type(state[field]), "other")
                for field in sorted(self.fields) if field in state}

    def flush(self, ns):
        for key in [k for k in self.chunks if k[0] == ns]:
            self.emit(ns, "messages", key[1], chunks=self.chunks.pop(key))

    def observe(self, part):
        ns, mode, data = tuple(part["ns"]), part["type"], part["data"]
        if mode == "messages":
            node = data[1].get("langgraph_node")
            key = (ns, node)
            self.chunks[key] = self.chunks.get(key, 0) + 1
            if self.chunks[key] == 1:
                self.emit(ns, "first_chunk", node)
            return
        self.flush(ns)
        if mode == "checkpoints":
            step = data.get("metadata", {}).get("step")
            self.emit(ns, "checkpoint", step=step, fields=self.schema(data.get("values")))
        elif mode == "values":
            current = self.schema(data)
            if current != self.schemas.get(ns):
                self.emit(ns, "state", fields=current)
                self.schemas[ns] = current
        elif mode == "tasks":
            if "input" in data:
                event = "started"
            elif data.get("interrupts"):
                event = "paused"
            else:
                event = "failed" if data.get("error") else "finished"
            self.emit(ns, event, data.get("name"))
        elif mode == "updates" and isinstance(data, dict):
            for node, update in data.items():
                if node == "__interrupt__":
                    self.emit(ns, "interrupt")
                elif not node.startswith("__"):
                    self.emit(ns, "update", node, fields=self.schema(update))


def _prepare(client, inputs, config, fields, agent_input):
    from langgraph.types import Command

    observer = _Observer(client, fields, agent_input, inputs.resume if isinstance(inputs, Command) else None)
    config = dict(config or {})
    config["callbacks"] = [*(config.get("callbacks") or []), observer]
    return observer, config


def stream(graph, inputs, *, client, config=None, fields=(), agent_input=None):
    """Yield original v2 events to the application; export only approved metadata."""
    observer, config = _prepare(client, inputs, config, fields, agent_input)
    try:
        for part in graph.stream(inputs, config=config, version="v2", stream_mode=MODES, subgraphs=True):
            observer.observe(part)
            yield part
    finally:
        for ns, _ in list(observer.chunks):
            observer.flush(ns)


async def astream(graph, inputs, *, client, config=None, fields=(), agent_input=None):
    """Async equivalent of stream."""
    observer, config = _prepare(client, inputs, config, fields, agent_input)
    try:
        async for part in graph.astream(inputs, config=config, version="v2", stream_mode=MODES, subgraphs=True):
            observer.observe(part)
            yield part
    finally:
        for ns, _ in list(observer.chunks):
            observer.flush(ns)
