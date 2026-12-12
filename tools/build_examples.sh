#!/usr/bin/env bash
# 用 examples/plan.json 生成示例成品图：examples/output/（1080x1440，README 用）、examples/looks/（三种字样对比，README 用）
# 和 web/assets/demo/（540x720，网站分享卡片用）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PY="${PYTHON:-$ROOT/.venv/bin/python}"
rm -rf "$ROOT/examples/output"
"$PY" "$ROOT/skills/i-am-an-llm/scripts/overlay_text.py" "$ROOT/examples/plan.json" --out "$ROOT/examples/output" --watermark llm.usehooo.com
# 三种字样对比：同一张照片、同一句话
"$PY" - "$ROOT" <<'PY'
import json, subprocess, sys, tempfile
from pathlib import Path
root = Path(sys.argv[1])
plan = json.loads((root / "examples/plan.json").read_text(encoding="utf-8"))
item = plan["items"][5]
with tempfile.TemporaryDirectory() as tmp:
    for look in ("film", "hand", "label"):
        p = Path(tmp) / f"{look}.json"
        p.write_text(json.dumps({"aspect": plan["aspect"], "look": look, "items": [{**item, "image": str(root / "examples" / item["image"])}]},
                                ensure_ascii=False), encoding="utf-8")
        subprocess.run([sys.executable, str(root / "skills/i-am-an-llm/scripts/overlay_text.py"), str(p), "--out", f"{tmp}/{look}",
                        "--watermark", "llm.usehooo.com"], check=True, stdout=subprocess.DEVNULL)
        out = root / "examples/looks"
        out.mkdir(exist_ok=True)
        (Path(tmp) / look / "01.jpg").replace(out / f"{look}.jpg")
PY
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
