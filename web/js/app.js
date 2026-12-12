// 页面逻辑。不用任何 AI、不发任何网络请求（除了加载本站的句子库和字体）：
// 照片读进浏览器 → 按亮度和留白配句子 → 用 canvas 打字 → 本地保存。
import { layoutLines, cropRect, clampBlock, normalize, resolveLook, maxLineWidth, trackedWidth, units, SCRIM_STOPS, placeWatermark } from "./layout.js";
import { assign, nextPick, buildCaption, computeFeatures, groupBand } from "./match.js";
import { MAX_SECONDS, isVideoFile, videoBlobOf, openVideo, closeVideo, seek, recordMime, recordCanvas } from "./live.js";
import { makeZip } from "./zip.js";

const MAX_SIDE = 2400; // 成品图（原图比例时）长边最多这么大
const PREVIEW_SIDE = 1200; // 页面上一直留在内存里的预览图长边。手机浏览器的画布内存有限，20 张大图会爆

const MAX_FILES = 20;
const UTM = "utm_source=i-am-an-llm&utm_medium=web";

const $ = (id) => document.getElementById(id);
const state = {
  data: null,
  style: null,
  theme: "general",
  aspect: "3:4",
  look: "film",
  demo: false, // 现在显示的是不是示例照片
  watermark: true,
  salt: 0,
  captionSalt: 0,
  images: [], // { name, src: canvas, w, h, features, video?（实况照片 / 视频）, videoBlob? }
  cards: [], // 展示顺序：{ img, item, text, pos, scale, crop }
  items: [],
  editing: -1,
  ready: null, // 已经生成好、等着分享的文件
};

// ---------- 启动 ----------

async function init() {
  document.querySelectorAll("a[data-utm]").forEach((a) => {
    const u = new URL(a.href);
    u.search = `${UTM}&utm_campaign=${a.dataset.utm}`;
    a.href = u.toString();
  });
  const [data, style] = await Promise.all([
    fetch("data/lines.json").then((r) => r.json()),
    fetch("data/style.json").then((r) => r.json()),
  ]);
  state.data = data;
  state.style = style;
  state.aspect = style.default_aspect;
  state.look = style.default_look;

  const themes = $("themes");
  for (const t of data.themes) {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "radio");
    b.dataset.theme = t.id;
    b.textContent = t.name;
    themes.append(b);
  }
  themes.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-theme]");
    if (!b) return;
    state.theme = b.dataset.theme;
    syncChips();
    if (state.images.length) rematch();
  });
  $("aspects").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-aspect]");
    if (!b) return;
    state.aspect = b.dataset.aspect;
    syncChips();
    if (state.images.length) rematch();
  });
  $("looks").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-look]");
    if (!b) return;
    state.look = b.dataset.look;
    syncChips();
    await loadFont();
    drawAll();
  });
  syncChips();

  const file = $("file");
  file.addEventListener("change", async () => {
    const files = [...file.files];
    file.value = ""; // 清空，下次选同一批照片也能触发
    await loadFiles(files);
  });
  // 照片拖到左边的按钮或者右边的放映间都行
  for (const zone of [$("drop"), $("result")]) {
    zone.addEventListener("dragover", (e) => { e.preventDefault(); $("result").classList.add("over"); });
    zone.addEventListener("dragleave", () => $("result").classList.remove("over"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      $("result").classList.remove("over");
      loadFiles([...e.dataTransfer.files]);
    });
  }

  $("reshuffle").addEventListener("click", () => { state.salt++; rematch(); });
  $("watermark").addEventListener("change", (e) => { state.watermark = e.target.checked; drawAll(); });
  $("recaption").addEventListener("click", () => { state.captionSalt++; updateCaption(); });
  $("copyCaption").addEventListener("click", async () => {
    await copyText($("captionText").value);
    flash($("copyCaption"), "已复制");
  });
  $("saveAll").addEventListener("click", saveAll);
  $("zipAll").addEventListener("click", downloadZip);
  setupEditor();
  await loadSamples();
}

const look = () => resolveLook(state.style, state.look);
const fontOf = (lk = look()) => `"${lk.font_family}"`;
/** canvas 只会用已经加载好的字体：画之前先等当前字样的字体加载完 */
const loadFont = () => document.fonts.load(`40px ${fontOf()}`, "我").catch(() => {});

