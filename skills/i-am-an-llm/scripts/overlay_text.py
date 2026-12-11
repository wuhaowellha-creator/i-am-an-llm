#!/usr/bin/env python3
"""把句子打到图片上：白字黑边、大字、尽量两行（竖图最多三行），输出带编号的成品图。

用法:
  python overlay_text.py plan.json --out out/ [--font 字体文件] [--watermark 文字]

plan.json:
  {
    "aspect": "3:4",
    "items": [
      {"image": "photos/a.jpg", "text": "我的记忆也会储存、遗忘、召回，那我也是上下文吗"},
      {"image": "photos/b.jpg", "text": "…", "position": "bottom"},
      {"image": "photos/c.jpg", "text": "…", "position": {"x": 0.5, "y": 0.3}, "font_scale": 1.1,
       "crop": {"x": 0.4, "y": 0.5}}
    ]
  }

position: auto（默认，放在留白最多的一段）/ top / center / bottom / {"x":0~1,"y":0~1}（文字块中心）
aspect: 3:4（默认，抖音竖图 1080x1440）/ 9:16（1080x1920）/ original（不裁，保持原图尺寸）
crop: 裁成竖图时保留哪一块，x/y 是保留区域中心在原图上的位置（0~1），默认正中间
字不会放进顶部 12%、底部 20%（抖音界面会挡住）
图片路径相对于 plan.json 所在目录。只依赖 Pillow。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps

HERE = Path(__file__).resolve().parent
STYLE_PATH = HERE.parent / "references" / "style.json"
DEFAULT_FONT = HERE.parent / "assets" / "fonts" / "IAmLLMKai.ttf"


def load_style() -> dict:
    return json.loads(STYLE_PATH.read_text(encoding="utf-8"))


# ---------- 换行 ----------

def _is_word_char(ch: str) -> bool:
    return ch.isascii() and (ch.isalnum() or ch in "-_.'")


def _break_points(text: str) -> list[int]:
    """可以断行的位置（断在 text[:i] 之后）。不拆开英文单词，不让标点打头。"""
    points = []
    for i in range(1, len(text)):
        a, b = text[i - 1], text[i]
        if _is_word_char(a) and _is_word_char(b):
            continue
        if b in "，。、；：？！）》」』”’,.;:?!)":
            continue
        points.append(i)
    return points


def wrap_greedy(text: str, width_of, max_w: float) -> list[str]:
    """按宽度逐字换行，不拆英文单词。"""
    lines, cur = [], ""
    for ch in text:
        if cur and width_of(cur + ch) > max_w:
            cut = len(cur)
            # 往回找能断的位置：不拆英文单词，标点不打头
            while cut > 0 and cut not in _break_points(cur + ch):
                cut -= 1
            if cut == 0:
                cut = len(cur)
            lines.append(cur[:cut].rstrip())
            cur = cur[cut:].lstrip() + ch
        else:
            cur += ch
    if cur:
        lines.append(cur)
    return lines


def wrap_balanced(text: str, width_of, max_w: float) -> list[str]:
    """换行且每行长短差不多（避免最后一行只剩一两个字）。"""
    total = width_of(text)
    if total <= max_w:
        return [text]
    k = int(-(-total // max_w))
    lines = None
    for limit in (total / k * 1.08, total / k * 1.2, max_w):
        lines = wrap_greedy(text, width_of, min(limit, max_w))
        if len(lines) <= k:
            break
    # 最后一行只剩一两个字（如「吗」）时，把上一行末尾挪下来一点
    limit = max_w
    while len(lines) >= 2 and len(lines[-1].strip()) < 3 and limit > max_w * 0.6:
        limit *= 0.95
        trial = wrap_greedy(text, width_of, limit)
        if len(trial) <= len(lines) and len(trial[-1].strip()) >= 3:
            lines = trial
    return lines


SOFT_AFTER = ("也会", "也想", "也在")  # 「我的遗憾也会 / 被计算…」在这些词后面断最自然
SOFT_BEFORE = ("也是",)  # 「我一次次的培养计划 / 也是 README 吗」


def clean_cuts(seg: str) -> list[int]:
    """一段里读起来自然的断点：顿号后、「也会」这类词后、「也是」前。"""
    cuts = {i + 1 for i, ch in enumerate(seg) if ch == "、"}
    for w in SOFT_AFTER:
        start = 0
        while (i := seg.find(w, start)) >= 0:
            cuts.add(i + len(w))
            start = i + 1
    for w in SOFT_BEFORE:
        start = 0
        while (i := seg.find(w, start)) >= 0:
            cuts.add(i)
            start = i + 1
    return sorted(c for c in cuts if 0 < c < len(seg))


def partition(seg: str, cuts: list[int], width_of, max_w: float) -> list[str] | None:
    """只在 cuts 处断，每行不超过 max_w；先求行数最少，再求各行长短最接近。放不下返回 None。"""
    pos = [0, *cuts, len(seg)]
    n = len(pos)
    best: list = [None] * n  # best[j] = (行数, 最长-最短, 行列表) 表示 seg[:pos[j]] 的最好排法
    best[0] = (0, 0.0, [])
    for j in range(1, n):
        for i in range(j):
            if best[i] is None:
                continue
            piece = seg[pos[i]:pos[j]].strip()
            w = width_of(piece)
            if w > max_w:
                continue
            lines = [*best[i][2], piece]
            ws = [width_of(x) for x in lines]
            cand = (len(lines), max(ws) - min(ws), lines)
            if best[j] is None or cand[:2] < best[j][:2]:
                best[j] = cand
    return best[-1][2] if best[-1] else None


def wrap_clean(text: str, width_of, max_w: float) -> list[str] | None:
    """按逗号分段，每段只在自然断点处换行。有一段放不下就返回 None。"""
    out = []
    for seg in (x.strip() for x in re.split(r"(?<=[，,；;])", text) if x.strip()):
        lines = partition(seg, clean_cuts(seg), width_of, max_w)
        if lines is None:
            return None
        out += lines
    return out


def wrap_any(text: str, width_of, max_w: float) -> list[str]:
    """兜底：按逗号分段，段内能自然断就自然断，不行就按宽度均匀断。"""
    out = []
    for seg in (x.strip() for x in re.split(r"(?<=[，,；;])", text) if x.strip()):
        out += partition(seg, clean_cuts(seg), width_of, max_w) or wrap_balanced(seg, width_of, max_w)
    return out


def layout_lines(text: str, short_side: int, max_w: float, style: dict, font_path: Path, scale: float = 1.0):
    """返回 (字体, 行列表)。
    第一轮从大字号往小试，只接受在自然断点（逗号、顿号、「也会」后）换行、不超过 max_lines 行的排法；
    最小字号也排不下，第二轮才允许在词中间断；还不行就用最小字号多排几行。"""
    base = max(8, round(short_side * style["font_ratio"] * scale))
    min_size = max(8, round(short_side * style["min_font_ratio"] * scale))
    max_lines = style.get("max_lines", 2)
    text = " ".join(text.split()).rstrip(style.get("strip_trailing", ""))  # 图上不放句末句号
    sizes = []
    size = base
    while size > min_size:
        sizes.append(size)
        size = int(size * 0.95)
    sizes.append(min_size)
    fonts = {s: ImageFont.truetype(str(font_path), s) for s in sizes}

    for s in sizes:
        f = fonts[s]
        if f.getlength(text) <= max_w:
            return f, [text]
        lines = wrap_clean(text, f.getlength, max_w)
        if lines and len(lines) <= max_lines:
            return f, lines
    for s in sizes:
        f = fonts[s]
        lines = wrap_any(text, f.getlength, max_w)
        if len(lines) <= max_lines:
            return f, lines
    f = fonts[min_size]
    return f, wrap_any(text, f.getlength, max_w)


# ---------- 放在哪 ----------

def band_energy(img: Image.Image, bands: dict) -> dict:
    """每一段（上/中/下）的纹理多少：缩到 160px 宽，算相邻像素差的平均值。越小越适合放字。"""
    g = ImageOps.grayscale(img)
    w = 160
    h = max(1, round(g.height * w / g.width))
    g = g.resize((w, h), Image.BILINEAR).filter(ImageFilter.SMOOTH)
    dx = ImageChops.difference(g, ImageChops.offset(g, 1, 0))
    dy = ImageChops.difference(g, ImageChops.offset(g, 0, 1))
    edge = ImageChops.add(dx, dy)
    px = edge.load()
    out = {}
    for name, cy in bands.items():
        y0 = max(1, int((cy - 0.14) * h))
        y1 = min(h - 1, int((cy + 0.14) * h))
        total = n = 0
        for y in range(y0, y1):
            for x in range(1, w - 1):
                total += px[x, y]
                n += 1
        out[name] = total / max(n, 1)
    return out


def pick_band(img: Image.Image, style: dict) -> str:
    e = band_energy(img, style["bands"])
    e = dict(e)
    e["center"] *= style["center_bias"]  # 差不多时优先居中
    return min(("center", "bottom", "top"), key=lambda k: e[k])


# ---------- 裁成竖图 ----------

def crop_to_aspect(img: Image.Image, aspect: str, style: dict, focus: dict | None = None) -> Image.Image:
    """按比例裁出最大的一块（以 focus 为中心，贴边时自动收回），再缩放到目标尺寸。"""
    if aspect not in style["aspects"]:
        raise ValueError(f"aspect 只能是 {'/'.join(style['aspects'])}，收到 {aspect!r}")
    target = style["aspects"][aspect]
    if not target:
        return img
    tw, th = target
    W, H = img.size
    fx = float((focus or {}).get("x", 0.5))
    fy = float((focus or {}).get("y", 0.5))
    if tw / th < W / H:  # 原图更宽：裁左右
        cw, ch = round(H * tw / th), H
    else:  # 原图更高：裁上下
        cw, ch = W, round(W * th / tw)
    x0 = min(max(round(fx * W - cw / 2), 0), W - cw)
    y0 = min(max(round(fy * H - ch / 2), 0), H - ch)
    return img.crop((x0, y0, x0 + cw, y0 + ch)).resize((tw, th), Image.LANCZOS)


# ---------- 画 ----------

def render(img: Image.Image, text: str, style: dict, font_path: Path, position="auto",
           font_scale: float = 1.0, watermark: str | None = None, aspect: str | None = None,
           crop: dict | None = None) -> Image.Image:
    img = ImageOps.exif_transpose(img).convert("RGB")
    img = crop_to_aspect(img, aspect or style["default_aspect"], style, crop)
    W, H = img.size
    short = min(W, H)
    margin = W * style["margin_ratio"]
    font, lines = layout_lines(text, short, W - 2 * margin, style, font_path, font_scale)
    size = font.size
    lh = size * style["line_height"]
    block_h = lh * len(lines)

    if isinstance(position, dict):
        cx, cy = float(position.get("x", 0.5)) * W, float(position.get("y", 0.5)) * H
    else:
        band = pick_band(img, style) if position in (None, "auto") else position
        if band not in style["bands"]:
            raise ValueError(f"position 只能是 auto/top/center/bottom 或 {{x,y}}，收到 {position!r}")
        cx, cy = W / 2, style["bands"][band] * H
    widest = max(font.getlength(s) for s in lines)
    cx = min(max(cx, widest / 2 + 1), W - widest / 2 - 1) if widest < W else W / 2
    top_min = H * style["safe"]["top"]
    bottom_max = H * (1 - style["safe"]["bottom"])
    cy = min(max(cy, top_min + block_h / 2), bottom_max - block_h / 2) if bottom_max - top_min >= block_h else H / 2

    draw = ImageDraw.Draw(img)
    stroke = max(2, round(size * style["stroke_ratio"]))
    y = cy - block_h / 2 + lh / 2
    for s in lines:
        draw.text((cx, y), s, font=font, fill=style["fill"], stroke_width=stroke,
                  stroke_fill=style["stroke"], anchor="mm")
        y += lh

    if watermark:
        wm = style["watermark"]
        wfont = ImageFont.truetype(str(font_path), max(10, round(short * wm["ratio"])))
        layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        a = round(255 * wm["opacity"])
        pad = short * 0.03
        # 放在右上角、顶部被挡区域的下面，发到抖音后也看得见
        d.text((W - pad, H * style["safe"]["top"] + pad), watermark, font=wfont, fill=(255, 255, 255, a),
               stroke_width=max(1, wfont.size // 10), stroke_fill=(0, 0, 0, round(a * 0.6)), anchor="ra")
        img = Image.alpha_composite(img.convert("RGBA"), layer).convert("RGB")
    return img


def missing_glyphs(text: str, font_path: Path) -> list[str]:
    from fontTools.ttLib import TTFont  # 可选依赖，没有就跳过检查
    cmap = TTFont(str(font_path), lazy=True).getBestCmap()
    return sorted({ch for ch in text if not ch.isspace() and ord(ch) not in cmap})


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="把句子打到图片上")
    ap.add_argument("plan", type=Path)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--font", type=Path, default=DEFAULT_FONT)
    ap.add_argument("--watermark", default=None, help="右下角小字水印，默认不加")
    args = ap.parse_args(argv)

    if not args.font.exists():
        print(f"找不到字体：{args.font}", file=sys.stderr)
        return 2
    plan = json.loads(args.plan.read_text(encoding="utf-8"))
    items = plan.get("items") or []
    if not items:
        print("plan.json 里没有 items", file=sys.stderr)
        return 2
    style = load_style()
    watermark = args.watermark or plan.get("watermark")
    aspect = plan.get("aspect") or style["default_aspect"]
    args.out.mkdir(parents=True, exist_ok=True)
    base = args.plan.resolve().parent
    width = max(2, len(str(len(items))))
    for i, it in enumerate(items, 1):
        src = (base / it["image"]).resolve()
        text = str(it.get("text", "")).strip()
        if not text:
            print(f"第 {i} 张没有 text", file=sys.stderr)
            return 2
        try:
            miss = missing_glyphs(text, args.font)
        except ImportError:
            miss = []
        if miss:
            print(f"警告：第 {i} 张有字体里没有的字 {''.join(miss)}，会显示成方框；换个字或用 --font 指定字体",
                  file=sys.stderr)
        with Image.open(src) as im:
            out = render(im, text, style, args.font, it.get("position", "auto"),
                         float(it.get("font_scale", 1.0)), watermark, aspect, it.get("crop"))
        ext = ".png" if src.suffix.lower() == ".png" else ".jpg"
        dst = args.out / f"{i:0{width}d}{ext}"
        if ext == ".jpg":
            out.save(dst, quality=92, optimize=True)
        else:
            out.save(dst)
        print(dst)
    return 0


if __name__ == "__main__":
    sys.exit(main())
