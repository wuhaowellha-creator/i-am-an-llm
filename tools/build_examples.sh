#!/usr/bin/env bash
# 用 examples/plan.json 生成示例成品图：examples/output/（1080x1440，README 用）和 web/assets/demo/（540x720，网站首页用）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PY="${PYTHON:-$ROOT/.venv/bin/python}"
rm -rf "$ROOT/examples/output"
"$PY" "$ROOT/skills/i-am-an-llm/scripts/overlay_text.py" "$ROOT/examples/plan.json" --out "$ROOT/examples/output" --watermark api.usehooo.com
"$PY" - "$ROOT" <<'PY'
import sys
from pathlib import Path
from PIL import Image
root = Path(sys.argv[1])
out = root / "web/assets/demo"
out.mkdir(parents=True, exist_ok=True)
for p in sorted((root / "examples/output").glob("*.jpg")):
    im = Image.open(p)
    im.thumbnail((540, 720), Image.LANCZOS)
    im.save(out / p.name, quality=82, optimize=True, progressive=True)
PY
