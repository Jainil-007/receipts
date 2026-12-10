'use strict';
/* Receipts to PDF - runs entirely in this browser tab, on this computer. */

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const $ = id => document.getElementById(id);
let files = [];
let lastPdfs = [];   // [{blob, name}]
let lastFolder = null;
let busy = false;
let skipped = [];

// LOCAL: opened by the Windows program (ReceiptsToPDF.exe). Otherwise: the website (for example on an iPhone).
const LOCAL = location.hostname === '127.0.0.1' && location.port === '47631';
const PHONE = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let objectUrls = [];

/* ---------- keep the little local program alive while this tab is open ---------- */
if (LOCAL) {
  setInterval(() => { fetch('/ping').catch(() => {}); }, 20000);
  fetch('/ping').catch(() => {});
  window.addEventListener('pagehide', () => { try { navigator.sendBeacon('/bye'); } catch (e) {} });
}

/* ---------- wording for phones and for the website ---------- */
if (PHONE) {
  $('dropTitle').textContent = 'Tap to choose receipt photos';
  $('dropSub').textContent = 'from your photo library, camera or Files';
  $('btnDir').style.display = 'none';
  $('pick').setAttribute('accept', 'image/*');
}
$('foot').textContent = LOCAL
  ? 'Everything runs on this computer. Your photos are not uploaded anywhere. The PDFs are saved in Downloads, in the folder "Receipt PDFs". Close this tab when you are done.'
  : 'Everything runs on your ' + (PHONE ? 'phone' : 'computer') + '. Your photos are not uploaded anywhere, not even to this website. The first time, the receipt reader (about 28 MB) is downloaded; keep the screen on while receipts are being read.';

/* ---------- choosing photos ---------- */
function isImage(f) {
  return /^image\//.test(f.type) || /\.(jpe?g|png|heic|heif|webp|bmp|gif|tiff?)$/i.test(f.name);
}
function addFiles(list) {
  if (busy) return;
  if (list && list.length) getReader().catch(() => {});
  const seen = new Set(files.map(f => f.name + '|' + f.size + '|' + f.lastModified));
  for (const f of list) {
    if (!isImage(f)) { if (!/^(thumbs\.db|desktop\.ini|\.ds_store)$/i.test(f.name)) skipped.push(f.name); continue; }
    const key = f.name + '|' + f.size + '|' + f.lastModified;
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(f);
  }
  refresh();
}
function refresh() {
  let c = files.length === 0 ? 'No photos added yet' : files.length + (files.length === 1 ? ' photo added' : ' photos added');
  if (skipped.length) c += ' (' + skipped.length + ' skipped, not photos)';
  $('count').textContent = c;
  $('btnGo').disabled = busy || files.length === 0;
  $('btnClear').disabled = busy || files.length === 0;
}
async function entriesToFiles(items) {
  const out = [];
  async function walk(entry) {
    if (entry.isFile) {
      await new Promise(res => entry.file(f => { out.push(f); res(); }, () => res()));
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise(res => reader.readEntries(res, () => res([])));
        if (!batch.length) break;
        for (const e of batch) await walk(e);
      }
    }
  }
  const entries = [];
  for (const it of items) {
    const e = it.webkitGetAsEntry && it.webkitGetAsEntry();
    if (e) entries.push(e);
  }
  for (const e of entries) await walk(e);
  return out;
}

