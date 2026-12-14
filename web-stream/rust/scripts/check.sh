#!/bin/sh
# Run inside sandbox.sh or the CI container, after dependency verification.
set -eu
sh scripts/check-isolation.sh
cargo fmt --all -- --check
cargo clippy --frozen --all-targets -- -D warnings
cargo test --frozen
mkdir -p /build/lean
lean -DwarningAsError=true -o /build/lean/Lifecycle.olean verification/Lifecycle.lean
LEAN_PATH=/build/lean lean -DwarningAsError=true verification/Trace.lean
LEAN_PATH=/build/lean cargo test --frozen --test lean_model -- --include-ignored
