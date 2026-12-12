// 端到端检查：用 Chrome 调试协议驱动无头浏览器（Node 自带 WebSocket，不需要额外依赖）。
// 用法：node web/tests/e2e.mjs <站点目录，默认 _site> <截图目录，默认 /tmp/iamllm-shots>
//      BASE_URL=https://llm.usehooo.com/ node web/tests/e2e.mjs - /tmp/live-shots   （直接测线上）
// 检查：一打开就有配好的示例 → 上传 8 张照片 → 配句规则 → 换主题、换字样 → 编辑器里拖字、拖画面、换一句 → 下载 zip；
// 全程不能有站外请求、不能有页面报错。
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SITE = resolve(process.argv[2] ?? join(ROOT, "_site"));
const OUT = resolve(process.argv[3] ?? "/tmp/iamllm-shots");
const DL = join(OUT, "downloads");
rmSync(OUT, { recursive: true, force: true });
mkdirSync(DL, { recursive: true });
const CHROME = process.env.CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`;
const SLOW = Number(process.env.SLOW ?? 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * SLOW));

// 静态文件服务
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".woff2": "font/woff2", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8" };
const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = join(SITE, p.endsWith("/") ? p + "index.html" : p);
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
let BASE = process.env.BASE_URL;
if (!BASE) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  BASE = `http://127.0.0.1:${server.address().port}/`;
}

const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(CHROME, [`--remote-debugging-port=${port}`, "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--window-size=1280,900", "about:blank"], { stdio: "ignore" });
let target;
for (let i = 0; i < 60 && !target; i++) {
  await sleep(200);
  try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); } catch { /* 还没起来 */ }
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let seq = 0;
const pending = new Map();
const requests = [];
const errors = [];
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve: ok, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : ok(m.result);
  }
  if (m.method === "Network.requestWillBeSent") requests.push(m.params.request.url);
  if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
});
const send = (method, params = {}) => new Promise((ok, reject) => { const id = ++seq; pending.set(id, { resolve: ok, reject }); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const waitFor = async (expr, what, ms = 20000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms * SLOW) {
    if (await evaluate(expr)) return;
    await sleep(100);
  }
  throw new Error(`等不到：${what}`);
};
const shot = async (name, full = true) => {
  const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: full });
  writeFileSync(join(OUT, name), Buffer.from(r.data, "base64"));
};
const checks = [];
const check = (ok, msg) => { checks.push([ok, msg]); console.log(`${ok ? "✓" : "✗"} ${msg}`); };

