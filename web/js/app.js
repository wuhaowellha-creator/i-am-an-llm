// 页面逻辑。不用任何 AI、不发任何网络请求（除了加载本站的句子库和字体）：
// 照片读进浏览器 → 按亮度和留白配句子 → 用 canvas 打字 → 本地保存。
import { layoutLines, cropRect, clampBlock, normalize } from "./layout.js";
import { assign, nextPick, buildCaption, computeFeatures, bestBand } from "./match.js";
import { makeZip } from "./zip.js";

const FONT = '"IAmLLM Kai"';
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
  watermark: true,
  salt: 0,
  captionSalt: 0,
  images: [], // { name, src: canvas, w, h, features }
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
  syncChips();

  const file = $("file"), drop = $("drop");
  file.addEventListener("change", async () => {
    const files = [...file.files];
    file.value = ""; // 清空，下次选同一批照片也能触发
    await loadFiles(files);
  });
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    loadFiles([...e.dataTransfer.files]);
  });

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
  // 先把字体加载好，canvas 才会用上
  document.fonts.load(`40px ${FONT}`, "我").catch(() => {});
}

function syncChips() {
  document.querySelectorAll("#themes button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.theme === state.theme)));
  document.querySelectorAll("#aspects button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.aspect === state.aspect)));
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

async function loadFiles(files) {
  files = files.filter((f) => f.type.startsWith("image/"));
  if (!files.length) return;
  if (files.length > MAX_FILES) {
    setStatus(`一次最多 ${MAX_FILES} 张，已取前 ${MAX_FILES} 张`);
    files = files.slice(0, MAX_FILES);
  } else {
    setStatus(`正在读取 ${files.length} 张照片…`);
  }
  const images = [];
  for (const f of files) {
    try {
      const r = await readImage(f, PREVIEW_SIDE);
      images.push({ name: f.name, file: f, src: r.canvas, fullW: r.fullW, fullH: r.fullH });
    } catch {
      setStatus(`有一张读不出来：${f.name}（可以换成 JPG 或 PNG）`, true);
    }
  }
  if (!images.length) return;
  await document.fonts.load(`40px ${FONT}`, "我").catch(() => {});
  state.images = images;
  state.salt = 0;
  state.captionSalt = 0;
  rematch();
  if (!$("status").classList.contains("error")) setStatus(files.length < 3 ? "放 3 张以上，最后一张会配上收尾句" : "");
  $("result").hidden = false;
  $("result").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---------- 配句 ----------

function rematch() {
  for (const im of state.images) im.features = featuresOf(im.src, state.aspect);
  const res = assign(state.images.map((im) => im.features), state.theme, state.data, state.salt);
  state.items = res.items;
  state.cards = res.items.map((item) => ({
    img: state.images[item.index],
    item,
    text: item.candidates[item.pick].text,
    pos: null,
    band: bestBand(state.images[item.index].features, state.style),
    scale: 1,
    crop: { x: 0.5, y: 0.5 },
  }));
  renderCards();
  updateCaption();
}

function updateCaption() {
  const used = state.cards.filter((c) => !c.item.closing).map((c) => c.item.candidates[c.item.pick]);
  $("captionText").value = buildCaption(state.theme, used, state.data, state.captionSalt);
}

// ---------- 画 ----------

const measureCtx = document.createElement("canvas").getContext("2d");
const measure = (size) => {
  measureCtx.font = `${size}px ${FONT}`;
  const cache = new Map();
  return (s) => {
    if (!cache.has(s)) cache.set(s, measureCtx.measureText(s).width);
    return cache.get(s);
  };
};

/** 算出这张卡片在成品尺寸下的排版：裁剪区域、字号、行、文字块位置 */
/** src：要画的那张图（预览图或保存时重新读的大图），裁剪比例按它算；成品尺寸和它无关 */
function computeLayout(card, src = card.img.src) {
  const st = state.style;
  const r = cropRect(src.width, src.height, state.aspect, st, card.crop);
  const W = state.style.aspects[state.aspect] ? r.outW : card.img.fullW;
  const H = state.style.aspects[state.aspect] ? r.outH : card.img.fullH;
  const short = Math.min(W, H);
  const maxW = W * (1 - 2 * st.margin_ratio);
  const { size, lines } = layoutLines(card.text, short, maxW, st, measure, card.scale);
  const lh = size * st.line_height;
  const blockH = lh * lines.length;
  const m = measure(size);
  const widest = Math.max(...lines.map(m), 1);
  let cx, cy;
  if (card.pos) { cx = card.pos.x * W; cy = card.pos.y * H; }
  else { cx = W / 2; cy = st.bands[card.band] * H; }
  ({ cx, cy } = clampBlock(cx, cy, widest, blockH, W, H, st));
  return { src, r, W, H, short, size, lines, lh, blockH, widest, cx, cy };
}

/** 画到 canvas 上。canvas 的尺寸决定缩放：成品图用 W×H，预览用更小的尺寸 */
function draw(canvas, card, L = computeLayout(card)) {
  const st = state.style;
  const ctx = canvas.getContext("2d");
  const k = canvas.width / L.W;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(L.src, L.r.x, L.r.y, L.r.w, L.r.h, 0, 0, canvas.width, canvas.height);
  ctx.setTransform(k, 0, 0, k, 0, 0);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;
  ctx.font = `${L.size}px ${FONT}`;
  const stroke = Math.max(2, Math.round(L.size * st.stroke_ratio));
  let y = L.cy - L.blockH / 2 + L.lh / 2;
  for (const line of L.lines) {
    ctx.lineWidth = stroke * 2;
    ctx.strokeStyle = st.stroke;
    ctx.strokeText(line, L.cx, y);
    ctx.fillStyle = st.fill;
    ctx.fillText(line, L.cx, y);
    y += L.lh;
  }
  if (state.watermark) {
    const wm = st.watermark;
    const fs = Math.max(10, Math.round(L.short * wm.ratio));
    const pad = L.short * 0.03;
    ctx.font = `${fs}px ${FONT}`;
    ctx.textAlign = "right";
    ctx.textBaseline = "top";
    ctx.lineWidth = Math.max(1, Math.round(fs / 10)) * 2;
    ctx.strokeStyle = `rgba(0,0,0,${wm.opacity * 0.6})`;
    ctx.strokeText(wm.text, L.W - pad, L.H * st.safe.top + pad);
    ctx.fillStyle = `rgba(255,255,255,${wm.opacity})`;
    ctx.fillText(wm.text, L.W - pad, L.H * st.safe.top + pad);
  }
  return L;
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
    shot.addEventListener("click", () => openEditor(i));
    const bar = document.createElement("div");
    bar.className = "bar";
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
    card.band = b.dataset.pos === "auto" ? bestBand(card.img.features, state.style) : b.dataset.pos;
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
  const big = await readImage(card.img.file, MAX_SIDE);
  const L = computeLayout(card, big.canvas);
  const c = document.createElement("canvas");
  c.width = L.W;
  c.height = L.H;
  draw(c, card, L);
  const blob = await new Promise((resolve) => c.toBlob(resolve, "image/jpeg", 0.92));
  big.canvas.width = big.canvas.height = 0;
  c.width = c.height = 0;
  return blob;
}

const fileName = (i) => `${String(i + 1).padStart(2, "0")}.jpg`;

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
  const blob = await renderFull(state.cards[i]);
  const file = new File([blob], fileName(i), { type: "image/jpeg" });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  downloadBlob(blob, fileName(i));
}

async function withBusy(button, label, fn) {
  const old = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try { await fn(); } finally { button.disabled = false; if (button.textContent === label) button.textContent = old; }
}

async function renderAllFiles() {
  const files = [];
  for (let i = 0; i < state.cards.length; i++) files.push(new File([await renderFull(state.cards[i])], fileName(i), { type: "image/jpeg" }));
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
  await withBusy(btn, "正在生成…", async () => { files = await renderAllFiles(); });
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
    const files = await renderAllFiles();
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
window.__iamllm = { state, normalize, renderFull };

init().catch((e) => setStatus(`页面没加载好：${e.message}，请刷新重试`, true));
