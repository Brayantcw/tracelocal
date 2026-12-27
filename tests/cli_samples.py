import time

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest


def analytics_samples():
    request = ExportTraceServiceRequest()
    resource = request.resource_spans.add()
    resource.resource.attributes.add(key="service.name").value.string_value = "github-copilot"
    spans = resource.scope_spans.add().spans
    now = time.time_ns()
    for i in range(1, 121):
        hour = i % 24 if i <= 100 else 0
        start = now - (hour * 3600 + 120 + i) * 10**9
        fields = dict(trace_id=(i + 1000).to_bytes(16), start_time_unix_nano=start,
                      end_time_unix_nano=start + i * 10**6)
        root = spans.add(name="invoke_agent", span_id=b"r"*8, **fields)
        model = spans.add(name="chat", span_id=b"m"*8, parent_span_id=root.span_id, **fields)
        for span in (root, model):
            span.attributes.add(key="gen_ai.usage.input_tokens").value.int_value = 10 * i
            span.attributes.add(key="gen_ai.usage.output_tokens").value.int_value = 20
        model.attributes.add(key="gen_ai.request.model").value.string_value = "demo-model"
        if i % 11 == 0:
            model.status.code = 2
    return request.SerializeToString()


def samples(marker):
    request = ExportTraceServiceRequest()
    for i, (service, root, child, usage) in enumerate([
        ("github-copilot", "invoke_agent", "chat " + marker,
         {"gen_ai.usage.input_tokens": 15, "gen_ai.usage.output_tokens": 5}),
        ("claude-code", "claude_code.interaction", "claude_code.llm_request",
         {"input_tokens": 7, "cache_read_tokens": 3, "cache_creation_tokens": 2,
          "output_tokens": 6}),
    ], start=1):
        resource = request.resource_spans.add()
        resource.resource.attributes.add(key="service.name").value.string_value = service
        scope = resource.scope_spans.add()
        start = time.time_ns() - 40 * 86400 * 10**9 + i * 10**9
        parent = scope.spans.add(name=root, trace_id=i.to_bytes(16), span_id=b"a"*8,
                                 start_time_unix_nano=start, end_time_unix_nano=start+80000000)
        model = scope.spans.add(name=child, trace_id=parent.trace_id, span_id=b"b"*8,
                                parent_span_id=parent.span_id, start_time_unix_nano=start+10000000,
                                end_time_unix_nano=start+70000000)
        model.attributes.add(key="user_prompt").value.string_value = marker
        for key, n in usage.items():
            model.attributes.add(key=key).value.int_value = n
    return request.SerializeToString()
