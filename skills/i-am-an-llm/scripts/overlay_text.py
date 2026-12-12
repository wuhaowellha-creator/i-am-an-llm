#!/usr/bin/env python3
"""把句子打到图片上，输出带编号的成品图。字样（look）有三种，参数在 references/style.json：
  film  电影（默认）：宋体白字、柔和投影，文字后面压一道很淡的暗带
  hand  手写：楷体白字、柔和投影
  label 贴纸：每行一条白底黑字

用法:
  python overlay_text.py plan.json --out out/ [--look film|hand|label] [--font 字体文件] [--watermark 文字]

plan.json:
  {
    "aspect": "3:4",
    "look": "film",
    "items": [
      {"image": "photos/a.jpg", "text": "我的记忆也会储存、遗忘、召回，那我也是上下文吗"},
      {"image": "photos/b.jpg", "text": "…", "position": "bottom"},
      {"image": "photos/c.jpg", "text": "…", "position": {"x": 0.5, "y": 0.3}, "font_scale": 1.1,
       "crop": {"x": 0.4, "y": 0.5}}
    ]
  }

position: 整组统一写在 plan 顶层（默认 auto：所有图放在同一段，取整组照片留白最多的一段）；
          单张也可以写，覆盖整组的：auto（这张自己留白最多的一段）/ top / center / bottom /
          {"x":0~1,"y":0~1}（文字块中心）
aspect: 3:4（默认，抖音竖图 1080x1440）/ 9:16（1080x1920）/ original（不裁，保持原图尺寸）
crop: 裁成竖图时保留哪一块，x/y 是保留区域中心在原图上的位置（0~1），默认正中间
字不会放进顶部 12%、底部 20%（抖音界面会挡住）。--watermark 的小字署名放在句子正下方
每张也可以单独写 "look"
实况照片：image 可以是视频（.mov/.mp4，iPhone 实况照片导出的视频）或安卓「动态照片」JPG（里面藏着一段 MP4），
          这一张会输出 NN.mp4（竖屏、每帧都打上同一句、无声、最长 10 秒）。需要装 ffmpeg。
          plan 顶层写 "live": false 则动态照片也只出静态图。
图片路径相对于 plan.json 所在目录。只依赖 Pillow（实况照片另需 ffmpeg）。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tempfile
from pathlib import Path

from itertools import pairwise

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps

HERE = Path(__file__).resolve().parent
STYLE_PATH = HERE.parent / "references" / "style.json"
FONTS = HERE.parent / "assets" / "fonts"
DEFAULT_FONT = FONTS / "IAmLLMSerif.ttf"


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


UNIT_RE = re.compile(r"[A-Za-z0-9\-_.' ]+|.", re.S)


def units(s: str) -> list[str]:
    """排字的最小单位：一个汉字或标点算一个，连着的英文、数字、空格算一个（英文单词里不加字间距）。"""
    return UNIT_RE.findall(s)


def tracked_width(width_of, s: str, track: float) -> float:
    """加了字间距以后的宽度：各单位宽度之和 + 字间距 ×（单位数 - 1）。"""
    us = units(s)
    return sum(width_of(u) for u in us) + track * max(0, len(us) - 1)


def layout_lines(text: str, short_side: int, max_w: float, look: dict, font_path: Path, scale: float = 1.0):
    """返回 (字体, 行列表)。look 是 resolve_look() 合并好的一种字样。
    每个逗号分句单独一行，行尾的逗号、顿号去掉。从大字号往小试，只在自然断点（逗号、顿号、「也会」后）换行、
    不超过 max_lines 行；最小字号也排不下，才允许在词中间断；还不行就用最小字号多排几行。"""
    base = max(8, round(short_side * look["font_ratio"] * scale))
    min_size = max(8, round(short_side * look["min_font_ratio"] * scale))
    max_lines = look.get("max_lines", 2)
    tracking = look.get("tracking", 0)
    text = " ".join(text.split()).rstrip(look.get("strip_trailing", ""))  # 图上不放句末句号
    sizes = []
    size = base
    while size > min_size:
        sizes.append(size)
        size = int(size * 0.95)
    sizes.append(min_size)
    fonts = {s: ImageFont.truetype(str(font_path), s) for s in sizes}

    def width(f):
        return lambda s: tracked_width(f.getlength, s, tracking * f.size)

    # 每个逗号分句单独一行（分句太长就在顿号、「也会」后再断），不超过 max_lines 行；放不下就缩小字号
    for s in sizes:
        f = fonts[s]
        lines = wrap_clean(text, width(f), max_w)
        if lines and len(lines) <= max_lines:
            return f, strip_line_ends(lines)
    for s in sizes:
        f = fonts[s]
        lines = wrap_any(text, width(f), max_w)
        if len(lines) <= max_lines:
            return f, strip_line_ends(lines)
    f = fonts[min_size]
    return f, strip_line_ends(wrap_any(text, width(f), max_w))


LINE_END_PUNCT = "，,、；;"


def strip_line_ends(lines: list[str]) -> list[str]:
    """换行的地方已经停顿了，行尾的逗号、顿号是多余的，去掉。"""
    return [s.rstrip(LINE_END_PUNCT).rstrip() or s for s in lines]


def max_line_width(W: int, look: dict) -> float:
    return W * look.get("max_width", 1 - 2 * look["margin_ratio"])


def resolve_look(style: dict, name: str | None = None) -> dict:
    """把一种字样的参数和通用参数合在一起。"""
    name = name or style["default_look"]
    if name not in style["looks"]:
        raise ValueError(f"look 只能是 {'/'.join(style['looks'])}，收到 {name!r}")
    common = {k: v for k, v in style.items() if k != "looks"}
    return {**common, **style["looks"][name], "id": name}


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


def group_band(imgs: list[Image.Image], style: dict) -> str:
    """整组统一的位置：每张照片上、中、下三段的纹理加起来，取留白最多的一段（和网站的 groupBand 一样）。"""
    total = {"top": 0.0, "center": 0.0, "bottom": 0.0}
    for img in imgs:
        for k, v in band_energy(img, style["bands"]).items():
            total[k] += v
    total["center"] *= style["center_bias"]
    return min(("center", "bottom", "top"), key=lambda k: total[k])


# ---------- 裁成竖图 ----------

def crop_box(W: int, H: int, aspect: str, style: dict, focus: dict | None = None):
    """按比例裁出最大的一块（以 focus 为中心，贴边时自动收回）。返回 ((x0, y0, x1, y1), (目标宽, 目标高))；
    original 返回 (None, None)。"""
    if aspect not in style["aspects"]:
        raise ValueError(f"aspect 只能是 {'/'.join(style['aspects'])}，收到 {aspect!r}")
    target = style["aspects"][aspect]
    if not target:
        return None, None
    tw, th = target
    fx = float((focus or {}).get("x", 0.5))
    fy = float((focus or {}).get("y", 0.5))
    if tw / th < W / H:  # 原图更宽：裁左右
        cw, ch = round(H * tw / th), H
    else:  # 原图更高：裁上下
        cw, ch = W, round(W * th / tw)
    x0 = min(max(round(fx * W - cw / 2), 0), W - cw)
    y0 = min(max(round(fy * H - ch / 2), 0), H - ch)
    return (x0, y0, x0 + cw, y0 + ch), (tw, th)


def crop_to_aspect(img: Image.Image, aspect: str, style: dict, focus: dict | None = None) -> Image.Image:
    """按比例裁出最大的一块，再缩放到目标尺寸。"""
    box, size = crop_box(*img.size, aspect, style, focus)
    return img if box is None else img.crop(box).resize(size, Image.LANCZOS)


# ---------- 画 ----------

def _rgb(hex_color: str) -> tuple[int, int, int]:
    h = hex_color.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def scrim_alpha(y: float, cy: float, inner: float, outer: float, alpha: float) -> float:
    """文字后面那道暗带在第 y 行的不透明度：文字范围内是 alpha，往外按 SCRIM_STOPS 渐隐到 0。网站用同样的折线。"""
    d = abs(y - cy)
    if d <= inner:
        return alpha
    t = (d - inner) / max(outer - inner, 1e-6)
    if t >= 1:
        return 0.0
    for (t0, a0), (t1, a1) in pairwise(SCRIM_STOPS):
        if t <= t1:
            return alpha * (a0 + (a1 - a0) * (t - t0) / (t1 - t0))
    return 0.0


SCRIM_STOPS = ((0.0, 1.0), (0.25, 0.85), (0.5, 0.5), (0.75, 0.15), (1.0, 0.0))  # 渐隐的形状（近似 smoothstep）


def draw_line(draw: ImageDraw.ImageDraw, cx: float, y: float, line: str, font, track: float, fill) -> None:
    """按单位逐个画（字间距），整行以 (cx, y) 为中心。"""
    x = cx - tracked_width(font.getlength, line, track) / 2
    for u in units(line):
        draw.text((x, y), u, font=font, fill=fill, anchor="lm")
        x += font.getlength(u) + track


def place_watermark(cx, cy, block_h, size, wm_size, W, H, style):
    """署名小字的中心：文字块正下方；下面放不下（会进抖音遮挡区）就放上方。"""
    gap = size * style["watermark"]["gap"]
    below = cy + block_h / 2 + gap + wm_size / 2
    if below + wm_size / 2 <= H * (1 - style["safe"]["bottom"]):
        return cx, below
    return cx, cy - block_h / 2 - gap - wm_size / 2


def render(img: Image.Image, text: str, style: dict, font_path: Path | None = None, position="auto",
           font_scale: float = 1.0, watermark: str | None = None, aspect: str | None = None,
           crop: dict | None = None, look: str | None = None, layer_only: bool = False) -> Image.Image:
    """layer_only=True 时只返回透明底上的字（暗带、投影、字、署名，RGBA），给实况视频逐帧叠加用。"""
    lk = resolve_look(style, look)
    font_path = font_path or FONTS / lk["font_file"]
    img = ImageOps.exif_transpose(img).convert("RGB")
    img = crop_to_aspect(img, aspect or style["default_aspect"], style, crop)
    W, H = img.size
    short = min(W, H)
    font, lines = layout_lines(text, short, max_line_width(W, lk), lk, font_path, font_scale)
    size = font.size
    track = lk.get("tracking", 0) * size
    lh = size * lk["line_height"]
    block_h = lh * len(lines)
    if "box" in lk:  # 贴纸的白底比字高，块的高度按白底算
        block_h = lh * (len(lines) - 1) + size * (1 + 2 * lk["box"]["pad_y"])

    if isinstance(position, dict):
        cx, cy = float(position.get("x", 0.5)) * W, float(position.get("y", 0.5)) * H
    else:
        band = pick_band(img, style) if position in (None, "auto") else position
        if band not in style["bands"]:
            raise ValueError(f"position 只能是 auto/top/center/bottom 或 {{x,y}}，收到 {position!r}")
        cx, cy = W / 2, style["bands"][band] * H
    widths = [tracked_width(font.getlength, s, track) for s in lines]
    widest = max(widths)
    if "box" in lk:
        widest += 2 * lk["box"]["pad_x"] * size
    cx = min(max(cx, widest / 2 + 1), W - widest / 2 - 1) if widest < W else W / 2
    top_min = H * style["safe"]["top"]
    bottom_max = H * (1 - style["safe"]["bottom"])
    cy = min(max(cy, top_min + block_h / 2), bottom_max - block_h / 2) if bottom_max - top_min >= block_h else H / 2

    base = Image.new("RGBA", (W, H), (0, 0, 0, 0)) if layer_only else img.convert("RGBA")
    if "scrim" in lk:  # 文字后面一道全宽的暗带，上下渐隐
        sc = lk["scrim"]
        inner, outer = block_h / 2, block_h / 2 + sc["pad"] * size
        col = Image.new("L", (1, H))
        col.putdata([round(255 * scrim_alpha(y + 0.5, cy, inner, outer, sc["alpha"])) for y in range(H)])
        black = Image.new("RGBA", (W, H), (0, 0, 0, 255))
        black.putalpha(col.resize((W, H)))
        base = Image.alpha_composite(base, black)

    y0 = cy - block_h / 2 + (block_h - lh * (len(lines) - 1)) / 2  # 第一行的中心
    ys = [y0 + i * lh for i in range(len(lines))]
    if "shadow" in lk:  # 两层投影：大而淡的柔光 + 贴着字的一圈，亮底上也看得清
        sh = lk["shadow"]
        for alpha, blur, dy in ((sh["alpha"], sh["blur"], sh["dy"]), (sh["tight_alpha"], sh["tight_blur"], 0)):
            layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            d = ImageDraw.Draw(layer)
            for line, y in zip(lines, ys, strict=True):
                draw_line(d, cx, y + dy * size, line, font, track, (0, 0, 0, round(255 * alpha)))
            base = Image.alpha_composite(base, layer.filter(ImageFilter.GaussianBlur(blur * size)))
    if "box" in lk:
        bx = lk["box"]
        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        for w, y in zip(widths, ys, strict=True):
            hw, hh = w / 2 + bx["pad_x"] * size, size * (0.5 + bx["pad_y"])
            d.rounded_rectangle((cx - hw, y - hh, cx + hw, y + hh), radius=bx["radius"] * size,
                                fill=(*_rgb(bx["fill"]), round(255 * bx["alpha"])))
        base = Image.alpha_composite(base, layer)
    d = ImageDraw.Draw(base)
    for line, y in zip(lines, ys, strict=True):
        draw_line(d, cx, y, line, font, track, (*_rgb(lk["fill"]), 255))

    if watermark:
        wm = style["watermark"]
        wfont = ImageFont.truetype(str(font_path), max(10, round(short * wm["ratio"])))
        wtrack = wm["tracking"] * wfont.size
        wx, wy = place_watermark(cx, cy, block_h, size, wfont.size, W, H, style)
        a = round(255 * wm["opacity"])
        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        draw_line(ImageDraw.Draw(layer), wx, wy, watermark, wfont, wtrack, (0, 0, 0, round(a * 0.8)))
        base = Image.alpha_composite(base, layer.filter(ImageFilter.GaussianBlur(wfont.size * 0.15)))
        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        draw_line(ImageDraw.Draw(layer), wx, wy, watermark, wfont, wtrack, (255, 255, 255, a))
        base = Image.alpha_composite(base, layer)
    return base if layer_only else base.convert("RGB")


# ---------- 实况照片 / 短视频 ----------

VIDEO_EXT = {".mov", ".mp4", ".m4v", ".webm"}
MAX_SECONDS = 10  # 实况照片一般 3 秒左右；长视频只取前 10 秒


def motion_photo_offset(data: bytes) -> int | None:
    """安卓「动态照片」是一张 JPG 后面接一段 MP4。找到 MP4 开头（ftyp 盒子）就返回它的位置，没有返回 None。"""
    i = data.find(b"\xff\xd9")  # JPG 结束标记之后才可能是视频
    while i != -1:
        j = data.find(b"ftyp", i)
        if j < 4:
            return None
        size = int.from_bytes(data[j - 4:j], "big")
        if 8 <= size <= 64 and data[j + 4:j + 8].isascii():
            return j - 4
        i = j + 4
    return None


def video_source(path: Path, tmp: Path) -> Path | None:
    """这一项有没有动态的部分：视频文件本身；动态照片里藏着的 MP4（取出来放到 tmp）；都没有返回 None。"""
    if path.suffix.lower() in VIDEO_EXT:
        return path
    if path.suffix.lower() in {".jpg", ".jpeg"}:
        data = path.read_bytes()
        off = motion_photo_offset(data)
        if off is not None:
            out = tmp / (path.stem + ".mp4")
            out.write_bytes(data[off:])
            return out
    return None


def _ffmpeg() -> str:
    import shutil
    exe = shutil.which("ffmpeg")
    if not exe:
        raise RuntimeError("处理实况照片、视频需要 ffmpeg（https://ffmpeg.org），装好后重试")
    return exe


def video_still(video: Path) -> Image.Image:
    """取视频中间的一帧（实况照片的主图大约在中间），用来算留白、配句。ffmpeg 会按拍摄方向自动转正。"""
    import io
    import subprocess
    ff = _ffmpeg()
    probe = subprocess.run([ff, "-i", str(video)], capture_output=True, text=True, check=False).stderr
    m = re.search(r"Duration: (\d+):(\d+):([\d.]+)", probe)
    dur = int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3]) if m else 0
    t = min(dur, MAX_SECONDS) / 2
    r = subprocess.run([ff, "-v", "error", "-ss", f"{t:.2f}", "-i", str(video), "-frames:v", "1",
                        "-f", "image2pipe", "-c:v", "png", "-"], capture_output=True, check=False)
    if r.returncode or not r.stdout:
        raise RuntimeError(f"读不出视频 {video.name}：{r.stderr.decode(errors='ignore').strip()[-200:]}")
    return Image.open(io.BytesIO(r.stdout)).convert("RGB")


def render_video(video: Path, dst: Path, text: str, style: dict, font_path: Path | None = None, position="auto",
                 font_scale: float = 1.0, watermark: str | None = None, aspect: str | None = None,
                 crop: dict | None = None, look: str | None = None) -> None:
    """实况照片 / 短视频：裁成竖屏，每一帧打上同一句话，存成 MP4（H.264，无声，最长 MAX_SECONDS 秒）。"""
    import subprocess
    import tempfile
    aspect = aspect or style["default_aspect"]
    still = video_still(video)
    W, H = still.size
    box, size = crop_box(W, H, aspect, style, crop)
    if box is None:  # 原图比例：宽高取偶数（H.264 要求）
        box, size = (0, 0, W - W % 2, H - H % 2), (W - W % 2, H - H % 2)
    layer = render(still, text, style, font_path, position, font_scale, watermark, aspect, crop, look, layer_only=True)
    with tempfile.TemporaryDirectory() as tmp:
        png = Path(tmp) / "layer.png"
        layer.resize(size).save(png)
        x0, y0, x1, y1 = box
        vf = (f"[0:v]crop={x1 - x0}:{y1 - y0}:{x0}:{y0},scale={size[0]}:{size[1]}:flags=lanczos,setsar=1[b];"
              f"[b][1:v]overlay=0:0,format=yuv420p")
        r = subprocess.run([_ffmpeg(), "-v", "error", "-y", "-i", str(video), "-i", str(png),
                            "-filter_complex", vf, "-t", str(MAX_SECONDS), "-an", "-c:v", "libx264",
                            "-crf", "20", "-preset", "veryfast", "-movflags", "+faststart", str(dst)],
                           capture_output=True, text=True, check=False)
    if r.returncode:
        raise RuntimeError(f"视频生成失败 {video.name}：{r.stderr.strip()[-300:]}")


def missing_glyphs(text: str, font_path: Path) -> list[str]:
    from fontTools.ttLib import TTFont  # 可选依赖，没有就跳过检查
    cmap = TTFont(str(font_path), lazy=True).getBestCmap()
    return sorted({ch for ch in text if not ch.isspace() and ord(ch) not in cmap})


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="把句子打到图片上")
    ap.add_argument("plan", type=Path)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--look", default=None, help="字样：film（默认）/ hand / label")
    ap.add_argument("--font", type=Path, default=None, help="换字体（默认用字样自带的字体）")
    ap.add_argument("--watermark", default=None, help="句子下方的小字署名，默认不加")
    args = ap.parse_args(argv)

    if args.font and not args.font.exists():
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
    plan_look = args.look or plan.get("look") or style["default_look"]
    for name in {plan_look, *(it.get("look") for it in items if it.get("look"))}:
        if name not in style["looks"]:
            print(f"look 只能是 {'/'.join(style['looks'])}，收到 {name!r}", file=sys.stderr)
            return 2
    args.out.mkdir(parents=True, exist_ok=True)
    base = args.plan.resolve().parent
    try:
        with tempfile.TemporaryDirectory() as tmp:
            return _run(plan, items, args, style, watermark, aspect, plan_look, base, Path(tmp))
    except RuntimeError as e:
        print(e, file=sys.stderr)
        return 2


def _still(src: Path, video: Path | None = None) -> Image.Image:
    """配句、算留白用的那一帧（也是 live:false 时的静态图）：视频取中间一帧，照片（包括动态照片）用照片本身。"""
    if src.suffix.lower() in VIDEO_EXT:
        return video_still(src)
    with Image.open(src) as im:
        return ImageOps.exif_transpose(im).convert("RGB")


def _run(plan, items, args, style, watermark, aspect, plan_look, base: Path, tmp: Path) -> int:
    live = plan.get("live", True)  # false：动态照片、视频也只出静态图
    srcs = [(base / it["image"]).resolve() for it in items]
    videos = [video_source(s, tmp) if live else None for s in srcs]
    # 位置整组统一：plan 没写 position（或写 auto）时，按整组照片留白最多的一段放；单张写了 position 的按单张的
    position = plan.get("position", "auto")
    if position in (None, "auto"):
        crops = [crop_to_aspect(_still(s, v), aspect, style, it.get("crop"))
                 for s, v, it in zip(srcs, videos, items, strict=True)]
        position = group_band(crops, style)
        del crops
    width = max(2, len(str(len(items))))
    for i, it in enumerate(items, 1):
        src, video = srcs[i - 1], videos[i - 1]
        text = str(it.get("text", "")).strip()
        if not text:
            print(f"第 {i} 张没有 text", file=sys.stderr)
            return 2
        look = it.get("look") or plan_look
        font = args.font or FONTS / style["looks"][look]["font_file"]
        try:
            miss = missing_glyphs(text, font)
        except ImportError:
            miss = []
        if miss:
            print(f"警告：第 {i} 张有字体里没有的字 {''.join(miss)}，会显示成方框；换个字或用 --font 指定字体",
                  file=sys.stderr)
        opts = (text, style, font, it.get("position", position), float(it.get("font_scale", 1.0)), watermark,
                aspect, it.get("crop"), look)
        if video is not None:  # 实况照片 / 视频：出 MP4
            dst = args.out / f"{i:0{width}d}.mp4"
            render_video(video, dst, *opts)
            print(dst)
            continue
        out = render(_still(src), *opts)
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
