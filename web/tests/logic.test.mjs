import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { layoutLines, cropRect, clampBlock, normalize, resolveLook, maxLineWidth, trackedWidth, units, placeWatermark } from "../js/layout.js";
import { assign, nextPick, buildCaption, computeFeatures, moodOf, bestBand, groupBand } from "../js/match.js";
import { makeZip, crc32 } from "../js/zip.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const data = JSON.parse(readFileSync(join(ROOT, "skills/i-am-an-llm/references/lines.json"), "utf8"));
const style = JSON.parse(readFileSync(join(ROOT, "skills/i-am-an-llm/references/style.json"), "utf8"));
// 假的量宽度：中文 1 个字号宽，ASCII 0.55 个
const fake = (size) => (s) => [...s].reduce((w, ch) => w + (ch.charCodeAt(0) < 128 ? 0.55 : 1) * size, 0);
const LOOKS = Object.keys(style.looks);
const look = resolveLook(style);

const feat = (brightness, top = 10, center = 10, bottom = 10) => ({ brightness, saturation: 0.2, bands: { top, center, bottom } });

test("断行：在逗号、顿号处断，去掉句号", () => {
  const r = layoutLines("我的遗憾也会被计算、反复回看、一点点变小，那我也是 Loss 吗。", 1080, 1080 * 0.86, look, fake);
  assert.equal(r.lines.at(-1), "那我也是 Loss 吗");
  assert.ok(r.lines.every((x) => !/[、，。]$/.test(x)), r.lines.join(" / "));
  const two = layoutLines("我的记忆也会储存、遗忘、召回，那我也是上下文吗", 1080, 1080 * 0.86, look, fake);
  // 字号优先：分句放不下一行时，在「也会」后再断成三行，不为了凑两行把字缩小
  assert.deepEqual(two.lines, ["我的记忆也会", "储存、遗忘、召回", "那我也是上下文吗"]);
  assert.equal(normalize("可我们本是独一无二的。", style), "可我们本是独一无二的");
});

test("句子库每句在竖图上都不超过 max_lines 行（每种字样）", () => {
  for (const name of LOOKS) {
    const lk = resolveLook(style, name);
    for (const l of data.lines.filter((x) => x.kind !== "long")) {
      const r = layoutLines(l.text, 1080, maxLineWidth(1080, lk), lk, fake);
      assert.ok(r.lines.length <= style.max_lines, `${name}: ${l.text}`);
    }
  }
});

test("字间距：英文单词整体算一个单位", () => {
  assert.deepEqual(units("那我也是 Loss 吗"), ["那", "我", "也", "是", " Loss ", "吗"]);
  assert.equal(trackedWidth(fake(10), "我们", 2), 22);
});

test("整组统一位置：按所有照片加起来留白最多的一段", () => {
  const busyTop = feat(0.5, 40, 30, 5), plain = feat(0.5, 10, 10, 10);
  assert.equal(groupBand([busyTop, busyTop, plain], style), "bottom");
  assert.equal(groupBand([plain, plain], style), "center");
});

test("署名小字在句子下方，下方放不下就放上方", () => {
  const below = placeWatermark(540, 600, 200, 56, 20, 1080, 1440, style);
  assert.ok(below.y - 10 > 600 + 100);
  const above = placeWatermark(540, 1100, 200, 56, 20, 1080, 1440, style);
  assert.ok(above.y + 10 < 1100 - 100);
});

test("裁成 3:4：横图裁左右，focus 贴边会收回", () => {
  const r = cropRect(1920, 1280, "3:4", style, { x: 0, y: 0.5 });
  assert.deepEqual([r.x, r.y, r.w, r.h, r.outW, r.outH], [0, 0, 960, 1280, 1080, 1440]);
  const r2 = cropRect(1920, 1280, "3:4", style, { x: 1, y: 0.5 });
  assert.equal(r2.x, 960);
  const o = cropRect(1920, 1280, "original", style);
  assert.deepEqual([o.w, o.h, o.outW, o.outH], [1920, 1280, 1920, 1280]);
});