const drop = $('drop');
drop.addEventListener('click', () => $('pick').click());
drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('pick').click(); } });
$('btnDir').addEventListener('click', () => $('pickDir').click());
$('pick').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
$('pickDir').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
['dragenter', 'dragover'].forEach(t => document.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(t => document.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); }));
document.addEventListener('drop', async e => {
  const dt = e.dataTransfer;
  if (!dt) return;
  if (dt.items && dt.items.length && dt.items[0].webkitGetAsEntry) addFiles(await entriesToFiles(dt.items));
  else addFiles(dt.files);
});
$('btnClear').addEventListener('click', () => { files = []; skipped = []; refresh(); });
$('btnNew').addEventListener('click', () => { files = []; skipped = []; lastPdfs = []; lastFolder = null; for (const u of objectUrls) URL.revokeObjectURL(u); objectUrls = []; $('result').style.display = 'none'; $('progressWrap').style.display = 'none'; refresh(); });
$('btnSave').addEventListener('click', async () => { for (const p of lastPdfs) { saveBlob(p.blob, p.name); await new Promise(r => setTimeout(r, 400)); } });
$('btnShare').addEventListener('click', async () => {
  try { await navigator.share({ files: pdfFiles(lastPdfs), title: 'Receipts' }); }
  catch (e) { if (e && e.name !== 'AbortError') { console.error(e); for (const p of lastPdfs) { saveBlob(p.blob, p.name); await new Promise(r => setTimeout(r, 400)); } } }
});
$('btnOpen').addEventListener('click', () => { if (lastFolder) fetch('/open?folder=' + encodeURIComponent(lastFolder), { method: 'POST', headers: { 'X-Receipts': '1' } }).catch(() => {}); });
try { if (localStorage.getItem('receipts.perMonth') === '0') $('optAll').checked = true; } catch (e) {}
$('btnGo').addEventListener('click', run);

/* ---------- image helpers ---------- */
function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}
async function loadBitmap(file) {
  let blob = file;
  if (/\.(heic|heif)$/i.test(file.name) || /heic|heif/i.test(file.type)) {
    try {
      const out = await heic2any({ blob: file, toType: 'image/jpeg', quality: 0.92 });
      blob = Array.isArray(out) ? out[0] : out;
    } catch (e) { /* some browsers can open it directly; fall through */ }
  }
  try {
    return await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch (e) {
    // Older Safari: decode with an <img> (it turns the photo upright by itself)
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = makeCanvas(img.naturalWidth, img.naturalHeight);
      c.getContext('2d').drawImage(img, 0, 0);
      return c;
    } finally { URL.revokeObjectURL(url); }
  }
}
// Gives a canvas's memory back right away (iPhones allow only a limited amount).
function freeCanvas(c) { if (c && c.width !== undefined && c.getContext) { c.width = 0; c.height = 0; } }
function scaledCanvas(src, maxEdge) {
  const sw = src.width, sh = src.height;
  const k = Math.min(1, maxEdge / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(src, 0, 0, w, h);
  return c;
}
function rotatedCanvas(src, deg) {
  if (!deg) return src;
  const swap = deg === 90 || deg === 270;
  const c = makeCanvas(swap ? src.height : src.width, swap ? src.width : src.height);
  const ctx = c.getContext('2d');
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate(deg * Math.PI / 180);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}
function straightened(src, rad) {
  if (!rad || Math.abs(rad) < 0.008 || Math.abs(rad) > 0.6) return src;
  const c = makeCanvas(src.width, src.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate(rad);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}
function boxBlurGrid(a, gw, gh) {
  const out = new Float32Array(a.length);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let s = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
      s += a[yy * gw + xx]; n++;
    }
    out[y * gw + x] = s / n;
  }
  return out;
}

/* The "scanner" filter: removes shadows, whitens the paper, darkens the print,
   wipes out the table/background around the receipt and crops to the receipt. */
