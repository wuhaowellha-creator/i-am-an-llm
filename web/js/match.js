// 按固定规则给图片配句子、写发帖文案。不用任何 AI：只看每张图算出来的亮度、留白，
// 同一组图、同一个主题，每次结果都一样（随机数的种子来自图片本身）。

/** 由字符串得到一个 32 位种子 */
export function hashString(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** 可复现的随机数（mulberry32） */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(arr, rand) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 由像素算特征。gray: 灰度数组（0~255），w/h: 尺寸；rgb 可选，用来算饱和度。
 * 返回 { brightness 0~1, saturation 0~1, bands: {top, center, bottom} 纹理多少 }
 */
export function computeFeatures(gray, w, h, style, rgb = null) {
  let sum = 0;
  for (let i = 0; i < gray.length; i++) sum += gray[i];
  const brightness = sum / gray.length / 255;
  let saturation = 0;
  if (rgb) {
    let s = 0;
    for (let i = 0; i < rgb.length; i += 4) {
      const mx = Math.max(rgb[i], rgb[i + 1], rgb[i + 2]), mn = Math.min(rgb[i], rgb[i + 1], rgb[i + 2]);
      s += mx === 0 ? 0 : (mx - mn) / mx;
    }
    saturation = s / (rgb.length / 4);
  }
  const bands = {};
  for (const [name, cy] of Object.entries(style.bands)) {
    const y0 = Math.max(1, Math.floor((cy - 0.14) * h));
    const y1 = Math.min(h - 1, Math.floor((cy + 0.14) * h));
    let total = 0, n = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const p = gray[y * w + x];
        total += Math.abs(p - gray[y * w + x - 1]) + Math.abs(p - gray[(y - 1) * w + x]);
        n++;
      }
    }
    bands[name] = total / Math.max(n, 1);
  }
  return { brightness, saturation, bands };
}

export function moodOf(f) {
  if (f.brightness < 0.33) return "dark";
  if (f.brightness > 0.55) return "bright";
  return "mid";
}

/** 字默认放哪一段：纹理最少的一段，差不多时优先居中 */
export function bestBand(f, style) {
  const e = { ...f.bands, center: f.bands.center * style.center_bias };
  return ["center", "bottom", "top"].reduce((a, b) => (e[b] < e[a] ? b : a));
}

/** 整组统一的位置：把每张照片上、中、下三段的纹理加起来，取留白最多的一段。所有图的字都放这一段 */
export function groupBand(list, style) {
  const sum = { top: 0, center: 0, bottom: 0 };
  for (const f of list) for (const k of Object.keys(sum)) sum[k] += f.bands[k];
  return bestBand({ bands: sum }, style);
}

/** 开阔程度：亮 + 留白多。用来挑放收尾句的那张 */
export function openness(f) {
  const minBand = Math.min(...Object.values(f.bands));
  return f.brightness * 0.5 + (1 - Math.min(minBand / 40, 1)) * 0.5;
}

const MOOD_NEAR = { dark: ["dark", "mid", "bright"], mid: ["mid", "dark", "bright"], bright: ["bright", "mid", "dark"] };

/** 某张图的候选句子，按优先级排好：本主题同明暗 → 本主题相近明暗 → 人生主题同明暗 → 其余 */
export function candidatesFor(mood, theme, lines, rand) {
  const pool = lines.filter((l) => l.kind === "line");
  const inTheme = pool.filter((l) => l.themes.includes(theme));
  const general = pool.filter((l) => l.themes.includes("general") && !l.themes.includes(theme));
  const out = [];
  for (const src of [inTheme, general]) {
    for (const m of MOOD_NEAR[mood]) out.push(...shuffle(src.filter((l) => l.mood === m), rand));
  }
  return out;
}

export function closingCandidates(theme, lines, rand) {
  const c = lines.filter((l) => l.kind === "closing");
  const own = c.filter((l) => l.themes.includes(theme));
  const general = c.filter((l) => l.themes.includes("general") && !l.themes.includes(theme));
  return [...shuffle(own, rand), ...shuffle(general, rand)];
}

/**
 * 给一组图配句子。features: 每张图的特征（按上传顺序）。
 * 返回 { order: 展示顺序（原下标），items: [{ index, mood, band, candidates, pick, closing }] }
 * 收尾句放在最开阔的那张，并把它排到最后（3 张及以上时）。
 * keepOrder：用户已经手动排过顺序，按传进来的顺序展示，收尾句给最后一张。
 */
