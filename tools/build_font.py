"""把霞鹜文楷 Medium 裁成一个小字体，给网站和打字脚本共用。

源字体：https://github.com/lxgw/LxgwWenKai/releases （LXGWWenKai-Medium.ttf，OFL 1.1）
保留的字：GB2312 一、二级汉字（6763 个，日常用字基本都在）+ 句子库里出现的所有字
+ ASCII + 常用中文标点。裁剪后改名为 "IAmLLM Kai"：原字体保留了「霞鹜」「LXGW」等名字，
能安装的修改版不能用原名。

用法：python tools/build_font.py 路径/LXGWWenKai-Medium.ttf
输出：skills/i-am-an-llm/assets/fonts/IAmLLMKai.ttf
      web/fonts/IAmLLMKai.woff2
"""

import json
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
import contextlib

ROOT = Path(__file__).resolve().parent.parent
SRC = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/fontdl/LXGWWenKai-Medium.ttf")
LINES = ROOT / "skills/i-am-an-llm/references/lines.json"
OUT_TTF = ROOT / "skills/i-am-an-llm/assets/fonts/IAmLLMKai.ttf"
OUT_WOFF2 = ROOT / "web/fonts/IAmLLMKai.woff2"
FAMILY = "IAmLLM Kai"
PS_NAME = "IAmLLMKai-Regular"


def gb2312_hanzi() -> str:
    chars = []
    for hi in range(0xB0, 0xF8):
        for lo in range(0xA1, 0xFF):
            with contextlib.suppress(UnicodeDecodeError):
                chars.append(bytes([hi, lo]).decode("gb2312"))
    return "".join(chars)


def wanted_text() -> str:
    data = json.loads(LINES.read_text(encoding="utf-8"))
    text = json.dumps(data, ensure_ascii=False)
    ascii_ = "".join(chr(c) for c in range(0x20, 0x7F))
    punct = "，。、；：？！“”‘’（）《》〈〉【】「」『』—…·～￥％＋－×÷＝"
    return gb2312_hanzi() + text + ascii_ + punct


def rename(font) -> None:
    """所有语言的字体名都换成新名字（中文名里的「霞鹜文楷」也换掉）。"""
    name = font["name"]
    for rec in list(name.names):
        if rec.nameID in (1, 16):
            rec.string = FAMILY
        elif rec.nameID in (2, 17):
            rec.string = "Regular"
        elif rec.nameID == 4:
            rec.string = FAMILY
        elif rec.nameID == 6:
            rec.string = PS_NAME
        elif rec.nameID == 3:
            rec.string = f"{PS_NAME};subset"
    if "CFF " in font:
        cff = font["CFF "].cff
        cff.fontNames = [PS_NAME]
        top = cff.topDictIndex[0]
        top.FullName = FAMILY
        top.FamilyName = FAMILY


def main() -> None:
    font = TTFont(str(SRC))
    opts = subset.Options()
    opts.layout_features = ["kern", "palt", "vert", "locl"]
    opts.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14, 16, 17]
    opts.notdef_outline = True
    opts.hinting = False
    sub = subset.Subsetter(opts)
    sub.populate(text=wanted_text())
    sub.subset(font)
    rename(font)
    OUT_TTF.parent.mkdir(parents=True, exist_ok=True)
    OUT_WOFF2.parent.mkdir(parents=True, exist_ok=True)
    font.flavor = None
    font.save(OUT_TTF)
    font.flavor = "woff2"
    font.save(OUT_WOFF2)
    for p in (OUT_TTF, OUT_WOFF2):
        print(f"{p.relative_to(ROOT)}  {p.stat().st_size / 1024 / 1024:.2f} MB")


if __name__ == "__main__":
    main()
