#!/usr/bin/env bash
# 全部检查：Python 打字脚本、网站逻辑、两边断行一致、真浏览器端到端（截图在 /tmp/iamllm-shots）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PY="${PYTHON:-$ROOT/.venv/bin/python}"
"$PY" -m ruff check --config tests/ruff.toml skills tools tests
"$PY" -m pytest -q tests
node --test web/tests/*.test.mjs
bash tools/build_site.sh >/dev/null
node web/tests/e2e.mjs "$ROOT/_site" "${1:-/tmp/iamllm-shots}"