export function assign(features, theme, data, salt = 0, keepOrder = false) {
  const lines = data.lines;
  const seed = hashString(theme + "|" + salt + "|" + features.map((f) => [f.brightness, f.bands.top, f.bands.center, f.bands.bottom].map((v) => v.toFixed(3)).join(",")).join(";"));
  const rand = rng(seed);
  const n = features.length;
  let closingIdx = -1;
  if (n >= 3 && keepOrder) {
    closingIdx = n - 1; // 用户自己排过顺序：不动顺序，收尾句放最后一张
  } else if (n >= 3) {
    closingIdx = 0;
    features.forEach((f, i) => { if (openness(f) > openness(features[closingIdx])) closingIdx = i; });
  }
  const order = [...Array(n).keys()].filter((i) => i !== closingIdx);
  if (closingIdx >= 0) order.push(closingIdx);

  const usedGroups = new Set();
  const items = [];
  for (const i of order) {
    const f = features[i];
    const closing = i === closingIdx;
    const candidates = closing ? closingCandidates(theme, lines, rand) : candidatesFor(moodOf(f), theme, lines, rand);
    let pick = closing ? 0 : candidates.findIndex((l) => !usedGroups.has(l.group));
    if (pick < 0) pick = 0;
    if (!closing) usedGroups.add(candidates[pick].group);
    items.push({ index: i, mood: moodOf(f), band: null, candidates, pick, closing });
  }
  return { order, items, seed };
}

/** 换一句：在这张图的候选里往后找一个，跳过别的图正在用的 group */
export function nextPick(items, k) {
  const it = items[k];
  const used = new Set(items.filter((_, j) => j !== k && !items[j].closing).map((x) => x.candidates[x.pick].group));
  for (let step = 1; step <= it.candidates.length; step++) {
    const p = (it.pick + step) % it.candidates.length;
    if (it.closing || !used.has(it.candidates[p].group)) return p;
  }
  return it.pick;
}

const pickOne = (arr, rand) => arr[Math.floor(rand() * arr.length)];

/**
 * 发帖文案。usedLines: 这组图实际用到的句子对象（不含收尾句）。
 * 返回多行字符串：钩子长句 + 8 句 + 话题。
 */
export function buildCaption(theme, usedLines, data, salt = 0) {
  const c = data.caption;
  const rand = rng(hashString("caption|" + theme + "|" + salt + "|" + usedLines.map((l) => l.id).join(",")));
  const t = (c.themes && c.themes[theme]) || {};
  const get = (k) => pickOne(t[k] || c[k], rand);
  const longs = data.lines.filter((l) => l.kind === "long");
  const hookPool = longs.filter((l) => l.themes.includes(theme));
  const hook = pickOne(hookPool.length ? hookPool : longs.filter((l) => l.themes.includes("general")), rand).text;

  const maps = [];
  for (const l of usedLines) if (l.map && !maps.includes(l.map)) maps.push(l.map);
  let mapping = maps.slice(0, c.mapping.pick);
  for (const fb of c.mapping.fallback) if (mapping.length < c.mapping.pick && !mapping.includes(fb)) mapping.push(fb);

  const tags = [...c.hashtags.fixed];
  for (const l of usedLines) {
    if (tags.length >= c.hashtags.fixed.length + c.hashtags.pick) break;
    if (l.tag && !tags.includes(l.tag)) tags.push(l.tag);
  }
  for (const fb of c.hashtags.fallback) if (tags.length < c.hashtags.fixed.length + c.hashtags.pick && !tags.includes(fb)) tags.push(fb);

  const mapLine = mapping.join(c.mapping.joiner) + c.mapping.end;
  // 「换一版」：第 0 版按 skeleton 拼（最经典的那版）；之后依次是本主题的版本、通用版本，一圈换完再回到第 0 版
  const vs = c.versions || [];
  const list = [null, ...vs.filter((v) => theme !== "general" && v.themes.includes(theme)), ...vs.filter((v) => v.themes.includes("general"))];
  const version = list[salt % list.length];
  if (version) {
    return [hook, "", ...version.body.map((s) => (s === "{mapping}" ? mapLine : s)), "", tags.join(" ")].join("\n");
  }
  return [
    hook,
    "",
    get("opener"),
    mapLine,
    get("self"),
    get("runtime"),
    get("fault"),
    get("unfinished"),
    get("relation"),
    get("question"),
    "",
    tags.join(" "),
  ].join("\n");
}
