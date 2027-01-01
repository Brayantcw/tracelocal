import threading

from langchain_core.callbacks import BaseCallbackHandler


def _text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            part if isinstance(part, str) else part["text"]
            for part in content if isinstance(part, str) or
            (isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str))
        )


class TraceLocalCallback(BaseCallbackHandler):
    def __init__(self, client, *, agent_input=None):
        self.client = client
        self.agent_input = agent_input
        self._active = {}
        self._lock = threading.Lock()

    def _start(self, kind, run_id, parent_run_id=None, name=None, **_):
        with self._lock:
            parent = self._active.get(parent_run_id)
            self._active[run_id] = self.client._start(name, kind, parent)
            return self._active[run_id]

    @staticmethod
    def _named(serialized, kwargs):
        if not kwargs.get("name") and isinstance(serialized, dict):
            kwargs["name"] = serialized.get("name")

    def on_chain_start(self, serialized, inputs, **kwargs):
        root = self.agent_input is not None and kwargs.get("parent_run_id") is None
        span = self._start("AGENT" if root else "CHAIN", **kwargs)
        if root and self.client.capture == "redacted" and isinstance(inputs, dict):
            value = inputs.get(self.agent_input)
            if isinstance(value, str):
                self.client._content(span, "user", value)

    def on_tool_start(self, serialized, input_str, **kwargs):
        self._named(serialized, kwargs)
        span = self._start("TOOL", **kwargs)
        self.client._content(span, "arguments", kwargs.get("inputs") or input_str)

    def on_llm_start(self, serialized, prompts, **kwargs):
        self._named(serialized, kwargs)
        self._start("LLM", **kwargs)

    def on_chat_model_start(self, serialized, messages, **kwargs):
        self._named(serialized, kwargs)
        span = self._start("LLM", **kwargs)
        if self.client.capture == "redacted" and self.agent_input is None:
            for group in messages:
                if group and group[-1].type == "human":
                    self.client._content(span, "user", _text(group[-1].content))

    def on_retriever_start(self, serialized, query, **kwargs):
        self._start("RETRIEVER", **kwargs)

    def _end(self, *, run_id, failed=False, usage=None, error=None, **_):
        with self._lock:
            span = self._active.pop(run_id, None)
        if span is not None:
            self.client._finish(span, failed, usage, error)

    def on_llm_end(self, response, **kwargs):
        usage = {}
        for group in response.generations:
            for generation in group:
                message = getattr(generation, "message", None)
                metadata = getattr(message, "response_metadata", None) or {}
                usage["model"] = metadata.get("model_name") or metadata.get("model")
                if self.client.capture == "redacted" and getattr(message, "type", None) == "ai":
                    usage["assistant"] = _text(message.content)
                counts = getattr(message, "usage_metadata", None) or {}
                for key in ("input_tokens", "output_tokens"):
                    if type(counts.get(key)) is int:
                        usage[key] = usage.get(key, 0) + counts[key]
        self._end(usage=usage, **kwargs)

    def on_chain_end(self, outputs, **kwargs):
        self._end(**kwargs)

    def on_tool_end(self, output, **kwargs):
        usage = {}
        if self.client.capture == "redacted":
            usage["result"] = _text(output.content) if getattr(output, "type", None) == "tool" else output
        self._end(usage=usage, **kwargs)

    def on_retriever_end(self, documents, **kwargs):
        self._end(**kwargs)

    def on_chain_error(self, error, **kwargs):
        self._end(failed=True, error=error, **kwargs)

    on_llm_error = on_tool_error = on_retriever_error = on_chain_error