/** 一打开就把示例照片配好放在放映间里，用户一眼就能看到效果；选了自己的照片就换掉 */
async function loadSamples() {
  try {
    const files = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(async (n) => {
      const name = `${String(n).padStart(2, "0")}.jpg`;
      const r = await fetch(`assets/samples/${name}`);
      if (!r.ok) throw new Error(name);
      return new File([await r.blob()], name, { type: "image/jpeg" });
    }));
    if (state.images.length) return; // 示例还没载完用户已经选了自己的照片
    await loadFiles(files, true);
  } catch {
    $("cards").innerHTML = '<li class="loading">点左边「选照片」开始</li>';
  }
}

function syncChips() {
  document.querySelectorAll("#themes button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.theme === state.theme)));
  document.querySelectorAll("#aspects button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.aspect === state.aspect)));
  document.querySelectorAll("#looks button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.look === state.look)));
}

function setStatus(msg, error = false) {
  const s = $("status");
  s.textContent = msg;
  s.classList.toggle("error", error);
}

// ---------- 读图、算特征 ----------

/** 读一张照片，缩到长边不超过 maxSide。返回 { canvas, fullW, fullH }（fullW/H 是按 MAX_SIDE 缩放后的尺寸） */
function readImage(file, maxSide) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const side = Math.max(img.naturalWidth, img.naturalHeight);
      const kFull = Math.min(1, MAX_SIDE / side);
      const k = Math.min(1, maxSide / side);
      const c = document.createElement("canvas");
      c.width = Math.round(img.naturalWidth * k);
      c.height = Math.round(img.naturalHeight * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height); // 浏览器会按 EXIF 方向画
      URL.revokeObjectURL(url);
      resolve({ canvas: c, fullW: Math.round(img.naturalWidth * kFull), fullH: Math.round(img.naturalHeight * kFull) });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(file.name)); };
    img.src = url;
  });
}

function featuresOf(src, aspect) {
  const r = cropRect(src.width, src.height, aspect, state.style);
  const w = 160, h = Math.max(1, Math.round((160 * r.outH) / r.outW));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const gray = new Uint8ClampedArray(w * h);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) gray[j] = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
  return computeFeatures(gray, w, h, state.style, rgba);
}

/** 读一个文件：照片；视频（实况照片导出的）取中间一帧当封面；安卓动态照片用照片本身，再把里面的视频取出来 */
async function readMedia(f) {
  let blob = null;
  try { blob = await videoBlobOf(f); } catch { blob = null; }
  if (isVideoFile(f)) {
    let v;
    try { v = await openVideo(blob); } catch { throw new Error(f.name); }
    await seek(v, Math.min(v.duration || 0, MAX_SECONDS) / 2);
    const side = Math.max(v.videoWidth, v.videoHeight);
    const k = Math.min(1, PREVIEW_SIDE / side), kFull = Math.min(1, MAX_SIDE / side);
    const c = document.createElement("canvas");
    c.width = Math.round(v.videoWidth * k);
    c.height = Math.round(v.videoHeight * k);
    c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
    const even = (n) => Math.max(2, n - (n % 2)); // 视频编码要求宽高是偶数
    return { name: f.name, file: f, src: c, fullW: even(Math.round(v.videoWidth * kFull)), fullH: even(Math.round(v.videoHeight * kFull)), video: v, videoBlob: blob };
  }
  const r = await readImage(f, PREVIEW_SIDE);
  const im = { name: f.name, file: f, src: r.canvas, fullW: r.fullW, fullH: r.fullH };
  if (blob) {
    try { im.video = await openVideo(blob); im.videoBlob = blob; } catch { /* 动态部分播不了就当普通照片 */ }
  }
  return im;
}

