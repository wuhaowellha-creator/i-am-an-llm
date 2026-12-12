// 断行和字号：和 skills/i-am-an-llm/scripts/overlay_text.py 的 layout_lines 是同一套规则。
// 每个逗号分句单独一行，先求两行、最多三行；只在自然停顿处断（「，」「、」「也会」后、「也是」前）；
// 放不下先缩字号；实在不行才在词中间断；行尾的逗号、顿号去掉。

export const SOFT_AFTER = ["也会", "也想", "也在"];
export const SOFT_BEFORE = ["也是"];

const isWordChar = (ch) => /^[A-Za-z0-9\-_.']$/.test(ch);
const NO_START = "，。、；：？！）》」』”’,.;:?!)";

function breakPoints(text) {
  const pts = [];
  for (let i = 1; i < text.length; i++) {
    const a = text[i - 1], b = text[i];
    if (isWordChar(a) && isWordChar(b)) continue;
    if (NO_START.includes(b)) continue;
    pts.push(i);
  }
  return pts;
}

function wrapGreedy(text, widthOf, maxW) {
  const lines = [];
  let cur = "";
  for (const ch of text) {
    if (cur && widthOf(cur + ch) > maxW) {
      let cut = cur.length;
      const bp = new Set(breakPoints(cur + ch));
      while (cut > 0 && !bp.has(cut)) cut--;
      if (cut === 0) cut = cur.length;
      lines.push(cur.slice(0, cut).trimEnd());
      cur = cur.slice(cut).trimStart() + ch;
    } else {
      cur += ch;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function wrapBalanced(text, widthOf, maxW) {
  const total = widthOf(text);
  if (total <= maxW) return [text];
  const k = Math.ceil(total / maxW);
  let lines = null;
  for (const limit of [(total / k) * 1.08, (total / k) * 1.2, maxW]) {
    lines = wrapGreedy(text, widthOf, Math.min(limit, maxW));
    if (lines.length <= k) break;
  }
  let limit = maxW;
  while (lines.length >= 2 && lines[lines.length - 1].trim().length < 3 && limit > maxW * 0.6) {
    limit *= 0.95;
    const trial = wrapGreedy(text, widthOf, limit);
    if (trial.length <= lines.length && trial[trial.length - 1].trim().length >= 3) lines = trial;
  }
  return lines;
}

function findAll(s, w) {
  const out = [];
  let i = s.indexOf(w);
  while (i >= 0) { out.push(i); i = s.indexOf(w, i + 1); }
  return out;
}

export function cleanCuts(seg) {
  const cuts = new Set();
  [...seg].forEach((ch, i) => { if (ch === "、") cuts.add(i + 1); });
  for (const w of SOFT_AFTER) for (const i of findAll(seg, w)) cuts.add(i + w.length);
  for (const w of SOFT_BEFORE) for (const i of findAll(seg, w)) cuts.add(i);
  return [...cuts].filter((c) => c > 0 && c < seg.length).sort((a, b) => a - b);
}

function partition(seg, cuts, widthOf, maxW) {
  const pos = [0, ...cuts, seg.length];
  const best = new Array(pos.length).fill(null);
  best[0] = { n: 0, spread: 0, lines: [] };
  for (let j = 1; j < pos.length; j++) {
    for (let i = 0; i < j; i++) {
      if (!best[i]) continue;
      const piece = seg.slice(pos[i], pos[j]).trim();
      if (widthOf(piece) > maxW) continue;
      const lines = [...best[i].lines, piece];
      const ws = lines.map(widthOf);
      const cand = { n: lines.length, spread: Math.max(...ws) - Math.min(...ws), lines };
      if (!best[j] || cand.n < best[j].n || (cand.n === best[j].n && cand.spread < best[j].spread)) best[j] = cand;
    }
  }
  return best[pos.length - 1] ? best[pos.length - 1].lines : null;
}

const segments = (text) => text.split(/(?<=[，,；;])/).map((x) => x.trim()).filter(Boolean);

function wrapClean(text, widthOf, maxW) {
  const out = [];
  for (const seg of segments(text)) {
    const lines = partition(seg, cleanCuts(seg), widthOf, maxW);
    if (!lines) return null;
    out.push(...lines);
  }
  return out;
}

function wrapAny(text, widthOf, maxW) {
  const out = [];
  for (const seg of segments(text)) {
    out.push(...(partition(seg, cleanCuts(seg), widthOf, maxW) || wrapBalanced(seg, widthOf, maxW)));
  }
  return out;
}

export function normalize(text, style) {
  let t = text.split(/\s+/).filter(Boolean).join(" ");
  const strip = style.strip_trailing || "";
  while (t && strip.includes(t[t.length - 1])) t = t.slice(0, -1);
  return t;
}

const UNIT_RE = /[A-Za-z0-9\-_.' ]+|[\s\S]/gu;

/** 排字的最小单位：一个汉字或标点算一个，连着的英文、数字、空格算一个（英文单词里不加字间距） */
export const units = (s) => s.match(UNIT_RE) || [];

/** 加了字间距以后的宽度：各单位宽度之和 + 字间距 ×（单位数 - 1） */
export function trackedWidth(widthOf, s, track) {
  const us = units(s);
  let w = 0;
  for (const u of us) w += widthOf(u);
  return w + track * Math.max(0, us.length - 1);
}

/** 把一种字样的参数和通用参数合在一起（和 overlay_text.py 的 resolve_look 一样） */
export function resolveLook(style, name) {
  name = name || style.default_look;
  const { looks, ...common } = style;
  return { ...common, ...looks[name], id: name };
}

export const maxLineWidth = (W, look) => W * (look.max_width ?? 1 - 2 * look.margin_ratio);

/**
 * @param {string} text
 * @param {number} shortSide 成品图短边（像素）
 * @param {number} maxW 一行最宽多少像素
 * @param {object} look resolveLook() 合并好的一种字样
 * @param {(size:number)=>(s:string)=>number} measure 给定字号，返回量宽度的函数（不含字间距）
 * @returns {{size:number, lines:string[]}}
 */
export function layoutLines(text, shortSide, maxW, look, measure, scale = 1) {
  const base = Math.max(8, Math.round(shortSide * look.font_ratio * scale));
  const minSize = Math.max(8, Math.round(shortSide * look.min_font_ratio * scale));
  const maxLines = look.max_lines ?? 2;
  const tracking = look.tracking || 0;
  text = normalize(text, look);
  const sizes = [];
  for (let s = base; s > minSize; s = Math.floor(s * 0.95)) sizes.push(s);
  sizes.push(minSize);
  const width = (size) => { const w0 = measure(size); return (s) => trackedWidth(w0, s, tracking * size); };
  // 每个逗号分句单独一行；先找两行能排下的字号（放不下就缩小字号），实在不行才排三行
  for (const limit of [...new Set([Math.min(2, maxLines), maxLines])].sort((a, b) => a - b)) {
    for (const size of sizes) {
      const lines = wrapClean(text, width(size), maxW);
      if (lines && lines.length <= limit) return { size, lines: stripLineEnds(lines) };
    }
  }
  for (const size of sizes) {
    const lines = wrapAny(text, width(size), maxW);
    if (lines.length <= maxLines) return { size, lines: stripLineEnds(lines) };
  }
  return { size: minSize, lines: stripLineEnds(wrapAny(text, width(minSize), maxW)) };
}

/** 换行的地方已经停顿了，行尾的逗号、顿号是多余的，去掉（和 overlay_text.py 一样） */
export function stripLineEnds(lines) {
  return lines.map((s) => s.replace(/[，,、；;]+$/u, "").trimEnd() || s);
}

/** 文字后面那道暗带在第 y 行的不透明度（和 overlay_text.py 的 scrim_alpha 同一条折线） */
export const SCRIM_STOPS = [[0, 1], [0.25, 0.85], [0.5, 0.5], [0.75, 0.15], [1, 0]];

/** 署名小字的中心：文字块正下方；下面放不下（会进抖音遮挡区）就放上方 */
export function placeWatermark(cx, cy, blockH, size, wmSize, W, H, style) {
  const gap = size * style.watermark.gap;
  const below = cy + blockH / 2 + gap + wmSize / 2;
  if (below + wmSize / 2 <= H * (1 - style.safe.bottom)) return { x: cx, y: below };
  return { x: cx, y: cy - blockH / 2 - gap - wmSize / 2 };
}

/** 裁成目标比例时，原图上要取的那一块（focus 是保留区域中心，0~1）。 */
export function cropRect(srcW, srcH, aspect, style, focus = { x: 0.5, y: 0.5 }) {
  const target = style.aspects[aspect];
  if (!target) return { x: 0, y: 0, w: srcW, h: srcH, outW: srcW, outH: srcH };
  const [tw, th] = target;
  let cw, ch;
  if (srcW / srcH > tw / th) { cw = Math.round((srcH * tw) / th); ch = srcH; }
  else { cw = srcW; ch = Math.round((srcW * th) / tw); }
  const x = Math.min(Math.max(Math.round(focus.x * srcW - cw / 2), 0), srcW - cw);
  const y = Math.min(Math.max(Math.round(focus.y * srcH - ch / 2), 0), srcH - ch);
  return { x, y, w: cw, h: ch, outW: tw, outH: th };
}

/** 文字块中心：贴边和抖音遮挡区都会被收回来。返回像素坐标。 */
export function clampBlock(cx, cy, widest, blockH, W, H, style) {
  cx = widest < W ? Math.min(Math.max(cx, widest / 2 + 1), W - widest / 2 - 1) : W / 2;
  const top = H * style.safe.top, bottom = H * (1 - style.safe.bottom);
  cy = bottom - top >= blockH ? Math.min(Math.max(cy, top + blockH / 2), bottom - blockH / 2) : H / 2;
  return { cx, cy };
}
