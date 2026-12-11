"""把霞鹜文楷 Medium 裁成一个小字体，给网站和打字脚本共用。

源字体：https://github.com/lxgw/LxgwWenKai/releases （LXGWWenKai-Medium.ttf，OFL 1.1）
保留的字：句子库里出现的所有字 + ASCII + 常用中文标点，再加上
  - 打字脚本用的 ttf：GB2312 一、二级汉字（6763 个），AI 助手可能写出不常见的字
  - 网站用的 woff2：GB2312 一级汉字（3755 个常用字），首次打开要下载，越小越好；
    用户改字时打了不在里面的字，浏览器会用系统字体补上裁剪后改名为 "IAmLLM Kai"：原字体保留了「霞鹜」「LXGW」等名字，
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


def gb2312_hanzi(level2: bool = True) -> str:
    chars = []
    for hi in range(0xB0, 0xF8 if level2 else 0xD8):
        for lo in range(0xA1, 0xFF):
            with contextlib.suppress(UnicodeDecodeError):
                chars.append(bytes([hi, lo]).decode("gb2312"))
    return "".join(chars)


def wanted_text(level2: bool = True) -> str:
    data = json.loads(LINES.read_text(encoding="utf-8"))
    text = json.dumps(data, ensure_ascii=False)
    ascii_ = "".join(chr(c) for c in range(0x20, 0x7F))
    punct = "，。、；：？！“”‘’（）《》〈〉【】「」『』—…·～￥％＋－×÷＝"
    return gb2312_hanzi(level2) + text + ascii_ + punct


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


def build(level2: bool, out: Path, flavor: str | None) -> None:
    font = TTFont(str(SRC))
    opts = subset.Options()
    opts.layout_features = ["kern", "palt", "vert", "locl"]
    opts.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14, 16, 17]
    opts.notdef_outline = True
    opts.hinting = False
    sub = subset.Subsetter(opts)
    sub.populate(text=wanted_text(level2))
    sub.subset(font)
    rename(font)
    out.parent.mkdir(parents=True, exist_ok=True)
    font.flavor = flavor
    font.save(out)
    print(f"{out.relative_to(ROOT)}  {out.stat().st_size / 1024 / 1024:.2f} MB")


def main() -> None:
    build(True, OUT_TTF, None)
    build(False, OUT_WOFF2, "woff2")


if __name__ == "__main__":
    main()