function enhance(src) {
  const base = scaledCanvas(src, 2000);
  const w = base.width, h = base.height;
  const ctx = base.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, w, h);
  const px = img.data;
  const gray = new Uint8Array(w * h);
  for (let i = 0, j = 0; j < gray.length; i += 4, j++) {
    gray[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
  }

  // 1. Paper brightness on a coarse grid (bright percentile of each cell).
  const cell = Math.max(12, Math.round(Math.max(w, h) / 72));
  const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
  const cellBright = new Float32Array(gw * gh);
  const hist = new Uint32Array(256);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    hist.fill(0);
    const x0 = gx * cell, y0 = gy * cell, x1 = Math.min(w, x0 + cell), y1 = Math.min(h, y0 + cell);
    let n = 0;
    for (let y = y0; y < y1; y++) { const r = y * w; for (let x = x0; x < x1; x++) { hist[gray[r + x]]++; n++; } }
    let need = n * 0.15, v = 255;
    for (; v > 0; v--) { need -= hist[v]; if (need <= 0) break; }
    cellBright[gy * gw + gx] = Math.max(1, v);
  }

  // 2. Where is the paper? Fine grid of typical (median) brightness. Thin bits (speckles of a
  //    granite counter) are trimmed off, then every large bright region is kept, so two or three
  //    receipts side by side in one photo all stay. Holes (the printing) are filled.
  const sorted = Float32Array.from(cellBright).sort();
  const paper = sorted[Math.floor(sorted.length * 0.9)];
  const fc = Math.max(6, Math.round(Math.max(w, h) / 220));
  const fw = Math.ceil(w / fc), fh = Math.ceil(h / fc);
  const rawBright = new Uint8Array(fw * fh);
  for (let gy = 0; gy < fh; gy++) for (let gx = 0; gx < fw; gx++) {
    hist.fill(0);
    const x0 = gx * fc, y0 = gy * fc, x1 = Math.min(w, x0 + fc), y1 = Math.min(h, y0 + fc);
    let n = 0;
    for (let y = y0; y < y1; y++) { const r = y * w; for (let x = x0; x < x1; x++) { hist[gray[r + x]]++; n++; } }
    let need = n * 0.5, v = 255;
    for (; v > 0; v--) { need -= hist[v]; if (need <= 0) break; }
    rawBright[gy * fw + gx] = v >= paper * 0.6 ? 1 : 0;
  }
  // opening (shrink then grow back by 2 cells) removes speckles and thin bridges
  const R = 2;
  const eroded = new Uint8Array(fw * fh), isBright = new Uint8Array(fw * fh);
  for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) {
    let all = 1;
    for (let dy = -R; dy <= R && all; dy++) for (let dx = -R; dx <= R; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= fw || yy >= fh) continue;
      if (!rawBright[yy * fw + xx]) { all = 0; break; }
    }
    eroded[y * fw + x] = all;
  }
  for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) {
    let any = 0;
    for (let dy = -R; dy <= R && !any; dy++) for (let dx = -R; dx <= R; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= fw || yy >= fh) continue;
      if (eroded[yy * fw + xx]) { any = 1; break; }
    }
    isBright[y * fw + x] = any && rawBright[y * fw + x] ? 1 : 0;
  }
  const label = new Int32Array(fw * fh);
  const sizes = [0];
  let cur = 0;
  const stack = [];
  const flood = (start, id, ok) => {
    let size = 0; stack.push(start); label[start] = id;
    while (stack.length) {
      const p = stack.pop(); size++;
      const x = p % fw, y = (p / fw) | 0;
      if (x > 0 && ok(p - 1) && !label[p - 1]) { label[p - 1] = id; stack.push(p - 1); }
      if (x < fw - 1 && ok(p + 1) && !label[p + 1]) { label[p + 1] = id; stack.push(p + 1); }
      if (y > 0 && ok(p - fw) && !label[p - fw]) { label[p - fw] = id; stack.push(p - fw); }
      if (y < fh - 1 && ok(p + fw) && !label[p + fw]) { label[p + fw] = id; stack.push(p + fw); }
    }
    return size;
  };
  for (let i = 0; i < label.length; i++) {
    if (!isBright[i] || label[i]) continue;
    cur++;
    sizes.push(flood(i, cur, q => isBright[q] === 1));
  }
  const biggest = Math.max(0, ...sizes);
  const keep = sizes.map(sz => sz > 0 && sz >= Math.max(biggest * 0.15, fw * fh * 0.01));
  let keptSize = 0;
  for (let k = 1; k < sizes.length; k++) if (keep[k]) keptSize += sizes[k];
  const usable = keptSize >= fw * fh * 0.06;
  // Outside = everything reachable from the photo's edge without crossing the paper.
  const inPaper = new Uint8Array(fw * fh);
  for (let i = 0; i < inPaper.length; i++) inPaper[i] = keep[label[i]] ? 1 : 0;
  label.fill(0);
  const notPaper = q => inPaper[q] === 0;
  for (let x = 0; x < fw; x++) { for (const p of [x, (fh - 1) * fw + x]) if (!inPaper[p] && !label[p]) flood(p, -1, notPaper); }
  for (let y = 0; y < fh; y++) { for (const p of [y * fw, y * fw + fw - 1]) if (!inPaper[p] && !label[p]) flood(p, -1, notPaper); }
  let weight = new Float32Array(fw * fh);
  let bx0 = fw, by0 = fh, bx1 = -1, by1 = -1;
  for (let i = 0; i < weight.length; i++) {
    const inside = usable ? label[i] !== -1 : true;
    weight[i] = inside ? 1 : 0;
    if (inside) {
      const x = i % fw, y = (i / fw) | 0;
      if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
    }
  }
  weight = boxBlurGrid(weight, fw, fh);

  // 3. Smooth background (spread paper brightness over printed areas).
  let bg = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let m = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
      const v = cellBright[yy * gw + xx];
      if (v > m) m = v;
    }
    bg[y * gw + x] = m;
  }
  bg = boxBlurGrid(boxBlurGrid(bg, gw, gh), gw, gh);

  // 4. Divide by background, pixel by pixel (bilinear from the grid).
  const norm = new Uint8Array(w * h);
  const wmap = new Uint8Array(w * h);
  const nh = new Uint32Array(256);
  let nCount = 0;
  for (let y = 0; y < h; y++) {
    const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / cell - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / cell - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(gw - 1, x0 + 1), tx = fx - x0;
      const a = y0 * gw + x0, b = y0 * gw + x1, c = y1 * gw + x0, d = y1 * gw + x1;
      const bgv = (bg[a] * (1 - tx) + bg[b] * tx) * (1 - ty) + (bg[c] * (1 - tx) + bg[d] * tx) * ty;
      const wv = weight[Math.min(fh - 1, (y / fc) | 0) * fw + Math.min(fw - 1, (x / fc) | 0)];
      const i = y * w + x;
      let n = gray[i] / bgv * 255;
      if (n > 255) n = 255;
      norm[i] = n;
      wmap[i] = wv * 255;
      if (wv > 0.6) { nh[norm[i]]++; nCount++; }
    }
  }

  // 5. Levels: make the darkest print black and the paper white.
  let need = nCount * 0.02, bp = 0;
  for (; bp < 255; bp++) { need -= nh[bp]; if (need <= 0) break; }
  bp = Math.min(150, Math.max(35, bp));
  const wp = 232;
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    let t = (v - bp) / (wp - bp);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    lut[v] = Math.round(255 * Math.pow(t, 1.15));
  }

  // 6. Light sharpening, fade to white outside the receipt.
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    let v = norm[i];
    if (x > 0 && y > 0 && x < w - 1 && y < h - 1) {
      v = v + 0.45 * (4 * v - norm[i - 1] - norm[i + 1] - norm[i - w] - norm[i + w]);
      v = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    const wt = wmap[i] / 255;
    out[i] = 255 - (255 - lut[v | 0]) * (wt >= 0.99 ? 1 : wt * wt * wt);
  }
  for (let i = 0, j = 0; j < out.length; i += 4, j++) { px[i] = px[i + 1] = px[i + 2] = out[j]; px[i + 3] = 255; }
  ctx.putImageData(img, 0, 0);

  // 7. Crop to the receipt.
  if (usable && bx1 >= bx0) {
    const cx0 = Math.max(0, (bx0 - 3) * fc), cy0 = Math.max(0, (by0 - 3) * fc);
    const cx1 = Math.min(w, (bx1 + 4) * fc), cy1 = Math.min(h, (by1 + 4) * fc);
    const cw = cx1 - cx0, ch = cy1 - cy0;
    if ((cw < w * 0.94 || ch < h * 0.94) && cw > 40 && ch > 40) {
      const c = makeCanvas(cw, ch);
      c.getContext('2d').drawImage(base, cx0, cy0, cw, ch, 0, 0, cw, ch);
      freeCanvas(base);
      return c;
    }
  }
  return base;
}

