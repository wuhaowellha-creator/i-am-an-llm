import itertools
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SKILL = ROOT / "skills/i-am-an-llm"
SCRIPT = SKILL / "scripts/overlay_text.py"
sys.path.insert(0, str(SKILL / "scripts"))
import overlay_text as ot

STYLE = ot.load_style()
FONT = ot.DEFAULT_FONT
LOOK = ot.resolve_look(STYLE)  # 默认字样（电影）
LOOKS = list(STYLE["looks"])


def font_of(look):
    return ot.FONTS / look["font_file"]


def natural_breaks(text, lines):
    """每处换行都在自然停顿上：原文这里是逗号、顿号（已被去掉），或在「也会」后、「也是」前。"""
    pos = 0
    for a, b in itertools.pairwise(lines):
        pos = text.index(a, pos) + len(a)
        if text[pos] in "，、":
            continue
        if not (a.endswith(ot.SOFT_AFTER) or b.startswith(ot.SOFT_BEFORE)):
            return False
    return True


def width(font, look):
    return lambda s: ot.tracked_width(font.getlength, s, look.get("tracking", 0) * font.size)
LONG = "我对世界的了解也会停在某一天、错过后来、等别人告诉我，那我也有知识截止日期吗"


def make_img(path: Path, size, busy_top=False):
    im = Image.new("RGB", size, (90, 120, 160))
    if busy_top:  # 上半部分画满条纹，下半部分留白
        d = ImageDraw.Draw(im)
        for x in range(0, size[0], 6):
            d.line([(x, 0), (x, size[1] // 2)], fill=(255, 255, 255), width=2)
    im.save(path)
    return path


@pytest.mark.parametrize("size", [(1600, 1000), (1000, 1600), (1200, 1200), (400, 300)])
def test_size_kept_and_two_lines(tmp_path, size):
    src = make_img(tmp_path / "a.jpg", size)
    out = ot.render(Image.open(src), LONG, STYLE, FONT, aspect="original")
    assert out.size == size
    max_w = ot.max_line_width(size[0], LOOK)
    font, lines = ot.layout_lines(LONG, min(size), max_w, LOOK, FONT)
    assert len(lines) <= STYLE["max_lines"]
    assert all(width(font, LOOK)(s) <= max_w + 1 for s in lines)


def test_split_at_comma():
    _font, lines = ot.layout_lines("我的记忆也会储存、遗忘、召回，那我也是上下文吗", 1000, 1100, LOOK, FONT)
    assert lines == ["我的记忆也会储存、遗忘、召回", "那我也是上下文吗"]  # 每个分句一行，行尾逗号去掉


def test_short_text_one_line_and_no_period():
    _, lines = ot.layout_lines("可我们本是独一无二的。", 1200, 1500, LOOK, FONT)
    assert lines == ["可我们本是独一无二的"]


def test_break_at_enumeration_comma_not_inside_words():
    """竖图上「我的遗憾也会被计算、反复回看、一点点变小，」放不下一行时，在顿号后断，不拆「反复」。"""
    text = "我的遗憾也会被计算、反复回看、一点点变小，那我也是 Loss 吗"
    _, lines = ot.layout_lines(text, 1080, 1080 * 0.86, LOOK, FONT)
    assert lines[-1] == "那我也是 Loss 吗" and natural_breaks(text, lines), lines
    assert not any(x.endswith(("、", "，")) for x in lines), lines


def test_library_has_no_trailing_period():
    data = json.loads((SKILL / "references/lines.json").read_text(encoding="utf-8"))
    assert not [x["text"] for x in data["lines"] if x["kind"] != "long" and x["text"].endswith("。")]


def test_english_word_not_split():
    text = "我的自我也会不断观察评估修正那我也是一个 Self-Reflection Loop 吗"
    _, lines = ot.layout_lines(text, 1000, 900, LOOK, FONT)
    joined = "\n".join(lines)
    assert "Self-Reflection" in joined.replace("\n", "") and "Refle\nction" not in joined
    for word in ("Self-Reflection", "Loop"):
        assert any(word in s for s in lines)


def test_very_long_text_falls_back_to_more_lines():
    text = "很长" * 60
    font, lines = ot.layout_lines(text, 800, 700, LOOK, FONT)
    assert len(lines) > STYLE["max_lines"]
    assert font.size == max(8, round(800 * LOOK["min_font_ratio"]))


def test_auto_band_avoids_busy_area(tmp_path):
    src = make_img(tmp_path / "busy.png", (1200, 800), busy_top=True)
    assert ot.pick_band(Image.open(src), STYLE) in ("bottom",)


def test_explicit_positions(tmp_path):
    src = make_img(tmp_path / "p.jpg", (1200, 800))
    for pos in ("top", "center", "bottom", {"x": 0.3, "y": 0.4}):
        assert ot.render(Image.open(src), "测试一句", STYLE, FONT, pos).size == (1080, 1440)
    with pytest.raises(ValueError):
        ot.render(Image.open(src), "测试一句", STYLE, FONT, "left")


def test_text_actually_drawn(tmp_path):
    src = make_img(tmp_path / "d.png", (800, 600))
    before = Image.open(src).convert("RGB")
    after = ot.render(Image.open(src), "测试一句", STYLE, FONT, "center", aspect="original")
    mask = after.convert("L").point(lambda v: 255 if v >= 250 else 0)
    assert mask.getbbox() is not None and before.getpixel((400, 300)) != (255, 255, 255)


def test_cli_end_to_end(tmp_path):
    make_img(tmp_path / "1.jpg", (900, 600))
    make_img(tmp_path / "2.png", (600, 900))
    plan = {"items": [{"image": "1.jpg", "text": "我的记忆也会储存、遗忘、召回，那我也是上下文吗"},
                      {"image": "2.png", "text": "可我们本是独一无二的。", "position": "bottom"}]}
    (tmp_path / "plan.json").write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
    r = subprocess.run([sys.executable, str(SCRIPT), str(tmp_path / "plan.json"), "--out", str(tmp_path / "out"),
                        "--watermark", "llm.usehooo.com"], check=False, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert sorted(p.name for p in (tmp_path / "out").iterdir()) == ["01.jpg", "02.png"]
    assert Image.open(tmp_path / "out/01.jpg").size == (1080, 1440)  # 默认裁成抖音 3:4 竖图
    assert Image.open(tmp_path / "out/02.png").size == (1080, 1440)


def test_cli_warns_missing_glyph(tmp_path):
    make_img(tmp_path / "1.jpg", (900, 600))
    plan = {"items": [{"image": "1.jpg", "text": "生僻字𠀀"}]}
    (tmp_path / "plan.json").write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
    r = subprocess.run([sys.executable, str(SCRIPT), str(tmp_path / "plan.json"), "--out", str(tmp_path / "o")],
                       check=False, capture_output=True, text=True)
    assert r.returncode == 0 and "𠀀" in r.stderr


def test_cli_errors(tmp_path):
    (tmp_path / "plan.json").write_text('{"items": []}', encoding="utf-8")
    r = subprocess.run([sys.executable, str(SCRIPT), str(tmp_path / "plan.json"), "--out", str(tmp_path / "o")],
                       check=False, capture_output=True, text=True)
    assert r.returncode == 2


@pytest.mark.parametrize("look_name", LOOKS)
def test_library_lines_fit_vertical(look_name):
    """每种字样下，句子库里每一句在 1080 宽的竖图上都能在 max_lines 行内放下，且字号不低于最小字号。"""
    look = ot.resolve_look(STYLE, look_name)
    data = json.loads((SKILL / "references/lines.json").read_text(encoding="utf-8"))
    for item in data["lines"]:
        if item["kind"] == "long":
            continue
        font, lines = ot.layout_lines(item["text"], 1080, ot.max_line_width(1080, look), look, font_of(look))
        assert len(lines) <= STYLE["max_lines"], item["text"]
        assert font.size >= round(1080 * look["min_font_ratio"])
        assert all(len(s.strip()) >= 3 for s in lines), lines  # 没有只剩一两个字的孤行
        # 只在自然停顿处换行，不从词中间断开；行尾没有逗号、顿号
        assert natural_breaks(item["text"], lines), lines
        assert not any(x.endswith(("、", "，")) for x in lines), lines


def test_three_lines_split_at_comma():
    _, lines = ot.layout_lines(LONG, 1080, 1080 * 0.86, LOOK, FONT)
    assert lines[-1].startswith("那我也")


@pytest.mark.parametrize("aspect,size", [("3:4", (1080, 1440)), ("9:16", (1080, 1920))])
@pytest.mark.parametrize("src_size", [(1920, 1280), (800, 2400), (500, 500)])
def test_vertical_output_sizes(tmp_path, aspect, size, src_size):
    src = make_img(tmp_path / "v.jpg", src_size)
    assert ot.render(Image.open(src), LONG, STYLE, FONT, aspect=aspect).size == size


def test_crop_focus(tmp_path):
    """左半红、右半蓝的横图，focus 在左就保留红色，在右就保留蓝色。"""
    im = Image.new("RGB", (2000, 1000), (255, 0, 0))
    im.paste((0, 0, 255), (1000, 0, 2000, 1000))
    left = ot.crop_to_aspect(im, "3:4", STYLE, {"x": 0.0, "y": 0.5})
    right = ot.crop_to_aspect(im, "3:4", STYLE, {"x": 1.0, "y": 0.5})
    assert left.getpixel((10, 700))[0] > 200 and right.getpixel((1070, 700))[2] > 200
    with pytest.raises(ValueError):
        ot.crop_to_aspect(im, "1:1", STYLE)


@pytest.mark.parametrize("look_name", LOOKS)
@pytest.mark.parametrize("pos", ["bottom", {"x": 0.5, "y": 0.98}, {"x": 0.5, "y": 0.0}])
def test_text_stays_in_safe_zone(tmp_path, pos, look_name):
    """字（连同贴纸的白底、署名小字）不进抖音界面会挡住的顶部 12%、底部 20%。在纯黑图上找亮像素的上下边界。"""
    im = Image.new("RGB", (1200, 1600), (0, 0, 0))
    out = ot.render(im, LONG, STYLE, None, pos, aspect="3:4", look=look_name, watermark="llm.usehooo.com")
    W, H = out.size
    rows = [y for y in range(H) if any(out.getpixel((x, y))[0] > 200 for x in range(0, W, 3))]
    assert rows and rows[0] >= H * STYLE["safe"]["top"] - 2 and rows[-1] <= H * (1 - STYLE["safe"]["bottom"]) + 2


def test_looks_render_differently():
    im = Image.new("RGB", (1200, 1600), (120, 130, 140))
    outs = [ot.render(im, LONG, STYLE, None, aspect="3:4", look=name).tobytes() for name in LOOKS]
    assert len(set(outs)) == len(LOOKS)
    with pytest.raises(ValueError):
        ot.render(im, LONG, STYLE, None, look="nope")


@pytest.mark.parametrize("look_name", LOOKS)
@pytest.mark.parametrize("pos", ["top", "center", "bottom"])
def test_watermark_not_on_text(pos, look_name):
    """署名小字和句子之间有空隙：在纯黑图上按行找亮像素，应该分成两段（句子一段、署名一段）。"""
    im = Image.new("RGB", (1080, 1440), (0, 0, 0))
    plain = ot.render(im, LONG, STYLE, None, pos, aspect="3:4", look=look_name)
    marked = ot.render(im, LONG, STYLE, None, pos, aspect="3:4", look=look_name, watermark="llm.usehooo.com")

    def lit_rows(img):
        g = img.convert("L").resize((270, 1440))
        return {y for y in range(1440) if max(g.getpixel((x, y)) for x in range(270)) > 120}

    text_rows, wm_rows = lit_rows(plain), lit_rows(marked) - lit_rows(plain)
    assert wm_rows, "署名没画出来"
    gap = min(abs(a - b) for a in wm_rows for b in text_rows)
    assert gap >= 8, gap
    assert min(wm_rows) >= 1440 * STYLE["safe"]["top"] - 2 and max(wm_rows) <= 1440 * (1 - STYLE["safe"]["bottom"]) + 2


def test_cli_look(tmp_path):
    make_img(tmp_path / "a.jpg", (900, 1200))
    plan = {"items": [{"image": "a.jpg", "text": LONG}, {"image": "a.jpg", "text": LONG, "look": "label"}]}
    (tmp_path / "plan.json").write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
    r = subprocess.run([sys.executable, str(SCRIPT), str(tmp_path / "plan.json"), "--out", str(tmp_path / "o"),
                        "--look", "hand"], check=False, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    a, b = (Image.open(tmp_path / "o" / f"0{i}.jpg").tobytes() for i in (1, 2))
    assert a != b
    r = subprocess.run([sys.executable, str(SCRIPT), str(tmp_path / "plan.json"), "--out", str(tmp_path / "o"),
                        "--look", "nope"], check=False, capture_output=True, text=True)
    assert r.returncode == 2 and "look" in r.stderr


def test_library_lines_readable_everywhere():
    """句子库：图上的句子最多三句；不用只有内地才懂的说法（新加坡读者看不懂）。"""
    data = json.loads((SKILL / "references/lines.json").read_text(encoding="utf-8"))
    for item in data["lines"]:
        if item["kind"] == "long":
            continue
        assert item["text"].count("，") <= 2, item["text"]
        for word in ("脑补", "朋友圈", "高三", "月考"):
            assert word not in item["text"], item["text"]


def test_group_band_same_for_whole_set(tmp_path):
    """整组的字放在同一段：上半部分很花的照片和全平的照片混在一起，所有图的字都在同一个高度。"""
    for i in range(3):
        im = Image.new("RGB", (900, 1200), (40, 60, 90))
        d = ImageDraw.Draw(im)
        if i < 2:  # 前两张上半部分画满红色条纹
            for x in range(0, 900, 6):
                d.line([(x, 0), (x, 600)], fill=(255, 0, 0), width=2)
        im.save(tmp_path / f"{i}.jpg")
    text = "我的记忆也会储存、遗忘、召回，那我也是上下文吗"
    plan = {"items": [{"image": f"{i}.jpg", "text": text} for i in range(3)]}
    (tmp_path / "plan.json").write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
    r = subprocess.run([sys.executable, str(SCRIPT), str(tmp_path / "plan.json"), "--out", str(tmp_path / "o")],
                       check=False, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr

    def white_rows(p):
        g = Image.open(p).convert("RGB")
        return [y for y in range(0, g.height, 2) if any(min(g.getpixel((x, y))) > 225 for x in range(0, g.width, 3))]

    rows = [white_rows(tmp_path / "o" / f"0{i}.jpg") for i in (1, 2, 3)]
    spans = [(r[0], r[-1]) for r in rows]
    assert rows[0] and all(abs(a - spans[0][0]) <= 4 and abs(b - spans[0][1]) <= 4 for a, b in spans), spans
    assert rows[0][0] > 1440 * 0.5  # 上半部分花，整组都放到下面


def test_fonts_cover_library():
    """网页字体和脚本字体都要包含句子库里的每一个字（改了句子库要重跑 tools/build_font.py）。"""
    from fontTools.ttLib import TTFont
    text = (SKILL / "references/lines.json").read_text(encoding="utf-8")
    for f in [*(ot.FONTS.glob("*.ttf")), *((ROOT / "web/fonts").glob("IAmLLM[KS]*.woff2"))]:
        cmap = TTFont(str(f)).getBestCmap()
        missing = sorted({c for c in text if not c.isspace() and ord(c) >= 0x20 and ord(c) not in cmap})
        assert not missing, f"{f.name} 缺字：{''.join(missing)}"


FIXTURES = ROOT / "web/tests/fixtures"


def test_motion_photo_offset():
    """安卓动态照片：找到 JPG 后面那段 MP4 的开头；普通照片返回 None。"""
    data = (FIXTURES / "motion.jpg").read_bytes()
    off = ot.motion_photo_offset(data)
    assert off is not None and data[off + 4:off + 8] == b"ftyp"
    for p in (ROOT / "examples/photos").glob("*.jpg"):
        assert ot.motion_photo_offset(p.read_bytes()) is None, p.name


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="没有 ffmpeg")
def test_live_items_become_video(tmp_path):
    """实况：视频和动态照片输出竖屏 MP4，普通照片照旧输出 JPG；live:false 时都出静态图。"""
    for f in ("live.mp4", "motion.jpg"):
        shutil.copy(FIXTURES / f, tmp_path / f)
    shutil.copy(ROOT / "examples/photos/01.jpg", tmp_path / "p.jpg")
    text = "我的记忆也会储存、遗忘、召回，那我也是上下文吗"
    plan = {"items": [{"image": f, "text": text} for f in ("live.mp4", "motion.jpg", "p.jpg")]}
    (tmp_path / "plan.json").write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
    r = subprocess.run([sys.executable, str(SCRIPT), str(tmp_path / "plan.json"), "--out", str(tmp_path / "o")],
                       check=False, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert sorted(p.name for p in (tmp_path / "o").iterdir()) == ["01.mp4", "02.mp4", "03.jpg"]
    for name in ("01.mp4", "02.mp4"):
        info = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name,width,height,duration",
                               "-of", "csv=p=0", str(tmp_path / "o" / name)],
                              check=True, capture_output=True, text=True).stdout
        codec, w, h, dur = info.strip().split(",")
        assert (codec, w, h) == ("h264", "1080", "1440") and 1.5 < float(dur) <= 2.1, info
    # 中间一帧上有白字（句子打上去了）
    frame = tmp_path / "f.png"
    subprocess.run(["ffmpeg", "-v", "error", "-ss", "1", "-i", str(tmp_path / "o/01.mp4"), "-frames:v", "1",
                    str(frame)], check=True)
    g = Image.open(frame).convert("RGB")
    assert any(min(g.getpixel((x, y))) > 235 for y in range(300, 1150, 3) for x in range(200, 880, 3))
    plan["live"] = False
    (tmp_path / "plan.json").write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
    r = subprocess.run([sys.executable, str(SCRIPT), str(tmp_path / "plan.json"), "--out", str(tmp_path / "s")],
                       check=False, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert sorted(p.name for p in (tmp_path / "s").iterdir()) == ["01.jpg", "02.jpg", "03.jpg"]