try {
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("DOM.enable");
  await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DL });
  await send("Page.navigate", { url: BASE });
  await waitFor("document.querySelectorAll('#themes button').length === 6", "主题按钮");
  await waitFor("window.__iamllm.state.demo && window.__iamllm.state.cards.length === 8", "示例照片配好", 40000);
  await waitFor("document.fonts.check('40px \"IAmLLM Serif\"', '我')", "字体加载");
  const firstScreen = await evaluate(`(() => { const r = document.querySelector('#cards li canvas').getBoundingClientRect();
    return r.top < innerHeight && r.height > 100 && document.getElementById('stageTitle').textContent; })()`);
  check(firstScreen === "示例照片", "一打开首屏就是配好字的示例照片");
  await sleep(300);
  await shot("01-首页.png", false);

  // 上传照片
  const photos = readdirSync(join(ROOT, "examples/photos")).filter((f) => f.endsWith(".jpg")).sort().map((f) => join(ROOT, "examples/photos", f));
  const { root } = await send("DOM.getDocument");
  const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "#file" });
  await send("DOM.setFileInputFiles", { nodeId, files: photos });
  await waitFor(`!window.__iamllm.state.demo && document.querySelectorAll('#cards li').length === ${photos.length}`, "卡片");
  await sleep(300);
  const s1 = await evaluate(`(() => { const s = window.__iamllm.state; return {
    texts: s.cards.map(c => c.text), closing: s.cards.map(c => c.item.closing),
    groups: s.cards.filter(c => !c.item.closing).map(c => c.item.candidates[c.item.pick].group),
    caption: document.getElementById('captionText').value,
    lastIndex: s.cards.at(-1).item.index, sizes: s.cards.map(c => [c.canvas.width, c.canvas.height]) }; })()`);
  check(s1.closing.at(-1) && s1.closing.filter(Boolean).length === 1, "收尾句只有一张，排在最后");
  const bands = await evaluate("window.__iamllm.state.cards.map(c => c.band + '|' + (c.pos ? 'moved' : ''))");
  check(new Set(bands).size === 1, `整组的字在同一个位置（${bands[0]}）`);
  check(new Set(s1.groups).size === s1.groups.length, "同一组里概念不重复");
  check(s1.caption.split("\n").length === 12 && s1.caption.includes("#我也是大模型的一部分"), "发帖文案 12 行、带话题");
  check(s1.sizes.every(([w, h]) => Math.abs(w / h - 0.75) < 0.01), "预览是 3:4 竖图");
  const again = await evaluate("(() => { document.querySelector('#reshuffle').click(); document.querySelector('#reshuffle').click(); return true; })()");
  await sleep(200);
  // 同一组照片重新上传：结果和第一次一样
  await evaluate("window.__iamllm.state.cards[0].marker = 1");
  await send("DOM.setFileInputFiles", { nodeId, files: photos });
  await waitFor(`window.__iamllm.state.cards.length === ${photos.length} && !window.__iamllm.state.cards[0].marker`, "重新上传后卡片重建");
  const s1b = await evaluate("window.__iamllm.state.cards.map(c => c.text)");
  check(again && JSON.stringify(s1b) === JSON.stringify(s1.texts), "同一组照片再传一次，配的句子一样");
  await shot("02-配好了.png");

  // 换主题
  await evaluate("document.querySelector('#themes button[data-theme=love]').click()");
  await sleep(500);
  const s2 = await evaluate("window.__iamllm.state.cards.map(c => ({ t: c.text, themes: c.item.candidates[c.item.pick].themes }))");
  check(s2.every((x) => x.themes.includes("love")), "换成爱情主题后，句子都来自爱情主题");
  // 9:16
  await evaluate("document.querySelector('#aspects button[data-aspect=\"9:16\"]').click()");
  await sleep(500);
  const r916 = await evaluate("window.__iamllm.state.cards.map(c => c.canvas.width / c.canvas.height)");
  check(r916.every((r) => Math.abs(r - 9 / 16) < 0.01), "切到 9:16 全屏");
  await evaluate("document.querySelector('#aspects button[data-aspect=\"3:4\"]').click()");
  await sleep(300);
  // 换字样：三种都能画出来、画出来不一样
  const looks = [];
  for (const lk of ["hand", "label", "film"]) {
    await evaluate(`document.querySelector('#looks button[data-look=${lk}]').click()`);
    await sleep(600);
    looks.push(await evaluate("(() => { const c = window.__iamllm.state.cards[0].canvas; return [window.__iamllm.state.look, c.toDataURL('image/jpeg', 0.5).length, c.toDataURL().slice(-200)]; })()"));
    if (lk !== "film") await shot(`02-字样-${lk}.png`, false);
  }
  check(looks.map((x) => x[0]).join() === "hand,label,film" && new Set(looks.map((x) => x[2])).size === 3, "三种字样都能切换，画出来各不相同");

  // 编辑器：拖字、拖画面、换一句
  await evaluate("document.querySelector('#cards li .shot').click()");
  await waitFor("document.getElementById('editor').open", "编辑器");
  await sleep(300);
  const box = await evaluate(`(() => { const c = document.getElementById('editCanvas').getBoundingClientRect();
    const L = window.__iamllm.state.editLayout; return { x: c.left, y: c.top, w: c.width, h: c.height, cx: L.cx / L.W, cy: L.cy / L.H }; })()`);
  const mouse = async (type, x, y) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
  const drag = async (fx, fy, tx, ty) => {
    await mouse("mousePressed", fx, fy);
    for (let i = 1; i <= 6; i++) await mouse("mouseMoved", fx + ((tx - fx) * i) / 6, fy + ((ty - fy) * i) / 6);
    await mouse("mouseReleased", tx, ty);
    await sleep(100);
  };
  const tx = box.x + box.cx * box.w, ty = box.y + box.cy * box.h;
  await drag(tx, ty, tx, ty - box.h * 0.15);
  const pos = await evaluate("window.__iamllm.state.cards[0].pos");
  check(pos && pos.y < box.cy - 0.05, "拖动文字能移动位置");
  const crop0 = await evaluate("window.__iamllm.state.cards[0].crop.x");
  await drag(box.x + box.w * 0.5, box.y + box.h * 0.92, box.x + box.w * 0.2, box.y + box.h * 0.92);
  const crop1 = await evaluate("window.__iamllm.state.cards[0].crop.x");
  check(crop1 > crop0, "拖动画面能调整裁剪位置");
  const before = await evaluate("document.getElementById('editText').value");
  await evaluate("document.getElementById('editNext').click()");
  const after = await evaluate("document.getElementById('editText').value");
  check(before !== after && after === (await evaluate("window.__iamllm.state.cards[0].text")), "编辑器里换一句");
  await evaluate("(() => { const t = document.getElementById('editText'); t.value = '我的周一也会被会议、需求、消息挤满，那我也超出上下文窗口了吗。'; t.dispatchEvent(new Event('input')); })()");
  await sleep(200);
  await shot("03-编辑器.png", false);
  await evaluate("document.querySelector('#editor button[type=submit]').click()");
  await sleep(200);

  // 下载 zip
  await evaluate("document.getElementById('zipAll').click()");
  let zips = [];
  for (let i = 0; i < 100 && !zips.length; i++) { await sleep(200); zips = readdirSync(DL).filter((f) => f.endsWith(".zip")); }
  check(zips.length === 1, "下载了 zip");
  if (zips.length) {
    const py = spawnSync("python3", ["-I", "-c", `
import zipfile,sys,io,struct
z=zipfile.ZipFile(sys.argv[1]); names=z.namelist(); assert z.testzip() is None
def jpeg_size(b):
    i=2
    while i<len(b):
        m=b[i+1]; l=struct.unpack('>H',b[i+2:i+4])[0]
        if m in (0xC0,0xC1,0xC2): h,w=struct.unpack('>HH',b[i+5:i+9]); return w,h
        i+=2+l
print(names); print(sorted({jpeg_size(z.read(n)) for n in names if n.endswith('.jpg')})); print(z.read('发帖文案.txt').decode().splitlines()[0])
`, join(DL, zips[0])], { encoding: "utf8" });
    console.log(py.stdout.trim());
    check(py.status === 0 && py.stdout.includes("(1080, 1440)") && py.stdout.includes("发帖文案.txt") && py.stdout.includes("08.jpg"), "zip 里有 8 张 1080x1440 的图和发帖文案");
  }
  await waitFor("document.getElementById('done').open", "保存完成弹窗");
  await shot("04-保存完成.png", false);
  await evaluate("document.querySelector('#done button[type=submit]').click()");

  // 保存时从原文件重新读大图：3:4 是 1080x1440，原图比例和原照片一样大（示例照片是 1600 宽）
  const sz34 = await evaluate("(async () => { const b = await window.__iamllm.renderFull(window.__iamllm.state.cards[1]); const m = await createImageBitmap(b); return [m.width, m.height]; })()");
  await evaluate("document.querySelector('#aspects button[data-aspect=original]').click()");
  await sleep(500);
  const szOrig = await evaluate(`(async () => { const s = window.__iamllm.state; const c = s.cards.find(c => c.img.name === '01.jpg');
    const b = await window.__iamllm.renderFull(c); const m = await createImageBitmap(b); return [m.width, m.height, c.img.src.width]; })()`);
  check(sz34[0] === 1080 && sz34[1] === 1440, `3:4 成品是 1080x1440（${sz34}）`);
  check(szOrig[0] === 1600 && szOrig[2] <= 1200, `原图比例的成品是原照片尺寸，页面里只留小预览图（${szOrig}）`);
  await evaluate("document.querySelector('#aspects button[data-aspect=\"3:4\"]').click()");
  await sleep(300);

  // 实况照片：一段视频（iPhone 实况照片存成的视频）+ 一张安卓动态照片 + 两张普通照片
  const FX = join(ROOT, "web/tests/fixtures");
  await send("DOM.setFileInputFiles", { nodeId, files: [photos[0], photos[1], join(FX, "live.mp4"), join(FX, "motion.jpg")] });
  await waitFor("window.__iamllm.state.cards.length === 4 && window.__iamllm.state.images.filter(i => i.video).length === 2", "实况卡片", 30000);
  check(await evaluate("document.querySelectorAll('#cards .live').length === 2"), "视频和动态照片都认成实况，卡片上标了「实况」");
  const liveBands = await evaluate("window.__iamllm.state.cards.map(c => c.band)");
  check(new Set(liveBands).size === 1, "实况和普通照片混在一起，字也在同一个位置");
  const moving = await evaluate(`(async () => { const c = window.__iamllm.state.cards.find(c => c.img.name === 'live.mp4').canvas;
    const px = () => c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    const a = px(); await new Promise(r => setTimeout(r, 800)); const b = px();
    let d = 0; for (let i = 0; i < a.length; i += 40) d += Math.abs(a[i] - b[i]); return d; })()`);
  check(moving > 0, "实况预览在动");
  await shot("08-实况.png", false);
  const rec = await evaluate(`(async () => { const s = window.__iamllm.state;
    const out = [];
    for (const name of ['live.mp4', 'motion.jpg', '01.jpg']) {
      const f = await window.__iamllm.renderFile(s.cards.findIndex(c => c.img.name === name));
      if (!f.type.startsWith('video/')) { out.push({ name: f.name, type: f.type }); continue; }
      const v = document.createElement('video'); v.muted = true; v.src = URL.createObjectURL(f);
      await new Promise((r, j) => { v.onloadedmetadata = r; v.onerror = () => j(new Error('播不了')); });
      let dur = v.duration;
      if (!isFinite(dur)) { v.currentTime = 1e6; await new Promise(r => { v.ontimeupdate = r; }); dur = v.duration; }
      out.push({ name: f.name, type: f.type, w: v.videoWidth, h: v.videoHeight, dur: +dur.toFixed(2) });
    }
    return out; })()`);
  console.log("   ", JSON.stringify(rec));
  check(rec[0].type.startsWith("video/") && rec[0].w === 1080 && rec[0].h === 1440 && rec[0].dur > 1.5 && rec[0].dur < 3,
    `视频导出成 1080x1440 的短视频（${rec[0].name}，${rec[0].dur} 秒）`);
  check(rec[1].type.startsWith("video/") && rec[1].w === 1080, `动态照片导出成视频（${rec[1].name}）`);
  check(rec[2].type === "image/jpeg" && rec[2].name.endsWith(".jpg"), "普通照片照旧是 JPG");

  // 手机尺寸
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(500);
  await shot("05-手机.png");
  await evaluate("window.scrollTo(0, 0)");
  await shot("06-手机首屏.png", false);
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await sleep(300);
  await shot("07-手机暗色.png", false);
  await send("Emulation.setEmulatedMedia", { features: [] });

  const outside = requests.filter((u) => !u.startsWith(BASE) && !u.startsWith("data:") && !u.startsWith("blob:"));
  check(outside.length === 0, `没有站外请求${outside.length ? "：" + outside.join(", ") : ""}`);
  check(errors.length === 0, `页面没有报错${errors.length ? "：" + errors.join(" | ") : ""}`);
} catch (e) {
  check(false, `出错：${e.message}`);
} finally {
  ws.close();
  chrome.kill();
  if (server.listening) server.close();
}
const failed = checks.filter(([ok]) => !ok).length;
console.log(`\n${checks.length - failed}/${checks.length} 通过，截图在 ${OUT}`);
process.exit(failed ? 1 : 0);