function canvasToJpeg(canvas, q) {
  return new Promise((res, rej) => canvas.toBlob(async b => {
    if (!b) return rej(new Error('could not save image'));
    res(new Uint8Array(await b.arrayBuffer()));
  }, 'image/jpeg', q));
}

/* ---------- reading the text ---------- */
let readerPromise = null;
function getReader() {
  if (!readerPromise) readerPromise = ReceiptReader.create(location.href).catch(e => { readerPromise = null; throw e; });
  return readerPromise;
}

// When the photo was taken, if the photo still carries it (photos sent through
// WhatsApp or Facebook usually have it removed).
async function photoTakenDate(file) {
  try {
    const x = await exifr.parse(file, ['DateTimeOriginal', 'CreateDate', 'DateTimeDigitized']);
    const d = x && (x.DateTimeOriginal || x.CreateDate || x.DateTimeDigitized);
    if (d instanceof Date && !isNaN(d) && d.getFullYear() >= 2015 && d.getTime() <= Date.now() + 2 * 86400000) return d;
  } catch (e) { /* no photo information */ }
  return null;
}

async function processClean(file, reader) {
  const photoDate = await photoTakenDate(file);
  const sentDate = dateFromFileName(file.name);
  const fileDate = file.lastModified ? new Date(file.lastModified) : null;
  const temp = new Set();                       // canvases to free at the end
  const keep = c => { temp.add(c); return c; };
  try {
    const bitmap = await loadBitmap(file);
    const base = keep(scaledCanvas(bitmap, 2400));
    if (bitmap.close) bitmap.close(); else freeCanvas(bitmap);

    // Read the photo as it is, and if no date turns up, read the cleaned-up version too.
    const r = await reader.read(base);
    keep(r.canvas);
    let text = r.lines.join('\n');
    let cands = findDateCandidates(text);
    const page = keep(enhance(base));
    const ctx = { photoDate, sentDate, fileDate };
    let date = pickReceiptDate(cands, ctx);
    const upright = keep(straightened(keep(quarterTurn(page, r.turn)), -r.tilt));
    if (!date) {
      const r2 = await reader.read(upright);
      keep(r2.canvas);
      text += '\n' + r2.lines.join('\n');
      cands = cands.concat(findDateCandidates(r2.lines.join('\n')));
      date = pickReceiptDate(cands, ctx);
    }
    if (date) date.photoChecked = !!(photoDate || sentDate);

    const out = keep(scaledCanvas(upright, 1700));
    const jpeg = await canvasToJpeg(out, 0.72);
    return { name: file.name, date, jpeg, w: out.width, h: out.height, text };
  } finally {
    for (const c of temp) freeCanvas(c);
  }
}

