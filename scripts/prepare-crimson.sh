#!/usr/bin/env bash
# Use a fresh checkout outside ts-drp. Never replace an existing game tree.
set -euo pipefail
: "${CRIMSON_ROOT:?Set CRIMSON_ROOT to an unused absolute path}"
[[ "$CRIMSON_ROOT" = /* ]] || { echo "Use an absolute CRIMSON_ROOT" >&2; exit 1; }
revision=807a1347e75cb13d5a6b861b86f1fe02a8bc05cd
mkdir "$CRIMSON_ROOT"
cd "$CRIMSON_ROOT"
git init -q
git remote add origin https://github.com/banteg/crimson.git
git sparse-checkout init --cone
git sparse-checkout set src scripts crimson-re tests/fixtures/replays
git fetch --filter=blob:none --depth=1 origin "$revision"
git checkout --detach "$revision"
uv sync --frozen --no-dev
# The live and graphics fixtures serve each tab's simulator over a local WebSocket. The game does not depend on it.
uv pip install --python .venv/bin/python --no-deps websockets==15.0.1