async function loadFiles(files, demo = false) {
  files = files.filter((f) => f.type.startsWith("image/") || isVideoFile(f));
  if (!files.length) return;
  if (!demo) state.loading = true;
  if (files.length > MAX_FILES) {
    setStatus(`一次最多 ${MAX_FILES} 张，已取前 ${MAX_FILES} 张`);
    files = files.slice(0, MAX_FILES);
  } else {
    setStatus(`正在读取 ${files.length} 张照片…`);
  }
  const images = [];
  for (const f of files) {
    try {
      images.push(await readMedia(f));
    } catch {
      setStatus(isVideoFile(f) ? `这段视频浏览器播不了：${f.name}（可以在相册里重新导出，或换一个浏览器）`
        : `有一张读不出来：${f.name}（可以换成 JPG 或 PNG）`, true);
    }
  }
  if (!images.length) return;
  if (demo && state.loading) { images.forEach((im) => im.video && closeVideo(im.video)); return; } // 用户自己的照片先到了，示例不要盖掉它
  state.loading = false;
  await loadFont();
  state.images.forEach((im) => im.video && closeVideo(im.video));
  state.images = images;
  state.demo = demo;
  state.salt = 0;
  state.captionSalt = 0;
  rematch();
  $("stageTitle").textContent = demo ? "示例照片" : "你的照片";
  $("stageCount").textContent = `${images.length} 张`;
  if (!$("status").classList.contains("error")) setStatus(!demo && files.length < 3 ? "放 3 张以上，最后一张会配上收尾句" : "");
  // 手机上放映间在下面，选完照片滚过去
  if (!demo && window.matchMedia("(max-width: 760px)").matches) $("result").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---------- 配句 ----------

function rematch() {
  for (const im of state.images) im.features = featuresOf(im.src, state.aspect);
  const res = assign(state.images.map((im) => im.features), state.theme, state.data, state.salt);
  state.band = groupBand(state.images.map((im) => im.features), state.style); // 整组字的位置统一
  state.items = res.items;
  state.cards = res.items.map((item) => ({
    img: state.images[item.index],
    item,
    text: item.candidates[item.pick].text,
    pos: null,
    band: state.band,
    scale: 1,
    crop: { x: 0.5, y: 0.5 },
  }));
  renderCards();
  updateCaption();
  for (const im of state.images) if (im.video) { im.video.loop = true; im.video.play().catch(() => {}); } // 省电模式下不让自动播，就停在封面那一帧
}

function updateCaption() {
  const used = state.cards.filter((c) => !c.item.closing).map((c) => c.item.candidates[c.item.pick]);
  $("captionText").value = buildCaption(state.theme, used, state.data, state.captionSalt);
}

// ---------- 画 ----------

const measureCtx = document.createElement("canvas").getContext("2d");
const measureFor = (font) => (size) => {
  const cache = new Map();
  return (s) => {
    if (!cache.has(s)) {
      measureCtx.font = `${size}px ${font}`;
      cache.set(s, measureCtx.measureText(s).width);
    }
    return cache.get(s);
  };
};

/** 算出这张卡片在成品尺寸下的排版：裁剪区域、字号、行、文字块位置 */
/** src：要画的那张图（预览图或保存时重新读的大图），裁剪比例按它算；成品尺寸和它无关 */
function computeLayout(card, src = card.img.src) {
  const st = state.style;
  const lk = look();
  const font = fontOf(lk);
  const measure = measureFor(font);
  const r = cropRect(src.width, src.height, state.aspect, st, card.crop);
  const W = st.aspects[state.aspect] ? r.outW : card.img.fullW;
  const H = st.aspects[state.aspect] ? r.outH : card.img.fullH;
  const short = Math.min(W, H);
  const { size, lines } = layoutLines(card.text, short, maxLineWidth(W, lk), lk, measure, card.scale);
  const track = (lk.tracking || 0) * size;
  const lh = size * lk.line_height;
  // 贴纸的白底比字高，块的高度按白底算（和 overlay_text.py 一样）
  const blockH = lk.box ? lh * (lines.length - 1) + size * (1 + 2 * lk.box.pad_y) : lh * lines.length;
  const m = measure(size);
  const widths = lines.map((s) => trackedWidth(m, s, track));
  const widest = Math.max(...widths, 1) + (lk.box ? 2 * lk.box.pad_x * size : 0);
  let cx, cy;
  if (card.pos) { cx = card.pos.x * W; cy = card.pos.y * H; }
  else { cx = W / 2; cy = st.bands[card.band] * H; }
  ({ cx, cy } = clampBlock(cx, cy, widest, blockH, W, H, st));
  const video = card.img.video;
  return { src, r, W, H, short, size, lines, widths, track, lh, blockH, widest, cx, cy, lk, font, measure, video };
}

/** 按单位逐个画（字间距），整行以 (cx, y) 为中心 */
function drawLine(ctx, cx, y, line, m, track, dx = 0) {
  let x = cx - trackedWidth(m, line, track) / 2 + dx;
  for (const u of units(line)) {
    ctx.fillText(u, x, y);
    x += m(u) + track;
  }
}

/** 只画投影不画字：字画在画布外面，投影挪回来 */
function drawShadow(ctx, k, lines, ys, cx, m, track, color, blur, dy) {
  const OFF = 100000;
  ctx.save();
  ctx.shadowColor = color;
  ctx.shadowBlur = 2 * blur * k; // canvas 的 shadowBlur ≈ 2σ；它不跟着 transform 缩放
  ctx.shadowOffsetX = -OFF * k;
  ctx.shadowOffsetY = dy * k;
  ctx.fillStyle = "#000";
  lines.forEach((line, i) => drawLine(ctx, cx, ys[i], line, m, track, OFF));
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const rgba = (hex, a) => {
  const h = hex.replace("#", "");
  return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${a})`;
};

/** 画到 canvas 上。canvas 的尺寸决定缩放：成品图用 W×H，预览用更小的尺寸。效果和 overlay_text.py 的 render 一样 */
/** 画底图：实况照片画视频当前这一帧（裁剪区域按封面和视频的尺寸比例换算），其余画照片 */
function drawBase(ctx, canvas, L, v = L.video) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingQuality = "high";
  if (v && v.readyState >= 2 && v.videoWidth) {
    const sx = v.videoWidth / L.src.width, sy = v.videoHeight / L.src.height;
    ctx.drawImage(v, L.r.x * sx, L.r.y * sy, L.r.w * sx, L.r.h * sy, 0, 0, canvas.width, canvas.height);
  } else {
    ctx.drawImage(L.src, L.r.x, L.r.y, L.r.w, L.r.h, 0, 0, canvas.width, canvas.height);
  }
}

// 实况照片的卡片：字先画在一张透明的图层上，视频每出一帧就「底图 + 字」重画一次
const liveCanvases = new Set();
function paintLive(canvas) {
  const ctx = canvas.getContext("2d");
  drawBase(ctx, canvas, canvas._L);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(canvas._layer, 0, 0);
  canvas._t = canvas._L.video.currentTime;
}
function liveLoop() {
  for (const c of liveCanvases) {
    if (!c.isConnected) { liveCanvases.delete(c); continue; }
    if (c._L.video.currentTime !== c._t) paintLive(c);
  }
  requestAnimationFrame(liveLoop);
}
requestAnimationFrame(liveLoop);

function draw(canvas, card, L = computeLayout(card)) {
  const k = canvas.width / L.W;
  if (L.video) {
    const layer = canvas._layer || (canvas._layer = document.createElement("canvas"));
    layer.width = canvas.width;
    layer.height = canvas.height;
    const lctx = layer.getContext("2d");
    lctx.setTransform(k, 0, 0, k, 0, 0);
    drawText(lctx, L, k);
    canvas._L = L;
    liveCanvases.add(canvas);
    paintLive(canvas);
    return L;
  }
  liveCanvases.delete(canvas);
  const ctx = canvas.getContext("2d");
  drawBase(ctx, canvas, L);
  ctx.setTransform(k, 0, 0, k, 0, 0);
  drawText(ctx, L, k);
  return L;
}

/** 字和它周围的一切：暗带、投影、白底、字、署名。ctx 已经按成品尺寸缩放好 */
function drawText(ctx, L, k) {
  const st = state.style, lk = L.lk;

  if (lk.scrim) { // 文字后面一道全宽的暗带，上下渐隐
    const inner = L.blockH / 2, outer = inner + lk.scrim.pad * L.size;
    const top = L.cy - outer, span = 2 * outer;
    const g = ctx.createLinearGradient(0, top, 0, top + span);
    const stops = [];
    for (const [t, a] of SCRIM_STOPS) {
      const d = inner + t * (outer - inner);
      stops.push([(outer - d) / span, a], [(outer + d) / span, a]);
    }
    stops.sort((p, q) => p[0] - q[0]).forEach(([o, a]) => g.addColorStop(Math.min(1, Math.max(0, o)), `rgba(0,0,0,${lk.scrim.alpha * a})`));
    ctx.fillStyle = g;
    ctx.fillRect(0, top, L.W, span);
  }

  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.font = `${L.size}px ${L.font}`;
  const m = L.measure(L.size);
  const y0 = L.cy - L.blockH / 2 + (L.blockH - L.lh * (L.lines.length - 1)) / 2;
  const ys = L.lines.map((_, i) => y0 + i * L.lh);
  if (lk.shadow) { // 两层投影：大而淡的柔光 + 贴着字的一圈
    const sh = lk.shadow;
    drawShadow(ctx, k, L.lines, ys, L.cx, m, L.track, `rgba(0,0,0,${sh.alpha})`, sh.blur * L.size, sh.dy * L.size);
    drawShadow(ctx, k, L.lines, ys, L.cx, m, L.track, `rgba(0,0,0,${sh.tight_alpha})`, sh.tight_blur * L.size, 0);
  }
  if (lk.box) {
    const bx = lk.box;
    ctx.fillStyle = rgba(bx.fill, bx.alpha);
    L.widths.forEach((w, i) => {
      const hw = w / 2 + bx.pad_x * L.size, hh = L.size * (0.5 + bx.pad_y);
      roundRect(ctx, L.cx - hw, ys[i] - hh, 2 * hw, 2 * hh, bx.radius * L.size);
      ctx.fill();
    });
  }
  ctx.fillStyle = lk.fill;
  L.lines.forEach((line, i) => drawLine(ctx, L.cx, ys[i], line, m, L.track));

  if (state.watermark) { // 署名小字：句子正下方（放不下就上方）
    const wm = st.watermark;
    const fs = Math.max(10, Math.round(L.short * wm.ratio));
    const wtrack = wm.tracking * fs;
    const p = placeWatermark(L.cx, L.cy, L.blockH, L.size, fs, L.W, L.H, st);
    ctx.font = `${fs}px ${L.font}`;
    const wmM = L.measure(fs);
    drawShadow(ctx, k, [wm.text], [p.y], p.x, wmM, wtrack, `rgba(0,0,0,${wm.opacity * 0.8})`, fs * 0.15, 0);
    ctx.fillStyle = `rgba(255,255,255,${wm.opacity})`;
    drawLine(ctx, p.x, p.y, wm.text, wmM, wtrack);
  }
}

function sizeCanvas(canvas, L, maxW) {
  const k = Math.min(1, maxW / L.W);
  canvas.width = Math.round(L.W * k);
  canvas.height = Math.round(L.H * k);
}

function renderCards() {
  const list = $("cards");
  list.textContent = "";
  state.cards.forEach((card, i) => {
    const li = document.createElement("li");
    li.className = "card";
    const shot = document.createElement("button");
    shot.type = "button";
    shot.className = "shot";
    shot.setAttribute("aria-label", `编辑第 ${i + 1} 张`);
    const canvas = document.createElement("canvas");
    shot.append(canvas);
    const num = document.createElement("span");
    num.className = "num";
    num.textContent = String(i + 1).padStart(2, "0");
    shot.append(num);
    if (card.item.closing) {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = "收尾";
      shot.append(tag);
    }
    if (card.img.video) {
      const live = document.createElement("span");
      live.className = "live";
      live.textContent = "实况";
      shot.append(live);
    }
    shot.addEventListener("click", () => openEditor(i));
    const bar = document.createElement("div");
    bar.className = "bar2";
    const next = document.createElement("button");
    next.type = "button";
    next.textContent = "换一句";
    next.addEventListener("click", () => { swapLine(i); drawCard(i); updateCaption(); });
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "编辑";
    edit.addEventListener("click", () => openEditor(i));
    bar.append(next, edit);
    li.append(shot, bar);
    list.append(li);
    card.canvas = canvas;
    drawCard(i);
  });
}

function drawCard(i) {
  invalidateReady();
  const card = state.cards[i];
  const L = computeLayout(card);
  sizeCanvas(card.canvas, L, 540);
  draw(card.canvas, card, L);
}

function drawAll() {
  state.cards.forEach((_, i) => drawCard(i));
  if (state.editing >= 0) drawEditor();
}

function invalidateReady() {
  if (!state.ready) return;
  state.ready = null;
  $("saveAll").textContent = "保存全部";
}

function swapLine(i) {
  const card = state.cards[i];
  card.item.pick = nextPick(state.items, i);
  card.text = card.item.candidates[card.item.pick].text;
}

// ---------- 编辑 ----------

function setupEditor() {
  const dlg = $("editor"), canvas = $("editCanvas");
  dlg.addEventListener("close", () => { state.editing = -1; });
  $("editText").addEventListener("input", (e) => {
    const card = state.cards[state.editing];
    card.text = e.target.value;
    drawEditor();
    drawCard(state.editing);
  });
  $("editNext").addEventListener("click", () => {
    swapLine(state.editing);
    $("editText").value = state.cards[state.editing].text;
    drawEditor();
    drawCard(state.editing);
    updateCaption();
  });
  const scaleBy = (f) => {
    const card = state.cards[state.editing];
    card.scale = Math.min(1.6, Math.max(0.6, +(card.scale * f).toFixed(3)));
    drawEditor();
    drawCard(state.editing);
  };
  $("editSmaller").addEventListener("click", () => scaleBy(1 / 1.1));
  $("editBigger").addEventListener("click", () => scaleBy(1.1));
  $("editPos").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-pos]");
    if (!b) return;
    const card = state.cards[state.editing];
    card.pos = null;
    card.band = b.dataset.pos === "auto" ? state.band : b.dataset.pos;
    drawEditor();
    drawCard(state.editing);
  });
  $("editSave").addEventListener("click", () => saveOne(state.editing));

  // 拖动：按在文字上移动文字，按在别处移动裁剪位置
  let drag = null;
  const toImage = (e) => {
    const rect = canvas.getBoundingClientRect();
    const L = state.editLayout;
    return { x: ((e.clientX - rect.left) / rect.width) * L.W, y: ((e.clientY - rect.top) / rect.height) * L.H };
  };
  canvas.addEventListener("pointerdown", (e) => {
    const card = state.cards[state.editing];
    const L = state.editLayout;
    const p = toImage(e);
    const onText = Math.abs(p.x - L.cx) <= L.widest / 2 + L.size * 0.5 && Math.abs(p.y - L.cy) <= L.blockH / 2 + L.size * 0.5;
    drag = { mode: onText ? "text" : "crop", start: p, cx: L.cx, cy: L.cy, crop: { ...card.crop }, L };
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add("dragging");
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const card = state.cards[state.editing];
    const p = toImage(e);
    const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    if (drag.mode === "text") {
      card.pos = { x: (drag.cx + dx) / drag.L.W, y: (drag.cy + dy) / drag.L.H };
    } else {
      const src = card.img.src, r = drag.L.r;
      card.crop = {
        x: Math.min(1, Math.max(0, drag.crop.x - (dx * (r.w / drag.L.W)) / src.width)),
        y: Math.min(1, Math.max(0, drag.crop.y - (dy * (r.h / drag.L.H)) / src.height)),
      };
      // 拖到边以后 focus 继续变也没用：收回到实际生效的位置
      const nr = cropRect(src.width, src.height, state.aspect, state.style, card.crop);
      card.crop = { x: (nr.x + nr.w / 2) / src.width, y: (nr.y + nr.h / 2) / src.height };
    }
    drawEditor();
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    canvas.classList.remove("dragging");
    drawCard(state.editing);
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
}

function openEditor(i) {
  state.editing = i;
  $("editText").value = state.cards[i].text;
  $("editor").showModal();
  drawEditor();
}

function drawEditor() {
  const card = state.cards[state.editing];
  const canvas = $("editCanvas");
  const L = computeLayout(card);
  sizeCanvas(canvas, L, 1080);
  state.editLayout = draw(canvas, card, L);
}

// ---------- 保存 ----------

/** 保存时从原文件重新读一张大图，画完就释放 */
async function renderFull(card) {
  // 视频没有大图可读，用封面那一帧；动态照片用照片本身
  const big = isVideoFile(card.img.file) ? null : await readImage(card.img.file, MAX_SIDE);
  const L = computeLayout(card, big ? big.canvas : card.img.src);
  L.video = null; // 静态图
  const c = document.createElement("canvas");
  c.width = L.W;
  c.height = L.H;
  draw(c, card, L);
  const blob = await new Promise((resolve) => c.toBlob(resolve, "image/jpeg", 0.92));
  if (big) big.canvas.width = big.canvas.height = 0;
  c.width = c.height = 0;
  return blob;
}

/** 实况照片：从头播一遍视频，每帧打上字，录成视频（另开一个视频元素，不影响页面上的预览） */
async function renderLive(card) {
  const mime = recordMime();
  if (!mime) return null;
  const L = computeLayout(card);
  const k = Math.min(1, 1920 / Math.max(L.W, L.H)); // 原图比例时太大的视频手机录不动
  const even = (n) => Math.max(2, Math.round(n) - (Math.round(n) % 2));
  const c = document.createElement("canvas");
  c.width = even(L.W * k);
  c.height = even(L.H * k);
  const layer = document.createElement("canvas");
  layer.width = c.width;
  layer.height = c.height;
  const lctx = layer.getContext("2d");
  const kk = c.width / L.W;
  lctx.setTransform(kk, 0, 0, kk, 0, 0);
  drawText(lctx, L, kk);
  const v = await openVideo(card.img.videoBlob, false);
  const ctx = c.getContext("2d");
  try {
    return await recordCanvas(c, v, (frame) => {
      drawBase(ctx, c, L, frame);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(layer, 0, 0);
    }, mime);
  } finally {
    closeVideo(v);
    c.width = c.height = layer.width = layer.height = 0;
  }
}

/** 第 i 张的成品文件：实况照片是视频（MP4，浏览器不支持就是 WebM），其余是 JPG */
async function renderFile(i) {
  const card = state.cards[i];
  if (card.img.video) {
    try {
      const blob = await renderLive(card);
      if (blob?.size) {
        const ext = blob.type.includes("mp4") ? "mp4" : "webm";
        return new File([blob], fileName(i, ext), { type: blob.type.split(";")[0] });
      }
    } catch { /* 录不了就退回静态图 */ }
    setStatus("这个浏览器录不了视频，实况照片先存成了静态图（手机上用 Safari 或 Chrome 试试）", true);
  }
  return new File([await renderFull(card)], fileName(i), { type: "image/jpeg" });
}

const fileName = (i, ext = "jpg") => `${String(i + 1).padStart(2, "0")}.${ext}`;

function downloadBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function saveOne(i) {
  let file;
  await withBusy($("editSave"), state.cards[i].img.video ? "正在录视频…" : "正在生成…", async () => { file = await renderFile(i); });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  downloadBlob(file, file.name);
}

async function withBusy(button, label, fn) {
  const old = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try { await fn(); } finally { button.disabled = false; button.textContent = old; }
}

async function renderAllFiles(button) {
  const files = [];
  const n = state.cards.length;
  for (let i = 0; i < n; i++) {
    if (button && state.cards[i].img.video) button.textContent = `正在录第 ${i + 1}/${n} 张（实况）…`;
    files.push(await renderFile(i));
  }
  return files;
}

/**
 * 手机上用系统分享（可以直接存到相册）；电脑上下载 zip。
 * 系统分享必须在点击后马上调用，生成大图又要时间，所以分两步：先生成，再点一次分享。
 */
async function saveAll() {
  const btn = $("saveAll");
  copyText($("captionText").value);
  if (state.ready) {
    const files = state.ready;
    try {
      await navigator.share({ files });
      state.ready = null;
      btn.textContent = "保存全部";
      showDone(files.length);
    } catch (e) {
      if (e.name !== "AbortError") { await zipAndDownload(files); showDone(files.length); }
    }
    return;
  }
  let files;
  await withBusy(btn, "正在生成…", async () => { files = await renderAllFiles(btn); });
  if (navigator.canShare?.({ files })) {
    state.ready = files;
    btn.textContent = "生成好了，点这里存到相册";
    return;
  }
  await zipAndDownload(files);
  showDone(files.length);
}

async function downloadZip() {
  copyText($("captionText").value);
  await withBusy($("zipAll"), "正在打包…", async () => {
    const files = await renderAllFiles($("zipAll"));
    await zipAndDownload(files);
    showDone(files.length);
  });
}

async function zipAndDownload(files) {
  const entries = [];
  for (const f of files) entries.push({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) });
  entries.push({ name: "发帖文案.txt", data: new TextEncoder().encode($("captionText").value + "\n") });
  downloadBlob(new Blob([makeZip(entries)], { type: "application/zip" }), "我也是大模型.zip");
}

function showDone(n) {
  $("doneTitle").textContent = `${n} 张图保存好了`;
  $("done").showModal();
}

// ---------- 小工具 ----------

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = $("captionText");
    t.select();
    document.execCommand("copy");
  }
}

function flash(button, msg) {
  const old = button.textContent;
  button.textContent = msg;
  setTimeout(() => { button.textContent = old; }, 1500);
}

// 给测试用：不经过界面直接取当前状态
window.__iamllm = { state, normalize, renderFull, renderFile };

init().catch((e) => setStatus(`页面没加载好：${e.message}，请刷新重试`, true));
