#!/bin/bash
set -eu
cd "$(dirname "$0")"
binary=./target/release/tracelocal
if [[ ! -x "$binary" ]]; then
    echo "Build the release executable first (see README.md)." >&2
    exit 1
fi

url=http://127.0.0.1:4318
socket="$HOME/Library/Application Support/tracelocal/open.sock"
if [[ -S "$socket" ]] && code=$(curl --noproxy '*' --unix-socket "$socket" --max-time 2 -fs -X POST http://localhost/open); then
    [[ "$code" =~ ^[0-9a-f]{64}$ ]] || exit 1
    open "$url/#launch=$code"
    exit 0
fi
export TRACELOCAL_KEY="${TRACELOCAL_KEY:-$(openssl rand -hex 24)}"
export TRACELOCAL_LAUNCH_CODE="$(openssl rand -hex 32)"
options=(--allow-names "research,lookup,summarize,Booking agent,Find table,Confirm table,Read request,Check availability,Reserve table,Write reply,Local Qwen,Await confirmation"
         --allow-fields "message,pending,result,reply"
         --allow-models "qwen2.5:0.5b,text-embedding-nomic-embed-text-v1.5")
if [[ "${1:-}" == "--gateway" || "${1:-}" == "--gateway-demo" ]]; then
    options+=(--gateway-port 4320)
fi
"$binary" "${options[@]}" &
server=$!
launch_code=$TRACELOCAL_LAUNCH_CODE
demo_key=$TRACELOCAL_KEY
unset TRACELOCAL_LAUNCH_CODE TRACELOCAL_KEY
trap 'kill "$server" 2>/dev/null || true' EXIT
trap 'exit 0' INT TERM HUP
for attempt in {1..100}; do
    if ! kill -0 "$server" 2>/dev/null; then
        wait "$server"
        exit 1
    fi
    if curl --noproxy '*' -fs --max-time 1 "$url/" >/dev/null &&
        lsof -nP -a -p "$server" -iTCP:4318 -sTCP:LISTEN >/dev/null; then
        echo "Opening TraceLocal. Press Ctrl+C here to stop."
        open "$url/#launch=$launch_code"
        unset launch_code
        if [[ "${1:-}" == "--booking-demo" ]]; then
            TRACELOCAL_KEY="$demo_key" .venv/bin/python examples/booking.py --redacted || echo "Demo failed; check the booking prerequisites in README.md." >&2
        elif [[ "${1:-}" == "--gateway-demo" ]]; then
            TRACELOCAL_KEY="$demo_key" python3 examples/gateway.py --provider both || echo "Check your local provider servers and models." >&2
        fi
        unset demo_key
        wait "$server"
        exit 0
    fi
    sleep 0.1
done
echo "TraceLocal did not start on port 4318." >&2
exit 1