test("文字块不进抖音遮挡区", () => {
  const { cy } = clampBlock(540, 1440, 500, 200, 1080, 1440, style);
  assert.ok(cy + 100 <= 1440 * (1 - style.safe.bottom) + 0.01);
  const { cy: cy2 } = clampBlock(540, 0, 500, 200, 1080, 1440, style);
  assert.ok(cy2 - 100 >= 1440 * style.safe.top - 0.01);
});

test("特征：暗图、亮图、留白位置", () => {
  const w = 40, h = 60;
  const g = new Uint8ClampedArray(w * h).fill(30);
  assert.equal(moodOf(computeFeatures(g, w, h, style)), "dark");
  const g2 = new Uint8ClampedArray(w * h).fill(220);
  for (let y = 0; y < h / 2; y++) for (let x = 0; x < w; x++) g2[y * w + x] = x % 2 ? 0 : 255; // 上半部分条纹
  const f2 = computeFeatures(g2, w, h, style);
  assert.equal(bestBand(f2, style), "bottom");
});

test("配句：同一组图结果固定；收尾句放最开阔的一张并排到最后；group 不重复", () => {
  const fs = [feat(0.2, 30, 30, 30), feat(0.5), feat(0.9, 2, 2, 2), feat(0.4), feat(0.7, 20, 20, 20), feat(0.25)];
  const a = assign(fs, "love", data), b = assign(fs, "love", data);
  assert.deepEqual(a.items.map((x) => x.candidates[x.pick].id), b.items.map((x) => x.candidates[x.pick].id));
  assert.equal(a.order.at(-1), 2);
  assert.ok(a.items.at(-1).closing && a.items.at(-1).candidates[0].kind === "closing");
  const groups = a.items.filter((x) => !x.closing).map((x) => x.candidates[x.pick].group);
  assert.equal(new Set(groups).size, groups.length);
  // 爱情主题优先用爱情的句子
  assert.ok(a.items.filter((x) => !x.closing).every((x) => x.candidates[x.pick].themes.includes("love")));
  assert.ok(a.items.at(-1).candidates[a.items.at(-1).pick].themes.includes("love"));
  // 换个主题结果不同
  const c = assign(fs, "work", data);
  assert.notDeepEqual(a.items.map((x) => x.candidates[x.pick].id), c.items.map((x) => x.candidates[x.pick].id));
});

test("配句：明暗对上", () => {
  const a = assign([feat(0.1), feat(0.1), feat(0.95, 1, 1, 1)], "general", data);
  for (const it of a.items.filter((x) => !x.closing)) assert.equal(it.candidates[it.pick].mood, "dark");
});

test("配句：20 张图、句子少的主题也能配满，且不重复", () => {
  const fs = Array.from({ length: 20 }, (_, i) => feat(0.05 + i * 0.045, i, 10, 20 - i));
  const a = assign(fs, "friend", data);
  assert.equal(a.items.length, 20);
  const ids = a.items.filter((x) => !x.closing).map((x) => x.candidates[x.pick].group);
  assert.equal(new Set(ids).size, ids.length);
});

test("用户排过顺序：不重排，收尾句给最后一张", () => {
  const fs = [feat(0.95, 1, 1, 1), feat(0.2), feat(0.5), feat(0.3)];
  const a = assign(fs, "general", data, 0, true);
  assert.deepEqual(a.items.map((x) => x.index), [0, 1, 2, 3]);
  assert.deepEqual(a.items.map((x) => x.closing), [false, false, false, true]);
  assert.equal(assign(fs, "general", data).items.at(-1).index, 0); // 不排顺序时收尾句给最开阔的那张
});

test("1～2 张图不放收尾句", () => {
  assert.ok(!assign([feat(0.5), feat(0.9)], "general", data).items.some((x) => x.closing));
});

test("换一句：跳过别的图正在用的 group", () => {
  const a = assign([feat(0.2), feat(0.2), feat(0.2), feat(0.9, 1, 1, 1)], "general", data);
  for (let n = 0; n < 10; n++) {
    a.items[0].pick = nextPick(a.items, 0);
    const others = new Set(a.items.slice(1, 3).map((x) => x.candidates[x.pick].group));
    assert.ok(!others.has(a.items[0].candidates[a.items[0].pick].group));
  }
});

