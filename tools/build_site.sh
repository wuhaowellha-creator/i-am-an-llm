#!/usr/bin/env bash
# 把网站拼到 _site/：web/ 的页面 + 技能里的句子库和排版参数（两边共用一份）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/_site}"
rm -rf "$OUT"
mkdir -p "$OUT/data"
cp -r "$ROOT/web/index.html" "$ROOT/web/style.css" "$ROOT/web/robots.txt" "$ROOT/web/sitemap.xml" "$ROOT/web/js" "$ROOT/web/fonts" "$ROOT/web/assets" "$OUT/"
cp "$ROOT/skills/i-am-an-llm/references/lines.json" "$ROOT/skills/i-am-an-llm/references/style.json" "$OUT/data/"
cp "$ROOT/skills/i-am-an-llm/assets/fonts/OFL.txt" "$OUT/fonts/OFL.txt"
[ -f "$ROOT/web/CNAME" ] && cp "$ROOT/web/CNAME" "$OUT/"
touch "$OUT/.nojekyll"
echo "$OUT"
