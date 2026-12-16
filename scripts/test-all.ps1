# Every test that does not need a running server, on Windows.
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')

Write-Host '--- syntax ---'
node scripts/check-syntax.mjs

Write-Host '--- rust ---'
cargo test --workspace

Write-Host '--- sync maths and room state (node) ---'
node --test 'sync-server/src/static/*.test.mjs'

Write-Host ''
Write-Host 'These two need a running server:'
Write-Host '    cargo run -p sync-server --release'
Write-Host '    node scripts/smoke-test.mjs  http://127.0.0.1:<port>   # browser path'
Write-Host '    node scripts/conformance.mjs http://127.0.0.1:<port>   # port vs Rust'
Write-Host '    node scripts/browser-test.mjs http://127.0.0.1:<port>   # real Chrome'
Write-Host ''
Write-Host 'And the relay, against a relay of its own:'
Write-Host '    cargo run -p relay --release'
Write-Host '    node scripts/relay-test.mjs http://127.0.0.1:9000'
Write-Host ''
Write-Host 'And two real browsers meeting through the real relay:'
Write-Host '    node scripts/two-browser-test.mjs'
