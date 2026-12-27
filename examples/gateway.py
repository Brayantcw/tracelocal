"""Send synthetic requests through TraceLocal without any SDK."""
import argparse
import getpass
import http.client
import json
import os


def run(port, key, provider):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=180)
    if provider == "ollama":
        path = "chat/completions"
        request = {
            "model": "qwen2.5:0.5b", "stream": True, "stream_options": {"include_usage": True},
            "messages": [{"role": "user", "content": "Write a one-sentence welcome for a restaurant guest."}],
            "temperature": 0, "max_tokens": 32,
        }
    else:
        path = "embeddings"
        request = {"model": "text-embedding-nomic-embed-text-v1.5", "input": "Synthetic table booking"}
    try:
        conn.request("POST", f"/{provider}/v1/{path}", json.dumps(request),
                     {"Content-Type": "application/json", "Authorization": f"Bearer {key}"})
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f"{provider}: HTTP {response.status}; check the local key, server and model.")
        if provider == "lmstudio":
            result = json.load(response)
            print("LM Studio embedding dimensions:", len(result["data"][0]["embedding"]))
            return
        print("Ollama: ", end="")
        for line in response:
            if not line.startswith(b"data:"):
                continue
            data = line[5:].strip()
            if data == b"[DONE]":
                print()
                return
            for choice in json.loads(data)["choices"]:
                print(choice["delta"].get("content") or "", end="", flush=True)
        raise RuntimeError("Ollama stream ended before [DONE]")
    finally:
        conn.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=4320)
    parser.add_argument("--provider", choices=["ollama", "lmstudio", "both"], default="ollama")
    args = parser.parse_args()
    key = os.environ.get("TRACELOCAL_GATEWAY_KEY") or getpass.getpass("TraceLocal gateway key: ")
    for provider in ("ollama", "lmstudio") if args.provider == "both" else (args.provider,):
        run(args.port, key, provider)