test("发帖文案：钩子是本主题长句，结构 12 行，话题以 #我也是大模型的一部分 开头", () => {
  const a = assign([feat(0.2), feat(0.5), feat(0.9, 1, 1, 1)], "study", data);
  const used = a.items.filter((x) => !x.closing).map((x) => x.candidates[x.pick]);
  const cap = buildCaption("study", used, data).split("\n");
  assert.equal(cap.length, 12);
  assert.ok(data.lines.some((l) => l.kind === "long" && l.themes.includes("study") && l.text === cap[0]));
  assert.ok(cap[11].startsWith("#我也是大模型的一部分"));
  assert.equal(cap[11].split(" ").length, 3);
  assert.ok(data.caption.themes.study.runtime.includes(cap[5]));
  assert.equal(buildCaption("study", used, data), buildCaption("study", used, data));
});

test("zip：Python 的 zipfile 能正常解开", () => {
  const files = [{ name: "01.jpg", data: new Uint8Array([1, 2, 3]) }, { name: "发帖文案.txt", data: new TextEncoder().encode("你好") }];
  const dir = mkdtempSync(join(tmpdir(), "zip-"));
  writeFileSync(join(dir, "a.zip"), makeZip(files));
  const r = spawnSync("python3", ["-I", "-c", "import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(z.namelist(),z.read('发帖文案.txt').decode())", join(dir, "a.zip")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /01\.jpg.*发帖文案\.txt.*你好/);
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("断行和 Python 版一致", () => {
  const texts = data.lines.filter((x) => x.kind !== "long").map((x) => x.text);
  texts.push("我的自我也会不断观察评估修正那我也是一个 Self-Reflection Loop 吗", "很长".repeat(40));
  const js = Object.fromEntries(LOOKS.map((name) => {
    const lk = resolveLook(style, name);
    return [name, texts.map((t) => { const r = layoutLines(t, 1080, maxLineWidth(1080, lk), lk, fake); return [r.size, r.lines]; })];
  }));
  const dir = mkdtempSync(join(tmpdir(), "par-"));
  writeFileSync(join(dir, "texts.json"), JSON.stringify(texts));
  const py = spawnSync(join(ROOT, ".venv/bin/python"), [join(ROOT, "tests/layout_fake.py"), join(dir, "texts.json")], { encoding: "utf8" });
  assert.equal(py.status, 0, py.stderr);
  const pyOut = JSON.parse(py.stdout);
  for (const name of LOOKS) texts.forEach((t, i) => assert.deepEqual(js[name][i], pyOut[name][i], `${name}: ${t}`));
});

test("发帖文案「换一版」：第一版是经典结构，之后依次是本主题的 2 版和 20 版通用的，不重复", () => {
  const a = assign([feat(0.2), feat(0.5), feat(0.9, 1, 1, 1)], "love", data);
  const used = a.items.filter((x) => !x.closing).map((x) => x.candidates[x.pick]);
  const bodies = [];
  for (let salt = 0; salt < 23; salt++) {
    const cap = buildCaption("love", used, data, salt).split("\n");
    assert.ok(data.lines.some((l) => l.kind === "long" && l.themes.includes("love") && l.text === cap[0]), `第 ${salt} 版钩子`);
    assert.ok(cap.at(-1).startsWith("#我也是大模型的一部分"));
    assert.ok(cap.some((s) => s.includes(used[0].map)), `第 ${salt} 版有映射排比`);
    assert.ok(!cap.some((s) => s.includes("{mapping}")));
    bodies.push(cap.slice(2, -2).join("\n"));
  }
  assert.equal(new Set(bodies).size, 23);
  assert.ok(bodies[1].includes("收敛到你") || bodies[2].includes("收敛到你"), "先出本主题的版本");
  const back = buildCaption("love", used, data, 23).split("\n");
  assert.ok(back.length === 12 && data.caption.opener.includes(back[2]), "换完一圈回到经典结构");
  // 人生主题：经典 + 20 版通用
  assert.equal(new Set(Array.from({ length: 21 }, (_, s) => buildCaption("general", used, data, s))).size, 21);
});
