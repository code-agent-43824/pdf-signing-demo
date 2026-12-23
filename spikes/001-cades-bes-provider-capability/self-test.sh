#!/usr/bin/env bash
set -euo pipefail

# test/cades-bes-spike.test.js checks the analyzer on ephemeral RSA material;
# npm test and CI run it as well. Like every Python-backed test it needs .venv/bin on PATH.
repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
exec node --test "$repo_dir/test/cades-bes-spike.test.js"