// Every photo given must end up in the PDF. If the clean-up or the reading fails,
// the photo goes in as it is.
async function processOne(file, reader) {
  try {
    return await processClean(file, reader);
  } catch (e) {
    console.error('clean-up failed, using the photo as it is:', file.name, e);
    const bitmap = await loadBitmap(file);
    const page = scaledCanvas(bitmap, 1700);
    if (bitmap.close) bitmap.close(); else freeCanvas(bitmap);
    const jpeg = await canvasToJpeg(page, 0.8);
    const w = page.width, h = page.height;
    freeCanvas(page);
    return { name: file.name, date: null, jpeg, w, h };
  }
}

/* ---------- building the PDF ---------- */
function cleanName(s) { return s.replace(/[^\x20-\x7E]/g, '_'); }
function byName(a, b) { return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }); }

function buildPdf(items, withDividers) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'pt', format: 'letter' });
  const PW = 612, PH = 792, M = 36, HEAD = 26;
  let first = true;
  const newPage = () => { if (first) first = false; else doc.addPage(); };

  const dated = items.filter(i => i.date).sort((a, b) =>
    a.date.y - b.date.y || a.date.m - b.date.m || a.date.d - b.date.d || byName(a, b));
  const undated = items.filter(i => !i.date).sort(byName);

  const groups = [];
  for (const it of dated) {
    const key = it.date.y * 100 + it.date.m;
    let g = groups[groups.length - 1];
    if (!g || g.key !== key) { g = { key, title: MONTH_NAMES[it.date.m - 1] + ' ' + it.date.y, items: [] }; groups.push(g); }
    g.items.push(it);
  }
  if (undated.length) groups.push({ key: 0, title: 'No date found', items: undated });

  for (const g of groups) {
    let bookmarked = false;
    if (withDividers) {
      newPage();
      doc.setFont('helvetica', 'bold'); doc.setFontSize(34); doc.setTextColor(20, 28, 40);
      doc.text(g.title, PW / 2, PH / 2 - 10, { align: 'center' });
      doc.setFont('helvetica', 'normal'); doc.setFontSize(14); doc.setTextColor(95, 105, 120);
      doc.text(g.items.length + (g.items.length === 1 ? ' receipt' : ' receipts'), PW / 2, PH / 2 + 18, { align: 'center' });
      doc.outline.add(null, g.title, { pageNumber: doc.getNumberOfPages() });
      bookmarked = true;
    }
    for (const it of g.items) {
      newPage();
      if (!bookmarked) { doc.outline.add(null, g.title, { pageNumber: doc.getNumberOfPages() }); bookmarked = true; }
      let label = it.date ? MONTH_NAMES[it.date.m - 1] + ' ' + it.date.d + ', ' + it.date.y : 'No date found';
      doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.setTextColor(20, 28, 40);
      doc.text(label, M, M + 8);
      doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(110, 120, 135);
      let nm = cleanName(it.name); if (nm.length > 60) nm = nm.slice(0, 57) + '...';
      doc.text(nm, PW - M, M + 8, { align: 'right' });
      if (!it.jpeg) {
        doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.setTextColor(150, 60, 20);
        doc.text('This file could not be opened', PW / 2, PH / 2 - 10, { align: 'center' });
        doc.setFont('helvetica', 'normal'); doc.setFontSize(12); doc.setTextColor(60, 70, 85);
        doc.text(nm, PW / 2, PH / 2 + 14, { align: 'center' });
        continue;
      }
      const availW = PW - 2 * M, availH = PH - 2 * M - HEAD;
      const k = Math.min(availW / it.w, availH / it.h);
      const dw = it.w * k, dh = it.h * k;
      doc.addImage(it.jpeg, 'JPEG', (PW - dw) / 2, M + HEAD, dw, dh, undefined, 'FAST');
      it.jpeg = null;
    }
  }

  let name = 'Receipts_undated.pdf';
  if (dated.length) {
    const p = d => d.y + '-' + String(d.m).padStart(2, '0');
    const a = p(dated[0].date), b = p(dated[dated.length - 1].date);
    name = a === b ? 'Receipts_' + a + '.pdf' : 'Receipts_' + a + '_to_' + b + '.pdf';
  }
  return { blob: doc.output('blob'), name, groups: groups.map(g => ({ title: g.title, count: g.items.length })), pages: doc.getNumberOfPages() };
}

