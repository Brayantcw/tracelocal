import asyncio
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import tempfile
import time
import unittest
from urllib.parse import quote

import grpc
from cli_samples import analytics_samples, samples
from langchain_core.runnables import RunnableLambda
from langchain_core.messages import HumanMessage, AIMessage, SystemMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, LLMResult
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2_grpc import TraceServiceStub
from tracelocal import Client
from tracelocal.langchain import TraceLocalCallback
from tracelocal.langgraph import astream, stream
from langgraph.graph import StateGraph, START, END
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import interrupt, Command
from langsmith import tracing_context
from typing import TypedDict

MARKER = "must-never-be-saved-19873"


class Integration(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.key = secrets.token_hex(24)
        self.read_key = secrets.token_hex(24)
        self.admin = secrets.token_hex(24)
        self.capture_key = secrets.token_hex(24)
        with socket.socket() as a, socket.socket() as b:
            a.bind(("127.0.0.1", 0))
            b.bind(("127.0.0.1", 0))
            self.http = a.getsockname()[1]
            self.grpc = b.getsockname()[1]
        os.environ["TRACELOCAL_KEY"] = self.key
        os.environ["TRACELOCAL_CAPTURE_KEY"] = self.capture_key
        options = [] if self._testMethodName in ("test_locked_server", "test_messages_switch") else ["--allow-redacted"]
        if self._testMethodName in ("test_observed_names", "test_error_type_only"):
            options.append("--observe-names")
        server = subprocess.Popen([
            "target/debug/tracelocal", "--db", str(self.directory / "db"),
            "--http-port", str(self.http), "--grpc-port", str(self.grpc),
            "--allow-names", "agent,lookup", "--allow-fields", "pending,reply", "--allow-models", "demo-model",
            *options,
        ], stdout=subprocess.DEVNULL, env={**os.environ, "TRACELOCAL_READ_KEY":self.read_key,
                                          "TRACELOCAL_ADMIN_KEY":self.admin})
        self.server = server
        self.addCleanup(server.wait, 5)
        self.addCleanup(server.terminate)
        for _ in range(100):
            try:
                if self.request("/")[0] == 200:
                    return
            except ConnectionError:
                time.sleep(.03)
        self.fail("server did not start")

    def request(self, path, body=None, key=None, capture="metadata", method=None):
        if key is None:
            key = (self.capture_key if capture == "redacted" else self.key) if path == "/v1/traces" else self.read_key
        conn = http.client.HTTPConnection("127.0.0.1", self.http, timeout=3)
        try:
            conn.request(method or ("GET" if body is None else "POST"), path, body,
                         {"x-tracelocal-key": key,
                          "x-tracelocal-capture": capture})
            r = conn.getresponse()
            return r.status, r.read()
        finally:
            conn.close()

    def read(self, suffix=""):
        status, data = self.request("/api/v1/traces" + suffix)
        self.assertEqual(status, 200)
        self.assertNotIn(MARKER.encode(), data)
        return json.loads(data)

    def test_locked_server(self):
        self.assertFalse(json.loads(self.request("/api/v1/access")[1])["capture"])
        self.assertEqual(self.request("/v1/traces", b"", capture="redacted")[0], 401)
        with grpc.insecure_channel(f"127.0.0.1:{self.grpc}") as channel:
            with self.assertRaises(grpc.RpcError) as error:
                TraceServiceStub(channel).Export(ExportTraceServiceRequest(),
                    metadata=(("x-tracelocal-key",self.capture_key),("x-tracelocal-capture","redacted")),timeout=3)
            self.assertEqual(error.exception.code(), grpc.StatusCode.UNAUTHENTICATED)
        token = self.request("/api/v1/login", b"", self.admin)[1].decode()
        self.assertEqual(self.request("/api/v1/access/capture",b"",token)[0],403)
        self.assertEqual(self.request("/api/v1/demo",b"",token)[0],200)
        for trace in self.read():
            self.assertTrue(all("content" not in s for s in self.read("/"+trace["trace_id"])))

    def test_messages_switch(self):
        token = self.request("/api/v1/login", b"", self.admin)[1].decode()

        def switch(on):
            conn = http.client.HTTPConnection("127.0.0.1", self.http, timeout=3)
            conn.request("POST", "/api/v1/messages", json.dumps({"enabled": on}),
                         {"x-tracelocal-key": token, "content-type": "application/json"})
            self.assertEqual(conn.getresponse().status, 204)
            conn.close()
            self.assertEqual(json.loads(self.request("/api/v1/access")[1])["capture"], on)

        def ask(question):
            with Client(port=self.http, names=["agent"], capture="redacted") as client:
                with client.span("agent", "AGENT") as agent:
                    agent.update(user=question)
            self.assertFalse(client.dropped)
            return json.loads(self.request("/api/v1/runs")[1])[0]["question"]

        for key in (self.key, self.read_key):  # only a signed-in dashboard may change it
            self.assertEqual(self.request("/api/v1/messages", b"{}", key)[0], 401)
            self.assertEqual(self.request("/api/v1/messages", key=key, method="DELETE")[0], 401)
        switch(True)
        self.assertEqual(ask("first"), "first")
        switch(False)  # agents that still send messages keep working, but nothing is saved
        self.assertIsNone(ask("second"))
        db = sqlite3.connect(self.directory / "db")
        self.addCleanup(db.close)
        self.assertEqual(db.execute("SELECT count(*) FROM spans WHERE content IS NOT NULL").fetchone()[0], 1)
        self.assertEqual(db.execute("SELECT value FROM settings WHERE name='capture'").fetchone()[0], "off")
        self.assertEqual(self.request("/api/v1/messages", key=token, method="DELETE")[0], 204)
        self.assertEqual(db.execute("SELECT count(*) FROM spans WHERE content IS NOT NULL").fetchone()[0], 0)
        self.assertEqual(len(json.loads(self.request("/api/v1/runs")[1])), 2)

    def test_error_type_only(self):
        token = self.request("/api/v1/login", b"", self.admin)[1].decode()
        path = "/api/v1/error-type-only"
        self.assertEqual(self.request(path, b"{}", self.read_key)[0], 401)

        def switch(enabled):
            conn = http.client.HTTPConnection("127.0.0.1", self.http, timeout=3)
            conn.request("POST", path, json.dumps({"enabled": enabled}),
                         {"x-tracelocal-key": token, "content-type": "application/json"})
            self.assertEqual(conn.getresponse().status, 204)
            conn.close()
            self.assertEqual(json.loads(self.request("/api/v1/access")[1])["error_type_only"], enabled)

        switch(True)
        with Client(port=self.http, names=["agent"], capture="redacted") as client:
            with self.assertRaises(ValueError), client.span("agent", "AGENT"):
                raise ValueError(MARKER)
        run, = json.loads(self.request("/api/v1/runs")[1])
        self.assertEqual(run["error"], "ValueError")
        req = ExportTraceServiceRequest()
        spans = req.resource_spans.add().scope_spans.add().spans
        now = time.time_ns()
        for i in (1, 2):
            span = spans.add(name="agent", trace_id=b"x" * 16, span_id=bytes([i]) * 8,
                             start_time_unix_nano=now + i * 1000, end_time_unix_nano=now + 10000)
            span.status.code = 2
            span.status.message = MARKER
            event = span.events.add(name="exception")
            event.attributes.add(key="exception.message").value.string_value = MARKER
        event.attributes.add(key="exception.type").value.string_value = "demo.Timeout"
        self.assertEqual(self.request("/v1/traces", req.SerializeToString())[0], 200)
        switch(False)
        steps = self.read("/" + (b"x" * 16).hex())
        self.assertEqual([s.get("error") for s in steps], [None, "demo.Timeout"])
        self.assertTrue(all(s["failed"] for s in steps))
        with closing(sqlite3.connect(self.directory / "db")) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM spans WHERE error LIKE ?",
                                        ("%" + MARKER + "%",)).fetchone()[0], 0)

    def test_observed_names(self):
        """Names, models and failure reasons as Google ADK reports them, without approving each one."""
        req = ExportTraceServiceRequest()
        spans = req.resource_spans.add().scope_spans.add().spans
        sid, now = secrets.token_hex(16), time.time_ns()

        def add(number, parent, name, **attrs):
            span = spans.add(name=name, trace_id=b"t" * 16, span_id=bytes([number]) * 8,
                             parent_span_id=bytes([parent]) * 8 if parent else b"",
                             start_time_unix_nano=now + number * 1000, end_time_unix_nano=now + 10**6)
            for key, value in {"gen_ai.conversation.id": sid, **attrs}.items():
                field = "int_value" if isinstance(value, int) else "string_value"
                setattr(span.attributes.add(key=key.replace("__", ".")).value, field, value)
            return span

        add(1, 0, "invoke_workflow planner", gen_ai__operation__name="invoke_workflow")
        add(2, 1, "invoke_agent planner", gen_ai__operation__name="invoke_agent")
        question = json.dumps([{"role": "system", "parts": [{"type": "text", "content": "rules"}]},
                               {"role": "user", "parts": [{"type": "text", "content": "Mail bob@example.com"}]}])
        answer = json.dumps([{"role": "assistant", "parts": [{"type": "text", "content": "Done"}]}])
        add(3, 2, "generate_content my-model", **{
            "gen_ai.operation.name": "generate_content", "gen_ai.request.model": "my-model",
            "gen_ai.input.messages": question, "gen_ai.output.messages": answer,
            "gen_ai.usage.input_tokens": 7, "gen_ai.usage.output_tokens": 2})
        tool = add(4, 2, "execute_tool send_mail", gen_ai__operation__name="execute_tool")
        tool.status.code = 2
        tool.status.message = "SMTPError: password=" + MARKER
        add(5, 2, "execute_tool (merged)", gen_ai__operation__name="execute_tool")
        self.assertEqual(self.request("/v1/traces", req.SerializeToString(), capture="redacted")[0], 200)
        run, = json.loads(self.request("/api/v1/runs")[1])
        self.assertEqual((run["name"], run["question"]), ("planner", "Mail [redacted]"))
        self.assertEqual((run["models"], run["tools"], run["tokens"], run["failures"]), (1, 1, 9, 1))
        self.assertFalse(run["failed"])  # the agent carried on after the tool failed
        self.assertEqual(run["failed_step"], "send_mail")
        self.assertTrue(run["error"].startswith("SMTPError"))
        self.assertNotIn(MARKER, run["error"])
        steps = self.read("/" + run["trace_id"])
        self.assertEqual([s["name"] for s in steps[:4]], ["planner", "planner", "Model call", "send_mail"])
        self.assertEqual([m["body"] for m in json.loads(steps[2]["content"])], ["Mail [redacted]", "Done"])
        report = json.loads(self.request("/api/v1/analytics")[1])
        self.assertEqual((report["summary"]["failures"], report["summary"]["stopped"]), (1, 0))
        self.assertIsNone(report["previous"])
        cause, = report["causes"]
        self.assertEqual((cause["step"], cause["runs"], cause["stopped"]), ("send_mail", 1, 0))
        agent, = report["agents"]
        self.assertEqual((agent["key"], agent["models"], agent["tools"]), ("planner", 1, 1))
        self.assertEqual([o["label"] for o in report["operations"] if o["kind"] == "agent"], ["planner"])
        self.assertEqual(report["outliers"]["tokens"][0]["tokens"], 9)
        window = f"/api/v1/analytics/traces?start={report['start']}&end={report['end']}"
        for query, found in (("&step=send_mail&failed=true", 1), ("&step=my-model", 1), ("&step=my-model&failed=true", 0),
                             ("&step=send_mail&failed=true&reason=", 0), ("&step=send_mail&failed=true&reason=Other", 0),
                             ("&step=send_mail&failed=true&reason=" + quote(cause["error"]), 1),
                             ("&agent=planner", 1), ("&agent=other", 0)):
            self.assertEqual(len(json.loads(self.request(window + query)[1])["traces"]), found, query)
        self.assertIsNone(json.loads(self.request("/api/v1/analytics?agent=other")[1])["summary"])
        for query, found in (("send_mail", 1), ("my-model", 1), ("SMTP", 1), ("100%25", 0)):
            self.assertEqual(len(json.loads(self.request("/api/v1/runs?q=" + query)[1])), found)

    def test_scopes_and_rotation(self):
        for key in (self.key,self.capture_key):
            self.assertEqual(self.request("/api/v1/traces",key=key)[0],401)
            self.assertEqual(self.request("/api/v1/login",b"",key)[0],401)
        self.assertEqual(self.request("/v1/traces",b"",self.read_key)[0],401)
        self.assertEqual(self.request("/v1/traces",b"",self.key,"redacted")[0],401)
        self.assertEqual(self.request("/api/v1/access/ingest",b"",self.read_key)[0],401)
        token = self.request("/api/v1/login", b"", self.admin)[1].decode()
        self.assertEqual(self.request("/api/v1/access/ingest",b"",token,method="DELETE")[0],204)
        self.assertEqual(self.request("/v1/traces",b"",self.key)[0],401)
        new = self.request("/api/v1/access/ingest",b"",token)[1].decode()
        self.assertEqual(self.request("/v1/traces",b"",new)[0],200)
        self.assertEqual(self.request("/v1/traces",b"",capture="redacted")[0],200)
        self.assertEqual(self.request("/api/v1/logout",b"",token)[0],204)
        self.assertEqual(self.request("/api/v1/traces",key=token)[0],401)

    def test_python_redacts_before_export(self):
        with Client(port=self.http, capture="redacted") as client:
            span = client._start("agent", "AGENT", None)
            client._content(span, "arguments", {"nested": [{"api_key": MARKER}], "email": "demo@example.com"})
            client._content(span, "result", "Authorization: Bearer " + MARKER)
            payload = span.SerializeToString()
            self.assertNotIn(MARKER.encode(), payload)
            self.assertNotIn(b"demo@example.com", payload)
            self.assertIn(b"[redacted]", payload)

    def test_release_registration_and_comparison(self):
        path = "/api/v1/projects"
        token = self.request("/api/v1/login", b"", self.admin)[1].decode()
        def create(project, key=token):
            conn = http.client.HTTPConnection("127.0.0.1", self.http, timeout=3)
            try:
                body = json.dumps(dict(project=project, environment="qa",version="1.0"))
                conn.request("POST", path, body, {"x-tracelocal-key":key,"content-type":"application/json"})
                return conn.getresponse().status
            finally:
                conn.close()
        self.assertEqual(create("sample",self.read_key),401)
        self.assertEqual(create("personal data"),400)
        self.assertEqual(create("sample"),201)
        self.assertEqual(create("sample"),409)
        for project in ("sample",MARKER):
            with Client(port=self.http,project=project,environment="qa",version="1.0") as client:
                with client.span("agent","AGENT") as agent:
                    agent.update(input_tokens=123)
                    with client.span("lookup","LLM") as model:
                        model.update(input_tokens=3,output_tokens=2)
        unassigned, tagged = self.read()
        self.assertIsNone(unassigned["project"])
        query = "?project=sample&environment=qa&version=1.0"
        self.assertEqual(self.read(query),[tagged])
        self.assertEqual(self.read("?project=sample&version=2"),[])
        api = "/api/v1/analytics"
        report = json.loads(self.request(api+query)[1])
        self.assertEqual(report["summary"]["traces"],1)
        self.assertIsNone(json.loads(self.request(api+"?environment=local")[1])["summary"])
        window = f"&start={report['start']}&end={report['end']}"
        self.assertEqual(json.loads(self.request(api+"/traces"+query+window)[1])["traces"],[tagged])
        compare = f"/api/v1/compare?baseline={tagged['trace_id']}&candidate="
        self.assertEqual(self.request(compare+tagged["trace_id"])[0],400)
        self.assertEqual(self.request(compare+"missing")[0],404)
        pair = json.loads(self.request(compare+unassigned["trace_id"])[1])
        self.assertEqual(pair[0]["trace"]["version"],"1.0")
        self.assertEqual(pair[0]["steps"][0]["input"],3)
        for file in self.directory.iterdir():
            self.assertNotIn(MARKER.encode(),file.read_bytes())

    def test_analytics(self):
        path = "/api/v1/analytics"
        self.assertEqual(self.request(path, key="")[0], 401)
        self.assertEqual(self.request(path + "?hours=0")[0], 400)
        self.assertEqual(self.request(path + "?source=unknown")[0], 400)
        self.assertIsNone(json.loads(self.request(path)[1])["summary"])
        body = analytics_samples()
        self.assertEqual(self.request("/v1/traces", body)[0], 200)
        report = json.loads(self.request(path + "?source=copilot")[1])
        total = report["summary"]
        # Retrying the same export must not discard the cached report and its time window.
        self.assertEqual(self.request("/v1/traces", body)[0], 200)
        self.assertEqual(json.loads(self.request(path + "?source=copilot")[1]), report)
        self.assertEqual([r["duration"] for r in report["outliers"]["duration"]],
                         [120000, 119000, 118000, 117000, 116000])
        self.assertEqual((total["traces"], total["failures"]), (120, 10))
        self.assertEqual((total["p50"], total["p95"], total["p99"]), (60, 114, 119))
        self.assertEqual((total["input"], total["output"]), (72600, 2400))
        self.assertEqual(sum(b["traces"] for b in report["series"]), 120)
        model, = report["operations"]
        self.assertEqual((model["label"], model["calls"]), ("demo-model", 120))
        self.assertEqual(model["complete"], 120)
        interval = f"{path}/traces?start={report['start']}&end={report['end']}&source=copilot"
        first = json.loads(self.request(interval)[1])
        second = json.loads(self.request(interval + "&page=1")[1])
        self.assertTrue(first["more"])
        self.assertFalse(second["more"])
        self.assertEqual(len({t["trace_id"] for t in first["traces"]+second["traces"]}),120)
        failed = json.loads(self.request(interval + "&failed=true")[1])["traces"]
        self.assertTrue(all(t["failed"] for t in failed))
        self.assertEqual(len(failed), json.loads(self.request(path+"?failed=true")[1])["summary"]["traces"])
        self.assertEqual(len(failed),10)
        self.assertEqual(self.request(interval,key="")[0],401)
        self.assertEqual(self.request(path+"/traces?start=5&end=5")[0],400)
        self.assertEqual(json.loads(self.request(path + "?hours=1")[1])["summary"]["traces"], 24)
        self.assertIsNone(json.loads(self.request(path + "?source=other")[1])["summary"])
        with Client(port=self.http, models=[MARKER]) as client:
            with client.span("unknown", "LLM") as usage:
                usage.update(model=MARKER, input_tokens=17)
        report = json.loads(self.request(path + "?source=other")[1])
        self.assertIsNone(report["operations"][0]["label"])
        self.assertNotIn(MARKER, str(report))
        self.assertEqual(json.loads(self.request(path)[1])["summary"]["traces"], 121)

    def test_claude_fallback_and_coverage(self):
        request = ExportTraceServiceRequest()
        spans = request.resource_spans.add().scope_spans.add().spans
        start = time.time_ns() // 1000 - 1000000
        generic = {"gen_ai.usage.input_tokens": 11, "gen_ai.usage.output_tokens": 7}
        for i, attrs in enumerate([
            generic, {**generic,"input_tokens":3,"cache_read_tokens":1,"output_tokens":0},
            {"input_tokens":0,"output_tokens":0}, {}, {"input_tokens":1},
            {**generic,"cache_read_tokens":5},
        ]):
            span = spans.add(trace_id=(i+1).to_bytes(16),span_id=b"s"*8,name="claude_code.llm_request",
                             start_time_unix_nano=(start+i)*1000,end_time_unix_nano=(start+i+100)*1000)
            for field, value in attrs.items():
                span.attributes.add(key=field).value.int_value = value
        self.assertEqual(self.request("/v1/traces",request.SerializeToString())[0],200)
        report = json.loads(self.request("/api/v1/analytics?source=claude")[1])
        model, = report["operations"]
        self.assertEqual((model["input"],model["output"]), (27,14))
        self.assertEqual((model["calls"],model["complete"],model["unknown"]),(6,4,0))
        path = f"/api/v1/analytics/traces?source=claude&start={start+1}&end={start+3}"
        rows = json.loads(self.request(path)[1])["traces"]
        self.assertEqual([t["start"] for t in rows],[start+2,start+1])

    def test_sigterm_waits_for_active_export(self):
        body = analytics_samples()
        conn = http.client.HTTPConnection("127.0.0.1", self.http, timeout=4)
        self.addCleanup(conn.close)
        conn.putrequest("POST", "/v1/traces")
        conn.putheader("x-tracelocal-key", self.key)
        conn.putheader("Content-Length", str(len(body)))
        conn.putheader("Expect", "100-continue")
        conn.endheaders()
        # Wait for HTTP to accept the request before initiating shutdown.
        self.assertIn(b"100 Continue", conn.sock.recv(1024))
        self.server.terminate()
        time.sleep(.08)
        conn.send(body)
        with conn.getresponse() as response:
            self.assertEqual(response.status, 200)
            response.read()
        conn.close()
        self.assertEqual(self.server.wait(timeout=5), 0)
        db = sqlite3.connect(self.directory / "db")
        self.assertEqual(db.execute("SELECT count(*) FROM spans").fetchone()[0], 240)
        db.close()

    def test_grpc_bind_failure_prevents_readiness(self):
        run = subprocess.run(["target/debug/tracelocal", "--db", str(self.directory / "unused"),
                              "--http-port", "0", "--grpc-port", str(self.grpc)],
                             capture_output=True, timeout=4)
        self.assertNotEqual(run.returncode, 0)
        self.assertNotIn(b"TraceLocal http", run.stdout)

    def test_graph_metadata_and_interrupt(self):
        class State(TypedDict, total=False):
            pending: dict | None
            reply: str
            unapproved: str

        def wait(_):
            interrupt(MARKER)
            return {"pending": None}

        child = (StateGraph(State).add_node("lookup", lambda _: {"reply": MARKER})
                 .add_edge(START, "lookup").add_edge("lookup", END).compile())
        graph = (StateGraph(State).add_node("agent", child)
                 .add_node("wait", wait)
                 .add_edge(START, "agent").add_edge("agent", "wait")
                 .add_edge("wait", END).compile(checkpointer=InMemorySaver()))
        config = {"configurable": {"thread_id": "local-test"}}
        with tracing_context(enabled=False), Client(port=self.http, names=["agent", "lookup"], capture="redacted") as client:
            args = dict(config=config, client=client, fields=("pending", "unapproved"))
            list(stream(graph, {"pending": {"secret": MARKER}, "unapproved": MARKER}, **args))

            async def resume():
                async for _ in astream(graph, Command(resume="done"), **args):
                    pass
            asyncio.run(resume())
        self.assertEqual(client.dropped, 0)
        resumed, paused = self.read()
        self.assertFalse(paused["failed"])
        self.assertFalse(resumed["failed"])
        events = []
        for trace in (paused, resumed):
            spans = self.read("/" + trace["trace_id"])
            events.extend(s["graph"] for s in spans if "graph" in s)
        self.assertTrue({"interrupt", "resume", "checkpoint", "paused"} <= {e["event"] for e in events})
        self.assertTrue(any(e["depth"] == 1 for e in events))
        self.assertTrue(any(e["fields"] == {"pending": "object"} for e in events))
        self.assertTrue(all(set(e["fields"]) <= {"pending"} for e in events))
        for file in self.directory.iterdir():
            self.assertNotIn(MARKER.encode(), file.read_bytes())
            self.assertNotIn(b"unapproved", file.read_bytes())

    def test_graph_rejects_content_and_unknown_fields(self):
        req = ExportTraceServiceRequest()
        spans = req.resource_spans.add().scope_spans.add().spans
        for i, fields in enumerate([{"pending": MARKER}, {"pending": "object", MARKER: "string"}], 1):
            span = spans.add(trace_id=b"a"*16, span_id=i.to_bytes(8), parent_span_id=b"b"*8)
            span.attributes.add(key="tracelocal.graph").value.string_value = json.dumps({
                "fields": fields, "event": "update", "sequence": i, "depth": 0, "scope": 0})
            span.attributes.add(key="tracelocal.user").value.string_value = MARKER
        self.assertEqual(self.request("/v1/traces", req.SerializeToString(), capture="redacted")[0], 200)
        trace, = self.read()
        event, = self.read("/" + trace["trace_id"])
        self.assertEqual(event["graph"]["fields"], {"pending": "object"})
        self.assertNotIn("content", event)

    def test_cli_sources(self):
        path = "/api/v1/integrations"
        self.assertEqual(self.request(path, key="")[0], 401)
        for _ in range(2):
            self.assertEqual(self.request("/v1/traces", samples(MARKER))[0], 200)
        stats = json.loads(self.request(path)[1])
        self.assertEqual({r["source"]: r["count"] for r in stats}, {"claude": 1, "copilot": 1})
        self.assertTrue(all(abs(time.time() - r["received"]) < 10 for r in stats))
        runs = self.read()
        self.assertEqual({r["source"]: r["tokens"] for r in runs}, {"claude": 18, "copilot": 20})
        for run in runs:
            root, model = self.read("/" + run["trace_id"])
            self.assertEqual((root["kind"], model["kind"]), ("agent", "llm"))
            self.assertEqual(model["name"], "Model request")
        for file in self.directory.iterdir():
            self.assertNotIn(MARKER.encode(), file.read_bytes())

    def test_session_release_filter(self):
        sid = secrets.token_hex(16)
        for version, tokens in [("v1", 10), ("v1", 20), ("v2", 40)]:
            with Client(port=self.http, session_id=sid, capture="redacted",
                        project="booking", environment="local", version=version) as client:
                with client.span("agent", "AGENT") as turn:
                    turn["user"] = f"Turn {tokens}"
                    with client.span("lookup", "LLM") as model:
                        model["input_tokens"] = tokens

        def rows(path):
            status, data = self.request("/api/v1/" + path)
            self.assertEqual(status, 200)
            return json.loads(data)

        query = "?project=booking&environment=local&version=v1"
        session = "sessions/other-" + sid
        run, = rows("runs" + query)
        self.assertEqual((run["version"], run["traces"], run["tokens"]), ("v1", 2, 30))
        turns = rows(session + query)
        self.assertEqual([t["tokens"] for t in turns], [20, 10])
        self.assertEqual(run["trace_id"], turns[0]["trace_id"])
        steps = rows(session + "/steps" + query)
        self.assertEqual({s["trace_id"] for s in steps}, {t["trace_id"] for t in turns})
        history = rows(session + "/history" + query)
        self.assertEqual([json.loads(s["content"])[0]["body"] for s in history], ["Turn 20", "Turn 10"])
        self.assertEqual(rows("runs" + query + "&q=Turn%2040"), [])
        self.assertEqual(rows(session + "?environment=qa"), [])
        self.assertEqual(rows("runs")[0]["tokens"], 70)

    def test_sessions(self):
        sid = secrets.token_hex(16)
        path = "/api/v1/sessions"
        self.assertEqual(self.request("/api/v1/runs", key="")[0], 401)
        with Client(port=self.http, session_id=sid, capture="redacted") as client:
            for n in range(2):
                with client.span("agent", "AGENT") as turn:
                    turn["user"] = f"Turn {n}"
                    with client.span("lookup", "LLM") as llm:
                        llm["input_tokens"] = 10
        req = ExportTraceServiceRequest.FromString(samples("private"))
        for resource in req.resource_spans:
            resource.resource.attributes.add(key="session.id").value.string_value = sid
        for _ in range(2):
            self.assertEqual(self.request("/v1/traces", req.SerializeToString())[0], 200)
        groups = json.loads(self.request("/api/v1/runs")[1])
        self.assertEqual({g["source"]: g["traces"] for g in groups}, {"other": 2, "claude": 1, "copilot": 1})
        session = path + "/other-" + sid
        turns = json.loads(self.request(session)[1])
        self.assertEqual(len(turns), 2)
        self.assertEqual(sum(t["tokens"] for t in turns), 20)
        self.assertGreater(turns[0]["start"], turns[1]["start"])
        group, = [g for g in groups if g["source"] == "other"]
        self.assertEqual(group["name"], turns[-1]["name"])
        history = json.loads(self.request(session + "/history")[1])
        self.assertEqual([json.loads(s["content"])[0]["body"] for s in history], ["Turn 1", "Turn 0"])
        self.assertEqual(self.request(session + "/steps", key="")[0], 401)
        steps = json.loads(self.request(session + "/steps")[1])
        self.assertEqual({s["trace_id"] for s in steps}, {t["trace_id"] for t in turns})
        self.assertEqual(sorted(s["kind"] for s in steps), ["agent", "agent", "llm", "llm"])
        self.assertFalse(any("content" in s for s in steps))
        self.assertEqual(sum(bool(s["expires"]) for s in steps), 2)
        db = sqlite3.connect(self.directory / "db")
        with db:
            db.execute("UPDATE spans SET expires=0 WHERE expires IS NOT NULL")
        db.close()
        self.assertEqual(json.loads(self.request(session + "/history")[1]), [])
        expired = json.loads(self.request(session + "/steps")[1])
        self.assertEqual(sum(s["expires"] == 0 for s in expired), 2)
        self.assertEqual(sum(s["expires"] is None for s in expired), 2)
        self.assertEqual(len(json.loads(self.request(session)[1])), 2)

    def test_redacted_cli(self):
        req = ExportTraceServiceRequest.FromString(samples("private"))
        copilot, claude = [r.scope_spans[0].spans for r in req.resource_spans]
        copilot[1].attributes.add(key="gen_ai.input.messages").value.string_value = json.dumps([
            {"role": "system", "parts": [{"type": "text", "text": MARKER}]},
            {"role": "user", "parts": [{"type": "text", "content": "Ask test@example.org"}]},
        ])
        copilot[1].attributes.add(key="gen_ai.output.messages").value.string_value = json.dumps([
            {"role": "assistant", "parts": [{"type": "reasoning", "text": MARKER},
                                           {"type": "text", "text": "Done"}]}])
        claude[0].attributes.add(key="user_prompt").value.string_value = "Test me"
        claude[1].attributes.add(key="response.model_output").value.string_value = "Bearer " + MARKER
        self.assertEqual(self.request("/v1/traces", req.SerializeToString(), capture="redacted")[0], 200)
        for trace in self.read():
            root, model = self.read("/" + trace["trace_id"])
            messages = json.loads(model["content"])
            if trace["source"] == "copilot":
                self.assertEqual([m["body"] for m in messages], ["Ask [redacted]", "Done"])
            else:
                self.assertEqual(json.loads(root["content"])[0]["body"], "Test me")
                self.assertEqual(messages[0]["body"], "[redacted]")

    def test_callback_capture_and_expiry(self):
        for mode in ("metadata", "redacted"):
            with Client(port=self.http, capture=mode) as client:
                cb = TraceLocalCallback(client)
                cb.on_chain_start({}, {}, run_id=1)
                cb.on_chat_model_start({}, [[SystemMessage(MARKER), HumanMessage("hello")]],
                                       run_id=2, parent_run_id=1)
                cb.on_llm_end(LLMResult(generations=[[ChatGeneration(message=AIMessage("hi"))]]), run_id=2)
                cb.on_tool_start({}, "ignored", inputs={"password": MARKER, "n": 42}, run_id=3, parent_run_id=1)
                cb.on_tool_end(ToolMessage("answer " + self.key, tool_call_id="t"), run_id=3)
                cb.on_chain_end({}, run_id=1)
            self.assertEqual(client.dropped, 0)
            path = "/" + self.read()[0]["trace_id"]
            root, model, tool = self.read(path)
            if mode == "metadata":
                self.assertNotIn("content", model)
                self.assertNotIn("content", tool)
        self.assertEqual([m["body"] for m in json.loads(model["content"])], ["hello", "hi"])
        args, result = json.loads(tool["content"])
        self.assertEqual(args["body"], {"password": "[redacted]", "n": 42})
        self.assertEqual(result["body"], "answer [redacted]")
        self.assertAlmostEqual(model["expires"] - time.time(), 86400, delta=5)
        for file in self.directory.iterdir():
            self.assertNotIn(MARKER.encode(), file.read_bytes())
            self.assertNotIn(self.key.encode(), file.read_bytes())
        with sqlite3.connect(self.directory / "db") as db:
            db.execute("UPDATE spans SET expires=unixepoch()-1 WHERE content IS NOT NULL")
        db.close()
        self.assertTrue(all("content" not in s for s in self.read(path)))

    def test_transports_privacy_and_retry(self):
        self.assertEqual(self.request("/api/v1/traces", key="")[0], 401)
        self.assertEqual(self.request("/v1/traces", b"bad")[0], 400)
        req = ExportTraceServiceRequest()
        scope = req.resource_spans.add().scope_spans.add()
        child = scope.spans.add(trace_id=b"a"*16, span_id=b"b"*8, parent_span_id=b"c"*8,
                                name=MARKER, start_time_unix_nano=2000, end_time_unix_nano=3000)
        child.status.message = MARKER
        child.status.code = 2
        child.events.add(name=MARKER)
        child.attributes.add(key="gen_ai.prompt").value.string_value = MARKER
        child.attributes.add(key="gen_ai.usage.input_tokens").value.int_value = 42
        with grpc.insecure_channel(f"127.0.0.1:{self.grpc}") as channel:
            stub = TraceServiceStub(channel)
            with self.assertRaises(grpc.RpcError) as err:
                stub.Export(req, timeout=3)
            self.assertEqual(err.exception.code(), grpc.StatusCode.UNAUTHENTICATED)
            stub.Export(req, metadata=(("x-tracelocal-key", self.key),), timeout=3)
        self.assertEqual(self.read()[0]["count"], 1)
        scope.spans.add(trace_id=b"a"*16, span_id=b"c"*8, name="agent",
                        start_time_unix_nano=1000, end_time_unix_nano=4000)
        self.assertEqual(self.request("/v1/traces", req.SerializeToString())[0], 200)
        trace, = self.read()
        self.assertEqual((trace["name"], trace["failed"], trace["tokens"], trace["count"]),
                         ("agent", True, 42, 2))
        self.assertEqual(self.read("/" + trace["trace_id"])[1]["name"], "operation")
        for file in self.directory.iterdir():
            self.assertNotIn(MARKER.encode(), file.read_bytes())

    def test_python_nested_and_langchain(self):
        with Client(names=["agent", "lookup"], port=self.http) as client:
            @client.trace("agent", "AGENT")
            async def run():
                with client.span("lookup", "TOOL"):
                    raise ValueError(MARKER)

            with self.assertRaises(ValueError):
                asyncio.run(run())
            chain = RunnableLambda(str.upper) | RunnableLambda(str.lower)
            chain.invoke(MARKER, config={"callbacks": [TraceLocalCallback(client)]})
        self.assertEqual(client.dropped, 0)
        runs = self.read()
        self.assertEqual(sorted(t["count"] for t in runs), [2, 3])
        for t in runs:
            spans = self.read("/" + t["trace_id"])
            root, = [s for s in spans if not s["parent"]]
            self.assertTrue(all(s["parent"] == root["id"] for s in spans if s["parent"]))
            self.assertEqual(t["failed"], t["name"] == "agent")


if __name__ == "__main__":
    unittest.main()
