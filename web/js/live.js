// 实况照片 / 动态照片 / 短视频：读进来、拿一帧、导出成视频。
// iPhone 实况照片在网页里只能拿到静态那张，要先在相册里「分享 → 存储为视频」再选视频；
// 安卓「动态照片」是一张 JPG 后面接一段 MP4，直接选就行（这里把 MP4 取出来）。

export const MAX_SECONDS = 10; // 实况照片一般 3 秒左右；长视频只取前 10 秒
const VIDEO_RE = /\.(mov|mp4|m4v|webm)$/i;

export const isVideoFile = (f) => f.type.startsWith("video/") || VIDEO_RE.test(f.name);

/** 动态照片里 MP4 的开头位置（JPG 结束标记之后的 ftyp 盒子），没有返回 -1。和 overlay_text.py 的 motion_photo_offset 一样 */
export function motionPhotoOffset(bytes) {
  let i = indexOf(bytes, [0xff, 0xd9], 0);
  while (i !== -1) {
    const j = indexOf(bytes, [0x66, 0x74, 0x79, 0x70], i); // "ftyp"
    if (j < 4) return -1;
    const size = ((bytes[j - 4] << 24) | (bytes[j - 3] << 16) | (bytes[j - 2] << 8) | bytes[j - 1]) >>> 0;
    const brandOk = [4, 5, 6, 7].every((d) => bytes[j + d] !== undefined && bytes[j + d] < 0x80);
    if (size >= 8 && size <= 64 && brandOk) return j - 4;
    i = j + 4;
  }
  return -1;
}

function indexOf(bytes, pat, from) {
  outer: for (let i = from; i <= bytes.length - pat.length; i++) {
    for (let k = 0; k < pat.length; k++) if (bytes[i + k] !== pat[k]) continue outer;
    return i;
  }
  return -1;
}

/** 这个文件里的动态部分：视频文件本身，或动态照片里藏着的 MP4。没有返回 null */
export async function videoBlobOf(file) {
  if (isVideoFile(file)) return file;
  if (!/jpe?g$/i.test(file.type) && !/\.jpe?g$/i.test(file.name)) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const off = motionPhotoOffset(bytes);
  return off < 0 ? null : new Blob([bytes.subarray(off)], { type: "video/mp4" });
}

let shelf; // 视频元素放在页面里（看不见）：iOS 上不在页面里的视频有时不出画面
/** 打开一段视频（静音、循环、行内播放），能取到画面了才返回；播不了就报错 */
export function openVideo(blob, loop = true) {
  if (!shelf) {
    shelf = document.createElement("div");
    shelf.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none";
    document.body.append(shelf);
  }
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.muted = true;
    v.defaultMuted = true;
    v.playsInline = true;
    v.setAttribute("playsinline", "");
    v.setAttribute("muted", "");
    v.loop = loop;
    v.preload = "auto";
    const url = URL.createObjectURL(blob);
    const fail = () => { clearTimeout(timer); v.remove(); URL.revokeObjectURL(url); reject(new Error("video")); };
    const timer = setTimeout(fail, 15000);
    v.addEventListener("loadeddata", () => { clearTimeout(timer); resolve(v); }, { once: true });
    v.addEventListener("error", fail, { once: true });
    v.src = url;
    shelf.append(v);
  });
}

export function closeVideo(v) {
  v.pause();
  URL.revokeObjectURL(v.src);
  v.removeAttribute("src");
  v.load();
  v.remove();
}

export function seek(v, t) {
  return new Promise((resolve) => {
    if (Math.abs(v.currentTime - t) < 0.01 && v.readyState >= 2) return resolve();
    const done = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(done, 3000);
    v.addEventListener("seeked", done, { once: true });
    v.currentTime = t;
  });
}

/** 浏览器能录成什么格式：优先 MP4（手机相册、抖音都认），不行用 WebM；都不支持返回 null */
export function recordMime() {
  if (typeof MediaRecorder === "undefined" || !HTMLCanvasElement.prototype.captureStream) return null;
  return ["video/mp4;codecs=avc1.640028", "video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm"]
    .find((t) => MediaRecorder.isTypeSupported(t)) ?? null;
}

/**
 * 把视频从头播一遍，每一帧用 paint(视频) 画到 canvas 上，同时录下来。返回录好的 Blob。
 * 录制是实时的：3 秒的实况照片要 3 秒左右。
 */
export async function recordCanvas(canvas, v, paint, mime) {
  v.loop = false;
  await seek(v, 0);
  paint(v);
  const stream = canvas.captureStream(30);
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise((resolve) => { rec.onstop = resolve; });
  rec.start(250);
  const end = Math.min(v.duration || MAX_SECONDS, MAX_SECONDS);
  await new Promise((resolve, reject) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const tick = () => {
      if (done) return;
      paint(v);
      if (v.ended || v.currentTime >= end) return finish();
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(tick);
      else requestAnimationFrame(tick);
    };
    v.addEventListener("ended", () => { paint(v); finish(); }, { once: true });
    setTimeout(finish, (end + 5) * 1000); // 兜底：播放卡住也要结束
    v.play().then(tick, reject);
  });
  v.pause();
  rec.stop();
  await stopped;
  stream.getTracks().forEach((t) => t.stop());
  return new Blob(chunks, { type: rec.mimeType || mime });
}
