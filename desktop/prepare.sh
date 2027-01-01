#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm --prefix frontend run build
cargo build --release --locked
host=$(rustc -vV | awk '/^host:/ {print $2}')
mkdir -p desktop/src-tauri/binaries
cp "${CARGO_TARGET_DIR:-target}/release/tracelocal" "desktop/src-tauri/binaries/tracelocal-$host"
