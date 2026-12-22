chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ---- Figure images for the tutor ----
// The side panel asks for the page's figure images here. They are downloaded by this worker (host_permissions <all_urls> lets it read
// any image without tainting a canvas), shrunk so the long edge is at most 1568 px, and returned as JPEG base64. SVG, <canvas>, blob:
// and failed downloads fall back to a screenshot of the visible tab cropped to the figure. Nothing is stored, here or anywhere.
const FIG_MAX_EDGE = 1568, FIG_MAX_BYTES = 3.5 * 1024 * 1024, FIG_MAX_DOWNLOAD = 25 * 1024 * 1024;

function fitSize(w, h, max) {
  const k = Math.min(1, max / Math.max(w, h, 1));
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

// Crop box (in screenshot pixels) for a figure at viewport rect {x,y,w,h}. null when less than half of it is on screen.
function cropBox(r, vw, vh, bmpW) {
  const k = bmpW / Math.max(vw, 1);
  const x0 = Math.max(0, r.x), y0 = Math.max(0, r.y), x1 = Math.min(vw, r.x + r.w), y1 = Math.min(vh, r.y + r.h);
  if (x1 <= x0 || y1 <= y0 || (x1 - x0) * (y1 - y0) < 0.5 * r.w * r.h) return null;
  return { sx: Math.round(x0 * k), sy: Math.round(y0 * k), sw: Math.max(1, Math.round((x1 - x0) * k)), sh: Math.max(1, Math.round((y1 - y0) * k)) };
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function encodeJpeg(bitmap, sx, sy, sw, sh) {
  for (const [edge, quality] of [[FIG_MAX_EDGE, 0.85], [1100, 0.7], [800, 0.6]]) {
    const { w, h } = fitSize(sw, sh, edge);
    const c = new OffscreenCanvas(w, h), g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); // JPEG has no alpha: transparent diagrams go on white, not black
    g.drawImage(bitmap, sx, sy, sw, sh, 0, 0, w, h);
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality });
    if (blob.size <= FIG_MAX_BYTES) return { media_type: 'image/jpeg', data: bytesToBase64(new Uint8Array(await blob.arrayBuffer())) };
  }
  throw new Error('image too large after shrinking');
}

async function fetchFigure(im) {
  if (!im.src || im.svg) throw new Error('needs a screenshot');
  const res = await fetch(im.src, { credentials: 'include' });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  const blob = await res.blob();
  if (blob.size > FIG_MAX_DOWNLOAD) throw new Error('image too large to download');
  if (/svg/i.test(blob.type)) throw new Error('needs a screenshot');
  const bmp = await createImageBitmap(blob);
  try { return await encodeJpeg(bmp, 0, 0, bmp.width, bmp.height); } finally { bmp.close?.(); }
}

let shot = null; // one screenshot per request, shared by every figure that needs it
async function captureFigure(im, tabId, windowId) {
  if (im.frame) throw new Error('figure is inside a frame and cannot be captured');
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) throw new Error('the tab is not visible');
  shot ||= createImageBitmap(await (await fetch(await chrome.tabs.captureVisibleTab(windowId, { format: 'png' }))).blob());
  const bmp = await shot, box = cropBox(im, im.vw, im.vh, bmp.width);
  if (!box) throw new Error('figure is not on screen (scroll to it)');
  return encodeJpeg(bmp, box.sx, box.sy, box.sw, box.sh);
}

async function prepareFigures({ images = [], tabId, windowId }) {
  shot = null;
  const out = [], failed = [];
  for (const im of images.slice(0, 3)) {
    try { out.push(await fetchFigure(im)); continue; } catch (e) { var why = e.message; }
    try { out.push(await captureFigure(im, tabId, windowId)); } catch (e) { failed.push(`${im.alt || im.kind}: ${why === 'needs a screenshot' ? e.message : `${why}; ${e.message}`}`); }
  }
  shot = null;
  return { images: out, failed };
}

// Whole visible tab as one JPEG, for the "Screenshot" button. Memory only.
async function screenshotTab({ windowId }) {
  const bmp = await createImageBitmap(await (await fetch(await chrome.tabs.captureVisibleTab(windowId, { format: 'png' }))).blob());
  try { return await encodeJpeg(bmp, 0, 0, bmp.width, bmp.height); } finally { bmp.close?.(); }
}
// Any pasted or dropped image (data URL) shrunk the same way.
async function shrinkImage({ dataUrl }) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  try { return await encodeJpeg(bmp, 0, 0, bmp.width, bmp.height); } finally { bmp.close?.(); }
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'ascend:screenshot' || msg?.type === 'ascend:shrink') {
    (msg.type === 'ascend:screenshot' ? screenshotTab(msg) : shrinkImage(msg)).then(image => reply({ image }), e => reply({ error: e.message }));
    return true;
  }
  if (msg?.type !== 'ascend:figures') return false;
  prepareFigures(msg).then(reply, e => reply({ images: [], failed: [e.message] }));
  return true;
});
