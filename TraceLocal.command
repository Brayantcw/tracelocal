#!/bin/bash
# Start the collector and open its dashboard. Options go to the collector, such as --gateway-port 4320 or --keychain.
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
export TRACELOCAL_LAUNCH_CODE="$(openssl rand -hex 32)"
"$binary" --observe-names "$@" &
server=$!
launch_code=$TRACELOCAL_LAUNCH_CODE
unset TRACELOCAL_LAUNCH_CODE TRACELOCAL_KEY TRACELOCAL_CAPTURE_KEY TRACELOCAL_GATEWAY_KEY TRACELOCAL_ADMIN_KEY TRACELOCAL_READ_KEY
stop_server() {
    kill -TERM "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
}
trap stop_server EXIT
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
        wait "$server"
        trap - EXIT
        exit 0
    fi
    sleep 0.1
done
echo "TraceLocal did not start on port 4318." >&2
exit 1
