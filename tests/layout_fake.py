"""给 web/tests 的一致性测试用：用和 JS 一样的假字体宽度跑 Python 的 layout_lines。"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "skills/i-am-an-llm/scripts"))
import overlay_text as ot


class FakeFont:
    def __init__(self, size):
        self.size = size

    def getlength(self, s):
        return sum((0.55 if ord(ch) < 128 else 1) * self.size for ch in s)


ot.ImageFont.truetype = lambda _path, size: FakeFont(size)
style = ot.load_style()
texts = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
out = {}
for name in style["looks"]:
    look = ot.resolve_look(style, name)
    out[name] = []
    for t in texts:
        f, lines = ot.layout_lines(t, 1080, ot.max_line_width(1080, look), look, ot.DEFAULT_FONT)
        out[name].append([f.size, lines])
print(json.dumps(out, ensure_ascii=False))
