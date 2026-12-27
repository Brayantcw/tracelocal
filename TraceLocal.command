#!/bin/bash
set -eu
cd "$(dirname "$0")"
binary=./target/release/tracelocal
if [[ ! -x "$binary" ]]; then
    echo "Build the release executable first (see README.md)." >&2
    exit 1
fi

url=http://127.0.0.1:4318
export TRACELOCAL_KEY="${TRACELOCAL_KEY:-$(openssl rand -hex 24)}"
export TRACELOCAL_LAUNCH_CODE="$(openssl rand -hex 32)"
"$binary" --allow-names "research,lookup,summarize,Booking agent,Find table,Confirm table,Read request,Check availability,Reserve table,Write reply,Local Qwen,Await confirmation" --allow-fields "message,pending,result,reply" &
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
        fi
        unset demo_key
        wait "$server"
        exit 0
    fi
    sleep 0.1
done
echo "TraceLocal did not start on port 4318." >&2
exit 1
