#!/usr/bin/env bash
set -euo pipefail

# Reproducible headless Linux native comparative benchmark (main Electron vs Rust release).
#
# Examples:
#   ./rust/bench/run_phase2_bench.sh
#   ./rust/bench/run_phase2_bench.sh --label phase2-final --out-json rust/bench/phase2-final.json
#   ./rust/bench/run_phase2_bench.sh --rust-bin /path/to/veditor --runs 5 --save-verify

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

exec python3 "$SCRIPT_DIR/native_bench.py" \
  --repo-root "$REPO_ROOT" \
  --save-verify \
  "$@"
