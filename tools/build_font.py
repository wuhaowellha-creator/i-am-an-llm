"""把开源字体裁成小字体，给网站和打字脚本共用。三套字体都是 SIL OFL 1.1，裁剪后改名（能安装的修改版不能用原名）。

| 改名后              | 原字体                                   | 用在哪                         |
| IAmLLM Kai         | 霞鹜文楷 Medium（LXGW WenKai）             | 图上「手写」「贴纸」两种字样        |
| IAmLLM Serif       | 思源宋体（Noto Serif SC，可变字体取 600 粗细） | 图上「电影」字样（默认）            |
| IAmLLM Display     | 站酷庆科黄油体（ZCOOL QingKe HuangYou）      | 只给网站标题用，和开拍 API 官网一致   |

保留的字：句子库里出现的所有字 + ASCII + 常用中文标点，再加上
  - 打字脚本用的 ttf：GB2312 一、二级汉字（6763 个），AI 助手可能写出不常见的字
  - 网站用的 woff2：GB2312 一级汉字（3755 个常用字），首次打开要下载，越小越好；
    用户改字时打了不在里面的字，浏览器会用系统字体补上
  - 标题字体：只留网页里用到的字

源字体（下载到同一个目录，用参数传进来）：
  LXGWWenKai-Medium.ttf          https://github.com/lxgw/LxgwWenKai/releases
  NotoSerifSC[wght].ttf          https://github.com/google/fonts/tree/main/ofl/notoserifsc
  ZCOOLQingKeHuangYou-Regular.ttf https://github.com/google/fonts/tree/main/ofl/zcoolqingkehuangyou

用法：python tools/build_font.py 源字体目录
"""

import contextlib
import json
import re
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

ROOT = Path(__file__).resolve().parent.parent
LINES = ROOT / "skills/i-am-an-llm/references/lines.json"
SKILL_FONTS = ROOT / "skills/i-am-an-llm/assets/fonts"
WEB_FONTS = ROOT / "web/fonts"
PUNCT = "，。、；：？！“”‘’（）《》〈〉【】「」『』—…·～￥％＋－×÷＝→↓↑←"


def gb2312_hanzi(level2: bool = True) -> str:
    chars = []
    for hi in range(0xB0, 0xF8 if level2 else 0xD8):
        for lo in range(0xA1, 0xFF):
            with contextlib.suppress(UnicodeDecodeError):
                chars.append(bytes([hi, lo]).decode("gb2312"))
    return "".join(chars)


def ascii_chars() -> str:
    return "".join(chr(c) for c in range(0x20, 0x7F))


def library_text() -> str:
    return json.dumps(json.loads(LINES.read_text(encoding="utf-8")), ensure_ascii=False)


def page_text() -> str:
    """网页里写死的字（标题字体只需要这些）。"""
    html = (ROOT / "web/index.html").read_text(encoding="utf-8")
    html = re.sub(r"<script.*?</script>|<style.*?</style>", "", html, flags=re.S)
    js = (ROOT / "web/js/app.js").read_text(encoding="utf-8")  # 脚本里写进标题的字（「你的照片」「保存好了」）
    js_strings = "".join(a + b for a, b in re.findall(r'"([^"]*)"|`([^`]*)`', js))
    return re.sub(r"<[^>]+>", "", html) + js_strings


def rename(font, family: str, ps_name: str) -> None:
    """所有语言的字体名都换成新名字（中文名里的原名也换掉）。"""
    name = font["name"]
    for rec in list(name.names):
        if rec.nameID in (1, 16):
            rec.string = family
        elif rec.nameID in (2, 17):
            rec.string = "Regular"
        elif rec.nameID == 4:
            rec.string = family
        elif rec.nameID == 6:
            rec.string = ps_name
        elif rec.nameID == 3:
            rec.string = f"{ps_name};subset"
    if "CFF " in font:
        cff = font["CFF "].cff
        cff.fontNames = [ps_name]
        top = cff.topDictIndex[0]
        top.FullName = family
        top.FamilyName = family


def build(src: Path, text: str, out: Path, flavor: str | None, family: str, ps_name: str,
          wght: int | None = None) -> None:
    font = TTFont(str(src))
    if wght is not None and "fvar" in font:
        font = instancer.instantiateVariableFont(font, {"wght": wght})
    opts = subset.Options()
    opts.layout_features = ["kern", "palt", "vert", "locl"]
    opts.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14, 16, 17]
    opts.notdef_outline = True
    opts.hinting = False
    sub = subset.Subsetter(opts)
    sub.populate(text=text)
    sub.subset(font)
    rename(font, family, ps_name)
    out.parent.mkdir(parents=True, exist_ok=True)
    font.flavor = flavor
    font.save(out)
    print(f"{out.relative_to(ROOT)}  {out.stat().st_size / 1024 / 1024:.2f} MB")


def main() -> None:
    src = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/fontdl")
    body_full = gb2312_hanzi(True) + library_text() + ascii_chars() + PUNCT
    body_web = gb2312_hanzi(False) + library_text() + ascii_chars() + PUNCT
    kai = src / "LXGWWenKai-Medium.ttf"
    serif = src / "NotoSerifSC[wght].ttf"
    only = set(sys.argv[2:])  # 可以只生成其中几个：kai serif display
    if not only or "kai" in only:
        build(kai, body_full, SKILL_FONTS / "IAmLLMKai.ttf", None, "IAmLLM Kai", "IAmLLMKai-Regular")
        build(kai, body_web, WEB_FONTS / "IAmLLMKai.woff2", "woff2", "IAmLLM Kai", "IAmLLMKai-Regular")
    if not only or "serif" in only:
        build(serif, body_full, SKILL_FONTS / "IAmLLMSerif.ttf", None, "IAmLLM Serif", "IAmLLMSerif-Regular", 600)
        build(serif, body_web, WEB_FONTS / "IAmLLMSerif.woff2", "woff2", "IAmLLM Serif", "IAmLLMSerif-Regular", 600)
    if not only or "display" in only:
        display = src / "ZCOOLQingKeHuangYou-Regular.ttf"
        build(display, page_text() + ascii_chars() + PUNCT, WEB_FONTS / "IAmLLMDisplay.woff2", "woff2",
              "IAmLLM Display", "IAmLLMDisplay-Regular")


if __name__ == "__main__":
    main()
