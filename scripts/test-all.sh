#!/usr/bin/env bash
# Every test that does not need a running server.
# Works on Linux; on Windows use test-all.ps1.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "--- syntax ---"
node scripts/check-syntax.mjs

echo "--- rust ---"
cargo test --workspace

echo "--- sync maths and room state (node) ---"
node --test "sync-server/src/static/*.test.mjs"

echo
echo "These two need a running server:"
echo "    cargo run -p sync-server --release"
echo "    node scripts/smoke-test.mjs  http://127.0.0.1:<port>   # browser path"
echo "    node scripts/conformance.mjs http://127.0.0.1:<port>   # port vs Rust"
echo "    node scripts/browser-test.mjs http://127.0.0.1:<port>   # real Chrome"
echo ""
echo "And the relay, against a relay of its own:"
echo "    cargo run -p relay --release"
echo "    node scripts/relay-test.mjs http://127.0.0.1:9000"
echo ""
echo "And two real browsers meeting through the real relay:"
echo "    node scripts/two-browser-test.mjs"