function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}

function pdfFiles(pdfs) { return pdfs.map(p => new File([p.blob], p.name, { type: 'application/pdf' })); }
function canShareFiles(pdfs) {
  try { return !!(navigator.canShare && navigator.share && navigator.canShare({ files: pdfFiles(pdfs.slice(0, 1)) })); } catch (e) { return false; }
}
let wakeLock = null;
async function keepScreenOn(on) {
  try {
    if (on && navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (e) { /* not available */ }
}
function esc(t) { return String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }
function byNoDate(items) { return items.filter(i => !i.date).length; }
function folderName(d) {
  const h = d.getHours() % 12 || 12, mi = String(d.getMinutes()).padStart(2, '0'), ss = String(d.getSeconds()).padStart(2, '0');
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') +
    ' at ' + h + '.' + mi + '.' + ss + ' ' + (d.getHours() < 12 ? 'AM' : 'PM');
}

// Saves the PDFs into Downloads\Receipt PDFs\<date and time>\ through the small local program,
// then opens that folder. If that is not possible, the browser downloads them instead.
async function savePdfs(pdfs) {
  const folder = folderName(new Date());
  try {
    let path = '';
    for (const p of pdfs) {
      const r = await fetch('/save?folder=' + encodeURIComponent(folder) + '&name=' + encodeURIComponent(p.name),
        { method: 'POST', headers: { 'X-Receipts': '1', 'Content-Type': 'application/pdf' }, body: p.blob });
      if (!r.ok) throw new Error('save failed: ' + r.status);
      path = (await r.json()).dir;
    }
    fetch('/open?folder=' + encodeURIComponent(folder), { method: 'POST', headers: { 'X-Receipts': '1' } }).catch(() => {});
    return { how: 'folder', folder, path };
  } catch (e) {
    console.error(e);
    for (const p of pdfs) { saveBlob(p.blob, p.name); await new Promise(r => setTimeout(r, 400)); }
    return { how: 'downloads', folder: null, path: '' };
  }
}

/* ---------- the main run ---------- */
function setProgress(done, total, msg) {
  $('bar').firstElementChild.style.width = (total ? Math.round(done / total * 100) : 0) + '%';
  $('status').textContent = msg;
}

async function run() {
  if (busy || !files.length) return;
  busy = true; refresh();
  keepScreenOn(true);
  $('result').style.display = 'none';
  $('progressWrap').style.display = 'block';
  const total = files.length;
  setProgress(0, total, 'Getting ready...');
  const items = [], failed = [];
  try {
    setProgress(0, total, LOCAL ? 'Loading the receipt reader...' : 'Loading the receipt reader (the first time this can take a minute)...');
    const reader = await getReader();
    for (let idx = 0; idx < total; idx++) {
      const f = files[idx];
      setProgress(idx, total, 'Reading receipt ' + (idx + 1) + ' of ' + total + '...');
      try { items.push(await processOne(f, reader)); }
      catch (e) { console.error(f.name, e); failed.push(f.name); items.push({ name: f.name, date: null, jpeg: null, w: 1, h: 1 }); }
    }
    setProgress(total, total, 'Putting the PDFs together...');
    const yearFixes = fixReceiptYears(items.map(i => i.date));
    await new Promise(r => setTimeout(r, 30));
    const perMonth = $('optPerMonth').checked;
    try { localStorage.setItem('receipts.perMonth', perMonth ? '1' : '0'); } catch (e) {}

    // Make the PDFs: one per month (plus one for receipts with no date), or one with everything.
    const pdfs = [];
    if (perMonth) {
      const byMonth = new Map();
      for (const it of items) {
        const key = it.date ? it.date.y + '-' + String(it.date.m).padStart(2, '0') : 'none';
        if (!byMonth.has(key)) byMonth.set(key, []);
        byMonth.get(key).push(it);
      }
      const keys = [...byMonth.keys()].sort((a, b) => (a === 'none') - (b === 'none') || a.localeCompare(b));
      for (const key of keys) {
        const group = byMonth.get(key);
        const pdf = buildPdf(group, false);
        const title = key === 'none' ? 'No date found' : MONTH_NAMES[+key.slice(5) - 1] + ' ' + key.slice(0, 4);
        const name = key === 'none' ? 'Receipts - No date found.pdf' : 'Receipts ' + key + ' ' + MONTH_NAMES[+key.slice(5) - 1] + '.pdf';
        pdfs.push({ blob: pdf.blob, name, title, count: group.length });
        await new Promise(r => setTimeout(r, 0));
      }
    } else {
      const pdf = buildPdf(items, true);
      pdfs.push({ blob: pdf.blob, name: pdf.name.replace(/_/g, ' '), title: 'All receipts', count: items.length, groups: pdf.groups });
    }

    // Windows program: save them into one new folder and open it.
    // Website: show a Save button for each PDF, and a Share button (iPhone: Save to Files, Mail, WhatsApp...).
    setProgress(total, total, 'Saving...');
    const saved = LOCAL ? await savePdfs(pdfs) : { how: 'web', folder: null, path: '' };
    lastPdfs = pdfs; lastFolder = saved.folder;
    window.__result = { pdfs: pdfs.map(p => ({ name: p.name, count: p.count })), folder: saved.path, savedBy: saved.how, failed, yearFixes,
      dates: items.map(i => ({ name: i.name, date: i.date, text: i.text })) };

    for (const u of objectUrls) URL.revokeObjectURL(u);
    objectUrls = pdfs.map(p => URL.createObjectURL(p.blob));
    const saveLink = i => saved.how === 'web'
      ? ' <a class="save" href="' + objectUrls[i] + '" download="' + esc(pdfs[i].name) + '">Save</a>' : '';
    let rows;
    if (perMonth || saved.how === 'web') rows = pdfs.map((p, i) => '<tr><td>' + esc(p.title) + '<div class="file">' + esc(p.name) + '</div></td><td>' + p.count + saveLink(i) + '</td></tr>').join('');
    else rows = pdfs[0].groups.map(g => '<tr><td>' + g.title + '</td><td>' + g.count + '</td></tr>').join('');
    $('summary').innerHTML = rows + '<tr><td><strong>Photos given / receipts in the PDF' + (pdfs.length > 1 ? 's' : '') + '</strong></td><td><strong>' + total + ' / ' + items.length + '</strong></td></tr>';
    $('resultTitle').textContent = pdfs.length > 1 ? 'Your ' + pdfs.length + ' PDFs are ready' : 'Your PDF is ready';
    let notes = saved.how === 'folder'
      ? '<div class="foot" style="margin-top:10px">Saved in the folder <strong>' + esc(saved.path) + '</strong></div>'
      : saved.how === 'web'
        ? '<div class="foot" style="margin-top:10px">' + (canShareFiles(pdfs) ? 'Tap <strong>Share PDFs</strong> to save them to Files or send them (Mail, WhatsApp, OneDrive...), or tap <strong>Save</strong> next to one PDF.' : 'Tap <strong>Save</strong> next to each PDF, or <strong>Save all PDFs</strong>.') + '</div>'
        : '<div class="foot" style="margin-top:10px">Saved to your Downloads folder.</div>';
    if (byNoDate(items)) notes += '<div class="note">' + byNoDate(items) + ' receipt(s) had no date that could be read clearly. They are in ' + (perMonth ? '"Receipts - No date found.pdf"' : 'the "No date found" section at the end') + ' so you can check them.</div>';
    if (failed.length) notes += '<div class="note">' + failed.length + ' file(s) could not be opened. Each has a page in the PDF with its name: ' + failed.map(cleanName).join(', ') + '</div>';
    if (skipped.length) notes += '<div class="note">' + skipped.length + ' file(s) were not photos and were left out: ' + skipped.slice(0, 12).map(cleanName).join(', ') + (skipped.length > 12 ? ', ...' : '') + '</div>';
    $('notes').innerHTML = notes;
    $('btnOpen').style.display = saved.how === 'folder' ? '' : 'none';
    $('btnShare').style.display = saved.how === 'web' && canShareFiles(pdfs) ? '' : 'none';
    $('btnSave').style.display = saved.how === 'folder' ? 'none' : '';
    $('btnSave').textContent = saved.how === 'web' ? 'Save all PDFs' : 'Save PDFs again';
    if (saved.how === 'web' && canShareFiles(pdfs)) $('btnSave').style.display = 'none';
    $('result').style.display = 'block';
    setProgress(total, total, 'Done.');
  } catch (e) {
    console.error(e);
    setProgress(0, total, 'Something went wrong: ' + (e && e.message ? e.message : e));
  } finally {
    busy = false; refresh();
    keepScreenOn(false);
  }
}
